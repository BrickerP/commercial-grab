import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { ContactExplanation, ContactInbox, ContactOpportunity, Lead, OutreachStage } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { esc, newRunId, parseDate, sha1 } from '../common/util';
import type { MemberCtx } from '../http/roles';
import { LeadStore } from './lead.store';
import { isSuppressed, normName, suppressSetOf, urlHash } from './lead-rules';
import { stageChanges, type Approved, type Material, type Scan } from './outreach.rules';

export type Investigation = {
  input: Material[];
  scan: Scan;
  decision: string;
  checks: string[];
  runId: string;
  version: number;
  model: string;
  prompt: string;
  promptHash: string;
  capabilityIds: string[];
  scanModel: string;
  scanHash: string;
};
export type Recommendation = Approved & { trace: Investigation };
type EventRow = Row & {
  opportunity_id: string; revision: string; at: string; action: 'review' | OutreachStage;
  actor: string; lead_id: string; source_id: string; subject: string; origin: string; snapshot: string;
};
export type StoredOpportunity = {
  id: string; subject: string; leadId: string; sourceId: string; origin: string;
  data: Recommendation; stage: OutreachStage; owner: string; revision: string; updatedAt: string;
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
    } else if (old) {
      old.stage = r.action;
      old.owner = r.action === 'new' ? '' : r.actor;
      old.revision = r.revision;
      old.updatedAt = at;
      old.history.push({ at, stage: r.action });
    }
  }
  return [...items.values()];
}

function outcomes(items: StoredOpportunity[]) {
  const result = new Map<string, Outcomes>();
  for (const item of items) {
    const value = result.get(item.sourceId) ?? emptyOutcomes();
    value.shown++;
    const stages = new Set(item.history.map((h) => h.stage));
    if (stages.has('contacted')) value.contacted++;
    if (stages.has('replied')) value.replied++;
    if (stages.has('demo')) value.demos++;
    if (stages.has('won')) value.won++;
    if (item.stage === 'skipped') value.skipped++;
    result.set(item.sourceId, value);
  }
  return result;
}

/** 固定业务准入线；历史反馈只调整同一层次中的先后次序。 */
function priority(item: StoredOpportunity, stats?: Outcomes) {
  const p = item.data.proposal;
  const value = p.kind === 'software' ? 3 : p.kind === 'pain' ? 2 : 1;
  if (!stats || stats.shown < 5) return value;
  return value + (stats.replied + 2 * stats.demos + 3 * stats.won - stats.skipped) / (6 * (stats.shown + 5));
}

export function opportunityId(subject: string, data: Approved, original: Material, previous: StoredOpportunity[]): string {
  const p = data.proposal;
  const candidates = previous.filter((x) => x.subject === subject && x.data.proposal.topic === p.topic);
  const sameSource = candidates.find((x) => x.origin === original.origin && normName(x.data.proposal.project) === normName(p.project));
  if (sameSource) return sameSource.id;
  const linked = candidates.find((x) => x.id === p.existingId);
  if (linked) return linked.id;
  // 转载正文相同的项目去重；相同公司和赛道本身不构成合并理由。
  const repost = candidates.find((x) => x.data.trace.input[0].independentKey === original.independentKey);
  if (repost && repost.origin !== original.origin) return repost.id;
  return sha1([subject, p.topic, normName(p.project), urlHash(original.url)].join('|')).slice(0, 32);
}

@Injectable()
export class OutreachStore {
  constructor(private readonly db: ClickHouseService, private readonly leads: LeadStore) {}
  private last = 0;
  private serial: Promise<unknown> = Promise.resolve();
  private get table() { return `${this.db.database}.outreach_events`; }
  private stamp() {
    this.last = Math.max(this.last + 1, Date.now());
    return new Date(this.last);
  }
  /** 服务是单副本；相同版本的并发操作只能成功一次。 */
  private write<T>(fn: () => Promise<T>): Promise<T> {
    const job = this.serial.then(fn);
    this.serial = job.catch(() => undefined);
    return job;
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
        && prior.data.trace.runId === data.trace.runId) return;
      await this.db.insert('outreach_events', [{
        opportunity_id: id, revision: newRunId('review'), at: this.stamp(), action: 'review', actor: 'system',
        lead_id: leadId, source_id: primary.sourceId, subject, origin: primary.origin, snapshot: JSON.stringify(data),
      }]);
    });
  }

  private async visible(id?: string) {
    const [history, leads] = await Promise.all([this.rows(id), this.leads.leads()]);
    const suppressed = suppressSetOf(leads);
    const byId = new Map(leads.map((l) => [l.lead_id, l]));
    const blocked = new Set((await this.db.query<{ url_hash: string }>(
      `SELECT DISTINCT url_hash FROM ${this.db.database}.lead_evidence FINAL WHERE irrelevant=1`)).map((e) => e.url_hash));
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
      if (lead?.locked_fields.includes('intent') && lead.intent === '低') continue;
      const urls = [route.source, ...evidence.map((f) => f.url)];
      if (isSuppressed({ domain: lead?.domain, urls }, suppressed) || urls.some((url) => blocked.has(urlHash(url)))) continue;
      if (item.stage === 'new' && Date.parse(item.data.expiresAt) <= Date.now()) continue;
      active.push(item);
    }
    return active;
  }

  async inbox(member: MemberCtx): Promise<ContactInbox> {
    const items = await this.visible();
    const stats = outcomes(items);
    items.sort((a, b) => priority(b, stats.get(b.sourceId)) - priority(a, stats.get(a.sourceId))
      || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    return { items: items.map((row): ContactOpportunity => {
      const p = row.data.proposal;
      const expired = Date.parse(row.data.expiresAt) <= Date.now();
      return {
        id: row.id, revision: row.revision, stage: row.stage, mine: !row.owner || row.owner === member.email || member.role === 'admin',
        who: p.who, region: p.region, headline: p.headline, context: p.context, angle: p.angle,
        opening: expired ? '' : p.opening, openingZh: expired ? '' : p.openingZh, route: expired ? null : row.data.route,
        postedAt: row.data.trace.input[0].publishedAt, expiresAt: row.data.expiresAt, updatedAt: row.updatedAt,
      };
    }) };
  }

  async proof(id: string): Promise<ContactExplanation> {
    const item = (await this.visible(id))[0];
    if (!item) throw new NotFoundException('这条需求已撤回或不存在');
    return { evidence: item.data.evidence, verifiedAt: item.data.route.verifiedAt, history: item.history };
  }

  async change(id: string, stage: OutreachStage, revision: string, member: MemberCtx) {
    return this.write(async () => {
      const item = (await this.visible(id))[0];
      if (!item) throw new NotFoundException('这条需求已撤回或不存在');
      if (item.owner && item.owner !== member.email && member.role !== 'admin') throw new ForbiddenException('其他成员已在跟进');
      if (item.stage === stage) return { stage, revision: item.revision };
      if (revision !== item.revision || !stageChanges[item.stage].includes(stage)) throw new ConflictException('进度已变更，请刷新后重试');
      if (stage === 'new' && Date.parse(item.data.expiresAt) <= Date.now()) throw new ConflictException('这条需求已过期');
      const next = newRunId('contact');
      await this.db.insert('outreach_events', [{
        opportunity_id: id, revision: next, at: this.stamp(), action: stage, actor: member.email,
        lead_id: item.leadId, source_id: item.sourceId, subject: item.subject, origin: item.origin, snapshot: '',
      }]);
      return { stage, revision: next };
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
        reply_rate: s.contacted ? s.replied / s.contacted : null };
    });
  }

  async trace(id: string) {
    const rows = await this.rows(id);
    if (!rows.length) throw new NotFoundException('没有这条需求');
    return rows.map(({ snapshot, ...row }) => ({ ...row, snapshot: snapshot ? JSON.parse(snapshot) : null }));
  }
}
