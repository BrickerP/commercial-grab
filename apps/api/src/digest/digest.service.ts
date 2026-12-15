// 每日简报（WizBrief）：北京时间每天 09:00 出，统计窗口是前一天 09:00 到当天 09:00（北京时间）。
// 只从通过核验且未处理的项目形成联系建议。模型只整理产品信号，不能改客户、改出处或虚构联系方式。
// 成员日报实时读取项目，定时快照保存在 briefs；历史 reports 只供 /v1/reports 读取。
import { displayOrder, OutreachStore } from '../leads/outreach.store';
import { BRIEF_SECTIONS, BRIEF_SECTION_LABEL, type Report, type WizBrief, type WizBriefItem } from '@medo-radar/shared';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { IntelStore } from '../intel/intel.store';
import { AnalyticsService, type Range } from '../analytics/analytics.service';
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
/** 每类产品信号取本窗口的重点素材；联系人不走产品模型。 */
const SECTION_CAP = 60;
/** 已经在最近这么多天的简报里出现过的条目不再出现（线索每轮会重判，重判不算「新进」）。 */
const REPORTED_LOOKBACK_DAYS = 30;

const ItemSchema = z.object({ title: z.string().catch(''), body: z.string().catch(''), ref_type: z.string().catch(''), ref_id: z.string().catch('') });
const items = z.array(ItemSchema).catch([]);
export const BriefSchema = z.object({
  highlights: items,
  sections: z.object({ suggestions: items, narratives: items, newcomers: items, wizstar_mentions: items }).partial().catch({}),
});
export type BriefRaw = z.infer<typeof BriefSchema>;

/** 某个北京日期的简报统计窗口：[前一天 09:00, 当天 09:00)（北京时间）。 */
export function briefWindow(date: string): Range {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T00:00:00Z`).getTime())) throw new Error(`日期要写成 YYYY-MM-DD，收到 ${date}`);
  const end = new Date(`${date}T09:00:00+08:00`);
  return { start: new Date(end.getTime() - 86400_000), end };
}

const plain = (s: string) => s.replace(/https?:\/\/\S+/gi, '').replace(/[\r\n]+/g,' ').trim();
const refKey = (t: string, id: string) => `${t}:${id}`;

/**
 * 只留引用了本分区素材的条目，链接按引用回填；模型漏掉的素材照样列在分区里（说明用素材自带的一句话）。
 * 要点最多 8 条，只能引用占要点名额的分区。素材为空的分区一定是空的：不拿旧内容凑。
 */
export function cleanBrief(raw: BriefRaw, input: BriefInput): Pick<WizBrief, 'highlights' | 'sections'> {
  const where = new Map<string, { section: BriefSection; c: BriefCandidate }>();
  for (const s of BRIEF_SECTIONS) for (const c of input.sections[s]) where.set(refKey(c.ref_type, c.ref_id), { section: s, c });
  const toItem = (r: { title: string; body: string } | null, c: BriefCandidate): WizBriefItem => ({
    title: (plain(r?.title ?? '') || plain(c.title)).slice(0,120), body: (plain(r?.body ?? '') || plain(c.summary)).slice(0,600), ref_type: c.ref_type, ref_id: c.ref_id, urls: c.urls,
  });
  const sections = {} as WizBrief['sections'];
  for (const s of BRIEF_SECTIONS) {
    const seen = new Set<string>(), out: WizBriefItem[] = [];
    for (const r of s === 'contacts' ? [] : raw.sections[s] ?? []) {
      const k = refKey(r.ref_type, r.ref_id), hit = where.get(k);
      if (!hit || hit.section !== s || seen.has(k)) continue;
      seen.add(k); out.push(toItem(r, hit.c));
    }
    for (const c of input.sections[s]) if (!seen.has(refKey(c.ref_type, c.ref_id))) out.push(toItem(null, c));
    sections[s] = out;
  }
  const highlights = sections.contacts.slice(0, BRIEF_HIGHLIGHTS_MAX);
  const seen = new Set<string>();
  for (const r of raw.highlights) {
    if (highlights.length >= BRIEF_HIGHLIGHTS_MAX) break;
    if (r.ref_type === 'opportunity') continue;
    const k = refKey(r.ref_type, r.ref_id), hit = where.get(k);
    if (!hit || NO_HIGHLIGHT_SECTIONS.includes(hit.section) || seen.has(k)) continue;
    seen.add(k); highlights.push(toItem(r, hit.c));
  }
  return { highlights, sections };
}

/** 同一条依据只出现一次。正文和链接完全由已清理的结构化条目生成。 */
export function renderBriefMarkdown(b: Pick<WizBrief,'date' | 'highlights' | 'sections'>): string {
  const safe = (s: string) => plain(s).replace(/[\\[\]*_<>\x60]/g, (ch) => '\\' + ch);
  const line = (x: WizBriefItem) => {
    const refs = x.urls.filter(isUrl).map((u,i) => '[原文' + (x.urls.length > 1 ? i + 1 : '') + '](' +
      u.replaceAll('(', '%28').replaceAll(')', '%29') + ')');
    return ['- **' + safe(x.title) + '**', safe(x.body), ...refs].filter(Boolean).join(' ');
  };
  const parts = ['# Wizstar 雷达日报 · ' + b.date];
  const shown = new Set<string>();
  function block(title: string, rows: WizBriefItem[]) {
    const body: string[] = [];
    for (const r of rows) {
      const key = refKey(r.ref_type,r.ref_id);
      if (!r.urls.some(isUrl) || shown.has(key)) continue;
      shown.add(key);
      body.push(line(r));
    }
    if (body.length) parts.push('', '## ' + title, '', ...body);
  }
  block('今天值得联系',b.sections.contacts);
  block('今日要点',b.highlights);
  for (const section of BRIEF_SECTIONS) if (section !== 'contacts') block(BRIEF_SECTION_LABEL[section],b.sections[section]);
  if (!shown.size) parts.push('','今天没有新动态。');
  return parts.join('\n');
}

const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const json = (v: unknown): Record<string, unknown> => { try { return typeof v === 'string' ? JSON.parse(v || '{}') as Record<string, unknown> : (v ?? {}) as Record<string, unknown>; } catch { return {}; } };
const isUrl = (u: string) => /^https?:\/\/\S+$/i.test(u);
const uniqUrls = (xs: string[], n = 3) => [...new Set(xs.filter(isUrl))].slice(0, n);

@Injectable()
export class DigestService {
  constructor(private readonly db: ClickHouseService, private readonly llm: LlmService, private readonly strategy: StrategyService, private readonly outreach: OutreachStore,
    private readonly intel: IntelStore, private readonly analytics: AnalyticsService) {}
  private get d() { return this.db.database; }

  // ---------- 每日简报 ----------
  /** 生成某个北京日期的简报（不给就是今天），重跑覆盖当天那份。 */
  async build(date = bjDate(new Date()), by = 'schedule'): Promise<Record<string, unknown>> {
    const input = await this.input(date);
    const total = BRIEF_SECTIONS.reduce((n, s) => n + input.sections[s].length, 0);
    let raw: BriefRaw = { highlights: [], sections: {} }, judged = '';
    const { contacts: _contacts, ...sections } = input.sections;
    if (Object.values(sections).some((items) => items.length)) {
      const system = await this.strategy.prompt('digest');
      const user = JSON.stringify({ date, window: input.window, sections });
      const r = await this.llm.object(BriefSchema, system, user, { maxOutputTokens: 12000, task: 'digest', thinking: EFFORT_MID });
      raw = r.value;
      judged = r.usage.model;
    }
    const clean = cleanBrief(raw, input);
    const brief: WizBrief = { date, ...clean, markdown: renderBriefMarkdown({ date, ...clean }),
      generated_at: new Date().toISOString(), judged_by: judged };
    await this.db.insert('briefs', [{ date, brief: JSON.stringify(brief), input: JSON.stringify(input).slice(0, 2_000_000), built_by: by, built_at: new Date() }]);
    return { date, highlights: brief.highlights.length, items: Object.fromEntries(BRIEF_SECTIONS.map((s) => [s, brief.sections[s].length])), ...(total ? {} : { note: '窗口里没有新内容，未调模型' }) };
  }

  async briefOf(date: string): Promise<WizBrief | null> {
    const [r] = await this.db.query<Row>(`SELECT argMax(brief, built_at) AS brief FROM ${this.d}.briefs WHERE date = '${esc(date)}' GROUP BY date`);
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

    const contacts: BriefCandidate[] = displayOrder(await this.outreach.eligible()).flatMap((r) => {
      const at = Date.parse(r.updatedAt);
      if (r.stage !== 'new' || !(at >= w.start.getTime() && at < w.end.getTime())) return [];
      const p = r.data.proposal;
      const c: BriefCandidate = {
        ref_type: 'opportunity', ref_id: r.id, title: p.who + ' · ' + p.headline,
        summary: [p.direct ? '' : '合作假设，未明示采购。',p.context,p.angle].filter(Boolean).join(' '),
        urls: uniqUrls(r.data.evidence.map((e) => e.url)), facts: {},
      };
      return fresh(c) ? [c] : [];
    });

    const sugg = await this.db.query<Row>(`SELECT suggestion_id, track, title, q_user_problem, q_gap, q_change, q_unknown, verdict, single_case, independent_users, evidence_ids
      FROM ${this.d}.product_suggestions FINAL WHERE created_at >= '${start}' AND created_at < '${end}' AND status != '不采纳' ORDER BY independent_users DESC, created_at DESC LIMIT ${SECTION_CAP * 2}`);
    const cards = await this.db.query<Row>(`SELECT card_id, kind, track, product, title, fields, evidence_ids
      FROM ${this.d}.intel_cards FINAL WHERE kind IN ('narrative', 'newcomer') AND created_at >= '${start}' AND created_at < '${end}' AND status NOT IN ('忽略', '停止关注') ORDER BY created_at DESC LIMIT ${SECTION_CAP * 4}`);
    const refs = await this.intel.citations([...sugg, ...cards].flatMap((r) => arr(r.evidence_ids)), this.analytics.labeledViewSql());
    const evUrls = new Map(refs.evidence.map((r) => [r.id,r.url]));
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
      INNER JOIN (SELECT platform, external_id, brand, signal_type AS sig, summary_zh AS summary, sentiment,
          source_role AS role FROM ${this.d}.labels FINAL) AS l ON m.platform = l.platform AND m.external_id = l.external_id
      WHERE m.published_at >= '${chDateTime(new Date(w.start.getTime() - 86400_000))}' AND m.published_at < '${end}'
        AND (lower(l.brand) = '${esc(own)}' OR l.sig = '提及 Wizstar') AND l.role NOT IN ('official', '官方') AND m.url != ''
      ORDER BY m.published_at DESC LIMIT ${SECTION_CAP * 2}`);
    const wizstar_mentions = mentions.map((r): BriefCandidate => ({
      ref_type: 'mention', ref_id: `${String(r.platform)}:${String(r.external_id)}`, title: String(r.title || r.text).slice(0, 120), summary: String(r.summary).slice(0, 200), urls: uniqUrls([String(r.url)], 1),
      facts: { platform: r.platform, community: r.community, author: String(r.author).slice(0, 40), published_at: r.published_at, sentiment: r.sentiment, signal: r.sig, source_role: r.role, text: String(r.text).slice(0, 600) },
    })).filter(fresh).slice(0, SECTION_CAP);

    return { date, window: { start: w.start.toISOString(), end: w.end.toISOString() }, sections: { contacts, suggestions, narratives, newcomers, wizstar_mentions } };
  }

  // ---------- 历史报告（reports 表） ----------
  async list(type = '', limit = 30): Promise<Report[]> {
    const where = type === 'daily' || type === 'weekly' ? `WHERE report_type = '${type}'` : '';
    const rows = await this.db.query<Row>(`SELECT report_type, period_start, period_end, summary_md, stats, built_last AS built_at FROM (
        SELECT report_type, period_start, argMax(period_end, built_at) AS period_end, argMax(summary_md, built_at) AS summary_md, argMax(stats, built_at) AS stats, max(built_at) AS built_last
        FROM ${this.d}.reports ${where} GROUP BY report_type, period_start) ORDER BY period_start DESC LIMIT ${Math.trunc(limit)}`);
    return rows as unknown as Report[];
  }
}
