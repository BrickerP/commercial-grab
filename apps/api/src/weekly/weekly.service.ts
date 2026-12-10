// 周报：每周三写上一周三到本周二的周报。结构化数据由 SQL 算（沿用简报的选材规则），正文由模型写成 HTML，
// 清理后存 weekly_reports 表；同一份周报重新生成或人改稿都是新版本，页面读最新版。
import { Injectable, Logger } from '@nestjs/common';
import { OPP_SCENARIO_LABEL, UGC_PLATFORM_LABEL, isBloggerSource, type OppScenario, type UgcPlatform, type WeeklyDoc, type WeeklyKind, type WeeklyMeta } from '@medo-radar/shared';
import { z } from 'zod';
import { AnalyticsService } from '../analytics/analytics.service';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { esc } from '../common/util';
import { DigestService, type periodOf } from '../digest/digest.service';
import { EFFORT_MID, LlmService } from '../llm/llm.service';
import { UgcStore } from '../marketing/ugc.store';
import { OppStore } from '../opportunities/opp.store';
import { StrategyService } from '../strategy/strategy.service';
import { sanitizeWeeklyHtml } from './sanitize';

const DAY = 86400_000;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const WeeklySchema = z.object({ title: z.string().catch(''), headline: z.string().catch(''), body_html: z.string().catch('') });

/** 周报统计范围：[上周三 00:00Z, 本周三 00:00Z)，和日报一样按 UTC 日界；day 是周三时就是它前面那一整周。 */
export function weekRange(day = new Date()): { start: Date; end: Date } {
  const d0 = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()));
  const back = (d0.getUTCDay() - 3 + 7) % 7;
  const end = new Date(d0.getTime() - back * DAY);
  return { start: new Date(end.getTime() - 7 * DAY), end };
}
export function weekRangeOf(weekStart: string): { start: Date; end: Date } {
  const start = new Date(`${weekStart}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart) || Number.isNaN(start.getTime()) || start.getUTCDay() !== 3) throw new Error(`week_start 要是周三的日期（YYYY-MM-DD），收到 ${weekStart}`);
  return { start, end: new Date(start.getTime() + 7 * DAY) };
}
export const weekDocId = (start: Date) => `w-${ymd(start)}`;
/** 周报「本周营销爆款」一栏给模型的条数：爆款前 10、机会帖代表 3 条。 */
export const WEEKLY_HITS = 10, WEEKLY_OPPS = 3;
const mdLabel = (iso: string) => `${Number(iso.slice(5, 7))} 月 ${Number(iso.slice(8, 10))} 日`;

type Period = ReturnType<typeof periodOf>;
export type WeeklyData = Record<string, unknown> & { mode: 'weekly' | 'summary' };

/** 把数据里所有链接和原话收集起来：入库前拿它检查模型有没有编链接、编引用。 */
export function evidenceOf(data: unknown): { urls: Set<string>; quotes: string[] } {
  const urls = new Set<string>(), quotes: string[] = [];
  const walk = (v: unknown, key = ''): void => {
    if (typeof v === 'string') {
      if (key === 'url' && /^https?:\/\//i.test(v)) urls.add(v);
      else if (['quote', 'quote_zh', 'text', 'summary', 'summary_zh', 'why'].includes(key) && v) quotes.push(v);
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(data);
  return { urls, quotes };
}

@Injectable()
export class WeeklyService {
  private readonly log = new Logger('weekly');
  constructor(private readonly db: ClickHouseService, private readonly digest: DigestService, private readonly analytics: AnalyticsService, private readonly llm: LlmService, private readonly strategy: StrategyService,
    private readonly ugc: UgcStore, private readonly opp: OppStore) {}
  private get d() { return this.db.database; }

  // ---------- 读 ----------
  private rowToMeta(r: Row): WeeklyMeta {
    return { doc_id: String(r.doc_id), kind: String(r.kind) as WeeklyKind, period_start: String(r.period_start).slice(0, 10), period_end: String(r.period_end).slice(0, 10), title: String(r.title), headline: String(r.headline),
      version: Number(r.version), built_at: String(r.built_at), built_by: String(r.built_by), note: String(r.note) };
  }
  /** 每个 doc_id 的最新版（不含正文），按统计截止日倒序。 */
  async list(limit = 100): Promise<WeeklyMeta[]> {
    const rows = await this.db.query<Row>(`SELECT doc_id, kind, period_start, period_end, title, headline, version, built_at, built_by, note
      FROM ${this.d}.weekly_reports ORDER BY version DESC LIMIT 1 BY doc_id`);
    rows.sort((x, y) => String(y.period_end).localeCompare(String(x.period_end)) || String(y.doc_id).localeCompare(String(x.doc_id)));
    rows.length = Math.min(rows.length, Math.trunc(limit));
    return rows.map((r) => this.rowToMeta(r));
  }
  async get(docId: string, version?: number): Promise<(WeeklyDoc & { data: string }) | undefined> {
    const v = version ? `AND version = ${Math.trunc(version)}` : '';
    const rows = await this.db.query<Row>(`SELECT doc_id, kind, period_start, period_end, title, headline, version, built_at, built_by, note, body_html, data
      FROM ${this.d}.weekly_reports WHERE doc_id = '${esc(docId)}' ${v} ORDER BY version DESC LIMIT 1`);
    return rows[0] ? { ...this.rowToMeta(rows[0]), body_html: String(rows[0].body_html), data: String(rows[0].data) } : undefined;
  }
  async versions(docId: string): Promise<WeeklyMeta[]> {
    const rows = await this.db.query<Row>(`SELECT doc_id, kind, period_start, period_end, title, headline, version, built_at, built_by, note FROM ${this.d}.weekly_reports WHERE doc_id = '${esc(docId)}' ORDER BY version DESC`);
    return rows.map((r) => this.rowToMeta(r));
  }

  // ---------- 数据 ----------
  /** 一周的结构化数据。bloggers 与 competitor 分开：博主的帖子不进「竞品动作」。 */
  async weekData(range: { start: Date; end: Date }): Promise<WeeklyData> {
    const prev = { start: new Date(range.start.getTime() - 7 * DAY), end: range.start };
    const endLabel = ymd(new Date(range.end.getTime() - 1));
    const period: Period = { range, prev, label: '上周' };
    const { brief } = await this.digest.briefFor(period, { events: 30 });
    const prevOv = await this.analytics.overview(prev);

    // 博主：每位最多 6 条，先看有用的、影响大的
    const bloggers: Record<string, unknown>[] = [];
    const bloggerUrls = new Set<string>();
    for (const s of (await this.strategy.sources('product_intel', false)).filter(isBloggerSource)) {
      const rows = await this.analytics.mentionsQuery(range, { source_id: s.id, order: 'impact', limit: 12, relevant_only: true });
      const all = rows.map((r) => ({ r, useful: Number(r.useful) === 1 }));
      const posts = [...all.filter((x) => x.useful), ...all.filter((x) => !x.useful)].slice(0, 6).map(({ r, useful }) => {
        bloggerUrls.add(String(r.url));
        const m = (typeof r.metrics === 'string' ? JSON.parse(String(r.metrics)) : r.metrics ?? {}) as Record<string, number>;
        return { url: String(r.url), dt: String(r.published_at).slice(0, 10), text: String(r.text ?? '').slice(0, 500), summary_zh: String(r.summary_zh ?? ''), quote: String(r.quote ?? ''), quote_zh: String(r.quote_zh ?? ''),
          signal: String(r.signal_type ?? ''), product: String(r.brand ?? ''), useful, likes: Number(m.likes ?? 0), views: Number(m.views ?? 0), source_role: String(r.source_role ?? '') };
      });
      if (posts.length) bloggers.push({ handle: s.params.handle, name: s.params.display || s.params.handle, group: s.params.group ?? '', posts });
    }

    // 用户卡点与需求求助：每个话题带几条原话
    const quotesOf = async (topicId: string) => {
      const rows = await this.analytics.mentionsQuery(range, { topic_id: topicId, order: 'impact', limit: 12, relevant_only: true });
      const seen = new Set<string>();
      return rows.filter((r) => String(r.quote ?? '').trim() && String(r.source_role ?? '') !== 'official' && !seen.has(String(r.author)) && seen.add(String(r.author)))
        .slice(0, 3).map((r) => ({ quote: String(r.quote), quote_zh: String(r.quote_zh ?? ''), url: String(r.url), author: String(r.author ?? '').slice(0, 40), platform: String(r.platform), product: String(r.brand ?? '') }));
    };
    const topicsOf = async (kind: string, n: number) => {
      const out = [];
      for (const t of brief.topics.filter((x) => x.kind === kind).sort((a, b) => (b.people ?? 0) - (a.people ?? 0) || b.count - a.count).slice(0, n)) {
        out.push({ title: t.title, people: t.people ?? 0, count: t.count, products: t.products, track: t.track, why: t.why, new_this_week: Boolean(t.is_new), quotes: await quotesOf(t.topic_id) });
      }
      return out;
    };

    const events = brief.events.filter((e) => !bloggerUrls.has(e.url)).map((e) => ({ title: e.title, product: e.product, track: e.track, dt: e.dt, url: e.url, summary: e.summary, source_role: e.source_role, signal: e.signal }));
    return {
      mode: 'weekly',
      period: { start: ymd(range.start), end: endLabel, label: `${mdLabel(ymd(range.start))} ～ ${mdLabel(endLabel)}` },
      counts: { relevant: brief.counts.relevant, useful: brief.counts.useful, prev_relevant: prevOv.relevant, prev_useful: prevOv.useful, sources: brief.counts.sources },
      competitor: {
        events, newcomers: brief.newcomers ?? [], wizstar: brief.wizstar, learnables: brief.learnables.map((l) => ({ title: l.title, why: l.why, url: l.url, track: l.track, source_role: l.source_role })),
        landscape: (brief.landscape ?? []).slice(0, 14),
      },
      bloggers,
      complaints: await topicsOf('用户卡点', 8),
      requests: await topicsOf('需求求助', 5),
      ...(await this.marketingOf(range)),
    };
  }

  /**
   * 「本周营销爆款」的素材：这一周进了爆款的内容（按首次打标时间）与这一周首次判定合格的机会帖（按首次判定时间），每条只算进一期，口径见两个 store 方法。
   * 两边都没有就不给 marketing，模型整栏省掉；只有一边有就只给那一边。爆款作者只有已跟踪的对标账号带名字，其余不带（不点名普通用户）。
   */
  async marketingOf(range: { start: Date; end: Date }): Promise<{ marketing?: Record<string, unknown> }> {
    const hits = await this.ugc.hitsIn(range, WEEKLY_HITS);
    const opps = await this.opp.qualifiedIn(range, WEEKLY_OPPS);
    if (!hits.total && !opps.qualified) return {};
    const out: Record<string, unknown> = {};
    if (hits.total) out.hits = {
      total: hits.total,
      top: hits.top.map((h) => ({
        platform: h.platform, platform_label: UGC_PLATFORM_LABEL[h.platform as UgcPlatform] ?? h.platform,
        // 周报对外可读：只有已跟踪的对标账号写名字，其余作者不给名字，模型只能写成「一位 X 用户」（采集数据里没有平台认证字段，认证账号也按普通作者处理）
        ...(h.tracked ? { author: h.author, author_name: h.author_name, author_role: '对标账号' } : { author_role: '普通作者' }),
        dt: h.published_at.slice(0, 10), url: h.url,
        hook_zh: h.hook_zh, summary_zh: h.summary_zh, format: h.format, theme: h.theme, replicable: h.replicable, replicate_how: h.replicate_how, risk: h.risk, score: h.score, engagement: h.engagement,
        metrics: h.metrics,
      })),
    };
    if (opps.qualified) out.opportunities = {
      qualified: opps.qualified,
      by_scenario: Object.entries(opps.by_scenario).map(([scenario, n]) => ({ scenario, scenario_label: OPP_SCENARIO_LABEL[scenario as OppScenario] ?? scenario, n })).sort((a, b) => b.n - a.n),
      top: opps.top.map((r) => ({
        scenario: String(r.scenario), scenario_label: OPP_SCENARIO_LABEL[String(r.scenario) as OppScenario] ?? String(r.scenario), community: `r/${String(r.community)}`, url: String(r.url), title: String(r.title),
        summary_zh: String(r.summary_zh), asks_for_tool: Number(r.asks_for_tool) === 1, reply_policy: String(r.reply_policy), comments: Number(r.comments) || 0, dt: String(r.published_at).slice(0, 10),
      })),
    };
    return { marketing: out };
  }

  // ---------- 生成 ----------
  private async write(data: WeeklyData): Promise<{ title: string; headline: string; body_html: string; notes: string[] }> {
    const system = await this.strategy.prompt('weekly');
    const user = JSON.stringify(data);
    let r = await this.llm.object(WeeklySchema, system, user, { maxOutputTokens: 48000, task: 'weekly', thinking: EFFORT_MID });
    // 开着思考时思考可能吃光输出额度：正文为空就关掉思考再来一次（和日报一样）
    if (!r.value.body_html.trim()) r = await this.llm.object(WeeklySchema, system, user, { maxOutputTokens: 32000, temperature: 0.3, task: 'weekly', thinking: 'off' });
    if (!r.value.body_html.trim()) throw new Error('周报正文为空（模型输出可能被截断），不保存');
    const { urls, quotes } = evidenceOf(data);
    const clean = sanitizeWeeklyHtml(r.value.body_html, { allowedUrls: urls, quoteCorpus: quotes });
    if (clean.html.length < 200) throw new Error('周报正文清理后过短，不保存');
    const notes: string[] = [];
    if (clean.removed_links.length) notes.push(`去掉 ${clean.removed_links.length} 个输入里没有的链接`);
    if (clean.removed_quotes) notes.push(`删掉 ${clean.removed_quotes} 段找不到出处的引用`);
    return { title: r.value.title.trim().slice(0, 200), headline: r.value.headline.trim().slice(0, 200), body_html: clean.html, notes };
  }

  private async save(docId: string, kind: WeeklyKind, range: { start: Date; end: Date }, doc: { title: string; headline: string; body_html: string }, data: unknown, note: string, by: string): Promise<WeeklyMeta> {
    const cur = await this.versions(docId);
    const version = (cur[0]?.version ?? 0) + 1;
    const endDay = new Date(range.end.getTime() - 1);
    await this.db.insert('weekly_reports', [{ doc_id: docId, version, kind, period_start: ymd(range.start), period_end: ymd(endDay), title: doc.title, headline: doc.headline, body_html: doc.body_html, data: JSON.stringify(data), note, built_by: by, built_at: new Date() }]);
    return (await this.versions(docId))[0];
  }

  /** 生成一周的周报。weekStart 不给就是刚过去的那一周；已经有了且没传 force 就跳过。 */
  async build(o: { weekStart?: string; force?: boolean; by?: string; day?: Date } = {}): Promise<Record<string, unknown>> {
    const range = o.weekStart ? weekRangeOf(o.weekStart) : weekRange(o.day);
    const docId = weekDocId(range.start);
    if (!o.force && (await this.versions(docId)).length) return { skipped: 'exists', doc_id: docId };
    const data = await this.weekData(range);
    if (Number((data.counts as { relevant: number }).relevant) === 0) return { skipped: 'no data', doc_id: docId };
    const w = await this.write(data);
    const title = w.title || `MeDo 雷达周报 · ${(data.period as { label: string }).label}`;
    const meta = await this.save(docId, 'weekly', range, { ...w, title }, data, w.notes.join('；') || (o.force ? '重新生成' : ''), o.by ?? 'system');
    this.log.log(`周报 ${docId} v${meta.version} 已生成`);
    return { doc_id: docId, version: meta.version, headline: meta.headline, notes: w.notes };
  }

  /** 汇总：把已有的各周周报（读它们存下的数据）和整个期间的全景合成一篇。 */
  async buildSummary(o: { by?: string; force?: boolean } = {}): Promise<Record<string, unknown>> {
    const weeks = (await this.list(200)).filter((m) => m.kind === 'weekly').sort((a, b) => a.period_start.localeCompare(b.period_start));
    if (weeks.length < 2) return { skipped: 'not enough weeks', weeks: weeks.length };
    const start = new Date(`${weeks[0].period_start}T00:00:00Z`), end = new Date(new Date(`${weeks[weeks.length - 1].period_end}T00:00:00Z`).getTime() + DAY);
    const docId = `s-${weeks[weeks.length - 1].period_end}`;
    if (!o.force && (await this.versions(docId)).length) return { skipped: 'exists', doc_id: docId };
    const perWeek = [];
    for (const m of weeks) {
      const doc = await this.get(m.doc_id);
      const d = doc ? (JSON.parse(doc.data || '{}') as { counts?: unknown; competitor?: { events?: { title: string; product: string; url: string; track?: string }[] }; complaints?: { title: string; people: number }[] }) : {};
      perWeek.push({ period: `${m.period_start} ～ ${m.period_end}`, headline: m.headline, counts: d.counts, top_events: (d.competitor?.events ?? []).slice(0, 6), top_complaints: (d.complaints ?? []).slice(0, 3) });
    }
    const { brief } = await this.digest.briefFor({ range: { start, end }, prev: { start: new Date(start.getTime() - (end.getTime() - start.getTime())), end: start }, label: '整个期间' }, { events: 30 });
    const data: WeeklyData = {
      mode: 'summary', period: { start: ymd(start), end: weeks[weeks.length - 1].period_end, label: `${mdLabel(ymd(start))} ～ ${mdLabel(weeks[weeks.length - 1].period_end)}` }, weeks: perWeek,
      overall: { counts: brief.counts, events: brief.events, newcomers: brief.newcomers ?? [], landscape: brief.landscape ?? [], modules: brief.modules ?? {}, topics: brief.topics.slice(0, 12) },
    };
    const w = await this.write(data);
    const title = w.title || `MeDo 雷达汇总 · ${(data.period as { label: string }).label}`;
    const meta = await this.save(docId, 'summary', { start, end }, { ...w, title }, data, w.notes.join('；') || '上线以来汇总', o.by ?? 'system');
    return { doc_id: docId, version: meta.version, headline: meta.headline, notes: w.notes };
  }

  /** 补历史：从 from（周三）起到刚过去的那一周，没有的逐周补；最后补一份汇总。一周出错不影响其他周。 */
  async backfill(o: { from: string; by?: string; force?: boolean }): Promise<Record<string, unknown>> {
    const last = weekRange().start;
    const out: Record<string, unknown> = {};
    for (let s = weekRangeOf(o.from).start; s.getTime() <= last.getTime(); s = new Date(s.getTime() + 7 * DAY)) {
      try { out[ymd(s)] = await this.build({ weekStart: ymd(s), force: o.force, by: o.by }); } catch (e) { out[ymd(s)] = { error: (e as Error).message.slice(0, 300) }; }
    }
    try { out.summary = await this.buildSummary({ by: o.by, force: o.force }); } catch (e) { out.summary = { error: (e as Error).message.slice(0, 300) }; }
    return out;
  }

  // ---------- 改稿 ----------
  /** 管理员改稿：正文走同一套清理（链接只要是 http(s) 就行，改稿人可以加新链接），存成新版本。 */
  async saveEdit(docId: string, input: { body_html: string; title?: string; headline?: string; note: string }, by: string): Promise<WeeklyMeta> {
    const cur = await this.get(docId);
    if (!cur) throw new Error('没有这份周报');
    const clean = sanitizeWeeklyHtml(input.body_html);
    if (clean.html.length < 20) throw new Error('正文清理后是空的');
    return this.save(docId, cur.kind, { start: new Date(`${cur.period_start}T00:00:00Z`), end: new Date(new Date(`${cur.period_end}T00:00:00Z`).getTime() + DAY) },
      { title: input.title ?? cur.title, headline: input.headline ?? cur.headline, body_html: clean.html }, JSON.parse(cur.data || '{}'), input.note || '改稿', by);
  }
}
