import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { ContactExplanation, ContactInbox, ContactOpportunity, Lead, OutreachStage, PlatformPolicy } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { FileLocks, type FileLock } from '../common/file-lock';
import { esc, newRunId, parseDate, sha1 } from '../common/util';
import type { MemberCtx } from '../http/roles';
import { LeadStore } from './lead.store';
import type { PostReceipt } from './outreach.research';
import { isSuppressed, normName, suppressSetOf, urlHash } from './lead-rules';
import { requestStrength, safePlan, unavailableSql, type Approved, type Material, type Scan } from './outreach.rules';

export type ActionStep = {
  site?: { domain: string; target: string; reused: boolean; content?: string; fetchedAt?: string; verified?: boolean; routes?: string[]; purposeCheck?: string };
  action: string; question: string; result: string; refs: string[]; request?: string; model: string; seq?: number;
};
export type Investigation = {
  attempt?: string;
  actions?: ActionStep[];
  input: Material[];
  original: Material;
  postCheck?: PostReceipt;
  policies: { policy_id: string; market: string; platform: string; statement: string; risk: string; conflict: boolean;
    verified_at: string | null; source_url: string }[];
  scan: Scan;
  decision: string;
  checks: string[];
  runId: string;
  version: number;
  model: string;
  prompt: string;
  promptHash: string;
  capabilityIds: string[];
  capabilities: { id: string; name: string; source: string; verified: string | null; statement: string; limits: string }[];
  reviewSeq?: number;
  scanSeq?: number;
  scanRunId?: string;
  scanModel: string;
  scanHash: string;
};
export type Recommendation = Approved & { trace: Investigation };
/** 旧快照包含整套政策。只有文中明确提及的平台及适用业务可以触发失效检查。 */
export function appliesToProject(data: Recommendation, policy: Pick<PlatformPolicy,'platform'|'policy_id'|'market'>) {
  const p = data.proposal;
  const market = (p.region ?? '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(market) && policy.market !== '*' && policy.market.toUpperCase() !== market) return false;
  const words = [p.context,p.headline,p.trigger,...(p.facts ?? []).map((f) => f.quote)].join(' ').normalize('NFKC').toLowerCase();
  const platform = normName(policy.platform);
  if (!platform || !normName(words).includes(platform)) return false;
  return !['ai_live','host_approval'].includes(policy.policy_id) || p.topic === 'live' ||
    /\blive(?:stream(?:ing)?)?\b|直播|ライブ|라이브|siaran langsung/i.test(words);
}
const policyIdentity = (v: Pick<PlatformPolicy,'platform'|'policy_id'|'market'>) =>
  JSON.stringify([v.platform,v.market,v.policy_id]);

type EventRow = Row & {
  opportunity_id: string; revision: string; at: string; action: 'review' | 'withdraw' | 'verify' | OutreachStage;
  actor: string; lead_id: string; source_id: string; subject: string; origin: string; snapshot: string;
};
export type StoredOpportunity = {
  id: string; subject: string; leadId: string; sourceId: string; origin: string;
  data: Recommendation; withdrawn?: boolean; stage: OutreachStage; owner: string; revision: string; updatedAt: string;
  history: ContactExplanation['history'];
};
type Outcomes = { shown: number; contacted: number; replied: number; demos: number; won: number; skipped: number };
const emptyOutcomes = (): Outcomes => ({ shown: 0, contacted: 0, replied: 0, demos: 0, won: 0, skipped: 0 });

/** 事件重放只用人工动作推进跟进进度。重新调查只改证据和推荐结果。 */
function replay(rows: EventRow[]): StoredOpportunity[] {
  const items = new Map<string, StoredOpportunity>();
  for (const r of rows) {
    const old = items.get(r.opportunity_id);
    const at = parseDate(r.at).toISOString();
    if (r.action === 'review') {
      const data: Recommendation = JSON.parse(r.snapshot);
      items.set(r.opportunity_id, {
        id: r.opportunity_id, subject: r.subject, leadId: r.lead_id, sourceId: r.source_id, origin: r.origin,
        data, stage: old?.stage ?? 'new', owner: old?.owner ?? '', revision: r.revision, updatedAt: at, history: old?.history ?? [],
      });
    } else if (r.action === 'verify') {
      if (old) {
        const check: PostReceipt = JSON.parse(r.snapshot).postCheck;
        old.data.trace.postCheck = check;
        old.data.route.verifiedAt = check.at;
      }
    } else if (r.action === 'withdraw') {
      if (old) {
        old.withdrawn = true;
        old.revision = r.revision;
      }
    } else if (old) {
      old.stage = r.action;
      old.owner = r.action === 'new' ? '' : old.owner || r.actor;
      old.revision = r.revision;
      old.updatedAt = at;
      old.history.push({ at, stage: r.action });
    }
  }
  return [...items.values()];
}

const forward: Record<OutreachStage, OutreachStage[]> = {
  new: ['contacted', 'skipped'], contacted: ['replied', 'demo', 'won', 'skipped'],
  replied: ['demo', 'won', 'skipped'], demo: ['won', 'skipped'], won: [], skipped: [],
};

/** 回退只保留实际仍有效的阶段，且保留第一次进入该阶段的时间。日报和周报采用同一口径。 */
export function confirmedProgress<T extends { stage: OutreachStage }>(history: readonly T[]): T[] {
  const steps: T[] = [];
  for (const event of history) {
    if (event.stage === 'new') { steps.length = 0; continue; }
    const prior = steps.findIndex((s) => s.stage === event.stage);
    if (prior < 0) steps.push(event);
    else steps.splice(prior + 1);
  }
  return steps;
}

function progress(item: StoredOpportunity): OutreachStage[] {
  return ['new',...confirmedProgress(item.history).map((r) => r.stage)];
}

function unavailable(item: StoredOpportunity) {
  return Boolean(item.withdrawn) || Date.parse(item.data.expiresAt) <= Date.now();
}

function nextStages(item: StoredOpportunity) {
  const previous = progress(item).at(-2);
  const next = [...forward[item.stage]];
  if (previous && (previous !== 'new' || !unavailable(item))) next.push(previous);
  return next;
}

function outcomes(items: StoredOpportunity[]) {
  const result = new Map<string, Outcomes>();
  for (const item of items) {
    const value = result.get(item.sourceId) ?? emptyOutcomes();
    value.shown++;
    const stages = new Set(progress(item));
    if (stages.has('contacted')) value.contacted++;
    if (stages.has('replied')) value.replied++;
    if (stages.has('demo')) value.demos++;
    if (stages.has('won')) value.won++;
    if (item.stage === 'skipped') value.skipped++;
    result.set(item.sourceId, value);
  }
  return result;
}

/** 排序输入只来自已核实的项目。结果只能是原 ID 的一个排列。 */
export type DisplayWeights = { production: number; recurring: number; pressure: number; integration: number; agency: number };
const preference: DisplayWeights = { production: 2, recurring: 2, pressure: 2, integration: 2, agency: 1 };
export function displayOrder(items: readonly StoredOpportunity[], weights: DisplayWeights = preference): StoredOpportunity[] {
  const value = (item: StoredOpportunity) => {
    const text = item.data.proposal.facts.filter((f) => f.role !== 'identity').map((f) => f.quote).join(' ');
    // 机构经营事实只是额外排序信号。没有行业标签的项目仍然完整显示。
    const agency = /\bmcn\b|\b(?:creative|media|advertising|marketing|ad|production) agenc(?:y|ies)\b|\b(?:video|production|creative) (?:studio|house|company)\b|広告代理店|映像制作会社|广告代理|廣告代理|视频制作公司|製作工作室|ag[eê]ncia (?:de publicidade|criativa)|agencia de publicidad/iu.test(text);
    const production = /video|footage|scripts?|edit(?:ors?|ing)|shoot|制作|制片|剪辑|口播|拍摄|収録|動画|sản xuất|produção|producción/iu.test(text);
    const recurring = /weekly|every (?:week|day|month)|per (?:sku|week|month|client)|ongoing|variants?|multiple (?:markets|clients)|批量|反复|每[周月天]|継続|毎[週月]|月.{0,6}本|mensual|semanal|minggu|hàng tuần/iu.test(text);
    const pressure = /cost|bottleneck|expense|budget|hours|rework|redo|deadline|turnaround|revision|slow|返工|工时|成本|纳期|納期|费用|工数|orçamento|biaya|chi phí|\d+\+?\s*(?:videos|ads|clips|versions|条|本)/iu.test(text);
    const integrated = /integrat|connect|embed|plug.?in|接入|嵌入|連携|tích hợp|integrasi/iu.test(text) &&
      /\b(?:api|sdk|pms|lms|kiosk|widget)\b|web chat|端末|终端|组件/iu.test(text);
    return Number(production) * weights.production + Number(recurring) * weights.recurring +
      Number(pressure) * weights.pressure + Number(integrated) * weights.integration + Number(agency) * weights.agency;
  };
  // 明确请求优先展示；只有痛点或观望语气的内容保留在结果里，但不占据最前面的可联系位置。
  const strengthRank = (item: StoredOpportunity) => {
    const p = item.data.proposal;
    const strength = p.direct ? requestStrength(p) : null;
    return strength === 'pain' ? 1 : strength === 'exploratory' ? 2 : 0;
  };
  return [...items].sort((a, b) => strengthRank(a) - strengthRank(b)
    || value(b) - value(a) || a.data.expiresAt.localeCompare(b.data.expiresAt) || a.id.localeCompare(b.id));
}

export function opportunityId(subject: string, data: Approved, original: Material, previous: StoredOpportunity[], singleTopic = true): string {
  const p = data.proposal;
  const sameSource = previous.filter((x) => (x.origin === original.origin ||
    urlHash(x.data.trace.input[0].url) === urlHash(original.url)) && x.data.proposal.topic === p.topic);
  const exact = sameSource.find((x) => normName(x.data.proposal.project) === normName(p.project));
  if (exact) return exact.id;
  if (singleTopic && sameSource.length === 1) return sameSource[0].id;
  const candidates = previous.filter((x) => x.subject === subject && x.data.proposal.topic === p.topic);
  const linked = [...candidates, ...sameSource].find((x) => x.id === p.existingId);
  if (linked) return linked.id;
  // 转载正文相同的项目去重；相同公司和赛道本身不构成合并理由。
  const repost = candidates.find((x) => x.data.trace.input[0].independentKey === original.independentKey);
  if (repost && repost.origin !== original.origin) return repost.id;
  return sha1([subject, p.topic, normName(p.project), urlHash(original.url)].join('|')).slice(0, 32);
}

@Injectable()
export class OutreachStore {
  private readonly lock: FileLock;
  constructor(private readonly db: ClickHouseService, private readonly leads: LeadStore, locks: FileLocks) {
    this.lock = locks.get('outreach');
  }
  private last = 0;
  private get table() { return `${this.db.database}.outreach_events`; }
  private stamp() {
    this.last = Math.max(this.last + 1, Date.now());
    return new Date(this.last);
  }
  /**
   * 先读后写都在锁里：成员在 API 里改进度，worker 写推荐、核对和撤回，相同版本的并发操作只能成功一次。
   * 锁跨进程：后拿到锁的一方先读库再写，写下的事件时间晚于上一方，重放顺序不乱。
   */
  private write<T>(fn: () => Promise<T>): Promise<T> {
    return this.lock.run(fn);
  }

  private async rows(id?: string) {
    const where = id ? `WHERE opportunity_id='${esc(id)}'` : '';
    return this.db.query<EventRow>(`SELECT * FROM ${this.table} ${where} ORDER BY at, revision`);
  }

  async all() { return replay(await this.rows()); }

  async save(id: string, subject: string, leadId: string, data: Recommendation): Promise<void> {
    const primary = data.trace.input[0];
    await this.write(async () => {
      const prior = replay(await this.rows(id))[0];
      if (prior && prior.origin === primary.origin && prior.data.trace.promptHash === data.trace.promptHash
        && (prior.data.trace.runId === data.trace.runId || data.trace.attempt && prior.data.trace.attempt === data.trace.attempt)) return;
      await this.db.insert('outreach_events', [{
        opportunity_id: id, revision: newRunId('review'), at: this.stamp(), action: 'review', actor: 'system',
        lead_id: leadId, source_id: primary.sourceId, subject, origin: primary.origin, snapshot: JSON.stringify(data),
      }]);
    });
  }

  /** 核对记录关联实际调用，保留原始推荐和人工进度，不能影响别的来源刚补强的项目。 */
  async recordCheck(id: string, origin: string, runId: string, reason: string, postCheck?: PostReceipt) {
    await this.write(async () => {
      const prior = replay(await this.rows(id))[0];
      if (!prior || prior.origin !== origin || prior.withdrawn) return;
      const action = reason ? 'withdraw' : 'verify';
      if (!reason && !postCheck) throw new Error('核对记录缺少出处');
      await this.db.insert('outreach_events', [{
        opportunity_id: id, revision: newRunId(action), at: this.stamp(), action, actor: 'system',
        lead_id: prior.leadId, source_id: prior.sourceId, subject: prior.subject, origin, snapshot: JSON.stringify({ runId, reason, postCheck }),
      }]);
    });
  }

  private async visible(id?: string) {
    const [history, leads] = await Promise.all([this.rows(id), this.leads.leads()]);
    const suppressed = suppressSetOf(leads);
    const byId = new Map(leads.map((l) => [l.lead_id, l]));
    const [links, closed, capabilities, policies] = await Promise.all([
      this.db.query<{ lead_id: string; url_hash: string; irrelevant: number }>(
        `SELECT lead_id,url_hash,irrelevant FROM ${this.db.database}.lead_evidence FINAL`),
      this.db.query<{ origin: string }>(`SELECT concat(platform,':',external_id) AS origin FROM ${this.db.database}.mentions FINAL
        WHERE origin IN (SELECT origin FROM ${this.table} WHERE action='review') AND (${unavailableSql(this.db.database)})`),
      this.leads.capabilities(),this.leads.policies(),
    ]);
    const closedPosts = new Set(closed.map((m) => m.origin));
    const confirmed = new Map(capabilities.filter((c) => !c.conflict && c.status === '官方确认').map((c) => [c.capability_id,c]));
    const currentPolicy = new Map(policies.map((r) => [policyIdentity(r),r]));
    const blocked = new Set<string>();
    for (const e of links) {
      const linked = byId.get(e.lead_id);
      if (Number(e.irrelevant) || linked?.suppressed || linked?.status === '无效' || linked?.contact_permission === '仅观察') {
        blocked.add(e.url_hash);
      }
    }
    const active: StoredOpportunity[] = [];
    for (const item of replay(history)) {
      let lead: Lead | undefined = byId.get(item.leadId);
      const visited = new Set<string>();
      while (lead?.merged_into && !visited.has(lead.lead_id)) {
        visited.add(lead.lead_id);
        lead = byId.get(lead.merged_into);
      }
      if (item.leadId && (!lead || lead.merged_into)) continue;
      const { route, evidence } = item.data;
      if (lead?.suppressed || lead?.status === '无效' || lead?.contact_permission === '仅观察') continue;
      if (lead?.contact_permission === '公开回复' && !['reply', 'project'].includes(route.kind)) continue;
      if (lead?.locked_fields.includes('intent') && lead.intent === '低') continue;
      const urls = [route.source, ...evidence.map((f) => f.url)];
      if (isSuppressed({ domain: lead?.domain, urls }, suppressed) || urls.some((url) => blocked.has(urlHash(url)))) continue;
      const changed = item.data.proposal.capabilityIds.some((key) => {
        const now = confirmed.get(key);
        const prior = item.data.trace.capabilities?.find((c) => c.id === key);
        return !now || Boolean(prior && (prior.statement !== now.statement || prior.limits !== now.limits));
      });
      const prior = (item.data.trace.policies ?? []).filter((p) => appliesToProject(item.data,p));
      const policyChanged = prior.some((p) => {
        const now = currentPolicy.get(policyIdentity(p));
        return !now || now.conflict !== p.conflict || now.statement !== p.statement || now.risk !== p.risk;
      }) || policies.some((p) => (p.conflict || ['禁止','限制','需申报','需申请'].includes(p.risk))
        && appliesToProject(item.data,p) && !prior.some((v) => policyIdentity(v) === policyIdentity(p)));
      if (closedPosts.has(item.origin) || changed || policyChanged) {
        // 跟进过的保留可审计历史，撤下已不可使用的开场白和联系入口。
        item.withdrawn = true;
      }
      if (item.stage === 'new' && unavailable(item)) continue;
      active.push(item);
    }
    return active;
  }

  /** 验收按当前可联系集合封存，排序或界面翻页不影响结果。 */
  async eligible(): Promise<StoredOpportunity[]> {
    return (await this.visible()).filter((r) => !unavailable(r));
  }

  async inbox(member: MemberCtx): Promise<ContactInbox> {
    const frozen = await this.visible();
    const items = displayOrder(frozen);
    return { items: items.map((row): ContactOpportunity => {
      const p = row.data.proposal;
      const mine = !row.owner || row.owner === member.email || member.role === 'admin';
      const actionable = mine && !unavailable(row);
      return {
        id: row.id, revision: row.revision, stage: row.stage, next: mine ? nextStages(row) : [], mine,
        who: p.who, region: p.region, headline: p.headline, context: p.context, angle: p.angle,
        direct: p.direct, hypothesis: !p.direct && safePlan(p,row.data.trace.capabilities ?? []) ? p.hypothesis ?? '' : '',
        opening: actionable ? p.opening : '', openingZh: actionable ? p.openingZh : '', route: actionable ? row.data.route : null,
        postedAt: row.data.trace.input[0].publishedAt, collectedAt: row.data.trace.input[0].fetchedAt, expiresAt: row.data.expiresAt, updatedAt: row.updatedAt,
        requestStrength: p.direct ? requestStrength(p) : null,
      };
    }) };
  }

  async proof(id: string): Promise<ContactExplanation> {
    const item = (await this.visible(id))[0];
    if (!item) throw new NotFoundException('这条需求已撤回或不存在');
    const p = item.data.proposal;
    const showPlan = !p.direct && safePlan(p,item.data.trace.capabilities ?? []);
    return { evidence: item.data.evidence, verifiedAt: item.data.route.verifiedAt, history: item.history,
      experiment: showPlan ? p.experiment ?? '' : '', exit: showPlan ? p.exit ?? '' : '' };
  }

  async change(id: string, stage: OutreachStage, revision: string, member: MemberCtx) {
    return this.write(async () => {
      const item = (await this.visible(id))[0];
      if (!item) throw new NotFoundException('这条需求已撤回或不存在');
      if (item.owner && item.owner !== member.email && member.role !== 'admin') throw new ForbiddenException('其他成员已在跟进');
      if (item.stage === stage) return { stage, revision: item.revision, next: nextStages(item) };
      if (stage === 'new' && unavailable(item)) throw new ConflictException('这条需求已撤回或过期');
      if (revision !== item.revision || !nextStages(item).includes(stage)) throw new ConflictException('进度已变更，请刷新后重试');
      const next = newRunId('contact');
      await this.db.insert('outreach_events', [{
        opportunity_id: id, revision: next, at: this.stamp(), action: stage, actor: member.email,
        lead_id: item.leadId, source_id: item.sourceId, subject: item.subject, origin: item.origin, snapshot: '',
      }]);
      item.history.push({ stage, at: new Date().toISOString() });
      item.stage = stage;
      return { stage, revision: next, next: nextStages(item) };
    });
  }

  /** 内部复盘按企业去重保留分母，预算、处理和生成记录都不进入联系人列表。 */
  async performance() {
    const items = await this.all();
    const stats = outcomes(items);
    return [...stats].map(([sourceId, s]) => {
      const matched = items.filter((x) => x.sourceId === sourceId);
      return { source_id: sourceId, query: matched[0].data.trace.input[0].query, ...s,
        accounts: new Set(matched.map((x) => x.subject)).size,
        by_kind: [...new Set(matched.map((x) => x.data.proposal.kind))].map((kind) => ({
          kind, ...outcomes(matched.filter((x) => x.data.proposal.kind === kind)).get(sourceId),
        })),
        reply_rate: s.contacted ? s.replied / s.contacted : null };
    });
  }

  async trace(id: string) {
    const rows = await this.rows(id);
    if (!rows.length) throw new NotFoundException('没有这条需求');
    return rows.map(({ snapshot, ...row }) => ({ ...row, snapshot: snapshot ? JSON.parse(snapshot) : null }));
  }
}
