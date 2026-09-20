// 简报：日报 / 周报。结构化部分（Brief）由 SQL 算，正文由模型按 digest 提示词写；存 reports 表，首页直接读最新一份。
import { Injectable } from '@nestjs/common';
import { HOT_MIN_REACH, LANDSCAPE_SIGNALS, REFERENCE_MAX, SIGNAL_TYPES, VALUE_MIN, reachScore, tierOfBrand, valueScore, type Brief, type Highlight, type ProductTier, type Report } from '@medo-radar/shared';
import { z } from 'zod';
import { AnalyticsService, type Range } from '../analytics/analytics.service';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { chDateTime, esc } from '../common/util';
import { EFFORT_MID, LlmService } from '../llm/llm.service';
import { StrategyService } from '../strategy/strategy.service';
import { TopicsService } from '../topics/topics.service';

const DigestSchema = z.object({
  headline: z.string().catch(''),
  highlights: z.array(z.object({ text: z.string().catch(''), signal: z.string().catch(''), topic_id: z.string().optional().catch(undefined), url: z.string().optional().catch(undefined) })).catch([]),
  markdown: z.string().catch(''),
});

/**
 * 按顺序取前 n 条，其中「受限的那一类」最多 max 条。名额没用完时后面的照常补进来，
 * 所以参考类内容不是被删掉，只是不能占满版面。
 */
export function quota<T>(rows: T[], limited: (x: T) => boolean, max: number, n: number): T[] {
  const out: T[] = [];
  let used = 0;
  for (const r of rows) {
    if (out.length >= n) break;
    if (limited(r)) { if (used >= max) continue; used++; }
    out.push(r);
  }
  return out;
}

/** 只留下指向输入里真实存在的话题 / 链接的要点；引用不存在就去掉引用但保留结论。最多 5 条。 */
export function cleanHighlights(raw: z.infer<typeof DigestSchema>['highlights'], brief: Brief): Highlight[] {
  const topicIds = new Set(brief.topics.map((t) => t.topic_id));
  const urls = new Set([...brief.events.map((e) => e.url), ...brief.learnables.map((l) => l.url), ...brief.medo.map((m) => m.url)].filter(Boolean));
  return raw.map((h) => {
    const text = h.text.trim().slice(0, 120);
    const signal = (SIGNAL_TYPES as readonly string[]).includes(h.signal) ? h.signal : '其他';
    const out: Highlight = { text, signal };
    if (h.topic_id && topicIds.has(h.topic_id)) out.topic_id = h.topic_id;
    else if (h.url && urls.has(h.url)) out.url = h.url;
    return out;
  }).filter((h) => h.text).slice(0, 5);
}

export function periodOf(type: 'daily' | 'weekly', day = new Date()): { range: Range; prev: Range; label: string } {
  const d0 = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()));
  if (type === 'weekly') {
    // 滚动的近 7 天：截至昨天的 7 个完整日（不按自然周，否则周中看到的是上周、刚上线时是空的）
    const start = new Date(d0.getTime() - 7 * 86400_000);
    return { range: { start, end: d0 }, prev: { start: new Date(start.getTime() - 7 * 86400_000), end: start }, label: '近 7 天' };
  }
  const start = new Date(d0.getTime() - 86400_000);
  return { range: { start, end: d0 }, prev: { start: new Date(start.getTime() - 86400_000), end: start }, label: '今日' };
}

function toMetrics(v: unknown): Record<string, number> {
  if (typeof v === 'string') { try { return JSON.parse(v) as Record<string, number>; } catch { return {}; } }
  return (v ?? {}) as Record<string, number>;
}

@Injectable()
export class DigestService {
  constructor(private readonly db: ClickHouseService, private readonly analytics: AnalyticsService, private readonly topics: TopicsService, private readonly llm: LlmService, private readonly strategy: StrategyService) {}
  private get d() { return this.db.database; }

  /** 只算结构化部分（不调模型），首页在没有报告时也能显示。 */
  async brief(type: 'daily' | 'weekly', day = new Date()): Promise<{ brief: Brief; period: ReturnType<typeof periodOf> }> {
    const period = periodOf(type, day);
    const { range, prev } = period;
    const ov = await this.analytics.overview(range);
    const cost = await this.db.queryOne<{ c: number | string }>(`SELECT sum(cost_usd) AS c FROM ${this.d}.usage WHERE ran_at >= '${chDateTime(range.start)}' AND ran_at < '${chDateTime(range.end)}'`);
    const sources = await this.db.queryOne<{ c: number | string }>(`SELECT uniq(source_id) AS c FROM ${this.d}.usage WHERE provider != 'llm' AND ran_at >= '${chDateTime(range.start)}' AND ran_at < '${chDateTime(range.end)}'`);
    const cur = await this.topics.countsInRange(range), before = await this.topics.countsInRange(prev), people = await this.topics.peopleInRange(range);
    const all = await this.topics.list({ limit: 400, order: 'new' });
    const byId = new Map(all.map((t) => [t.topic_id, t]));
    const topicRows = [...cur.entries()].map(([id, c]) => ({ t: byId.get(id), c, delta: c - (before.get(id) ?? 0) })).filter((x) => x.t);
    // 话题先按人数排（多少人在说比多少条更能说明问题）。全新的单人单条话题要帖子本身有热度才进首页；
    // 历史上已经有 3 条以上的老话题，今天哪怕只新增一条也算数 —— 它已经被验证过不是个例
    const topicReach = await this.topicReach(range);
    const tiers = await this.strategy.tierMap();
    // 只涉及参考类产品的话题（纯 Cursor / Codex 的问题）限量：它们讨论量大但不是我们的赛道，
    // 沾了竞品或领域整体的话题不受限 —— 那才是「大家都有的问题」
    const refOnly = (products: string[]) => products.length > 0 && products.every((p) => tierOfBrand(p, tiers) === 'reference');
    const pick = (kinds: string[], n: number) => quota(topicRows.filter((x) => kinds.includes(x.t!.kind))
      .filter((x) => (people.get(x.t!.topic_id) ?? 0) >= 2 || x.c >= 2 || Number(x.t!.mention_count) >= 3 || (topicReach.get(x.t!.topic_id) ?? 0) >= HOT_MIN_REACH)
      .sort((a, b) => (people.get(b.t!.topic_id) ?? 0) - (people.get(a.t!.topic_id) ?? 0) || b.c - a.c || b.delta - a.delta),
      (x) => refOnly(x.t!.products), REFERENCE_MAX.topics, n)
      .map((x) => ({ topic_id: x.t!.topic_id, kind: x.t!.kind, title: x.t!.title_override || x.t!.title, count: x.c, people: people.get(x.t!.topic_id) ?? 0, delta: x.delta, products: x.t!.products, why: x.t!.description }));
    const topics = [...pick(['需求'], 8), ...pick(['卡点'], 8)].map((t) => ({ ...t, is_new: t.delta === t.count }));
    const mentionsIn = (extra: string, limit: number) => this.db.query<Row>(`
      SELECT m.url AS url, m.title AS title, m.published_at AS dt, m.platform AS platform, m.metrics AS metrics, v.brand AS product, v.summary_zh AS summary, v.topic AS topic, v.why_useful AS why,
             v.sentiment AS sentiment, v.impact AS impact, v.source_role AS source_role, v.module AS module, ta.topic_id AS cluster
      FROM ${this.d}.mentions AS m INNER JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      LEFT JOIN ${this.analytics.assignmentsSql()} AS ta ON ta.platform = m.platform AND ta.external_id = m.external_id
      WHERE m.published_at >= '${chDateTime(range.start)}' AND m.published_at < '${chDateTime(range.end)}' AND v.relevant = 1 AND ${extra} ORDER BY v.impact DESC, m.published_at DESC LIMIT ${limit}`);
    // 价值分排序 + 热点门槛：官方与媒体来源直接过；个人帖要么多人在说，要么帖子本身有热度（粉丝量与互动综合）；推广帖一律不进
    const ranked = (rows: Row[]) => rows.map((r) => {
      const role = String(r.source_role ?? ''), reach = reachScore(String(r.platform), toMetrics(r.metrics)), ppl = people.get(String(r.cluster)) ?? 1;
      const tier: ProductTier = tierOfBrand(String(r.product ?? ''), tiers);
      return { r, role, reach, ppl, tier, value: valueScore({ useful: true, impact: Number(r.impact) || 2, reach, people: ppl, source_role: role, module: String(r.module ?? ''), tier }) };
    // 角色为空的是重新打标之前的旧标签：没有归因信息就不设门槛，保持旧行为，等重洗完自然生效
    }).filter((x) => x.role === '' || (x.role !== 'promo' && x.value >= VALUE_MIN && (x.role === 'official' || x.role === 'media' || x.ppl >= 2 || x.reach >= HOT_MIN_REACH)))
      .sort((a, b) => b.value - a.value);
    const evRows = ranked(await mentionsIn(`v.useful = 1 AND v.signal_type IN ('产品动作', '领域事件')`, 80));
    const seenEv = new Set<string>();
    // 同一件事去重：优先按归并后的话题 id（两条「Manus 融资」措辞不同但归到同一话题），没归并的退回话题短句
    // 每个产品最多 2 条：归并偶尔把同一件事的不同说法拆成几个话题（如 Bolt Forge 发布），限额能把版面让给别家
    const perProduct = new Map<string, number>();
    const events = quota(evRows.filter(({ r }) => {
      const k = String(r.cluster || r.topic || r.summary), p = String(r.product);
      if (seenEv.has(k) || (perProduct.get(p) ?? 0) >= 2) return false;
      seenEv.add(k); perProduct.set(p, (perProduct.get(p) ?? 0) + 1); return true;
    }), (x) => x.tier === 'reference', REFERENCE_MAX.events, 12)
      .map(({ r, role, value }) => ({ title: String(r.topic || r.summary), product: String(r.product), dt: String(r.dt).slice(0, 10), url: String(r.url), summary: String(r.summary), source_role: role, value }));
    const seenLearn = new Set<string>();
    const learnables = quota(ranked(await mentionsIn(`v.useful = 1 AND v.signal_type = '可学做法'`, 60))
      .filter(({ r }) => { const k = String(r.cluster || r.topic || r.summary); if (seenLearn.has(k)) return false; seenLearn.add(k); return true; }),
      (x) => x.tier === 'reference', REFERENCE_MAX.learnables, 6)
      .map(({ r, role, value }) => ({ title: String(r.topic || r.summary), why: String(r.why), url: String(r.url), source_role: role, value }));
    const own = (await this.strategy.ownProduct())?.name ?? 'medo';
    const medo = (await mentionsIn(`v.brand = '${esc(own)}'`, 5)).map((r) => ({ summary: String(r.summary), url: String(r.url), sentiment: String(r.sentiment) }));
    const land = await this.analytics.landscape(range, LANDSCAPE_SIGNALS);
    const brief: Brief = { headline: '', highlights: [], counts: { total: ov.total, relevant: ov.relevant, useful: ov.useful, cost_usd: Math.round(Number(cost.c ?? 0) * 100) / 100, sources: Number(sources.c ?? 0), signals: land.signals },
      landscape: land.rows, modules: land.modules, topics, events, learnables, medo };
    return { brief, period };
  }

  /** 每个话题本期内最热一条的热度分：单人单条的话题靠它决定能不能进首页。 */
  private async topicReach(range: { start: Date; end: Date }): Promise<Map<string, number>> {
    const rows = await this.db.query<Row>(`SELECT ta.topic_id AS topic_id, m.platform AS platform, m.metrics AS metrics
      FROM ${this.d}.mentions AS m INNER JOIN ${this.analytics.assignmentsSql()} AS ta ON ta.platform = m.platform AND ta.external_id = m.external_id
      WHERE ta.topic_id != '' AND m.published_at >= '${chDateTime(range.start)}' AND m.published_at < '${chDateTime(range.end)}'`);
    const out = new Map<string, number>();
    for (const r of rows) { const id = String(r.topic_id); out.set(id, Math.max(out.get(id) ?? 0, reachScore(String(r.platform), toMetrics(r.metrics)))); }
    return out;
  }

  /** 生成并保存一份简报（调模型写正文）。 */
  async build(type: 'daily' | 'weekly', day = new Date()): Promise<{ brief: Brief; markdown: string; period_start: string; period_end: string }> {
    const { brief, period } = await this.brief(type, day);
    const template = (await this.strategy.prompt('digest')).replace('{{PERIOD_LABEL}}', period.label);
    // 给模型的输入不含花费与全景表（前者与读者无关，后者太长且模型用不上）
    const { landscape: _l, ...forModel } = brief;
    const input = { period: { start: period.range.start.toISOString().slice(0, 10), end: new Date(period.range.end.getTime() - 1).toISOString().slice(0, 10) }, ...forModel, counts: { ...brief.counts, cost_usd: undefined } };
    let headline = '', markdown = '', highlights: Highlight[] = [];
    if (brief.counts.relevant === 0) { markdown = '这段时间没有抓到相关内容。'; }
    else {
      // 开着 thinking 时思考会吃掉输出额度，JSON 可能在写正文前被截断（宽松解析只救回标题和要点）：正文为空就关掉 thinking 再来一次
      let r = await this.llm.object(DigestSchema, template, JSON.stringify(input), { maxOutputTokens: 48000, task: 'digest', thinking: EFFORT_MID });
      if (!r.value.markdown.trim()) r = await this.llm.object(DigestSchema, template, JSON.stringify(input), { maxOutputTokens: 32000, temperature: 0.3, task: 'digest', thinking: 'off' });
      // 仍然没有正文就让任务失败，不拿半截结果覆盖上一份完整报告
      if (!r.value.markdown.trim()) throw new Error('简报正文为空（模型输出可能被截断），保留上一份报告');
      headline = r.value.headline.slice(0, 120); markdown = r.value.markdown.slice(0, 8000); highlights = cleanHighlights(r.value.highlights, brief);
    }
    brief.headline = headline; brief.highlights = highlights;
    const period_start = period.range.start.toISOString().slice(0, 10), period_end = new Date(period.range.end.getTime() - 1).toISOString().slice(0, 10);
    await this.db.insert('reports', [{ report_type: type, period_start, period_end, summary_md: markdown, stats: JSON.stringify(brief), built_at: new Date() }]);
    return { brief, markdown, period_start, period_end };
  }

  async list(type = '', limit = 30): Promise<Report[]> {
    const where = type === 'daily' || type === 'weekly' ? `WHERE report_type = '${type}'` : '';
    const rows = await this.db.query<Row>(`SELECT report_type, period_start, period_end, summary_md, stats, built_last AS built_at FROM (
        SELECT report_type, period_start, argMax(period_end, built_at) AS period_end, argMax(summary_md, built_at) AS summary_md, argMax(stats, built_at) AS stats, max(built_at) AS built_last
        FROM ${this.d}.reports ${where} GROUP BY report_type, period_start) ORDER BY period_start DESC LIMIT ${Math.trunc(limit)}`);
    return rows as unknown as Report[];
  }
  async latest(type: 'daily' | 'weekly'): Promise<Report | undefined> { return (await this.list(type, 1))[0]; }
}
