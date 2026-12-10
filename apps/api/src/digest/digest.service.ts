// 每日简报（WizBrief）：北京时间每天 09:00 出，统计窗口是前一天 09:00 到当天 09:00（北京时间）。
// 素材由 SQL 取窗口里新进的六类内容（分区见 BRIEF_SECTIONS），每条带可访问的原文链接，没有链接的不进（底线规则 1）；
// 模型（重活档，digest 提示词）挑要点、给每条写一句说明、写完整日报 Markdown。引用必须指向素材里的条目，链接由代码按引用回填，
// Markdown 里不在素材中的链接会被去掉。存 briefs 表（不进 reports：reports 经 /v1 对外，简报里有线索与产品建议）。
// reports 表的读取（list / latest）留给 /api/reports 与 /v1/reports 读历史报告。
import { BRIEF_SECTIONS, BRIEF_SECTION_LABEL, type Report, type WizBrief, type WizBriefItem } from '@medo-radar/shared';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { Range } from '../analytics/analytics.service';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { chDate, chDateTime, esc } from '../common/util';
import { EFFORT_MID, LlmService } from '../llm/llm.service';
import { StrategyService } from '../strategy/strategy.service';
import { bjDate } from '../tasks/schedule';

export type BriefSection = (typeof BRIEF_SECTIONS)[number];
/** 一条素材。summary 是 SQL 里现成的一句话，模型漏写说明时用它。 */
export type BriefCandidate = { ref_type: WizBriefItem['ref_type']; ref_id: string; title: string; summary: string; urls: string[]; facts: Record<string, unknown> };
export type BriefInput = { date: string; window: { start: string; end: string }; sections: Record<BriefSection, BriefCandidate[]> };

export const BRIEF_HIGHLIGHTS_MAX = 8;
/** 不占要点名额的分区：新兴竞品只放专区，外部提及 Wizstar 单独一区。 */
export const NO_HIGHLIGHT_SECTIONS: readonly BriefSection[] = ['newcomers', 'wizstar_mentions'];
/** 每个分区最多给模型多少条素材（完整日报不限条数，但一天几百条线索时要截断，按队列与时间排在前面的先给）。 */
const SECTION_CAP = 60;
/** 已经在最近这么多天的简报里出现过的条目不再出现（线索每轮会重判，重判不算「新进」）。 */
const REPORTED_LOOKBACK_DAYS = 30;

const ItemSchema = z.object({ title: z.string().catch(''), body: z.string().catch(''), ref_type: z.string().catch(''), ref_id: z.string().catch('') });
const items = z.array(ItemSchema).catch([]);
export const BriefSchema = z.object({
  highlights: items,
  sections: z.object({ b2b_leads: items, suggestions: items, individuals: items, narratives: items, newcomers: items, wizstar_mentions: items }).partial().catch({}),
  markdown: z.string().catch(''),
});
export type BriefRaw = z.infer<typeof BriefSchema>;

/** 某个北京日期的简报统计窗口：[前一天 09:00, 当天 09:00)（北京时间）。 */
export function briefWindow(date: string): Range {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T00:00:00Z`).getTime())) throw new Error(`日期要写成 YYYY-MM-DD，收到 ${date}`);
  const end = new Date(`${date}T09:00:00+08:00`);
  return { start: new Date(end.getTime() - 86400_000), end };
}

const refKey = (t: string, id: string) => `${t}:${id}`;

/**
 * 只留引用了本分区素材的条目，链接按引用回填；模型漏掉的素材照样列在分区里（说明用素材自带的一句话）。
 * 要点最多 8 条，只能引用占要点名额的分区。素材为空的分区一定是空的：不拿旧内容凑。
 */
export function cleanBrief(raw: BriefRaw, input: BriefInput): Pick<WizBrief, 'highlights' | 'sections'> {
  const where = new Map<string, { section: BriefSection; c: BriefCandidate }>();
  for (const s of BRIEF_SECTIONS) for (const c of input.sections[s]) where.set(refKey(c.ref_type, c.ref_id), { section: s, c });
  const toItem = (r: { title: string; body: string } | null, c: BriefCandidate): WizBriefItem => ({
    title: (r?.title.trim() || c.title).slice(0, 120), body: (r?.body.trim() || c.summary).slice(0, 600), ref_type: c.ref_type, ref_id: c.ref_id, urls: c.urls,
  });
  const sections = {} as WizBrief['sections'];
  for (const s of BRIEF_SECTIONS) {
    const seen = new Set<string>(), out: WizBriefItem[] = [];
    for (const r of raw.sections[s] ?? []) {
      const k = refKey(r.ref_type, r.ref_id), hit = where.get(k);
      if (!hit || hit.section !== s || seen.has(k)) continue;
      seen.add(k); out.push(toItem(r, hit.c));
    }
    for (const c of input.sections[s]) if (!seen.has(refKey(c.ref_type, c.ref_id))) out.push(toItem(null, c));
    sections[s] = out;
  }
  const highlights: WizBriefItem[] = [], seen = new Set<string>();
  for (const r of raw.highlights) {
    const k = refKey(r.ref_type, r.ref_id), hit = where.get(k);
    if (!hit || NO_HIGHLIGHT_SECTIONS.includes(hit.section) || seen.has(k)) continue;
    seen.add(k); highlights.push(toItem(r, hit.c));
    if (highlights.length >= BRIEF_HIGHLIGHTS_MAX) break;
  }
  return { highlights, sections };
}

/** 去掉 Markdown 里不在 allowed 中的链接：[文字](链接) 留文字，裸链接直接删。 */
export function sanitizeMarkdownLinks(md: string, allowed: Set<string>): { markdown: string; removed: number } {
  let removed = 0;
  const kept: string[] = [];
  let out = md.replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_m, text: string, url: string) => {
    if (allowed.has(url)) { kept.push(`[${text}](${url})`); return `\uE000${kept.length - 1}\uE000`; }
    removed++; return text;
  });
  out = out.replace(/<?(https?:\/\/[^\s<>)\]]+)>?/g, (m, url: string) => {
    if (allowed.has(url)) return m;
    removed++; return '';
  });
  return { markdown: out.replace(/\uE000(\d+)\uE000/g, (_m, i: string) => kept[Number(i)]), removed };
}

/** 模型没写出正文时由结构化结果拼一份完整日报。 */
export function renderBriefMarkdown(b: Pick<WizBrief, 'date' | 'highlights' | 'sections'>): string {
  const line = (x: WizBriefItem) => `- **${x.title}**${x.body ? `：${x.body}` : ''}${x.urls.length ? ' ' + x.urls.map((u, i) => `[原文${x.urls.length > 1 ? i + 1 : ''}](${u})`).join(' ') : ''}`;
  const parts = [`# Wizstar 雷达日报 · ${b.date}`, '', '## 今日要点', '', ...(b.highlights.length ? b.highlights.map(line) : ['今天没有新动态。'])];
  for (const s of BRIEF_SECTIONS) parts.push('', `## ${BRIEF_SECTION_LABEL[s]}`, '', ...(b.sections[s].length ? b.sections[s].map(line) : ['今天没有新动态。']));
  return parts.join('\n');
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

const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const json = (v: unknown): Record<string, unknown> => { try { return typeof v === 'string' ? JSON.parse(v || '{}') as Record<string, unknown> : (v ?? {}) as Record<string, unknown>; } catch { return {}; } };
const isUrl = (u: string) => /^https?:\/\/\S+$/i.test(u);
const uniqUrls = (xs: string[], n = 3) => [...new Set(xs.filter(isUrl))].slice(0, n);

@Injectable()
export class DigestService {
  constructor(private readonly db: ClickHouseService, private readonly llm: LlmService, private readonly strategy: StrategyService) {}
  private get d() { return this.db.database; }

  // ---------- 每日简报 ----------
  /** 生成某个北京日期的简报（不给就是今天），重跑覆盖当天那份。 */
  async build(date = bjDate(new Date()), by = 'schedule'): Promise<Record<string, unknown>> {
    const input = await this.input(date);
    const total = BRIEF_SECTIONS.reduce((n, s) => n + input.sections[s].length, 0);
    let raw: BriefRaw = { highlights: [], sections: {}, markdown: '' }, judged = '';
    if (total) {
      const system = await this.strategy.prompt('digest');
      const user = JSON.stringify(input);
      let r = await this.llm.object(BriefSchema, system, user, { maxOutputTokens: 32000, task: 'digest', thinking: EFFORT_MID });
      // 思考吃光输出额度时正文会被截断：关掉思考再来一次
      if (!r.value.markdown.trim()) r = await this.llm.object(BriefSchema, system, user, { maxOutputTokens: 32000, task: 'digest', thinking: 'off' });
      raw = r.value; judged = r.usage.model;
    }
    const clean = cleanBrief(raw, input);
    const allowed = new Set(BRIEF_SECTIONS.flatMap((s) => input.sections[s].flatMap((c) => c.urls)));
    const md = sanitizeMarkdownLinks(raw.markdown.trim(), allowed);
    const brief: WizBrief = { date, ...clean, markdown: md.markdown.trim() || renderBriefMarkdown({ date, ...clean }), generated_at: new Date().toISOString(), judged_by: judged };
    await this.db.insert('briefs', [{ date, brief: JSON.stringify(brief), input: JSON.stringify(input).slice(0, 2_000_000), built_by: by, built_at: new Date() }]);
    return { date, highlights: brief.highlights.length, items: Object.fromEntries(BRIEF_SECTIONS.map((s) => [s, brief.sections[s].length])), removed_links: md.removed, ...(total ? {} : { note: '窗口里没有新内容，未调模型' }) };
  }

  async briefOf(date: string): Promise<WizBrief | null> {
    const [r] = await this.db.query<Row>(`SELECT argMax(brief, built_at) AS brief FROM ${this.d}.briefs WHERE date = '${esc(date)}' GROUP BY date`);
    return r?.brief ? JSON.parse(String(r.brief)) as WizBrief : null;
  }
  /** 最近一份简报（不限日期，页面用）。 */
  async latestBrief(): Promise<WizBrief | null> {
    const [r] = await this.db.query<Row>(`SELECT argMax(brief, built_at) AS brief FROM ${this.d}.briefs GROUP BY date ORDER BY date DESC LIMIT 1`);
    return r?.brief ? JSON.parse(String(r.brief)) as WizBrief : null;
  }

  /** 最近 days 天的简报里已经出现过的条目（ref_type:ref_id）。 */
  private async reported(before: string, days = REPORTED_LOOKBACK_DAYS): Promise<Set<string>> {
    const since = chDate(new Date(new Date(`${before}T00:00:00Z`).getTime() - days * 86400_000));
    const rows = await this.db.query<Row>(`SELECT argMax(brief, built_at) AS brief FROM ${this.d}.briefs WHERE date >= '${since}' AND date < '${esc(before)}' GROUP BY date`);
    const out = new Set<string>();
    for (const r of rows) {
      const b = JSON.parse(String(r.brief)) as WizBrief;
      for (const s of BRIEF_SECTIONS) for (const x of b.sections?.[s] ?? []) out.add(refKey(x.ref_type, x.ref_id));
    }
    return out;
  }

  /** 窗口里新进的素材，每个分区按「最该看」排序；没有原文链接的不收。 */
  async input(date: string): Promise<BriefInput> {
    const w = briefWindow(date);
    const start = chDateTime(w.start), end = chDateTime(w.end);
    const seen = await this.reported(date);
    const fresh = (c: BriefCandidate) => c.urls.length > 0 && !seen.has(refKey(c.ref_type, c.ref_id));
    const own = ((await this.strategy.ownProduct())?.name ?? 'wizstar').toLowerCase();

    const leads = await this.db.query<Row>(`SELECT lead_id, user_type, name, country, org_type, track, platforms, markets, fit, intent, reachability, queue, reason, scene, pain_points, status, profile_urls, contact_permission
      FROM ${this.d}.leads FINAL
      WHERE merged_into = '' AND suppressed = 0 AND status != '无效' AND judged_at >= '${start}' AND judged_at < '${end}'
        AND ((user_type = 'b2b' AND queue IN ('priority', 'nurture')) OR (user_type = 'individual' AND reachability != '低' AND contact_permission != '仅观察'))
      ORDER BY queue = 'priority' DESC, last_signal_at DESC LIMIT 600`);
    const leadUrls = await this.leadUrls(leads.map((r) => String(r.lead_id)));
    const leadCand = (r: Row): BriefCandidate => ({
      ref_type: 'lead', ref_id: String(r.lead_id), title: String(r.name), summary: String(r.reason).slice(0, 200),
      urls: uniqUrls([...(leadUrls.get(String(r.lead_id)) ?? []), ...arr(r.profile_urls)]),
      facts: { user_type: r.user_type, country: r.country, org_type: r.org_type, track: r.track, platforms: arr(r.platforms), markets: arr(r.markets), fit: r.fit, intent: r.intent, reachability: r.reachability, queue: r.queue, scene: r.scene, pain_points: arr(r.pain_points), status: r.status, contact_permission: r.contact_permission, reason: r.reason },
    });
    const b2b = leads.filter((r) => r.user_type === 'b2b').map(leadCand).filter(fresh).slice(0, SECTION_CAP);
    const individuals = leads.filter((r) => r.user_type === 'individual').map(leadCand).filter(fresh).slice(0, SECTION_CAP);

    const sugg = await this.db.query<Row>(`SELECT suggestion_id, track, title, q_user_problem, q_gap, q_change, q_unknown, verdict, single_case, independent_users, evidence_ids
      FROM ${this.d}.product_suggestions FINAL WHERE created_at >= '${start}' AND created_at < '${end}' AND status != '不采纳' ORDER BY independent_users DESC, created_at DESC LIMIT ${SECTION_CAP * 2}`);
    const cards = await this.db.query<Row>(`SELECT card_id, kind, track, product, title, fields, evidence_ids
      FROM ${this.d}.intel_cards FINAL WHERE kind IN ('narrative', 'newcomer') AND created_at >= '${start}' AND created_at < '${end}' AND status NOT IN ('忽略', '停止关注') ORDER BY created_at DESC LIMIT ${SECTION_CAP * 4}`);
    const evUrls = await this.evidenceUrls([...sugg, ...cards].flatMap((r) => arr(r.evidence_ids)));
    const urlsOf = (ids: unknown) => uniqUrls(arr(ids).map((id) => evUrls.get(id) ?? '').filter(Boolean));
    const suggestions = sugg.map((r): BriefCandidate => ({
      ref_type: 'suggestion', ref_id: String(r.suggestion_id), title: String(r.title), summary: String(r.q_user_problem).slice(0, 200), urls: urlsOf(r.evidence_ids),
      facts: { track: r.track, user_problem: r.q_user_problem, gap: r.q_gap, change: r.q_change, unknown: r.q_unknown, verdict: r.verdict, single_case: Number(r.single_case) === 1, independent_users: Number(r.independent_users) },
    })).filter(fresh).slice(0, SECTION_CAP);
    const cardCand = (r: Row): BriefCandidate => {
      const f = json(r.fields);
      const why = String(f['为什么值得看'] ?? f['推广重点'] ?? '');
      return { ref_type: 'card', ref_id: String(r.card_id), title: String(r.title), summary: why.slice(0, 200), urls: urlsOf(r.evidence_ids), facts: { kind: r.kind, track: r.track, product: r.product, fields: f } };
    };
    const narratives = cards.filter((r) => r.kind === 'narrative').map(cardCand).filter(fresh).slice(0, SECTION_CAP);
    const newcomers = cards.filter((r) => r.kind === 'newcomer').map(cardCand).filter(fresh).slice(0, SECTION_CAP);

    // 外部提及 Wizstar：打标判给自家产品或信号是「提及 Wizstar」，官方自己发的不算。按发布时间取，往前多看一天（晚一轮才抓到的不漏），已经报过的去掉
    const mentions = await this.db.query<Row>(`SELECT m.platform AS platform, m.external_id AS external_id, m.title AS title, m.text AS text, m.url AS url, m.author AS author, m.community AS community, toString(m.published_at) AS published_at,
        l.summary AS summary, l.sig AS sig, l.sentiment AS sentiment, l.role AS role
      FROM ${this.d}.mentions AS m FINAL
      INNER JOIN (SELECT platform, external_id, argMax(brand, judged_at) AS brand, argMax(signal_type, judged_at) AS sig, argMax(summary_zh, judged_at) AS summary, argMax(sentiment, judged_at) AS sentiment,
          argMax(source_role, judged_at) AS role FROM ${this.d}.labels GROUP BY platform, external_id) AS l ON m.platform = l.platform AND m.external_id = l.external_id
      WHERE m.published_at >= '${chDateTime(new Date(w.start.getTime() - 86400_000))}' AND m.published_at < '${end}'
        AND (lower(l.brand) = '${esc(own)}' OR l.sig = '提及 Wizstar') AND l.role NOT IN ('official', '官方') AND m.url != ''
      ORDER BY m.published_at DESC LIMIT ${SECTION_CAP * 2}`);
    const wizstar_mentions = mentions.map((r): BriefCandidate => ({
      ref_type: 'mention', ref_id: `${String(r.platform)}:${String(r.external_id)}`, title: String(r.title || r.text).slice(0, 120), summary: String(r.summary).slice(0, 200), urls: uniqUrls([String(r.url)], 1),
      facts: { platform: r.platform, community: r.community, author: String(r.author).slice(0, 40), published_at: r.published_at, sentiment: r.sentiment, signal: r.sig, source_role: r.role, text: String(r.text).slice(0, 600) },
    })).filter(fresh).slice(0, SECTION_CAP);

    return { date, window: { start: w.start.toISOString(), end: w.end.toISOString() }, sections: { b2b_leads: b2b, suggestions, individuals, narratives, newcomers, wizstar_mentions } };
  }

  /** 线索的原文链接：没被标成「与该档案无关」的证据，每条线索最多 3 个。 */
  private async leadUrls(ids: string[]): Promise<Map<string, string[]>> {
    if (!ids.length) return new Map();
    const rows = await this.db.query<Row>(`SELECT lead_id, groupArray(3)(url) AS urls FROM (
        SELECT lead_id, url_hash, argMax(url, updated_at) AS url, argMax(irrelevant, updated_at) AS irr FROM ${this.d}.lead_evidence WHERE lead_id IN (${ids.map((i) => `'${esc(i)}'`).join(', ')}) GROUP BY lead_id, url_hash
      ) WHERE irr = 0 AND url LIKE 'http%' GROUP BY lead_id`);
    return new Map(rows.map((r) => [String(r.lead_id), arr(r.urls)]));
  }

  /**
   * 证据 id → 原文链接。证据 id 的三种写法：直接是链接；`platform:external_id`（内容表里的原文）；lead_evidence 的 url_hash。
   * 带 `mention:` / `lead_evidence:` / `evidence:` 前缀的先去掉前缀。查不到的不给链接（这条素材可能因此不进简报）。
   */
  private async evidenceUrls(ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const bare = (id: string) => id.replace(/^(mention|lead_evidence|evidence):/, '');
    const mentionIds = new Set<string>(), hashes = new Set<string>();
    for (const id of new Set(ids)) {
      const b = bare(id);
      if (isUrl(b)) out.set(id, b);
      else if (b.includes(':')) mentionIds.add(b);
      else if (b) hashes.add(b);
    }
    const list = (s: Set<string>) => [...s].map((x) => `'${esc(x)}'`).join(', ');
    const found = new Map<string, string>();
    if (mentionIds.size) for (const r of await this.db.query<Row>(`SELECT concat(platform, ':', external_id) AS id, any(url) AS url FROM ${this.d}.mentions WHERE concat(platform, ':', external_id) IN (${list(mentionIds)}) GROUP BY id`)) found.set(String(r.id), String(r.url));
    if (hashes.size) for (const r of await this.db.query<Row>(`SELECT url_hash AS id, any(url) AS url FROM ${this.d}.lead_evidence WHERE url_hash IN (${list(hashes)}) GROUP BY id`)) found.set(String(r.id), String(r.url));
    for (const id of ids) if (!out.has(id) && found.has(bare(id))) out.set(id, found.get(bare(id))!);
    return out;
  }

  // ---------- 历史报告（reports 表） ----------
  async list(type = '', limit = 30): Promise<Report[]> {
    const where = type === 'daily' || type === 'weekly' ? `WHERE report_type = '${type}'` : '';
    const rows = await this.db.query<Row>(`SELECT report_type, period_start, period_end, summary_md, stats, built_last AS built_at FROM (
        SELECT report_type, period_start, argMax(period_end, built_at) AS period_end, argMax(summary_md, built_at) AS summary_md, argMax(stats, built_at) AS stats, max(built_at) AS built_last
        FROM ${this.d}.reports ${where} GROUP BY report_type, period_start) ORDER BY period_start DESC LIMIT ${Math.trunc(limit)}`);
    return rows as unknown as Report[];
  }
  async latest(type: 'daily' | 'weekly'): Promise<Report | undefined> { return (await this.list(type, 1))[0]; }
}
