// 线索的人工操作与读取：列表、详情、领取、改状态、合并、屏蔽、标注、证据库与补充来源。判定与合并的模型部分在 LeadJudgeService。
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  LEAD_INVALID, LEAD_LOCKABLE_FIELDS, LEVELS, MODEL_TIERS, ORG_TYPES, USER_TYPES, can, queueOf, statusesFor,
  type Annotation, type AnnotationBody, type EvidenceAddBody, type EvidenceItem, type Lead, type LeadDetailView, type LeadEvidence, type LeadListQuery, type LeadListView,
  type LeadStatusBody, type Permission,
} from '@medo-radar/shared';
import type { z } from 'zod';
import { AnalyticsService } from '../analytics/analytics.service';
import type { Row } from '../clickhouse/clickhouse.service';
import { readCapped, safeFetch } from '../common/safe-fetch';
import { esc, stripTags } from '../common/util';
import type { MemberCtx } from '../http/roles';
import { LeadJudgeService, evidenceId, platformOfUrl, sourceLabelOf } from './lead-judge.service';
import { LEAD_TRACKS, compareLeads, isSuppressed, normDomain, similarName, suppressSetOf, urlHash } from './lead-rules';
import { buildLeadTimeline, extractDuplicateDecisionTarget } from './lead-state';
import { LeadStore } from './lead.store';

type ListQuery = z.infer<typeof LeadListQuery>;
const FACETS = ['user_type', 'track', 'country', 'platform', 'org_type', 'fit', 'intent', 'reachability', 'queue', 'status', 'owner', 'support'] as const;
const TRUE_VALUES = ['1', 'true', 'yes', '是', '无关'];
const MAX_PAGE_BYTES = 2_000_000;

/** 补充来源抓到的页面：只取标题和正文片段 */
export function extractPage(html: string): { title: string; text: string } {
  const pick = (re: RegExp) => stripTags(re.exec(html)?.[1] ?? '').replace(/\s+/g, ' ').trim();
  const title = pick(/<title[^>]*>([\s\S]*?)<\/title>/i) || pick(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i);
  const desc = pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i);
  const body = stripTags(html.replace(/<(script|style|noscript|svg|head|template)[\s\S]*?<\/\1>/gi, ' ')).replace(/\s+/g, ' ').trim();
  return { title: title.slice(0, 300), text: [desc, body].filter(Boolean).join(' ').slice(0, 2000) };
}
export async function fetchPage(url: string): Promise<{ title: string; text: string }> {
  const r = await safeFetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; WizstarRadar/1.0)', accept: 'text/html,application/xhtml+xml,text/plain' }, timeoutMs: 15_000 });
  if (!r.ok) { await r.body?.cancel().catch(() => undefined); throw new Error(`抓取失败：HTTP ${r.status}`); }
  const ct = r.headers.get('content-type') ?? '';
  if (ct && !/html|text\/plain|xml/i.test(ct)) { await r.body?.cancel().catch(() => undefined); throw new Error('不是网页'); }
  return extractPage(await readCapped(r, MAX_PAGE_BYTES));
}

/** 补充来源的证据类型：能从链接看出来的先填，重判时模型会改 */
function guessKind(url: string, lead: Lead): string {
  const host = platformOfUrl(url);
  if (host.endsWith('linkedin.com')) return /\/(company|in)\//.test(url) ? 'LinkedIn 资料' : '帖子';
  if (/(facebook|instagram|tiktok|youtube|x|twitter)\.com$/.test(host)) return '社媒主页';
  if (lead.domain && normDomain(host) === lead.domain) return '官网';
  return '';
}

@Injectable()
export class LeadsService {
  /** 测试里替换成不出网的实现 */
  fetcher = fetchPage;
  constructor(private readonly store: LeadStore, private readonly judge: LeadJudgeService, private readonly analytics: AnalyticsService) {}

  // ---------- 读 ----------
  async list(q: ListQuery): Promise<LeadListView> {
    const all = await this.store.activeLeads();
    const match = (l: Lead, skip?: string) => (
      (skip === 'user_type' || !q.user_type || l.user_type === q.user_type)
      && (skip === 'track' || !q.track || l.track === q.track || l.tracks.includes(q.track))
      && (skip === 'country' || !q.country || l.country === q.country)
      && (skip === 'platform' || !q.platform || l.platforms.some((p) => p.toLowerCase() === q.platform!.toLowerCase()))
      && (skip === 'org_type' || !q.org_type || l.org_type === q.org_type)
      && (skip === 'fit' || !q.fit || l.fit === q.fit) && (skip === 'intent' || !q.intent || l.intent === q.intent) && (skip === 'reachability' || !q.reachability || l.reachability === q.reachability)
      && (skip === 'queue' || !q.queue || l.queue === q.queue) && (skip === 'status' || !q.status || l.status === q.status)
      && (skip === 'owner' || !q.owner || (q.owner === '-' ? !l.owner_email : l.owner_email === q.owner))
      && (skip === 'support' || !q.support || l.wizstar_support.some((s) => s.status === q.support))
      && (!q.q || [l.name, l.domain, l.reason, l.scene, ...l.profile_urls].some((s) => s.toLowerCase().includes(q.q!.toLowerCase())))
    );
    const items = all.filter((l) => match(l)).sort(compareLeads);
    const facets: LeadListView['facets'] = {};
    for (const f of FACETS) {
      const counts = new Map<string, number>();
      for (const l of all) {
        if (!match(l, f)) continue;
        const vals = f === 'platform' ? l.platforms : f === 'support' ? [...new Set(l.wizstar_support.map((s) => s.status))] : f === 'owner' ? [l.owner_email || '-'] : f === 'track' ? (l.tracks.length ? l.tracks : [l.track]) : [String(l[f] ?? '')];
        for (const v of vals) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
      }
      facets[f] = [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count);
    }
    return { items: items.slice(q.offset, q.offset + q.limit), total: items.length, facets };
  }

  async detail(id: string): Promise<LeadDetailView> {
    const lead = await this.mustLead(id);
    const [evidence, events, annotations, active] = await Promise.all([this.store.evidence([id]), this.store.events(id), this.store.leadAnnotations(id), this.store.activeLeads()]);
    const titles = await this.mentionTitles(evidence.map((e) => e.mention_id));
    const ev = evidence.map((e) => ({ ...e, title: e.title || titles.get(e.mention_id) || '' }));
    const decided = new Set<string>();
    for (const a of annotations) {
      const d = extractDuplicateDecisionTarget(a);
      if (d?.decided) decided.add(d.otherId);
    }
    const theirs = await this.store.annotations('lead', active.map((l) => l.lead_id), 5000);
    for (const a of theirs) {
      const d = extractDuplicateDecisionTarget(a);
      if (d?.decided && d.otherId === id) decided.add(a.target_id);
    }
    const duplicates = lead.merged_into || lead.suppressed ? [] : active.filter((l) => l.lead_id !== id && !decided.has(l.lead_id) && similarName(l.name, lead.name));
    const people = active.filter((l) => l.company_lead_id === id);
    const timeline = buildLeadTimeline(ev, events);
    return { lead, evidence: ev, events, annotations, people, duplicates, timeline };
  }

  // ---------- 流转 ----------
  async claim(id: string, m: MemberCtx): Promise<Lead> {
    const lead = await this.mustActive(id);
    if (lead.owner_email === m.email) return lead;
    if (lead.owner_email) throw new ConflictException(`已被 ${lead.owner_email} 领取`);
    const [saved] = await this.store.saveLeads([{ ...lead, owner_email: m.email, claimed_at: nowCh() }]);
    await this.store.addEvents([{ lead_id: id, action: 'claim', from_status: lead.status, to_status: lead.status, invalid_reason: '', note: '', actor: m.email }]);
    return saved;
  }

  async setStatus(id: string, b: z.infer<typeof LeadStatusBody>, m: MemberCtx): Promise<Lead> {
    const lead = await this.mustActive(id);
    if (!statusesFor(lead.user_type).includes(b.status)) throw new BadRequestException(`「${b.status}」不是${lead.user_type === 'individual' ? '个人用户' : 'B 端'}线索的状态`);
    const invalid = b.status === LEAD_INVALID;
    const next: Lead = {
      ...lead, status: b.status, invalid_reason: invalid ? b.invalid_reason ?? '' : '', invalid_note: invalid ? b.invalid_note : '',
      locked_fields: lead.locked_fields.includes('status') ? lead.locked_fields : [...lead.locked_fields, 'status'],
    };
    const [saved] = await this.store.saveLeads([next]);
    await this.store.addEvents([{ lead_id: id, action: 'status', from_status: lead.status, to_status: b.status, invalid_reason: next.invalid_reason, note: next.invalid_note, actor: m.email }]);
    if (invalid) await this.store.addAnnotation({ ...this.leadMeta(lead), target_type: 'lead', target_id: id, field: 'invalid_reason', model_value: '', human_value: next.invalid_reason, annotator_email: m.email, note: next.invalid_note, source_id: await this.sourceOf(id) });
    return saved;
  }

  async merge(keep: string, ids: string[], m: MemberCtx): Promise<Lead> {
    const all = await this.store.leadsByIds([keep, ...ids]);
    for (const id of [keep, ...ids]) {
      const l = all.find((x) => x.lead_id === id);
      if (!l) throw new NotFoundException(`没有档案 ${id}`);
      if (l.merged_into || l.suppressed) throw new BadRequestException(`档案 ${id} 已被合并或屏蔽`);
    }
    if (ids.every((x) => x === keep)) throw new BadRequestException('至少选一个要并进来的档案');
    const lead = await this.judge.merge(keep, ids, m.email);
    const k = all.find((x) => x.lead_id === keep)!;
    for (const id of ids.filter((x) => x !== keep)) await this.store.addAnnotation({ ...this.leadMeta(k), target_type: 'lead', target_id: keep, field: 'duplicate', model_value: '', human_value: `是:${id}`, annotator_email: m.email, note: '', source_id: '' });
    return lead;
  }

  async suppress(id: string, suppressed: boolean, note: string, m: MemberCtx): Promise<void> {
    const lead = await this.mustLead(id);
    await this.store.saveLeads([{ ...lead, suppressed }]);
    await this.store.addEvents([{ lead_id: id, action: 'suppress', from_status: lead.status, to_status: lead.status, invalid_reason: '', note: `${suppressed ? '屏蔽' : '取消屏蔽'}${note ? `：${note}` : ''}`, actor: m.email }]);
  }

  // ---------- 标注 ----------
  async annotate(b: z.infer<typeof AnnotationBody>, m: MemberCtx): Promise<Annotation> {
    const need = await this.annotationPermission(b.target_type, b.target_id);
    if (need && !can(m.role, need)) throw new ForbiddenException('没有权限');
    const base = { target_type: b.target_type, target_id: b.target_id, field: b.field, human_value: b.human_value, annotator_email: m.email, note: b.note };
    if (b.target_type === 'lead') return this.annotateLead(b, base);
    if (b.target_type === 'evidence') return this.annotateEvidence(b, base);
    if (b.target_type === 'mention') return this.annotateMention(b, base);
    const meta = await this.judgedMeta(b.target_type, b.target_id);
    return this.store.addAnnotation({ ...base, model_value: '', source_id: '', ...meta });
  }

  async annotations(targetType: string, targetId: string): Promise<Annotation[]> {
    return this.store.annotations(targetType, targetId ? [targetId] : null);
  }

  private async annotationPermission(type: string, id: string): Promise<Permission | null> {
    if (type === 'lead' || type === 'evidence') return 'lead_write';
    if (type === 'suggestion') return 'product_review';
    if (type === 'capability_diff') return 'baseline_write';
    if (type === 'card') {
      const rows = await this.store.db.query<{ kind: string }>(`SELECT kind FROM ${this.store.d}.intel_cards FINAL WHERE card_id = '${esc(id)}'`);
      if (!rows.length) throw new NotFoundException(`没有卡片 ${id}`);
      return rows[0].kind === 'narrative' ? 'narrative_card' : 'product_review';
    }
    return null;
  }

  private async annotateLead(b: z.infer<typeof AnnotationBody>, base: Pick<Annotation, 'target_type' | 'target_id' | 'field' | 'human_value' | 'annotator_email' | 'note'>): Promise<Annotation> {
    const lead = await this.mustLead(b.target_id);
    const lockable = (LEAD_LOCKABLE_FIELDS as readonly string[]).includes(b.field);
    if (lockable) this.checkLeadValue(b.field, b.human_value);
    // 已经被人改过的字段，模型原值取第一次改判时记下的快照
    const prior = lead.locked_fields.includes(b.field) ? (await this.store.annotations('lead', [lead.lead_id])).filter((a) => a.field === b.field).at(-1)?.model_value : undefined;
    const modelValue = prior ?? (lockable ? String((lead as Record<string, unknown>)[b.field] ?? '') : '');
    const a = await this.store.addAnnotation({ ...base, ...this.leadMeta(lead), model_value: modelValue, source_id: await this.sourceOf(lead.lead_id) });
    if (lockable) {
      const next = { ...lead, [b.field]: b.human_value, locked_fields: lead.locked_fields.includes(b.field) ? lead.locked_fields : [...lead.locked_fields, b.field] } as Lead;
      next.queue = queueOf(next);
      await this.judge.prepareManualPriority(next, lead.queue);
      await this.store.saveLeads([next]);
      if (next.draft && next.draft !== lead.draft) {
        await this.store.addEvents([{ lead_id: next.lead_id, action: 'draft', from_status: next.status, to_status: next.status, invalid_reason: '', note: `${next.draft_channel} 草稿已生成`, actor: 'system' }]);
      }
    }
    return a;
  }

  private checkLeadValue(field: string, v: string): void {
    const allowed: Record<string, readonly string[]> = { user_type: USER_TYPES, fit: LEVELS, intent: LEVELS, reachability: LEVELS, org_type: ORG_TYPES, track: LEAD_TRACKS };
    if (allowed[field] && !allowed[field].includes(v)) throw new BadRequestException(`${field} 只能是 ${allowed[field].join(' / ')}`);
    if (!v.trim()) throw new BadRequestException('改判值不能为空');
  }

  private async annotateEvidence(b: z.infer<typeof AnnotationBody>, base: Pick<Annotation, 'target_type' | 'target_id' | 'field' | 'human_value' | 'annotator_email' | 'note'>): Promise<Annotation> {
    const i = b.target_id.lastIndexOf(':');
    const leadId = b.target_id.slice(0, i), hash = b.target_id.slice(i + 1);
    const ev = (await this.store.evidence([leadId])).find((e) => e.url_hash === hash);
    if (!ev) throw new NotFoundException(`没有证据 ${b.target_id}`);
    const lead = await this.mustLead(leadId);
    const isIrrelevant = b.field === 'irrelevant';
    const a = await this.store.addAnnotation({ ...base, ...this.leadMeta(lead), model_value: isIrrelevant ? (ev.irrelevant ? '1' : '0') : '', source_id: await this.sourceOf(leadId) });
    if (isIrrelevant) await this.store.saveEvidence([{ ...ev, irrelevant: TRUE_VALUES.includes(b.human_value.trim().toLowerCase()) }]);
    return a;
  }

  /** 内容的相关、有用、信号类型改判同时写 label_overrides，内容表的读取照常让人工值优先 */
  private async annotateMention(b: z.infer<typeof AnnotationBody>, base: Pick<Annotation, 'target_type' | 'target_id' | 'field' | 'human_value' | 'annotator_email' | 'note'>): Promise<Annotation> {
    const i = b.target_id.indexOf(':');
    if (i <= 0) throw new BadRequestException('mention 的 target_id 是 platform:external_id');
    const platform = b.target_id.slice(0, i), external_id = b.target_id.slice(i + 1);
    const rows = await this.store.db.query(`SELECT * FROM ${this.analytics.labeledViewSql()} AS v WHERE platform = '${esc(platform)}' AND external_id = '${esc(external_id)}'`);
    const v = rows[0] ?? {};
    const col = b.field === 'signal_type' ? 'signal_type' : b.field === 'relevant' || b.field === 'useful' || b.field === 'track' ? b.field : '';
    const a = await this.store.addAnnotation({
      ...base, model_value: col ? String(v[col] ?? '') : '', prompt_version: String(v.prompt_version ?? ''), model_tier: v.model ? 'fast' : '', track: String(v.track ?? ''), user_type: '', source_id: '',
    });
    if (b.field === 'relevant' || b.field === 'useful' || b.field === 'signal_type') {
      const value = b.field === 'signal_type' ? b.human_value : TRUE_VALUES.includes(b.human_value.trim().toLowerCase()) ? '1' : '0';
      await this.store.db.insert('label_overrides', [{ platform, external_id, field: b.field, value, updated_by: base.annotator_email, updated_at: new Date() }]);
    }
    return a;
  }

  private async judgedMeta(type: string, id: string): Promise<Pick<Annotation, 'prompt_version' | 'model_tier' | 'track' | 'user_type'>> {
    const table = type === 'card' ? ['intel_cards', 'card_id', 'track'] : type === 'suggestion' ? ['product_suggestions', 'suggestion_id', 'track'] : type === 'capability_diff' ? ['change_proposals', 'proposal_id', "''"] : null;
    if (!table) return { prompt_version: '', model_tier: '', track: '', user_type: '' };
    const rows = await this.store.db.query(`SELECT judged_by, ${table[0] === 'change_proposals' ? "''" : 'prompt_version'} AS prompt_version, ${table[2]} AS track FROM ${this.store.d}.${table[0]} FINAL WHERE ${table[1]} = '${esc(id)}'`);
    if (!rows.length) throw new NotFoundException(`没有 ${type} ${id}`);
    return { prompt_version: String(rows[0].prompt_version ?? ''), model_tier: tierOf(String(rows[0].judged_by ?? '')), track: String(rows[0].track ?? ''), user_type: '' };
  }

  private leadMeta(l: Lead): Pick<Annotation, 'prompt_version' | 'model_tier' | 'track' | 'user_type'> {
    return { prompt_version: l.prompt_version, model_tier: tierOf(l.judged_by), track: l.track, user_type: l.user_type };
  }

  /** 档案最早一条来自内容表的证据的信源 */
  private async sourceOf(leadId: string): Promise<string> {
    const rows = await this.store.db.query<{ s: string }>(`SELECT m.source_id AS s FROM ${this.store.d}.mentions AS m
      INNER JOIN (SELECT mention_id FROM ${this.store.d}.lead_evidence FINAL WHERE lead_id = '${esc(leadId)}' AND mention_id != '') AS e ON concat(m.platform, ':', m.external_id) = e.mention_id
      ORDER BY m.published_at LIMIT 1`);
    return rows[0]?.s ?? '';
  }

  // ---------- 证据库 ----------
  async evidenceList(q: Record<string, string>): Promise<EvidenceItem[]> {
    const days = clampInt(q.days, 30, 1, 3650), limit = clampInt(q.limit, 100, 1, 500);
    const d = this.store.d;
    const active = `(SELECT lead_id FROM ${d}.leads FINAL WHERE suppressed = 0 AND merged_into = '')`;
    const text = q.q ? esc(q.q) : '';
    if (q.lead_id) {
      const ev = await this.store.evidenceRows(`lead_id = '${esc(q.lead_id)}'${text ? ` AND (positionCaseInsensitive(excerpt, '${text}') > 0 OR positionCaseInsensitive(title, '${text}') > 0)` : ''}`, limit);
      const titles = await this.mentionTitles(ev.map((e) => e.mention_id));
      return ev.map((e) => evidenceItem(e, titles.get(e.mention_id))).filter((e) => (!q.platform || e.platform === q.platform) && (!q.source_label || e.source_label === q.source_label));
    }
    const le = (await this.store.evidenceRows(`mention_id = '' AND lead_id IN ${active} AND coalesce(observed_at, updated_at) >= now() - INTERVAL ${days} DAY${text ? ` AND (positionCaseInsensitive(excerpt, '${text}') > 0 OR positionCaseInsensitive(title, '${text}') > 0)` : ''}`, limit))
      .map((e) => evidenceItem(e)).filter((e) => (!q.platform || e.platform === q.platform) && (!q.source_label || e.source_label === q.source_label));
    const where = [`m.published_at >= now() - INTERVAL ${days} DAY`, 'v.relevant = 1'];
    if (q.platform) where.push(`m.platform = '${esc(q.platform)}'`);
    if (text) where.push(`(positionCaseInsensitive(m.text, '${text}') > 0 OR positionCaseInsensitive(m.title, '${text}') > 0 OR positionCaseInsensitive(v.summary_zh, '${text}') > 0)`);
    const rows = await this.store.db.query(`
      SELECT m.platform AS platform, m.external_id AS external_id, m.url AS url, m.title AS title, if(v.quote != '', v.quote, substring(m.text, 1, 300)) AS excerpt, v.source_role AS source_role,
             m.lang AS language, m.published_at AS observed_at, e.lid AS lead_id
      FROM ${d}.mentions AS m
      INNER JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      LEFT JOIN (SELECT mention_id, any(lead_id) AS lid FROM ${d}.lead_evidence FINAL WHERE mention_id != '' AND lead_id IN ${active} GROUP BY mention_id) AS e ON e.mention_id = concat(m.platform, ':', m.external_id)
      WHERE ${where.join(' AND ')}
      ORDER BY m.published_at DESC
      LIMIT 1 BY m.platform, m.external_id
      LIMIT ${limit}`);
    const mentions = rows.map((r): EvidenceItem => ({
      id: `${r.platform}:${r.external_id}`, origin: 'mention', url: String(r.url ?? ''), title: String(r.title ?? ''), excerpt: String(r.excerpt ?? ''), platform: String(r.platform ?? ''),
      source_label: sourceLabelOf(String(r.source_role ?? '')), language: String(r.language ?? ''), observed_at: r.observed_at ? String(r.observed_at) : null, lead_id: String(r.lead_id ?? ''),
      mention_id: `${r.platform}:${r.external_id}`, irrelevant: false,
    })).filter((e) => !q.source_label || e.source_label === q.source_label);
    return [...mentions, ...le].sort((a, b) => String(b.observed_at ?? '').localeCompare(String(a.observed_at ?? ''))).slice(0, limit);
  }

  /** 补充来源：抓页面标题和正文片段存成证据，再对这条线索立即重判一次 */
  async addEvidence(b: z.infer<typeof EvidenceAddBody>, m: MemberCtx): Promise<{ evidence: LeadEvidence; rejudged: boolean; error?: string }> {
    const lead = await this.mustActive(b.lead_id);
    if (isSuppressed({ urls: [b.url] }, suppressSetOf(await this.store.leads('suppressed = 1')))) throw new BadRequestException('这个链接属于已屏蔽的档案');
    let page: { title: string; text: string };
    try { page = await this.fetcher(b.url); } catch (e) { throw new BadRequestException(`抓不到这个页面：${(e as Error).message}`); }
    if (page.text.length < 30) throw new BadRequestException('页面没有可用的正文，没有入库');
    const hash = urlHash(b.url);
    const prev = (await this.store.evidence([lead.lead_id])).find((e) => e.url_hash === hash);
    const ev: LeadEvidence = {
      lead_id: lead.lead_id, url: b.url, url_hash: hash, mention_id: prev?.mention_id ?? '', title: page.title, excerpt: page.text, observed_at: nowCh(),
      kind: prev?.kind || guessKind(b.url, lead), signal: prev?.signal ?? '', source_label: prev?.source_label ?? '', language: prev?.language ?? '', added_by: m.email, irrelevant: false, updated_at: '',
    };
    await this.store.saveEvidence([ev]);
    await this.store.addEvents([{ lead_id: lead.lead_id, action: 'evidence', from_status: lead.status, to_status: lead.status, invalid_reason: '', note: `补充来源 ${b.url}${b.note ? `：${b.note}` : ''}`, actor: m.email }]);
    try {
      await this.judge.rejudgeLead(lead.lead_id);
    } catch (e) {
      return { evidence: ev, rejudged: false, error: `重判失败：${(e as Error).message}` };
    }
    return { evidence: (await this.store.evidence([lead.lead_id])).find((e) => e.url_hash === hash) ?? ev, rejudged: true };
  }

  // ---------- 工具 ----------
  private async mustLead(id: string): Promise<Lead> {
    const l = await this.store.lead(id);
    if (!l) throw new NotFoundException(`没有档案 ${id}`);
    return l;
  }
  private async mustActive(id: string): Promise<Lead> {
    const l = await this.mustLead(id);
    if (l.suppressed) throw new BadRequestException('档案已屏蔽');
    if (l.merged_into) throw new BadRequestException(`档案已并入 ${l.merged_into}`);
    return l;
  }
  private async mentionTitles(ids: string[]): Promise<Map<string, string>> {
    const keys = [...new Set(ids.filter(Boolean))].map((id) => { const i = id.indexOf(':'); return `('${esc(id.slice(0, i))}', '${esc(id.slice(i + 1))}')`; });
    if (!keys.length) return new Map();
    const rows = await this.store.db.query<Row>(`SELECT platform, external_id, if(title != '', title, substring(text, 1, 80)) AS t FROM ${this.store.d}.mentions WHERE (platform, external_id) IN (${keys.join(',')}) LIMIT 1 BY platform, external_id`);
    return new Map(rows.map((r) => [`${r.platform}:${r.external_id}`, String(r.t ?? '')]));
  }
}

const nowCh = () => new Date().toISOString().slice(0, 23).replace('T', ' ');
const tierOf = (judgedBy: string) => { const t = judgedBy.split(':')[0]; return (MODEL_TIERS as readonly string[]).includes(t) ? t : ''; };
const clampInt = (v: unknown, d: number, lo: number, hi: number) => { const n = Number(v); return Math.min(hi, Math.max(lo, Math.trunc(Number.isFinite(n) && v !== '' && v !== undefined ? n : d))); };
function evidenceItem(e: LeadEvidence, mentionTitle?: string): EvidenceItem {
  return {
    id: evidenceId(e), origin: 'lead_evidence', url: e.url, title: e.title || mentionTitle || '', excerpt: e.excerpt, platform: e.mention_id ? e.mention_id.slice(0, e.mention_id.indexOf(':')) : platformOfUrl(e.url),
    source_label: e.source_label, language: e.language, observed_at: e.observed_at, lead_id: e.lead_id, mention_id: e.mention_id, irrelevant: e.irrelevant,
  };
}
