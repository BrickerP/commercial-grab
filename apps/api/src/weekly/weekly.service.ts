// 周报：每周一 09:00（北京时间，每日简报之后）写上一周（周一到周日）的周报：一周趋势、团队采纳、线索转化、标注带来的改法。
// 结构化数据由 SQL 算，正文由模型（重活档，weekly 提示词）写成 HTML 和一份 Markdown，清理后存 weekly_reports；
// 同一份周报重新生成或人改稿都是新版本，页面读最新版。Markdown 给数字员工推送与归档（GET /api/digest/weekly）。
import { CARD_KINDS, LEAD_INVALID, OUTREACH_STAGES, STAGE_LABEL, type OutreachStage, type WeeklyDoc, type WeeklyKind, type WeeklyMeta } from '@medo-radar/shared';
import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { chDateTime, esc } from '../common/util';
import { EFFORT_MID, LlmService } from '../llm/llm.service';
import { StrategyService } from '../strategy/strategy.service';
import { BJ_OFFSET_MS, bjDate, bjDayStart, bjWeekday } from '../tasks/schedule';
import { sanitizeWeeklyHtml, sanitizeMarkdownLinks } from './sanitize';
import { confirmedProgress } from '../leads/outreach.store';
import { DigestService } from '../digest/digest.service';
import { publicSnippet } from '../discovery/paths';

const DAY = 86400_000;
const WeeklySchema = z.object({ title: z.string().catch(''), headline: z.string().catch(''), body_html: z.string().catch(''), markdown: z.string().catch('') });

/** 周报统计范围：[上周一 00:00, 本周一 00:00)（北京时间）；day 是周一时就是它前面那一整周。 */
export function weekRange(day = new Date()): { start: Date; end: Date } {
  const end = new Date(bjDayStart(day).getTime() - ((bjWeekday(day) + 6) % 7) * DAY);
  return { start: new Date(end.getTime() - 7 * DAY), end };
}
export function weekRangeOf(weekStart: string): { start: Date; end: Date } {
  const start = new Date(`${weekStart}T00:00:00+08:00`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart) || Number.isNaN(start.getTime()) || bjWeekday(start) !== 1) throw new Error(`week_start 要是周一的日期（YYYY-MM-DD），收到 ${weekStart}`);
  return { start, end: new Date(start.getTime() + 7 * DAY) };
}
/** 周报的 doc_id：w-<那一周周一的北京日期>。 */
export const weekDocId = (start: Date) => `w-${bjDate(start)}`;
const mdLabel = (iso: string) => `${Number(iso.slice(5, 7))} 月 ${Number(iso.slice(8, 10))} 日`;

const MILESTONES = ['contacted','replied','demo','won'] as const;
type ProjectCounts = Record<typeof MILESTONES[number],number>;
export type WeeklyData = Record<string, unknown> & {
  period: { start: string; end: string; label: string };
  project_progress: { this_week: ProjectCounts; last_week: ProjectCounts };
  external_mentions: { url: string; summary: string }[];
  conversion: { this_week: Conversion; last_week: Conversion; by_person: ConversionByPerson[];
    labels: typeof CONVERSION_LABEL; invalid_reasons: { reason: string; n: number }[] };
};

/** 把数据里所有链接和原话收集起来：入库前拿它检查模型有没有编链接、编引用。 */
export function evidenceOf(data: unknown): { urls: Set<string>; quotes: string[] } {
  const urls = new Set<string>(), quotes: string[] = [];
  const walk = (v: unknown, key = ''): void => {
    if (typeof v === 'string') {
      if ((key === 'url' || key === 'urls') && /^https?:\/\//i.test(v)) urls.add(v);
      else if (['quote', 'quote_zh', 'text', 'summary', 'summary_zh', 'why', 'reason', 'excerpt'].includes(key) && v) quotes.push(v);
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(data);
  return { urls, quotes };
}

// ---------- 日报项目的人工进度 ----------
type ProjectEvent = { opportunity_id: string; action: string; at_ms: number; human: number };

/** 按 at、revision 顺序传入，包括本周以前的动作。回退不能重新获得一次“回复”或“联系”。 */
export function projectProgress(events: ProjectEvent[], range: {start: Date; end: Date}): ProjectCounts {
  const records = new Map<string,{stage:OutreachStage; at:number}[]>();
  for (const e of events) {
    const at = Number(e.at_ms);
    if (at >= range.end.getTime() || !Number.isFinite(at)) continue;
    if (e.action === 'review') {
      if (!records.has(e.opportunity_id)) records.set(e.opportunity_id,[]);
      continue;
    }
    const history = records.get(e.opportunity_id);
    if (!history || !Number(e.human) || !(OUTREACH_STAGES as readonly string[]).includes(e.action)) continue;
    history.push({ stage:e.action as OutreachStage, at });
  }
  const result: ProjectCounts = {contacted:0,replied:0,demo:0,won:0};
  for (const history of records.values()) {
    for (const {stage,at} of confirmedProgress(history)) {
      if (at >= range.start.getTime() && stage !== 'new' && stage !== 'skipped') result[stage]++;
    }
  }
  return result;
}

// ---------- 历史档案流转 ----------
export const CONVERSION_METRICS = ['claim', 'contact', 'reply', 'demo', 'trial', 'private', 'invalid'] as const;
export type ConversionMetric = (typeof CONVERSION_METRICS)[number];
export const CONVERSION_LABEL: Record<ConversionMetric, string> = { claim: '领取', contact: '建联', reply: '回复', demo: '约 Demo', trial: '体验', private: '加入私域', invalid: '转无效' };
/** 推进到哪个状态算哪一项（B 端与个人用户两套状态合在一起算）。 */
const STATUS_METRIC: Record<string, ConversionMetric> = {
  已建联: 'contact', 已邀请体验: 'contact', 已回复: 'reply', '已约 Demo': 'demo', 已体验: 'trial', 已使用: 'trial', 已加入私域: 'private', [LEAD_INVALID]: 'invalid',
};
export type Conversion = Record<ConversionMetric, number>;
export type ConversionByPerson = Conversion & { actor: string };
const zero = (): Conversion => ({ claim: 0, contact: 0, reply: 0, demo: 0, trial: 0, private: 0, invalid: 0 });

/**
 * 从 lead_events 算转化：每项按去重的线索数算（同一条线索一周里反复改到同一状态只算一次）；按人统计按操作人分开算。
 * 领取看 action=claim，其余看 action=status 的新状态；流水线（actor=system）写的不算人的动作。
 */
type ProfileEvent = { lead_id: string; action: string; to_status: string; actor: string; from_status?: string; invalid_reason?: string };
export function conversionOf(events: ProfileEvent[]) {
  const seen = new Set<string>();
  const total = zero();
  const people = new Map<string, Conversion>();
  const invalid = new Map<string,ProfileEvent>();
  const steps: ProfileEvent[] = [];
  for (const e of events) {
    if (!e.actor || e.actor === 'system' || e.actor.startsWith('system:')) continue;
    if (e.action === 'status' && e.to_status === LEAD_INVALID) { invalid.set(e.lead_id,e); continue; }
    // 撤销“无效”只是恢复档案的先前状态，不计作一次联系或回复。
    if (e.action === 'status' && e.from_status === LEAD_INVALID) { invalid.delete(e.lead_id); continue; }
    steps.push(e);
  }
  for (const e of [...steps,...invalid.values()]) {
    const m: ConversionMetric | undefined = e.action === 'claim' ? 'claim' : e.action === 'status' ? STATUS_METRIC[e.to_status] : undefined;
    if (!m) continue;
    const k = `${m}|${e.lead_id}`;
    if (!seen.has(k)) { seen.add(k); total[m]++; }
    const pk = `${m}|${e.lead_id}|${e.actor}`;
    if (seen.has(pk)) continue;
    seen.add(pk);
    const p = people.get(e.actor) ?? zero();
    p[m]++;
    people.set(e.actor, p);
  }
  const by_person = [...people.entries()].map(([actor, c]) => ({ actor, ...c }))
    .sort((a, b) => CONVERSION_METRICS.reduce((n, m) => n + b[m], 0) - CONVERSION_METRICS.reduce((n, m) => n + a[m], 0) || a.actor.localeCompare(b.actor));
  const reasons = new Map<string,number>();
  for (const e of invalid.values()) {
    const label = e.invalid_reason || '未填';
    reasons.set(label,1 + (reasons.get(label) ?? 0));
  }
  return { total, by_person, invalid_reasons: [...reasons].map(([reason,n]) => ({reason,n})).sort((a,b) => b.n - a.n).slice(0,8) };
}

/** 同一批固定数字直出网页、下载和 Markdown，模型只写趋势解释。 */
function followupTable(data: WeeklyData) {
  const projects = data.project_progress, archive = data.conversion;
  const rows = MILESTONES.map((m) => [STAGE_LABEL[m],projects.this_week[m],projects.last_week[m]]);
  const recent = CONVERSION_METRICS.filter((m) => archive.this_week[m] || archive.last_week[m])
    .map((m) => [CONVERSION_LABEL[m],archive.this_week[m],archive.last_week[m]]);
  const note = '同一项目每一阶段只计一次。只统计当周人工确认、截至周末仍有效的进度，各阶段不相加。';
  const header = '日报项目跟进';
  const archiveNote = '历史档案单独统计。档案与项目可能属于同一客户，不能合计。';
  const html = (lines: (string|number)[][]) => '<table class="wk-table"><thead><tr><th>阶段</th><th>本周</th><th>上周</th></tr></thead><tbody>' +
    lines.map(([label,n,prior]) => `<tr><td>${label}</td><td class="wk-num">${n}</td><td>${prior}</td></tr>`).join('') + '</tbody></table>';
  const md = (lines: (string|number)[][]) => ['| 阶段 | 本周 | 上周 |','| --- | ---: | ---: |',
    ...lines.map((r) => '| ' + r.join(' | ') + ' |')].join('\n');
  return {
    html: `<section class="wk-sec"><h2>${header}</h2>${html(rows)}<p class="wk-meta">${note}</p>` +
      (recent.length ? `<h3>历史档案变化</h3>${html(recent)}<p class="wk-meta">${archiveNote}</p>` : '') + '</section>',
    markdown: `## ${header}\n\n${md(rows)}\n\n${note}` +
      (recent.length ? `\n\n### 历史档案变化\n\n${md(recent)}\n\n${archiveNote}` : ''),
  };
}

@Injectable()
export class WeeklyService {
  private readonly log = new Logger('weekly');
  constructor(private readonly db: ClickHouseService, private readonly llm: LlmService, private readonly strategy: StrategyService,
    private readonly digest: DigestService) {}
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
  async get(docId: string, version?: number): Promise<(WeeklyDoc & { markdown: string; data: string }) | undefined> {
    const v = version ? `AND version = ${Math.trunc(version)}` : '';
    const rows = await this.db.query<Row>(`SELECT doc_id, kind, period_start, period_end, title, headline, version, built_at, built_by, note, body_html, markdown, data
      FROM ${this.d}.weekly_reports WHERE doc_id = '${esc(docId)}' ${v} ORDER BY version DESC LIMIT 1`);
    return rows[0] ? { ...this.rowToMeta(rows[0]), body_html: String(rows[0].body_html), markdown: String(rows[0].markdown ?? ''), data: String(rows[0].data) } : undefined;
  }
  async versions(docId: string): Promise<WeeklyMeta[]> {
    const rows = await this.db.query<Row>(`SELECT doc_id, kind, period_start, period_end, title, headline, version, built_at, built_by, note FROM ${this.d}.weekly_reports WHERE doc_id = '${esc(docId)}' ORDER BY version DESC`);
    return rows.map((r) => this.rowToMeta(r));
  }

  // ---------- 数据 ----------
  /** 一周的结构化数据：趋势（与前一周对比）、团队采纳、线索转化、标注与改法。 */
  async weekData(range: { start: Date; end: Date }): Promise<WeeklyData> {
    const prev = { start: new Date(range.start.getTime() - 7 * DAY), end: range.start };
    const w = (col: string, r = range) => `${col} >= '${chDateTime(r.start)}' AND ${col} < '${chDateTime(r.end)}'`;
    const endLabel = bjDate(new Date(range.end.getTime() - 1)), startLabel = bjDate(range.start);
    const num = (v: unknown) => Number(v) || 0;

    // 趋势：新进的线索、卡片、建议，按赛道分；本周与上周对比
    const leadCounts = async (r: { start: Date; end: Date }) => this.db.query<Row>(`SELECT user_type, queue, track, count() AS n FROM ${this.d}.leads FINAL
      WHERE merged_into = '' AND suppressed = 0 AND ${w('first_seen', r)} GROUP BY user_type, queue, track`);
    const cardCounts = async (r: { start: Date; end: Date }) => this.db.query<Row>(`SELECT kind, track, count() AS n FROM ${this.d}.intel_cards FINAL WHERE ${w('created_at', r)} GROUP BY kind, track`);
    const suggCounts = async (r: { start: Date; end: Date }) => this.db.query<Row>(`SELECT track, verdict, count() AS n FROM ${this.d}.product_suggestions FINAL WHERE ${w('created_at', r)} GROUP BY track, verdict`);
    const sum = (rows: Row[], f: (r: Row) => boolean = () => true) => rows.filter(f).reduce((n, r) => n + num(r.n), 0);
    const [lc, lcPrev, cc, ccPrev, sc, scPrev] = await Promise.all([leadCounts(range), leadCounts(prev), cardCounts(range), cardCounts(prev), suggCounts(range), suggCounts(prev)]);
    const leadsSummary = (rows: Row[]) => ({
      b2b_priority: sum(rows, (r) => r.user_type === 'b2b' && r.queue === 'priority'), b2b_nurture: sum(rows, (r) => r.user_type === 'b2b' && r.queue === 'nurture'),
      individual: sum(rows, (r) => r.user_type === 'individual'), undetermined: sum(rows, (r) => r.user_type === 'undetermined'), all: sum(rows),
    });
    const byTrack = (rows: Row[]) => Object.entries(rows.reduce<Record<string, number>>((m, r) => { const k = String(r.track || '未归类'); m[k] = (m[k] ?? 0) + num(r.n); return m; }, {})).sort((a, b) => b[1] - a[1]).map(([track, n]) => ({ track, n }));
    const cardsSummary = (rows: Row[]) => Object.fromEntries(CARD_KINDS.map((k) => [k, sum(rows, (r) => r.kind === k)]));
    // 优先档案可以保留历史汇总，但绝不能作为已核验项目或引用来源交给周报模型。
    const [mentions, previousMentions] = await Promise.all([this.digest.externalMentions(range), this.digest.externalMentions(prev)]);

    // 团队采纳：这一周人处理过的卡片与建议（按处理时间），以及还压着没处理的
    const cardDecisions = await this.db.query<Row>(`SELECT kind, status, count() AS n, groupArray(5)(status_reason) AS reasons FROM ${this.d}.intel_cards FINAL WHERE decided_at IS NOT NULL AND ${w('decided_at')} GROUP BY kind, status`);
    const suggDecisions = await this.db.query<Row>(`SELECT status, count() AS n, groupArray(5)(status_reason) AS reasons FROM ${this.d}.product_suggestions FINAL WHERE reviewed_at IS NOT NULL AND ${w('reviewed_at')} GROUP BY status`);
    const backlog = await this.db.queryOne<Row>(`SELECT
        (SELECT count() FROM ${this.d}.intel_cards FINAL WHERE status IN ('待评估', '观察中') AND created_at < '${chDateTime(range.end)}') AS cards,
        (SELECT count() FROM ${this.d}.product_suggestions FINAL WHERE status = '待评审' AND created_at < '${chDateTime(range.end)}') AS suggestions`);
    const proposals = await this.db.query<Row>(`SELECT status, count() AS n FROM ${this.d}.change_proposals FINAL WHERE ${w('created_at')} GROUP BY status`);

    // 日报只在成员手动确认时写邮箱。先找两周内有动作的项目，再回读它们的历史；不读取项目快照、联系方式或成员地址。
    const human = `position(actor,'@') > 1 AND NOT startsWith(actor,'system:') AND action IN (${OUTREACH_STAGES.map((s) => `'${esc(s)}'`).join(',')})`;
    const history = this.db.query<ProjectEvent>(`SELECT opportunity_id, action, toUnixTimestamp64Milli(at) AS at_ms,
        toUInt8(${human}) AS human FROM ${this.d}.outreach_events
      WHERE at < '${chDateTime(range.end)}' AND (action='review' OR (${human}))
        AND opportunity_id IN (SELECT opportunity_id FROM ${this.d}.outreach_events
          WHERE ${w('at',{start:prev.start,end:range.end})} AND ${human})
      ORDER BY opportunity_id,at,revision`);
    const events = (r: { start: Date; end: Date }) => this.db.query<ProfileEvent>(
      `SELECT lead_id,action,from_status,to_status,actor,invalid_reason FROM ${this.d}.lead_events
        WHERE ${w('at', r)} AND action IN ('claim','status') ORDER BY at`);
    const [projects,evs,evsPrev] = await Promise.all([history,events(range),events(prev)]);
    const conv = conversionOf(evs), convPrev = conversionOf(evsPrev);

    // 标注与改法：这一周人改判了什么（按对象与字段），复盘据此提的改法与管理员的决定
    const annotations = await this.db.query<Row>(`SELECT target_type, field, count() AS n, uniqExact(annotator_email) AS people FROM ${this.d}.annotations WHERE ${w('created_at')} GROUP BY target_type, field ORDER BY n DESC LIMIT 20`);
    const strategyChanges = await this.db.query<Row>(`SELECT title, reason, status, decided_by, created_by FROM ${this.d}.proposals FINAL WHERE ${w('created_at')} OR ${w('updated_at')} ORDER BY created_at DESC LIMIT 20`);

    return {
      period: { start: startLabel, end: endLabel, label: `${mdLabel(startLabel)} ～ ${mdLabel(endLabel)}` },
      trends: {
        leads: { this_week: leadsSummary(lc), last_week: leadsSummary(lcPrev), by_track: byTrack(lc) },
        cards: { this_week: cardsSummary(cc), last_week: cardsSummary(ccPrev), by_track: byTrack(cc) },
        suggestions: { this_week: sum(sc), last_week: sum(scPrev), by_track: byTrack(sc), by_verdict: Object.fromEntries(sc.map((r) => [String(r.verdict), num(r.n)])) },
        wizstar_mentions: { this_week: mentions.length, last_week: previousMentions.length },
      },
      external_mentions: mentions.slice(0,5).map((m) => ({ url:m.urls[0],summary:m.summary || m.title })),
      adoption: {
        cards: cardDecisions.map((r) => ({ kind: String(r.kind), status: String(r.status), n: num(r.n), reasons: (r.reasons as string[] ?? []).filter(Boolean) })),
        suggestions: suggDecisions.map((r) => ({ status: String(r.status), n: num(r.n), reasons: (r.reasons as string[] ?? []).filter(Boolean) })),
        backlog: { cards: num(backlog?.cards), suggestions: num(backlog?.suggestions) },
        capability_proposals: Object.fromEntries(proposals.map((r) => [String(r.status), num(r.n)])),
      },
      project_progress: { this_week: projectProgress(projects,range), last_week: projectProgress(projects,prev) },
      conversion: {
        this_week: conv.total, last_week: convPrev.total, by_person: conv.by_person, labels: CONVERSION_LABEL,
        invalid_reasons: conv.invalid_reasons,
      },
      annotations: {
        by_field: annotations.map((r) => ({ target_type: String(r.target_type), field: String(r.field), n: num(r.n), people: num(r.people) })),
        strategy_changes: strategyChanges.map((r) => ({ title: String(r.title), reason: String(r.reason).slice(0, 200), status: String(r.status), decided_by: String(r.decided_by), created_by: String(r.created_by) })),
      },
    };
  }

  /** 这一周有没有任何可写的东西（全空就不写周报）。 */
  static hasData(d: WeeklyData): boolean {
    const t = d.trends as { leads: { this_week: { all: number } }; cards: { this_week: Record<string, number> }; suggestions: { this_week: number }; wizstar_mentions: { this_week: number } };
    const c = d.conversion.this_week;
    const a = d.annotations as { by_field: unknown[]; strategy_changes: unknown[] };
    return MILESTONES.some((s) => d.project_progress.this_week[s] > 0) ||
      t.leads.this_week.all + Object.values(t.cards.this_week).reduce((n, x) => n + x, 0) + t.suggestions.this_week + t.wizstar_mentions.this_week
      + CONVERSION_METRICS.reduce((n, m) => n + c[m], 0) + a.by_field.length + a.strategy_changes.length > 0;
  }

  // ---------- 生成 ----------
  private async write(data: WeeklyData): Promise<{ title: string; headline: string; body_html: string; markdown: string; notes: string[] }> {
    const system = await this.strategy.prompt('weekly');
    // 个人操作记录留作本地核对，不交给外部模型生成按人排行榜。
    const user = JSON.stringify(data,(key,value) => {
      if (['by_person','created_by','decided_by','url','urls'].includes(key)) return undefined;
      return typeof value === 'string' && !['start','end'].includes(key) ? publicSnippet(value) : value;
    });
    let r = await this.llm.object(WeeklySchema, system, user, { maxOutputTokens: 32000, task: 'weekly', thinking: EFFORT_MID });
    // 开着思考时思考可能吃光输出额度：正文为空就关掉思考再来一次
    if (!r.value.body_html.trim()) r = await this.llm.object(WeeklySchema, system, user, { maxOutputTokens: 32000, task: 'weekly', thinking: 'off' });
    if (!r.value.body_html.trim()) throw new Error('周报正文为空（模型输出可能被截断），不保存');
    const { urls, quotes } = evidenceOf(data);
    const clean = sanitizeWeeklyHtml(r.value.body_html, { allowedUrls: urls, quoteCorpus: quotes });
    if (clean.html.length < 200) throw new Error('周报正文清理后过短，不保存');
    const md = sanitizeMarkdownLinks(r.value.markdown.trim(), urls);
    const notes: string[] = [];
    if (clean.removed_links.length + md.removed) notes.push(`去掉 ${clean.removed_links.length + md.removed} 个输入里没有的链接`);
    if (clean.removed_quotes) notes.push(`删掉 ${clean.removed_quotes} 段找不到出处的引用`);
    const report = followupTable(data);
    // 原文可能含账号标识。不给模型链接，由程序按与摘要一致的顺序附上已核实的出处。
    if (data.external_mentions.length) {
      const html = data.external_mentions.map(({url,summary}) => {
        const href = new URL(url).href.replaceAll('&','&amp;').replaceAll('"','&quot;');
        const label = summary.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
        return `<li><a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a></li>`;
      });
      const links = data.external_mentions.map(({url,summary}) => {
        const href = new URL(url).href.replaceAll('(', '%28').replaceAll(')', '%29');
        const label = summary.replace(/[\\[\]*_<>\x60]/g, (ch) => '\\' + ch);
        return '- [' + label + '](' + href + ')';
      });
      report.html += '<section class="wk-sec"><h2>外部提及原文</h2><ul>' + html.join('') + '</ul></section>';
      report.markdown += '\n\n## 外部提及原文\n\n' + links.join('\n');
    }
    return { title: r.value.title.trim().slice(0, 200), headline: r.value.headline.trim().slice(0, 200),
      body_html: clean.html + report.html, markdown: (md.markdown.trim() + '\n\n' + report.markdown).trim(), notes };
  }

  private async save(docId: string, kind: WeeklyKind, range: { start: Date; end: Date }, doc: { title: string; headline: string; body_html: string; markdown: string }, data: unknown, note: string, by: string): Promise<WeeklyMeta> {
    const cur = await this.versions(docId);
    const version = (cur[0]?.version ?? 0) + 1;
    await this.db.insert('weekly_reports', [{ doc_id: docId, version, kind, period_start: bjDate(range.start), period_end: bjDate(new Date(range.end.getTime() - 1)), title: doc.title, headline: doc.headline,
      body_html: doc.body_html, markdown: doc.markdown, data: JSON.stringify(data), note, built_by: by, built_at: new Date() }]);
    return (await this.versions(docId))[0];
  }

  /** 生成一周的周报。weekStart 不给就是刚过去的那一周；已经有了且没传 force 就跳过。 */
  async build(o: { weekStart?: string; force?: boolean; by?: string; day?: Date } = {}): Promise<Record<string, unknown>> {
    const range = o.weekStart ? weekRangeOf(o.weekStart) : weekRange(o.day);
    const docId = weekDocId(range.start);
    if (!o.force && (await this.versions(docId)).length) return { skipped: 'exists', doc_id: docId };
    const data = await this.weekData(range);
    if (!WeeklyService.hasData(data)) return { skipped: 'no data', doc_id: docId };
    const w = await this.write(data);
    const title = w.title || `Wizstar 雷达周报 · ${data.period.label}`;
    const meta = await this.save(docId, 'weekly', range, { ...w, title }, data, w.notes.join('；') || (o.force ? '重新生成' : ''), o.by ?? 'system');
    this.log.log(`周报 ${docId} v${meta.version} 已生成`);
    return { doc_id: docId, version: meta.version, headline: meta.headline, notes: w.notes };
  }

  /** 刚过去那一周的周报（给数字员工；那一周还没出就是 undefined，不拿更早的凑）。 */
  async latestWeek(now = new Date()): Promise<(WeeklyDoc & { markdown: string; data: string }) | undefined> {
    return this.get(weekDocId(weekRange(now).start));
  }

  // ---------- 改稿 ----------
  /** 管理员改稿：正文走同一套清理（链接只要是 http(s) 就行，改稿人可以加新链接），存成新版本；Markdown 版沿用上一版。 */
  async saveEdit(docId: string, input: { body_html: string; title?: string; headline?: string; note: string }, by: string): Promise<WeeklyMeta> {
    const cur = await this.get(docId);
    if (!cur) throw new Error('没有这份周报');
    const clean = sanitizeWeeklyHtml(input.body_html);
    if (clean.html.length < 20) throw new Error('正文清理后是空的');
    const start = new Date(`${cur.period_start}T00:00:00Z`).getTime() - BJ_OFFSET_MS;
    return this.save(docId, cur.kind, { start: new Date(start), end: new Date(new Date(`${cur.period_end}T00:00:00Z`).getTime() - BJ_OFFSET_MS + DAY) },
      { title: input.title ?? cur.title, headline: input.headline ?? cur.headline, body_html: clean.html, markdown: cur.markdown }, JSON.parse(cur.data || '{}'), input.note || '改稿', by);
  }
}
