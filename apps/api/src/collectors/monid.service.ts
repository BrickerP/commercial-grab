// 通用 Monid 端点源的采集：按源上的服务商 + 端点调一次（或翻几页），规整成 Mention 去重入库，按 Run 实收记账。
// 花钱前先过数据集的花费闸门（sources/purse.service）；预算项为 -1 时不限。条数封顶：源上的 cap 与预算分配器给的当日额度取小。
import { Injectable } from '@nestjs/common';
import type { Source } from '@medo-radar/shared';
import { newRunId } from '../common/util';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';
import { BudgetStop, PurseService } from '../sources/purse.service';
import { classifyError, classifyRunFailure, failureSummary, type EndpointFailureKind } from '../sources/endpoint-health';
import { EndpointHealthService } from '../sources/endpoint-health.service';
import { purchaseContract, sharedPages } from './source-payment';
import { isEndpointCooling, MonidError, MonidService, runOk, type MonidApi } from './monid-client';
import { monidEndpoint, monidInput, monidMention, monidNext, monidParams, monidRecords, validateMonidSource, type MonidEndpoint } from './monid';

/** 平时一轮最多翻几页（有 cap 或额度、而一页不够时才翻） */
export const MONID_PAGES = 3;
/** 回灌一个源最多翻几页 */
export const MONID_BACKFILL_PAGES = 10;
/** 回灌时没设 cap 的源最多收几条 */
export const MONID_BACKFILL_CAP = 200;

export type MonidRunOpts = {
  /** 源 id → 当日额度（预算分配器给的） */
  quota?: Record<string, number>;
  /** 回灌：按这么多天的时间窗改写参数（端点支持时），并放大翻页与条数上限 */
  backfillDays?: number;
};

const usageSource = (e: MonidEndpoint) => `monid:${e.provider}${e.endpoint}`;
const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

@Injectable()
export class MonidCollectService {
  constructor(private readonly store: StoreService, private readonly monid: MonidService, private readonly purse: PurseService, private readonly endpointHealth: EndpointHealthService) {}

  /** 按次计费的历史回采沿用历史页数。按条计费的源即使回采也不能放大可购买总量。 */
  static limitOf(s: Source, quota: number | undefined, backfill: boolean): number {
    const q = quota === undefined ? Infinity : Number.isSafeInteger(quota) ? Math.max(0, quota) : 0;
    const contract = monidEndpoint(s.params.provider?.trim().toLowerCase(), s.params.endpoint?.trim());
    if (backfill && contract?.per === 'call') return Math.min(q,Math.max(s.cap || 0, MONID_BACKFILL_CAP));
    return Math.min(s.cap > 0 ? s.cap : Infinity, q);
  }

  /** 抓一个源：翻页直到够数、没有下一页、一页没有新条目或翻到上限。返回规整后的记录（已按 limit 截断）、总费用与调用次数。 */
  private async pull(api: MonidApi, s: Source, limit: number, maxPages: number, windowDays?: number,
    purchase?: { task: string; reserve: (input: Record<string,unknown>, ceiling: number) => Promise<void> }
  ): Promise<{ items: Mention[]; fetched: number; charge: number; calls: number; error?: string; failure_kind?: EndpointFailureKind }> {
    const e = monidEndpoint(String(s.params.provider ?? '').trim().toLowerCase(), String(s.params.endpoint ?? '').trim())!;
    const base = monidParams(s.params);
    const run = newRunId('mon');
    const keyword = str(base.query ?? base.q ?? base.keyword ?? base.keywords);
    const community = str(s.params.community || base.subreddit || base.company || base.handle || base.product || base.url || base.category || keyword);
    const ctx = { platform: s.params.platform, kind: s.params.official === '1' ? 'official' : s.params.kind || 'mention', brand: s.product, keyword, community, lang: s.language ?? '', sourceId: s.id, run, fallbackUrl: str(base.url) || (s.params.platform === 'app_store' && base.product_id ? `https://apps.apple.com/${str(base.country) || 'us'}/app/id${str(base.product_id)}?see-all=reviews` : s.params.platform === 'google_play' && base.product_id ? `https://play.google.com/store/apps/details?id=${str(base.product_id)}&showAllReviews=true` : '') };
    const seen = new Set<string>();
    const items: Mention[] = [];
    let charge = 0, calls = 0, fetched = 0;
    let cursor: string | number | undefined;
    const pages = Number.isFinite(limit) ? maxPages : 1;
    for (let i = 0; i < pages; i++) {
      // 按条收费时重复或无法规整的结果也可能收费，不能再按去重后的数量补买。
      const remaining = limit - (e.per === 'item' ? fetched : items.length);
      if (remaining <= 0) break;
      let out;
      let ceiling = e.price;
      let requested = remaining;
      try {
        let input = monidInput(e, base, { limit: Number.isFinite(remaining) ? remaining : undefined, cursor, windowDays });
        if (purchase && e.per === 'item') {
          if (!api.inspect) throw new BudgetStop('无法查验按条计费的数量上限');
          const quote = purchaseContract(e.provider,e.endpoint,input,remaining,await api.inspect(e.provider,e.endpoint));
          input = quote.input;
          ceiling = quote.maxUsd;
          requested = Number(input[e.limit?.param ?? 'limit'] ?? remaining);
        }
        await purchase?.reserve(input,ceiling);
        out = await api.run(e.provider, e.endpoint, input);
      } catch (err) {
        if (!items.length) throw Object.assign(err as Error, { charge });
        return { items, fetched, charge, calls, error: (err as Error).message.slice(0, 200) };
      }
      calls++; charge += out.charge;
      const overcharged = purchase && e.per === 'item' && out.charge > ceiling + 1e-9;
      if (overcharged) await this.store.setState('sample_anomaly',usageSource(e),{ run:out.id, ceiling, charged:out.charge, requested });
      if (!runOk(out)) {
        const msg = `${e.provider}${e.endpoint}: ${out.status} ${out.http} ${out.error}`.trim().slice(0, 200);
        const failure = classifyRunFailure(out);
        if (!items.length) throw Object.assign(new MonidError(msg, false, failure), { charge, ...(out.next_retry ? { next_retry: out.next_retry } : {}) });
        return { items, fetched, charge, calls, error: msg, failure_kind: failure.kind };
      }
      const recs = monidRecords(out.output, e);
      fetched += recs.length;
      let added = 0;
      const hits: { post: Mention; rank: number }[] = [];
      for (const [index, r] of recs.entries()) {
        const m = monidMention(r, ctx);
        if (m) hits.push({ post: m, rank: index + 1 });
        if (!m || seen.has(m.external_id)) continue;
        seen.add(m.external_id); items.push(m); added++;
      }
      if (purchase) {
        await this.store.recordHits(hits, out.id);
        await this.store.setState('source_page', purchase.task + ':' + s.id + ':' + i, {
          source: s.id, run: out.id, rank: i + 1, via: e.provider, endpoint: e.endpoint, records: recs.length,
          amount: out.charge, kept: Math.min(limit, items.length), truncated: items.length > limit,
        });
        if (e.per === 'item' && (overcharged || recs.length > requested)) {
          if (!overcharged) await this.store.setState('sample_anomaly',usageSource(e),{ run:out.id, ceiling, charged:out.charge, requested, records:recs.length });
          return { items:items.slice(0,limit), fetched,charge,calls,error:'返回数量或实收超过已核定的上限，已停止翻页' };
        }
      }
      if (items.length >= limit || !added) break;
      const startPage = e.cursor ? base[e.cursor] : undefined;
      cursor = monidNext(e, out.output, cursor ?? (typeof startPage === 'number' ? startPage : undefined));
      if (cursor === undefined) break;
    }
    return { items: items.slice(0, Number.isFinite(limit) ? limit : undefined), fetched, charge, calls };
  }

  async runSources(sources: Source[], api: MonidApi = this.monid.client(), opts: MonidRunOpts = {}): Promise<Record<string, unknown>> {
    const run = newRunId('monid');
    const res: Record<string, any> = { run, sources: {} };
    const backfill = Boolean(opts.backfillDays);
    const pageFor = sharedPages(this.endpointHealth.wrap(api));
    for (const s of sources.filter((x) => x.type === 'monid')) {
      const bad = validateMonidSource(s);
      if (bad) { res.sources[s.id] = { error: bad }; res.failed = (res.failed ?? 0) + 1; continue; }
      const e = monidEndpoint(String(s.params.provider).trim().toLowerCase(), String(s.params.endpoint).trim())!;
      const limit = MonidCollectService.limitOf(s, opts.quota?.[s.id], backfill);
      if (limit <= 0) { res.sources[s.id] = 'skipped: 本轮没有额度'; continue; }
      const holds: (() => void)[] = [];
      const request = pageFor();
      try {
        if (await this.store.getState('sample_anomaly',usageSource(e),false)) throw new BudgetStop('该端点实收或条数超限，请先核账');
        const got = await this.pull(request.api, s, limit, backfill ? MONID_BACKFILL_PAGES : MONID_PAGES, opts.backfillDays, {
          task: run, reserve: async (input, ceiling) => {
            if (request.has(e.provider,e.endpoint,input)) return;
            if (e.dailyMax) holds.push(await this.purse.reserveEndpoint(usageSource(e), Math.min(e.dailyMax,s.cap)));
            holds.push(await this.purse.reserve(s.dataset,ceiling));
          },
        });
        const [, nw] = await this.store.upsertMentions(got.items, false);
        if (request.issued()) await this.store.recordUsage({ provider: 'glasser', source: usageSource(e), brand: s.product, records: got.items.length, newRecords: nw, runId: `${run}:${s.id}`, costUsd: got.charge, sourceId: s.id, dataset: s.dataset });
        res.sources[s.id] = { got: got.fetched, kept: got.items.length, new: nw, calls: got.calls, cost: Math.round(got.charge * 1e5) / 1e5,
          ...(got.error ? { partial: got.error, ...(got.failure_kind ? { partial_failure_kind: got.failure_kind } : {}) } : {}) };
      } catch (err) {
        if (err instanceof BudgetStop) { res.sources[s.id] = 'skipped: ' + err.message; continue; }
        if (isEndpointCooling(err)) { res.sources[s.id] = 'skipped: ' + err.message; continue; }
        // 供应商可能已经结算，随后才发生解析或原文入库错误。只补本源真正发起的回执。
        const charge = request.paid();
        if (charge > 0) await this.store.recordUsage({ provider: 'glasser', source: usageSource(e), brand: s.product, records: 0, newRecords: 0, runId: `${run}:${s.id}`, costUsd: charge, sourceId: s.id, dataset: s.dataset });
        const diagnostic = classifyError(err);
        const retryAt = (err as { next_retry?: string }).next_retry;
        res.sources[s.id] = { error: (err as Error).message.slice(0, 200), ...failureSummary(diagnostic), ...(retryAt ? { next_retry: retryAt } : {}) };
        res.failed = (res.failed ?? 0) + 1;
      } finally { for (const release of holds) release(); }
    }
    return res;
  }

  /** 预览的端点、价格和实际请求数量由统一入口再次核对。 */
  async sample(s: Source, cap: number, api: MonidApi): Promise<Mention[]> {
    const got = await this.pull(api, s, cap, 1);
    return got.items;
  }
}
