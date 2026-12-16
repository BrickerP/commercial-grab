// 受控补全历史 Web 提及的公开原文：只读目标 HTML，成功才写入 mentions 的新版本；每次尝试写 raw_hydration state。
// 不调用模型、不外联、不提交表单；同一个提及有 raw_hydration state 后默认跳过，重复执行不会再次抓取或写库。
import { Injectable } from '@nestjs/common';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { parseDate, sha1 } from '../common/util';
import { StoreService } from './store.service';
import {
  RAW_HYDRATION_SCOPE, WEB_HYDRATION_MAX_LIMIT, HYDRATION_TIMEOUT_MS, HYDRATION_MAX_BYTES, HYDRATION_MIN_TEXT_CHARS,
  classifyFetchError, classifyHttpStatus, extractPublicPage, fetchPublicHtml, hydrationStateKey, isHtmlContentType,
  isSearchResultUrl, mergeHydrationRaw, needsRawHydration, normalizeContentType, resolveWebTarget, validatePublicWebTarget,
  type ExtractedPage, type HydrationFetcher, type HydrationPage, type HydrationResult, type HydrationBlocker,
  type RawHydrationMeta, type RawHydrationState,
} from './web-hydration';

export type HydrationRow = {
  platform: string; external_id: string; kind: string; brand_hint: string; keyword: string;
  author: string; author_id: string; title: string; text: string; url: string; lang: string; community: string;
  metrics: Record<string, number>; parent_id: string; published_at: string; raw: string; source_run: string;
  source_id: string; fetched_at: string;
};

export type HydrationSummary = {
  requested: number;
  candidates: number;
  attempted: number;
  hydrated: number;
  failed: number;
  mentions_updated: number;
  url_updated: number;
  remaining: number;
  by_result: Record<string, number>;
  items: { external_id: string; result: HydrationResult }[];
};

type Attempt = { external_id: string; result: HydrationResult; mentions_updated: boolean; url_updated: boolean };

const BLOCK_REASON: Record<HydrationBlocker, string> = {
  access_denied: '页面拒绝访问或出现人机验证',
  paywall: '页面提示付费或订阅后查看',
  login_required: '页面要求登录后查看',
  js_required: '页面依赖 JavaScript，静态 HTML 无可读正文',
};

@Injectable()
export class WebHydrationService {
  /** 测试里替换为不出网的实现。 */
  fetchPage: HydrationFetcher = (url, timeoutMs, maxBytes) => fetchPublicHtml(url, timeoutMs, maxBytes);
  constructor(private readonly db: ClickHouseService, private readonly store: StoreService) {}
  private get d() { return this.db.database; }

  /** 显式按 limit 取一批未尝试过的历史 Web 行；满足条件的候选先全部计数再截断，返回汇总。 */
  async hydrate(limit: number, runId = ''): Promise<HydrationSummary> {
    if (!Number.isInteger(limit) || limit < 1 || limit > WEB_HYDRATION_MAX_LIMIT) {
      throw new Error(`处理条数必须是 1～${WEB_HYDRATION_MAX_LIMIT} 的整数`);
    }
    const rows = await this.db.query<HydrationRow>(`
      SELECT m.platform, m.external_id, m.kind, m.brand_hint, m.keyword, m.author, m.author_id, m.title, m.text, m.url,
             m.lang, m.community, m.metrics, m.parent_id, m.published_at, m.raw, m.source_run, m.source_id,
             toString(m.fetched_at) AS fetched_at
      FROM ${this.d}.mentions AS m FINAL
      LEFT JOIN (SELECT key FROM ${this.d}.state FINAL WHERE scope = '${RAW_HYDRATION_SCOPE}') AS h
        ON h.key = concat(m.platform, ':', m.external_id)
      WHERE m.platform = 'web' AND coalesce(h.key, '') = ''
        AND ((trimBoth(m.title) = '' AND trimBoth(m.text) = '') OR (positionCaseInsensitive(m.url, 'google.') > 0
          AND (positionCaseInsensitive(m.url, '/goto') > 0 OR positionCaseInsensitive(m.url, '/url') > 0)))
      ORDER BY m.fetched_at ASC, m.external_id ASC`);
    const candidates = rows.filter((row) => needsRawHydration(row));
    const selected = candidates.slice(0, limit);
    const summary: HydrationSummary = {
      requested: limit, candidates: candidates.length, attempted: 0, hydrated: 0, failed: 0,
      mentions_updated: 0, url_updated: 0, remaining: Math.max(0, candidates.length - selected.length), by_result: {}, items: [],
    };
    for (const row of selected) {
      const result = await this.hydrateRow(row, runId);
      summary.attempted++;
      if (result.result === 'hydrated') summary.hydrated++; else summary.failed++;
      if (result.mentions_updated) summary.mentions_updated++;
      if (result.url_updated) summary.url_updated++;
      summary.by_result[result.result] = (summary.by_result[result.result] ?? 0) + 1;
      summary.items.push({ external_id: result.external_id, result: result.result });
    }
    return summary;
  }

  private initialState(row: HydrationRow, runId: string, at: string): RawHydrationState {
    return {
      version: 1, platform: row.platform, external_id: row.external_id, run_id: runId, at,
      result: 'fetch_failed', reason: '', source: 'public_web', source_url: row.url, target_url: '', final_url: '', final_host: '',
      http_status: null, content_type: '', published_at: null, title: '', text_chars: 0, text_sha1: '',
      mentions_updated: false, url_updated: false,
    };
  }

  private async record(row: HydrationRow, state: RawHydrationState): Promise<Attempt> {
    await this.store.setState(RAW_HYDRATION_SCOPE, hydrationStateKey(row), state);
    return { external_id: row.external_id, result: state.result, mentions_updated: state.mentions_updated, url_updated: state.url_updated };
  }

  private async hydrateRow(row: HydrationRow, runId: string): Promise<Attempt> {
    const now = new Date();
    const base = this.initialState(row, runId, now.toISOString());
    const target = resolveWebTarget(row.url);
    if (!target.ok) {
      return this.record(row, { ...base, target_url: target.targetUrl, result: target.result, reason: target.reason });
    }
    if (isSearchResultUrl(target.url)) {
      return this.record(row, { ...base, target_url: target.targetUrl, result: 'search_result_page', reason: '目标是 AI 搜索或搜索结果页，不作为原文正文' });
    }
    let page: HydrationPage;
    try {
      page = await this.fetchPage(target.targetUrl, HYDRATION_TIMEOUT_MS, HYDRATION_MAX_BYTES);
    } catch (error) {
      const failure = classifyFetchError(error);
      return this.record(row, { ...base, target_url: target.targetUrl, result: failure.result, reason: failure.reason });
    }
    const finalCheck = validatePublicWebTarget(page.url || target.targetUrl);
    if (!finalCheck.ok) {
      return this.record(row, { ...base, target_url: target.targetUrl, result: 'target_rejected', reason: `最终地址不可用：${finalCheck.reason}` });
    }
    const finalUrl = finalCheck.href;
    const withUrl: RawHydrationState = { ...base, target_url: target.targetUrl, final_url: finalUrl, final_host: finalCheck.url.hostname };
    if (isSearchResultUrl(finalCheck.url)) {
      return this.record(row, { ...withUrl, result: 'search_result_page', reason: '最终地址是 AI 搜索或搜索结果页，不作为原文正文' });
    }
    if (!page.ok) {
      const failed = classifyHttpStatus(page.status);
      return this.record(row, { ...withUrl, http_status: page.status, content_type: normalizeContentType(page.contentType), result: failed.result, reason: failed.reason });
    }
    const contentType = normalizeContentType(page.contentType);
    if (!isHtmlContentType(contentType)) {
      return this.record(row, { ...withUrl, http_status: page.status, content_type: contentType, result: 'not_html', reason: `非 HTML 内容：${contentType || '未知类型'}` });
    }
    let extracted: ExtractedPage;
    try {
      extracted = extractPublicPage(page.html, finalUrl, now);
    } catch (error) {
      return this.record(row, { ...withUrl, http_status: page.status, content_type: contentType, result: 'fetch_failed', reason: `HTML 解析失败：${(error as Error).message.slice(0, 200)}` });
    }
    if (extracted.blocker) {
      return this.record(row, { ...withUrl, http_status: page.status, content_type: contentType, title: extracted.title, text_chars: extracted.text.length, text_sha1: sha1(extracted.text), published_at: extracted.publishedAt, result: extracted.blocker, reason: BLOCK_REASON[extracted.blocker] });
    }
    if (extracted.text.length < HYDRATION_MIN_TEXT_CHARS) {
      return this.record(row, { ...withUrl, http_status: page.status, content_type: contentType, title: extracted.title, text_chars: extracted.text.length, text_sha1: sha1(extracted.text), published_at: extracted.publishedAt, result: 'low_quality', reason: `正文仅 ${extracted.text.length} 字符，低于 ${HYDRATION_MIN_TEXT_CHARS}` });
    }
    const title = extracted.title || row.title;
    const meta: RawHydrationMeta = {
      version: 1, hydrated_at: now.toISOString(), source_url: row.url, target_url: target.targetUrl, final_url: finalUrl,
      final_host: finalCheck.url.hostname, http_status: page.status, content_type: contentType, title, text_chars: extracted.text.length,
      text_sha1: sha1(extracted.text), published_at: extracted.publishedAt,
      original: { title: row.title, text: row.text, url: row.url },
    };
    const raw = mergeHydrationRaw(row.raw, meta);
    const url = target.kind === 'redirect' ? finalUrl : row.url;
    const previousFetched = parseDate(row.fetched_at);
    const fetchedAt = new Date(Math.max(now.getTime(), previousFetched.getTime() + 1000));
    // 来源未明确给出日期时继续沿用「published_at 等于 fetched_at 即未知」的占位约定，避免更新版本列后被当成真实发布日期。
    const publishedAt = extracted.publishedAt ? new Date(extracted.publishedAt) : fetchedAt;
    const updated: Record<string, unknown> = {
      ...row, title, text: extracted.text, raw, url, published_at: publishedAt, fetched_at: fetchedAt,
    };
    await this.db.insert('mentions', [updated]);
    const urlUpdated = url !== row.url;
    return this.record(row, {
      ...withUrl, http_status: page.status, content_type: contentType, title, text_chars: extracted.text.length,
      text_sha1: sha1(extracted.text), published_at: extracted.publishedAt, result: 'hydrated', reason: '',
      mentions_updated: true, url_updated: urlUpdated,
    });
  }
}
