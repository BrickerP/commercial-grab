// 线索的人工操作与读取：列表、详情、核查有效性、合并、屏蔽、标注、证据库与补充来源。判定与合并的模型部分在 LeadJudgeService。
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  LEAD_INVALID, LEAD_LOCKABLE_FIELDS, LEGACY_DRAFT_STATES, LEVELS, MODEL_TIERS, ORG_TYPES, SOURCE_ROLES, USER_TYPES, can, queueOf, statusesFor,
  type Annotation, type AnnotationBody, type EvidenceAddBody, type EvidenceItem, type Lead, type Profile, type LeadDetailView, type LeadEvidence, type LeadListQuery, type LeadListView,
  type LeadValidityBody, type LegacyDraftAuditItem, type LegacyDraftAuditView, type LegacyDraftState, type Permission, type ProjectCitation, type LeadRejudgeView,
} from '@medo-radar/shared';
import type { z } from 'zod';
import { AnalyticsService } from '../analytics/analytics.service';
import type { Row } from '../clickhouse/clickhouse.service';
import { readCapped, safeFetch } from '../common/safe-fetch';
import { esc, stripTags } from '../common/util';
import type { MemberCtx } from '../http/roles';
import { TasksService } from '../tasks/tasks.service';
import { LeadJudgeService, platformOfUrl, sourceLabelOf } from './lead-judge.service';
import { redactText } from '../collectors/monid';
import { LEAD_TRACKS, isSuppressed, legacyDraftProjection, normDomain, similarName, suppressSetOf, urlHash } from './lead-rules';
import { buildLeadTimeline, extractDuplicateDecisionTarget } from './lead-state';
import { LeadStore } from './lead.store';
import { OutreachStore } from './outreach.store';
import { includesQuote, publicUrl } from './outreach.rules';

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

export function profileOf(lead: Lead): Profile {
  const { business_contacts: _contacts, draft: _draft, draft_zh: _translation, draft_channel: _channel,
    draft_at: _at, draft_evidence_ids: _evidence, ...profile } = lead;
  return { ...profile, legacy_draft: legacyDraftProjection(lead) };
}

const citationContains = (citations: ProjectCitation[] | undefined, term: string) =>
  citations?.some((c) => [c.who,c.headline,...c.facts.flatMap((r) => [r.fact,r.quote,r.url])]
    .some((v) => v.toLowerCase().includes(term))) ?? false;

@Injectable()
export class LeadsService {
  /** 测试里替换成不出网的实现 */
  fetcher = fetchPage;
  constructor(private readonly store: LeadStore, private readonly judge: LeadJudgeService, private readonly analytics: AnalyticsService,
    private readonly outreach: OutreachStore, private readonly tasks: TasksService) {}

  /** 只复用日报仍允许查看的业务事实。原文与档案分别按确切的来源键和档案键关联，不能凭同名猜归属。 */
  private async citations(leadId = '') {
    const byOrigin = new Map<string,ProjectCitation[]>(), byProfile = new Map<string,ProjectCitation[]>();
    const rows = await this.outreach.eligible();
    for (const row of rows) {
      if (leadId && row.leadId !== leadId) continue;
      const { proposal, evidence, trace } = row.data;
      const facts = evidence.filter((v) => publicUrl(v.url) && trace.input.some((m) =>
        m.kind !== '搜索摘要' && m.url === v.url && includesQuote(m,v.quote)));
      if (!facts.length || !facts.some((v) => v.url === trace.input[0].url)) continue;
      const citation = { who: redactText(proposal.who), headline: redactText(proposal.headline),
        facts: facts.map(({fact,quote,url,publishedAt,fetchedAt}) => ({
          fact:redactText(fact), quote:redactText(quote), url, publishedAt, fetchedAt,
        })) };
      byOrigin.set(row.origin,[...(byOrigin.get(row.origin) ?? []),citation]);
      if (row.leadId) byProfile.set(row.leadId,[...(byProfile.get(row.leadId) ?? []),citation]);
    }
    return { byOrigin, byProfile };
  }

  // ---------- 读 ----------
  async list(q: ListQuery): Promise<LeadListView> {
    const [all,{byProfile}] = await Promise.all([this.store.activeLeads(),this.citations()]);
    const term = q.q?.trim().toLowerCase() ?? '';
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
      && (!term || [l.name, l.domain, l.reason, l.scene, ...l.profile_urls].some((s) => s.toLowerCase().includes(term))
        || citationContains(byProfile.get(l.lead_id),term))
    );
    // 核查从新信号开始。历史销售分级和平台排序不能让某些主体一直排在前面。
    const items = all.filter((l) => match(l)).sort((a,b) =>
      Number(a.status === LEAD_INVALID) - Number(b.status === LEAD_INVALID) ||
      b.last_signal_at.localeCompare(a.last_signal_at) || a.lead_id.localeCompare(b.lead_id));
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
    return { items: items.slice(q.offset, q.offset + q.limit).map((l) => ({
      ...profileOf(l), citations: byProfile.get(l.lead_id),
    })), total: items.length, facets };
  }

  async detail(id: string): Promise<LeadDetailView> {
    const lead = await this.mustLead(id);
    if (lead.suppressed || lead.merged_into) throw new NotFoundException('此档案已不可用');
    const [evidence, events, annotations, active] = await Promise.all([this.store.evidence([id]), this.store.events(id), this.store.leadAnnotations(id), this.store.activeLeads()]);
    const [originals,{byProfile}] = await Promise.all([this.mentionTexts(evidence.map((e) => e.mention_id)),this.citations(id)]);
    const ev = evidence.map((e) => {
      const original = originals.get(e.mention_id);
      return { ...e, kind: original?.kind === '搜索摘要' ? '搜索摘要' : e.kind,
        title: e.title || original?.title || '', excerpt: redactText(e.excerpt || original?.text || '') };
    });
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
    return { lead:{...profileOf(lead),citations:byProfile.get(id)}, evidence:ev, events, annotations,
      people:people.map(profileOf), duplicates:duplicates.map(profileOf), timeline };
  }

  /** 历史草稿只读审计：不写回、不回填，只返回状态与渠道标签，不返回草稿正文、证据编号或联系方式原值。 */
  async draftAudit(state = ''): Promise<LegacyDraftAuditView> {
    if (state && !(LEGACY_DRAFT_STATES as readonly string[]).includes(state)) throw new BadRequestException('未知草稿状态');
    const leads = await this.store.leads();
    const counts: Record<LegacyDraftState, number> = { none: 0, supported: 0, unverified_email: 0, isolated: 0 };
    const items: LegacyDraftAuditItem[] = [];
    for (const lead of leads) {
      const projection = legacyDraftProjection(lead);
      counts[projection.state]++;
      if (projection.state === 'none' || (state && projection.state !== state)) continue;
      items.push({ lead_id: lead.lead_id, contact_permission: lead.contact_permission, ...projection });
    }
    const rank: Record<string, number> = { isolated: 0, unverified_email: 1, supported: 2 };
    items.sort((a, b) => (rank[a.state] ?? 3) - (rank[b.state] ?? 3) || a.lead_id.localeCompare(b.lead_id));
    return { scanned: leads.length, total: items.length, counts, items };
  }

  /** 档案只能标记或撤销无效。撤销恢复上次人工状态，不能从这里推进项目。 */
  async validity(id: string, b: z.infer<typeof LeadValidityBody>, m: MemberCtx): Promise<Lead> {
    const lead = await this.mustActive(id);
    if ((lead.status === LEAD_INVALID) === b.invalid) return lead;
    const prior = b.invalid ? undefined : (await this.store.events(id)).reverse()
      .find((x) => x.action === 'status' && x.to_status === LEAD_INVALID && x.from_status !== LEAD_INVALID);
    const valid = statusesFor(lead.user_type);
    const status = b.invalid ? LEAD_INVALID : prior && valid.includes(prior.from_status) ? prior.from_status : valid[0];
    const next: Lead = {
      ...lead, status, invalid_reason: b.invalid ? b.invalid_reason ?? '' : '', invalid_note: b.invalid ? b.invalid_note : '',
      locked_fields: lead.locked_fields.includes('status') ? lead.locked_fields : [...lead.locked_fields, 'status'],
    };
    const [saved] = await this.store.saveLeads([next]);
    await this.store.addEvents([{ lead_id: id, action: 'status', from_status: lead.status, to_status: status,
      invalid_reason: next.invalid_reason, note: b.invalid ? next.invalid_note : '撤销无效标记', actor: m.email }]);
    await this.store.addAnnotation({ ...this.leadMeta(lead), target_type: 'lead', target_id: id, field: 'invalid_reason',
      model_value: lead.invalid_reason, human_value: next.invalid_reason, annotator_email: m.email,
      note: b.invalid ? next.invalid_note : '撤销无效标记', source_id: await this.sourceOf(id) });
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

  async suppress(id: string, note: string, m: MemberCtx): Promise<void> {
    const lead = await this.mustActive(id);
    // 先记录人工禁联，后续的档案重判即使拿到旧副本也不能解除屏蔽。
    await this.store.addEvents([{ lead_id: id, action: 'suppress', from_status: lead.status, to_status: 'suppressed',
      invalid_reason: '', note: `屏蔽：${note}`, actor: m.email }]);
    await this.store.saveLeads([{ ...lead, suppressed: true }]);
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
    const lead = await this.editable(b.target_id);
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
    const lead = await this.editable(leadId);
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
  /** 原文、档案证据和人工补充使用同一个时间范围和分页顺序。先筛选再分页，未判内容也可查。 */
  async evidenceList(q: Record<string, string>): Promise<EvidenceItem[]> {
    const d = this.store.d;
    const days = clampInt(q.days, 30, 1, 3650), limit = clampInt(q.limit, 100, 1, 500);
    const offset = clampInt(q.offset, 0, 0, 1_000_000);
    const where: string[] = [];
    // 领取、无效和屏蔽以人工事件为准，不能靠指定历史档案编号找回已屏蔽的关联。
    const [profiles,{byOrigin}] = await Promise.all([this.store.leads("merged_into=''"),this.citations(q.lead_id)]);
    const hidden = profiles.filter((p) => p.suppressed || p.status === LEAD_INVALID);
    if (q.lead_id && (!profiles.some((p) => p.lead_id === q.lead_id) || hidden.some((p) => p.lead_id === q.lead_id))) return [];
    const excluded = hidden.map((p) => `'${esc(p.lead_id)}'`).join(',');
    const blocked = suppressSetOf(hidden);
    const quoted = (s: Set<string>) => [...s].map((v) => `'${esc(v)}'`).join(',');
    const cited = (ids: Set<string>) => ids.size ? `(origin='mention' AND id IN (${quoted(ids)}))` : '0';
    const recommended = cited(new Set(byOrigin.keys()));
    const bound = "arrayExists(x -> x[4] = '0',bindings)";
    if (q.mode === 'featured') {
      // 内部规则行（历史 rule/* 标签也一样）不是模型判断或读者摘要，即使仍挂在有效档案上或被人工改过有用标记，也不能进入重点依据。
      // 未经回读的搜索摘要只是检索线索。只有仍可查看、能核对原话的项目才可以把它带进重点依据。
      where.push(`internal_rule = 0 AND (${recommended} OR (kind!='搜索摘要' AND (${bound} OR (relevant=1 AND useful=1))))`);
    }
    if (q.mode === 'projects') where.push(recommended);
    const priority = q.mode === 'featured' ? `multiIf(${recommended},0,${bound},1,2),` : '';
    if (blocked.domains.size) where.push(`lower(domainWithoutWWW(url)) NOT IN (${quoted(blocked.domains)})`);
    if (blocked.urls.size) {
      const hosts = new Set([...blocked.urls].map((v) => v.replace(/^https?:\/\//,'')));
      where.push(`lowerUTF8(replaceRegexpOne(replaceRegexpOne(cutQueryStringAndFragment(url),'^https?://(www[.])?',''),'/+$','')) NOT IN (${quoted(hosts)})`);
    }
    if (excluded) {
      const hiddenSources = `FROM ${d}.lead_evidence FINAL WHERE lead_id IN (${excluded})`;
      // 同一原文仍有有效引用时，仅返回有效的档案关系。失去全部可见关联的受限材料不以普通原文重新显示。
      where.push(`(notEmpty(bindings) OR (id NOT IN (SELECT mention_id ${hiddenSources} AND mention_id!='')
        AND url NOT IN (SELECT url ${hiddenSources} AND url!='')))`);
    }
    if (q.days !== 'all' && (!q.lead_id || q.days)) where.push(`sort_at >= now() - INTERVAL ${days} DAY`);
    if (q.mode === 'relevant' || q.mode === 'useful') where.push('relevant = 1');
    if (q.mode === 'useful') where.push('useful = 1');
    if (q.mode === 'profile' || q.lead_id) where.push('notEmpty(bindings)');
    if (q.mode === 'manual') where.push("arrayExists(x -> x[6] = '1', bindings)");
    if (q.q) {
      const query = String(q.q).trim().toLowerCase();
      const term = esc(query);
      const matched = new Set([...byOrigin].filter(([,refs]) => citationContains(refs,query)).map(([id]) => id));
      where.push(`(positionCaseInsensitiveUTF8(concat(title,' ',excerpt,' ',summary,' ',url),'${term}') > 0
        OR arrayExists(x -> positionCaseInsensitiveUTF8(x[3], '${term}') > 0, bindings) OR ${cited(matched)})`);
    }
    if (q.platform) where.push(`platform = '${esc(q.platform)}'`);
    if (q.signal_type) where.push(`signal = '${esc(q.signal_type)}'`);
    if (q.source_id) where.push(`source_id = '${esc(q.source_id)}'`);
    if (q.product) where.push(`(brand = '${esc(q.product)}' OR has(products,'${esc(q.product)}'))`);
    if (q.source_label) {
      const roles = [q.source_label,...SOURCE_ROLES.filter((v) => sourceLabelOf(v) === q.source_label)];
      where.push(`role IN (${roles.map((r) => `'${esc(r)}'`).join(',')})`);
    }
    // 同一条原文可能被多个档案引用，纠错必须使用具体档案和网址的组合键。
    // 关联数组的列依次为档案、网址摘要、名称、无关标志、出处、是否人工补充。
    const rows = await this.store.db.query<Row>(`
      WITH attached AS (
        SELECT e.mention_id AS mid, e.url AS link, e.title AS heading, e.excerpt AS body, e.language AS lang,
          e.observed_at AS observed, e.updated_at AS recorded, e.signal AS signal_name, e.kind AS material_kind,
          [e.lead_id, e.url_hash, if(empty(l.name),l.domain,l.name),toString(e.irrelevant),e.source_label,
            toString(toUInt8(notEmpty(e.added_by) AND NOT startsWith(e.added_by,'system')))] AS binding
        FROM (SELECT * FROM ${d}.lead_evidence FINAL) AS e
        INNER JOIN (SELECT lead_id,name,domain FROM ${d}.leads FINAL
          WHERE merged_into='' ${excluded ? `AND lead_id NOT IN (${excluded})` : ''}
            ${q.lead_id ? `AND lead_id='${esc(q.lead_id)}'` : ''}) AS l ON e.lead_id=l.lead_id
      )
      SELECT * EXCEPT (brand,products,source_id,sort_at,internal_rule)
      FROM (
        SELECT concat(m.platform,':',m.external_id) AS id, 'mention' AS origin, m.url AS url, m.title AS title,
          m.text AS excerpt, m.platform AS platform, m.lang AS language, m.source_id AS source_id,
          if(m.published_at >= toDateTime('2000-01-01 00:00:00','UTC') AND m.published_at < m.fetched_at,
            toString(m.published_at),'') AS observed_at, toString(m.fetched_at) AS captured_at,
          if(empty(observed_at),m.fetched_at,m.published_at) AS sort_at,
          v.brand AS brand, v.products AS products, v.summary_zh AS summary, a.bindings AS bindings,
          coalesce(nullIf(h.mark_role,''),nullIf(v.source_role,''),if(m.kind='搜索摘要','',a.bindings[1][5])) AS role,
          if(empty(h.mark_signal),v.signal_type,h.mark_signal) AS signal,
          if(empty(h.mark_relevant),v.relevant,toUInt8(h.mark_relevant='1')) AS relevant,
          if(empty(h.mark_useful),v.useful,toUInt8(h.mark_useful='1')) AS useful,
          notEmpty(h.external_id) AS corrected, notEmpty(v.external_id) OR notEmpty(h.mark_relevant) AS judged, m.kind AS kind,
          v.summary_status AS label_summary_status, notEmpty(v.external_id) AS has_label, v.internal_rule AS internal_rule
        FROM (SELECT * FROM ${d}.mentions FINAL) AS m
        LEFT JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform=m.platform AND v.external_id=m.external_id
        LEFT JOIN (SELECT mid,arraySort(groupArray(binding)) AS bindings FROM attached WHERE mid!='' GROUP BY mid) AS a
          ON a.mid=concat(m.platform,':',m.external_id)
        LEFT JOIN (SELECT platform,external_id,
          argMaxIf(value,updated_at,field='signal_type') AS mark_signal,
          argMaxIf(value,updated_at,field='relevant') AS mark_relevant,
          argMaxIf(value,updated_at,field='useful') AS mark_useful,
          argMaxIf(value,updated_at,field='source_role') AS mark_role
          FROM ${d}.label_overrides FINAL GROUP BY platform,external_id) AS h
          ON h.platform=m.platform AND h.external_id=m.external_id
        UNION ALL
        SELECT concat(links[1][1],':',links[1][2]), 'lead_evidence', latest.1, latest.2, latest.3, domainWithoutWWW(latest.1), latest.4, '',
          ifNull(toString(latest.5),''), toString(latest.6), coalesce(latest.5,latest.6),
          '', CAST([], 'Array(String)'), '', links, links[1][5], latest.7,
          toUInt8(0),toUInt8(0),toUInt8(0),toUInt8(0), latest.8,
          '', toUInt8(0), toUInt8(0)
        FROM (SELECT argMax((link,heading,body,lang,observed,recorded,signal_name,material_kind),(recorded,binding[1])) AS latest,
          arraySort(groupArray(binding)) AS links FROM attached WHERE mid='' GROUP BY binding[2])
      )
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY ${priority} sort_at DESC, origin ASC, id ASC LIMIT ${limit} OFFSET ${offset}`);
    return rows.map((r) => {
      const profiles = (r.bindings as string[][]).map(([id,hash,name,irrelevant,,manual]) => ({
        id, name, evidence_id: id + ':' + hash, irrelevant: irrelevant === '1', manual: manual === '1',
      }));
      const origin = r.origin === 'mention' ? 'mention' : 'lead_evidence';
      const role = String(r.role ?? '');
      // 只有 mention 的模型摘要可以作为 reader summary。lead_evidence 的 SQL 摘要本就是占位空值，模型空摘要、未打标和内部规则行都不能用规则理由或原文回填 summary。
      const summaryStatus: EvidenceItem['summary_status'] = origin === 'lead_evidence' ? 'source_only'
        : Number(r.has_label) !== 1 ? 'unlabeled' : (String(r.label_summary_status || 'model_empty') as EvidenceItem['summary_status']);
      const summary = summaryStatus === 'model' ? redactText(String(r.summary ?? '')) : '';
      return {
        id: String(r.id), origin, url: String(r.url), title: redactText(String(r.title ?? '')),
        kind: String(r.kind), citations: origin === 'mention' ? byOrigin.get(String(r.id)) ?? [] : [],
        excerpt: redactText(String(r.excerpt ?? '')), platform: String(r.platform), source_label: sourceLabelOf(role),
        language: String(r.language ?? ''), observed_at: r.observed_at ? String(r.observed_at) : null,
        lead_id: profiles[0]?.id ?? '', mention_id: origin === 'mention' ? String(r.id) : '',
        irrelevant: profiles.length > 0 && profiles.every((a) => a.irrelevant),
        captured_at: String(r.captured_at), summary, summary_status: summaryStatus, signal: String(r.signal ?? ''), role,
        judged: Number(r.judged) === 1, corrected: Number(r.corrected) === 1,
        relevant: Number(r.relevant) === 1, useful: Number(r.useful) === 1, profiles,
      };
    });
  }

  /**
   * 补充来源：抓页面标题和正文片段存成证据，再排一次重新核查（lead_rejudge），由 worker 调模型。
   * 已有一次排队还没开始的，它开始时会读到这条新证据，不再重复排。
   */
  async addEvidence(b: z.infer<typeof EvidenceAddBody>, m: MemberCtx): Promise<{ evidence: LeadEvidence }> {
    const lead = await this.editable(b.lead_id);
    if (isSuppressed({ urls: [b.url] }, suppressSetOf(await this.store.leads()))) throw new BadRequestException('这个链接属于已屏蔽的档案');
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
    if ((await this.tasks.latest('lead_rejudge', 'lead_id', lead.lead_id))?.status !== 'queued') {
      await this.tasks.submit('lead_rejudge', `manual:${m.email}`, { lead_id: lead.lead_id });
    }
    return { evidence: ev };
  }

  /** 这个档案最近一次重新核查的进度。失败原因只记在任务上，不给成员看。 */
  async rejudgeStatus(leadId: string): Promise<{ item: LeadRejudgeView | null }> {
    const t = await this.tasks.latest('lead_rejudge', 'lead_id', leadId);
    if (!t) return { item: null };
    const status = (['queued', 'running', 'done'] as const).find((s) => s === t.status) ?? 'failed';
    return { item: { status, finished_at: t.finished_at } };
  }

  // ---------- 工具 ----------
  private async mustLead(id: string): Promise<Lead> {
    const l = await this.store.lead(id);
    if (!l) throw new NotFoundException(`没有档案 ${id}`);
    return l;
  }
  private async editable(id: string): Promise<Lead> {
    const lead = await this.mustActive(id);
    if (lead.status === LEAD_INVALID) throw new BadRequestException('请先核实并撤销无效标记');
    return lead;
  }
  private async mustActive(id: string): Promise<Lead> {
    const l = await this.mustLead(id);
    if (l.suppressed) throw new BadRequestException('档案已屏蔽');
    if (l.merged_into) throw new BadRequestException(`档案已并入 ${l.merged_into}`);
    return l;
  }
  private async mentionTexts(ids: string[]) {
    const keys = [...new Set(ids.filter(Boolean))].map((id) => {
      const i = id.indexOf(':');
      return `('${esc(id.slice(0,i))}', '${esc(id.slice(i+1))}')`;
    });
    const originals = new Map<string,{title:string; text:string;kind:string}>();
    if (keys.length) {
      const rows = await this.store.db.query<{platform:string;external_id:string;title:string;text:string;kind:string}>(
        `SELECT platform,external_id,title,kind,substringUTF8(text,1,6000) AS text FROM ${this.store.d}.mentions FINAL
        WHERE (platform, external_id) IN (${keys.join(',')})`);
      for (const r of rows) originals.set(r.platform + ':' + r.external_id, { title: redactText(r.title), text: r.text, kind:r.kind });
    }
    return originals;
  }
}

const nowCh = () => new Date().toISOString().slice(0, 23).replace('T', ' ');
const tierOf = (judgedBy: string) => { const t = judgedBy.split(':')[0]; return (MODEL_TIERS as readonly string[]).includes(t) ? t : ''; };
const clampInt = (v: unknown, d: number, lo: number, hi: number) => { const n = Number(v); return Math.min(hi, Math.max(lo, Math.trunc(Number.isFinite(n) && v !== '' && v !== undefined ? n : d))); };
