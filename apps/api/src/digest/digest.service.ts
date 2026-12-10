// 简报：日报 / 周报。结构化部分（Brief）由 SQL 算，正文由模型按 digest 提示词写；存 reports 表，首页直接读最新一份。
import { Injectable } from '@nestjs/common';
import { FEEDBACK_HIGHLIGHT_MAX, FEEDBACK_HIGHLIGHT_MIN_PEOPLE, FEEDBACK_SIGNALS, HIGHLIGHTS_MIN, HOT_MIN_REACH, LANDSCAPE_SIGNALS, SIGNAL_TYPES, TRACKS, TRACK_SLOTS, VALUE_MIN, reachScore, sourceTier, trackOf, valueScore, type Brief, type Highlight, type Report, type Track } from '@medo-radar/shared';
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
 * 从已经排好序的 rows 里取 n 条，并在赛道之间摊开：有内容的赛道先各保底 min 条，剩下的名额按原顺序补，单条赛道不超过 max。
 * 结果保持原来的排序。讨论量最大的赛道因此占不满版面，量小的新赛道也不会被挤没。
 */
export function spread<T>(rows: T[], trackOfRow: (x: T) => Track, slots: { min: number; max: number }, n: number): T[] {
  const picked = new Set<number>();
  const used = new Map<Track, number>();
  const take = (i: number, tr: Track) => { picked.add(i); used.set(tr, (used.get(tr) ?? 0) + 1); };
  for (const tr of TRACKS) {
    for (let i = 0; i < rows.length && (used.get(tr) ?? 0) < slots.min && picked.size < n; i++) if (!picked.has(i) && trackOfRow(rows[i]) === tr) take(i, tr);
  }
  for (let i = 0; i < rows.length && picked.size < n; i++) {
    if (picked.has(i)) continue;
    const tr = trackOfRow(rows[i]);
    if ((used.get(tr) ?? 0) < slots.max) take(i, tr);
  }
  return rows.filter((_, i) => picked.has(i));
}

/**
 * 只留下指向输入里真实存在的话题 / 链接的要点；引用不存在就去掉引用但保留结论。最多 5 条。
 * feedbackMinPeople > 0 时再过一道首页的选材规则：用户反馈（需求求助 / 用户卡点 / 用户正反馈）最多 1 条，且必须指向一个有这么多人在说的话题；
 * 外部提及 Wizstar 不受限。被挡掉后不足 HIGHLIGHTS_MIN 条的，用排在最前面的动态补上。
 */
export function cleanHighlights(raw: z.infer<typeof DigestSchema>['highlights'], brief: Brief, feedbackMinPeople = 0): Highlight[] {
  const people = new Map(brief.topics.map((t) => [t.topic_id, t.people ?? 0]));
  const ours = new Set(brief.wizstar.map((m) => m.url).filter(Boolean));
  const urls = new Set([...brief.events.map((e) => e.url), ...brief.learnables.map((l) => l.url), ...ours, ...(brief.newcomers ?? []).map((x) => x.url)].filter(Boolean));
  let out = raw.map((h) => {
    const text = h.text.trim().slice(0, 120);
    const signal = (SIGNAL_TYPES as readonly string[]).includes(h.signal) ? h.signal : '其他';
    const one: Highlight = { text, signal };
    if (h.topic_id && people.has(h.topic_id)) one.topic_id = h.topic_id;
    else if (h.url && urls.has(h.url)) one.url = h.url;
    return one;
  }).filter((h) => h.text).slice(0, 5);
  if (feedbackMinPeople <= 0) return out;
  let feedback = 0;
  out = out.filter((h) => {
    if (h.url && ours.has(h.url)) return true;                                       // 外部提及 Wizstar：不算在用户反馈的名额里
    if (!h.topic_id && !FEEDBACK_SIGNALS.includes(h.signal)) return true;            // 动态、做法、新产品
    if (!h.topic_id || (people.get(h.topic_id) ?? 0) < feedbackMinPeople || feedback >= FEEDBACK_HIGHLIGHT_MAX) return false;
    feedback++;
    return true;
  });
  const used = new Set(out.map((h) => h.url).filter(Boolean));
  for (const e of brief.events) {
    if (out.length >= HIGHLIGHTS_MIN) break;
    if (!e.url || used.has(e.url)) continue;
    out.push({ text: e.title.slice(0, 120), signal: e.signal && (SIGNAL_TYPES as readonly string[]).includes(e.signal) ? e.signal : '产品动作', url: e.url });
    used.add(e.url);
  }
  return out;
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

/** 模型有时把公司名填进产品字段：它们不是「新冒出来的产品」。 */
const NOT_A_PRODUCT = new Set(['openai', 'anthropic', 'google', 'meta', 'microsoft', 'amazon', 'aws', 'apple', 'xai', 'nvidia', 'github', 'vercel', 'deepseek', 'mistral', 'alibaba', 'tencent', 'baidu', 'bytedance']);

@Injectable()
export class DigestService {
  constructor(private readonly db: ClickHouseService, private readonly analytics: AnalyticsService, private readonly topics: TopicsService, private readonly llm: LlmService, private readonly strategy: StrategyService) {}
  private get d() { return this.db.database; }

  /** 只算结构化部分（不调模型），首页在没有报告时也能显示。 */
  async brief(type: 'daily' | 'weekly', day = new Date()): Promise<{ brief: Brief; period: ReturnType<typeof periodOf> }> {
    return this.briefFor(periodOf(type, day));
  }

  /** 按给定的统计范围算结构化部分：日报 / 近 7 天简报走 periodOf，周报（上周三到本周二）自己给范围。events：动态最多放几条。 */
  async briefFor(period: ReturnType<typeof periodOf>, opts: { events?: number } = {}): Promise<{ brief: Brief; period: ReturnType<typeof periodOf> }> {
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
    const tracks = await this.strategy.trackMap();
    const own = (await this.strategy.ownProduct())?.name ?? 'wizstar';
    // 话题的赛道：本期归到它名下的内容里，出现最多的那条赛道
    const topicTrack = await this.topicTracks(range, tracks);
    const trackOfTopic = (id: string, products: string[]): Track => topicTrack.get(id) ?? trackOf(products[0] ?? '', undefined, tracks);
    const pick = (kinds: string[], n: number) => spread(topicRows.filter((x) => kinds.includes(x.t!.kind))
      .filter((x) => (people.get(x.t!.topic_id) ?? 0) >= 2 || x.c >= 2 || Number(x.t!.mention_count) >= 3 || (topicReach.get(x.t!.topic_id) ?? 0) >= HOT_MIN_REACH)
      .sort((a, b) => (people.get(b.t!.topic_id) ?? 0) - (people.get(a.t!.topic_id) ?? 0) || b.c - a.c || b.delta - a.delta),
      (x) => trackOfTopic(x.t!.topic_id, x.t!.products), TRACK_SLOTS.topics, n)
      .map((x) => ({ topic_id: x.t!.topic_id, kind: x.t!.kind, title: x.t!.title_override || x.t!.title, count: x.c, people: people.get(x.t!.topic_id) ?? 0, delta: x.delta, products: x.t!.products, why: x.t!.description, track: trackOfTopic(x.t!.topic_id, x.t!.products) }));
    const topics = [...pick(['需求求助'], 10), ...pick(['用户卡点'], 10)].map((t) => ({ ...t, is_new: t.delta === t.count }));
    const mentionsIn = (extra: string, limit: number) => this.db.query<Row>(`
      SELECT m.url AS url, m.title AS title, m.published_at AS dt, m.platform AS platform, m.metrics AS metrics, m.source_id AS source_id, v.brand AS product, v.products AS products, v.track AS track, v.signal_type AS signal,
             v.summary_zh AS summary, v.topic AS topic, v.why_useful AS why, v.sentiment AS sentiment, v.impact AS impact, v.source_role AS source_role, v.module AS module, ta.topic_id AS cluster
      FROM ${this.d}.mentions AS m INNER JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      LEFT JOIN ${this.analytics.assignmentsSql()} AS ta ON ta.platform = m.platform AND ta.external_id = m.external_id
      WHERE m.published_at >= '${chDateTime(range.start)}' AND m.published_at < '${chDateTime(range.end)}' AND v.relevant = 1 AND ${extra} ORDER BY v.impact DESC, m.published_at DESC LIMIT ${limit}`);
    // 价值分排序 + 热点门槛：官方与媒体来源直接过；个人帖要么多人在说，要么帖子本身有热度（粉丝量与互动综合）；推广帖一律不进
    // 排序先分两档：官方与报道在前，用户转述在后（同样的价值分，一条是事实、一条是某个人的说法）；档内按价值分，同分官方优先
    const ranked = (rows: Row[]) => rows.map((r) => {
      const role = String(r.source_role ?? ''), reach = reachScore(String(r.platform), toMetrics(r.metrics)), ppl = people.get(String(r.cluster)) ?? 1;
      const track = trackOf(String(r.product ?? ''), String(r.track ?? ''), tracks);
      return { r, role, reach, ppl, track, value: valueScore({ useful: true, impact: Number(r.impact) || 2, reach, people: ppl, source_role: role, module: String(r.module ?? ''), wizstar: String(r.product) === own }) };
    // 角色为空的是重新打标之前的旧标签：没有归因信息就不设门槛，保持旧行为，等重洗完自然生效
    }).filter((x) => x.role === '' || (x.role !== 'promo' && x.value >= VALUE_MIN && (sourceTier(x.role) > 0 || x.ppl >= 2 || x.reach >= HOT_MIN_REACH)))
      .sort((a, b) => sourceTier(b.role) - sourceTier(a.role) || b.value - a.value || Number(b.role === 'official') - Number(a.role === 'official'));
    const evAll = ranked(await mentionsIn(`v.useful = 1 AND v.signal_type IN ('产品动作', '新品发布', '平台政策')`, 200));
    const seenEv = new Set<string>();
    // 同一件事去重：优先按归并后的话题 id（两条「Manus 融资」措辞不同但归到同一话题），没归并的退回话题短句
    // 每个产品最多 2 条：归并偶尔把同一件事的不同说法拆成几个话题（如 Bolt Forge 发布），限额能把版面让给别家
    const perProduct = new Map<string, number>();
    const events = spread(evAll.filter(({ r }) => {
      const k = String(r.cluster || r.topic || r.summary), p = String(r.product);
      if (seenEv.has(k) || (p !== 'other' && p !== 'industry' && (perProduct.get(p) ?? 0) >= 2)) return false;
      seenEv.add(k); perProduct.set(p, (perProduct.get(p) ?? 0) + 1); return true;
    }), (x) => x.track, opts.events ? { min: 4, max: Math.ceil(opts.events / 3) } : TRACK_SLOTS.events, opts.events ?? 18)
      .map(({ r, role, value, track }) => ({ title: String(r.topic || r.summary), product: String(r.product), dt: String(r.dt).slice(0, 10), url: String(r.url), summary: String(r.summary), source_role: role, value, track, signal: String(r.signal ?? '') }));
    const seenLearn = new Set<string>();
    const learnables = spread(ranked(await mentionsIn(`v.useful = 1 AND v.signal_type = '用户正反馈'`, 80))
      .filter(({ r }) => { const k = String(r.cluster || r.topic || r.summary); if (seenLearn.has(k)) return false; seenLearn.add(k); return true; }),
      (x) => x.track, TRACK_SLOTS.learnables, 8)
      .map(({ r, role, value, track }) => ({ title: String(r.topic || r.summary), why: String(r.why), url: String(r.url), source_role: role, value, track }));
    // 新冒出来的产品：主角不在名单里的「新品发布」与「产品动作」。按产品名归拢（不分大小写，显示用原文里的写法），被越多不同来源提到的越靠前。
    // 首页第二块，门槛比动态高一档：只认官方与报道，或者至少两个不同来源都提到 —— 单个用户的转述不够说明「有个新产品」
    const known = new Set<string>([...tracks.keys(), 'other', 'industry', '']);
    for (const p of await this.strategy.products(false)) { known.add(p.label.toLowerCase()); for (const a of p.aliases) known.add(a.toLowerCase()); }
    const fresh = new Map<string, { name: string; best: (typeof evAll)[number]; sources: Set<string> }>();
    for (const x of evAll) {
      if (String(x.r.product) !== 'other' || x.role === 'promo') continue;
      const name = (Array.isArray(x.r.products) ? (x.r.products as unknown[]).map((p) => String(p).trim().slice(0, 60)) : []).find((p) => p && !known.has(p.toLowerCase()) && !NOT_A_PRODUCT.has(p.toLowerCase()));
      if (!name) continue;
      const cur = fresh.get(name.toLowerCase()) ?? { name, best: x, sources: new Set<string>() };   // evAll 已按「官方与报道在前、价值分高在前」排好，先遇到的就是最好的一条
      cur.sources.add(String(x.r.source_id || x.r.platform));
      fresh.set(name.toLowerCase(), cur);
    }
    const newcomers = [...fresh.values()].filter((x) => sourceTier(x.best.role) > 0 || x.sources.size >= 2)
      .sort((a, b) => b.sources.size - a.sources.size || sourceTier(b.best.role) - sourceTier(a.best.role) || b.best.value - a.best.value).slice(0, 8)
      .map(({ name, best, sources }) => ({ name, title: String(best.r.topic || best.r.summary), summary: String(best.r.summary), url: String(best.r.url), dt: String(best.r.dt).slice(0, 10), track: best.track, sources: sources.size }));
    const wizstar = (await mentionsIn(`(v.brand = '${esc(own)}' OR v.signal_type = '提及 Wizstar')`, 5)).map((r) => ({ summary: String(r.summary), url: String(r.url), sentiment: String(r.sentiment) }));
    const land = await this.analytics.landscape(range, LANDSCAPE_SIGNALS, 16);
    const brief: Brief = { headline: '', highlights: [], counts: { total: ov.total, relevant: ov.relevant, useful: ov.useful, cost_usd: Math.round(Number(cost.c ?? 0) * 100) / 100, sources: Number(sources.c ?? 0), signals: land.signals },
      landscape: land.rows, modules: land.modules, topics, events, learnables, wizstar, newcomers };
    return { brief, period };
  }

  /** 每个话题本期内容的主赛道：归到它名下的内容逐条算赛道（名单内产品跟产品走，其余用标签上的），取出现最多的。 */
  private async topicTracks(range: { start: Date; end: Date }, tracks: Map<string, readonly Track[]>): Promise<Map<string, Track>> {
    const rows = await this.db.query<Row>(`SELECT ta.topic_id AS topic_id, v.brand AS brand, v.track AS track, count() AS c
      FROM ${this.d}.mentions AS m INNER JOIN ${this.analytics.assignmentsSql()} AS ta ON ta.platform = m.platform AND ta.external_id = m.external_id
      INNER JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE ta.topic_id != '' AND m.published_at >= '${chDateTime(range.start)}' AND m.published_at < '${chDateTime(range.end)}' GROUP BY topic_id, brand, track`);
    const tally = new Map<string, Map<Track, number>>();
    for (const r of rows) {
      const id = String(r.topic_id), tr = trackOf(String(r.brand ?? ''), String(r.track ?? ''), tracks);
      const m = tally.get(id) ?? new Map<Track, number>();
      m.set(tr, (m.get(tr) ?? 0) + Number(r.c));
      tally.set(id, m);
    }
    return new Map([...tally.entries()].map(([id, m]) => [id, [...m.entries()].sort((a, b) => b[1] - a[1])[0][0]]));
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
    const feedbackMin = FEEDBACK_HIGHLIGHT_MIN_PEOPLE[type];
    const input = { period: { start: period.range.start.toISOString().slice(0, 10), end: new Date(period.range.end.getTime() - 1).toISOString().slice(0, 10) }, feedback_min_people: feedbackMin, ...forModel, counts: { ...brief.counts, cost_usd: undefined } };
    let headline = '', markdown = '', highlights: Highlight[] = [];
    if (brief.counts.relevant === 0) { markdown = '这段时间没有抓到相关内容。'; }
    else {
      // 开着 thinking 时思考会吃掉输出额度，JSON 可能在写正文前被截断（宽松解析只救回标题和要点）：正文为空就关掉 thinking 再来一次
      let r = await this.llm.object(DigestSchema, template, JSON.stringify(input), { maxOutputTokens: 48000, task: 'digest', thinking: EFFORT_MID });
      if (!r.value.markdown.trim()) r = await this.llm.object(DigestSchema, template, JSON.stringify(input), { maxOutputTokens: 32000, temperature: 0.3, task: 'digest', thinking: 'off' });
      // 仍然没有正文就让任务失败，不拿半截结果覆盖上一份完整报告
      if (!r.value.markdown.trim()) throw new Error('简报正文为空（模型输出可能被截断），保留上一份报告');
      headline = r.value.headline.slice(0, 120); markdown = r.value.markdown.slice(0, 8000); highlights = cleanHighlights(r.value.highlights, brief, feedbackMin);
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
