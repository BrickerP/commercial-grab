import { Injectable, Logger } from '@nestjs/common';
import { PROMPT_FILES, type Capability, type Lead, type LeadEvidence, type PlatformPolicy } from '@medo-radar/shared';
import { adLanding } from '../ads/normalize';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { esc, parseDate, sha1 } from '../common/util';
import { DispatchDeadline, timeLeft } from '../common/dispatch-deadline';
import { capacityDelay, classifyErr, EFFORT_MID, LlmService, ModelRequestRejected, type LlmErrKind } from '../llm/llm.service';
import { StrategyService } from '../strategy/strategy.service';
import { isSuppressed, normDomain, normName, suppressSetOf, urlHash } from './lead-rules';
import { LeadStore } from './lead.store';
import { StoreService } from '../mentions/store.service';
import { later, publicSnippet } from '../discovery/paths';
import { bjDate } from '../tasks/schedule';
import { IncompleteTask } from '../tasks/task-context';
import { BuyerInquiry, businessName, type CaseContext } from './buyer-inquiry.service';
import { needsPostCheck, postMatches, postReceipt } from './outreach.research';
import {
  ACTIVE_DAYS, unavailableSql, ReviewBatch, ScanBatch, compactText, discoveryExclusion, discoveryPriority, includesQuote, jobOnly,
  corroboration, linkedActivity, normalProof, proposalSupport, publicUrl, subjectKey, validateCommercial, validateOpportunity,
  type ContactCandidate, type Material, type Scan,
} from './outreach.rules';
import { appliesToProject, OutreachStore, opportunityId, type StoredOpportunity } from './outreach.store';
import { expiringFirst, historyCounts, intake, newestFirst, queueTotals, resumeReviews, rotateBy, supportingContext, type Intake, type WorkState } from './outreach.queue';

export const SCOPE = 'buyer_decision_v2';
export const DISCOVERY_ERROR_SCOPE = 'discovery_error';
export type DiscoveryErrorStage = 'extract' | 'investigate';
export type DiscoveryErrorKind = LlmErrKind | 'invalid_output';
export type DiscoveryErrorRecord = { runId: string; stage: DiscoveryErrorStage; errorKind: DiscoveryErrorKind; at: string };
/** 单条技术失败只落安全分类与时间，不保存上游消息、响应正文、提示词或凭据。 */
export function discoveryErrorState(origin: string, record: DiscoveryErrorRecord): Row {
  return {
    scope: DISCOVERY_ERROR_SCOPE, key: origin,
    value: JSON.stringify({ runId: record.runId, stage: record.stage, errorKind: record.errorKind, at: record.at }),
    updated_at: new Date(record.at),
  };
}
/** 成功抽取或得到终局/wait/evidence 决定时覆盖本原文的未结失败；历史记录不物理删除。 */
export function discoveryErrorCleared(origin: string, runId: string, at: Date = new Date()): Row {
  return {
    scope: DISCOVERY_ERROR_SCOPE, key: origin,
    value: JSON.stringify({ cleared: true, runId, at: at.toISOString() }),
    updated_at: at,
  };
}
/** 每批抽取条数、读取批并发数、同时调查主体数；测试与运行时共用这些契约常量。 */
export const BATCH = 20;
export const READ_PARALLEL = 4;
export const INVESTIGATE_PARALLEL = 4;
type Activation = { at: string; ties: string[] };
type Previous = { key: string; fingerprint: string; basis: string; due: string; status: string; mode: string; proof: string; kind: string };
type SearchOrigin = { run: string; task: string; parent: string; secondary: number; day: string; purpose: string;
  reused: number; restricted: number; fresh: string[] };
type Candidate = ContactCandidate & { followup: boolean; inquiry?: SearchOrigin; freshTrial: boolean; group: string;
  fingerprint: string; basis: string; fact: string; rules: string; retry: string; attempt: string; venue: string; pool: 'leads' | 'product_intel'; historical?: boolean; proof?: string };
type Declined = { attempt: string; first: string; actual: string; code:string; nextDay:string; run:string };
type Work = WorkState & { candidate: Candidate; facts?: Extracted; deadlineMs?: number;
  declined?:Declined; first?:string; invalidOutput?:boolean };
class WaitForNewRequest extends Error {}
type Round = { deadline: number; sleep: (ms: number) => Promise<void>; recoveryMins?: readonly number[] };
type Extracted = { scan: Scan; model: string; seq?: number; task: string;
  resume?: { expected: string; attempt: string } };
type AdRow = Row & {
  network: string; ad_id: string; title: string; text: string; landing_url: string;
  domain: string; advertiser: string; fetched_at: string; started_at: string | null; source_id: string;
};
export type SourceRow = Row & {
  unavailable?: number;
  platform: string; external_id: string; url: string; title: string; text: string;
  author: string; lang: string; community: string; kind: string; keyword: string; source_id: string;
  published_at: string; fetched_at: string; source_run: string;
};
type Context = CaseContext & {
  investigations: Set<string>; day: string;
  intake: Intake; activation: Activation;
  scan: string; review: string; version: number; runId: string;
  profiles: Map<string, Lead>; policies: PlatformPolicy[]; evidence: Map<string, LeadEvidence[]>;
  materials: Map<string, Material[]>; existing: StoredOpportunity[]; capabilities: Capability[];
  sourcePools: Map<string, string>;
};
type ScanResult = { unverifiedOriginal:boolean; missingContactRoute:boolean; verifyDelivery:boolean;
  commercial:'unknown'|'qualified'|'unqualified'; commercialQualified:number; cross: boolean; corroborated: boolean;
  entity: string; id: string; outcome: string; accepted: Set<string>; checked: boolean; retryAt: string;
  disposition: string; subject: string; confirmed: boolean };
const append = <T>(map: Map<string, T[]>, key: string, value: T) => {
  const items = map.get(key) ?? [];
  items.push(value);
  map.set(key, items);
};

export function sourceMaterial(m: SourceRow): Material {
  const published = parseDate(m.published_at);
  const fetched = parseDate(m.fetched_at);
  // 旧采集器在来源没给日期时填抓取时刻。相等就视作发布时间待核实。
  const dated = published.getUTCFullYear() >= 2000 && Math.abs(published.getTime() - fetched.getTime()) >= 1000 && published <= fetched;
  const title = compactText(m.title);
  const text = compactText(m.text);
  return {
    ref: 'm1', origin: m.platform + ':' + m.external_id, platform: m.platform, kind: m.kind,
    url: m.url, sourceId: m.source_id, query: m.keyword || m.community || m.source_id, run: m.source_run, author: m.author,
    companyDomain: normDomain(String(m.company_domain || '')), language: m.lang, title, text, fetchedAt: fetched.toISOString(), publishedAt: dated ? published.toISOString() : null,
    independentKey: sha1(normalProof(text || title).replace(/https?:\/\/\S+/g, '').slice(0, 450)),
  };
}

export type SkipReason = NonNullable<ReturnType<typeof discoveryExclusion>> |
  'unavailable' | 'suppressed' | 'irrelevant' | 'expired' | 'missingSource' | 'missingRecord';

export function candidateEvidence(accounts: Lead[], evidence: LeadEvidence[]) {
  const evidenceByLead = new Map<string,LeadEvidence[]>();
  const bySource = new Map<string, Lead>();
  const byHash = new Map<string, Lead>();
  const ignored = new Map<string,SkipReason>();
  const suppressed = suppressSetOf(accounts);
  const profiles = new Map(accounts.map((l) => [l.lead_id, l]));
  for (const e of evidence) {
    const lead = profiles.get(e.lead_id);
    if (!lead || lead.merged_into) continue;
    if (e.irrelevant || lead.suppressed || lead.status === '无效') {
      ignored.set(e.url_hash,e.irrelevant ? 'irrelevant' : 'suppressed');
      continue;
    }
    if (e.mention_id) bySource.set(e.mention_id, lead);
    byHash.set(e.url_hash, lead);
    append(evidenceByLead, lead.lead_id, e);
  }
  return { evidenceByLead, match(m: Material) {
    const hash = urlHash(m.url);
    const lead = bySource.get(m.origin) ?? byHash.get(hash);
    const reason: SkipReason | null = ignored.get(hash) ??
      (isSuppressed({ urls: [m.url], domain: lead?.domain }, suppressed) ? 'suppressed' : null);
    return { hash, lead, reason };
  } };
}

export function missingSource(m: Material, now = Date.now()): SkipReason | null {
  if (!m.sourceId || !m.run || !m.origin) return 'missingSource';
  return m.publishedAt && Date.parse(m.publishedAt) < now - ACTIVE_DAYS * 86400_000 ? 'expired' : null;
}

/** 最多保存四个独立内容的摘要。已读材料过期、被识别为噪声或改变次序，不能凭空生成新的复核依据。 */
function incomingProof(keys: string[], prior?: string) {
  const seen = new Set(prior?.split('|'));
  const current = [...new Set(keys)].slice(0,4);
  return current.some((key) => !seen.has(key)) ? current.sort().join('|') : prior;
}

/** 审查依据与执行版本分开。仅换提示词不会重新购买同一材料，引用失效、主体或人工约束变化仍能唤起核查。 */
function decisionBasis(c: Candidate, ctx: Context, ignoreNameMatch = false) {
  const lead = ignoreNameMatch ? undefined : c.lead;
  const identity = lead ? [lead.lead_id,lead.kind,lead.name,lead.domain,lead.contact_permission,
    lead.locked_fields.map((k) => [k,lead[k as keyof Lead]]).sort()] : [];
  const projects = ctx.existing.filter((r) => r.origin === c.primary.origin && !r.withdrawn);
  if (!projects.length) return sha1(JSON.stringify([c.basis,identity]));
  const referenced = new Set(projects.flatMap((r) => r.data.proposal.capabilityIds));
  const caps = ctx.capabilities.filter((v) => referenced.has(v.capability_id))
    .map((v) => [v.capability_id,v.statement,v.limits,v.languages,v.entry]).sort();
  const policies = ctx.policies.filter((v) => projects.some((r) => appliesToProject(r.data,v)))
    .map((v) => [v.policy_id,v.platform,v.market,v.statement,v.conflict,v.risk]).sort();
  return sha1(JSON.stringify([c.basis,identity,caps,policies]));
}

function attemptFor(c: Candidate, basis: string) {
  const fingerprint = sha1(c.rules + basis);
  return { fingerprint, attempt: sha1(c.primary.origin + fingerprint + c.retry) };
}

/** 补证发现的新内容仍可独立调查。两类队列互相让出空位，连续派生页面不能占满整个批次。 */
export function interleaveOrigins<T extends { followup: boolean; freshTrial?: boolean; group?: string; pool?: string; primary?: { sourceId: string } }>(ordered: readonly T[]): T[] {
  // 先轮转检索路径，再轮转发布者。同一渠道集中回来的大量相似结果不能把新路径挤到最后。
  const rotate = (followup: boolean) => rotateBy(rotateBy(ordered.filter((r) => r.followup === followup),
    (r) => r.primary?.sourceId), (r) => r.group);
  // 试抓与常规、历史待判交替取用，避免新流量再次淹没尚未结案的旧材料。
  const first = rotateBy(rotateBy(rotate(false), (r) => r.freshTrial ? 'trial' : 'other'), (r) => r.pool);
  return newestFirst(first, rotate(true));
}

/** 保留固定数量的读取批次在途。先完成的读取任务可以继续，不等待其他主体缓慢的最终复核。 */
export async function readBatches<T>(rows: T[], run: (batch: T[]) => Promise<void>, stopped: () => boolean) {
  let next = 0;
  const take = async () => {
    while (next < rows.length && !stopped()) {
      const start = next;
      next += BATCH;
      await run(rows.slice(start, next));
    }
  };
  const jobs = await Promise.allSettled(Array.from({ length: READ_PARALLEL }, () => take()));
  for (const task of jobs) if (task.status === 'rejected') throw task.reason;
  return rows.slice(next);
}

/** 快速提取使用自己的并发位。前一批仍在等待深入调查时，后续原文可以先读完并独立保存。
 * 深查沿原有排序串接各组，同时调查的主体数由 INVESTIGATE_PARALLEL 限制。 */
export async function screenAhead<T>(rows: T[], prepare: (items: T[]) => Promise<void>,
  investigate: (items: T[]) => Promise<void>, stop: () => boolean) {
  const failures: unknown[] = [];
  const width = BATCH * READ_PARALLEL;
  let pending = Promise.resolve();
  for (let start = 0; start < rows.length && !stop() && !failures.length; start += width) {
    const group = rows.slice(start, start + width);
    try {
      await readBatches(group, prepare, () => !!failures.length || stop());
    } catch (e) { failures.push(e); break; }
    pending = pending.then(async () => {
      if (!failures.length) await investigate(group);
    }).catch((err) => { failures.push(err); });
  }
  // 所有已派发任务都要等到写入收尾，不能在上一段还会写入费用时提前释放任务锁。
  await pending;
  if (failures.length) throw failures[0];
}

@Injectable()
export class OutreachService {
  private readonly log = new Logger('outreach');
  private activating?: Promise<Activation>;
  constructor(
    private readonly db: ClickHouseService,
    private readonly leads: LeadStore,
    private readonly store: OutreachStore,
    private readonly strategy: StrategyService,
    private readonly llm: LlmService,
    private readonly inquiry: BuyerInquiry,
    private readonly journal: StoreService,
  ) {}

  /** 在任何采集请求之前固定一次。CLI 和服务同时首次启动时只认最早的快照，不覆盖另一进程的记录。 */
  start(): Promise<Activation> {
    this.activating ??= this.activation(true).catch((err) => {
      this.activating = undefined;
      throw err;
    });
    return this.activating;
  }

  private async activation(write: boolean): Promise<Activation> {
    const read = async () => {
      const rows = await this.db.query<{ value:string }>(`SELECT value FROM ${this.db.database}.state FINAL
        WHERE scope='outreach_activation' ORDER BY key LIMIT 1`);
      if (!rows.length) return;
      const data = JSON.parse(rows[0].value) as Activation;
      if (!Number.isFinite(Date.parse(data.at)) || !Array.isArray(data.ties)) throw new Error('核查起点损坏，已停止派发');
      return data;
    };
    const prior = await read();
    if (prior) return prior;
    // 入库时间只有秒级。同一秒中早已存在的键另存摘要，随后入库的新原文不能被误分到历史。
    const row = await this.db.queryOne<{ stamp:number; ties:string[] }>(`WITH now64(3,'UTC') AS mark
      SELECT toUnixTimestamp64Milli(mark) AS stamp,groupUniqArray(lower(hex(SHA1(concat(platform,':',external_id))))) AS ties
      FROM ${this.db.database}.mentions FINAL WHERE fetched_at >= toDateTime(mark)`);
    const snapshot = { at: new Date(Number(row.stamp)).toISOString(), ties: row.ties };
    if (!write) return snapshot;
    await this.journal.setState('outreach_activation', snapshot.at, snapshot);
    const saved = await read();
    if (!saved) throw new Error('核查起点尚未持久化，已停止派发');
    return saved;
  }

  private sources(days?: number) {
    const d = this.db.database;
    const where = days === undefined
      ? `concat(platform,':',external_id) NOT IN (SELECT key FROM ${d}.state FINAL WHERE scope='${SCOPE}')`
      : `fetched_at >= now() - INTERVAL ${days} DAY AND url!='' AND NOT unavailable`;
    return this.db.query<SourceRow>(`SELECT platform,external_id,source_id,source_run,keyword,community,kind,title,
        substringUTF8(text,1,3000) AS text,url,author,lang,published_at,fetched_at,
        if(kind='广告',JSONExtractString(raw,'link_url'),'') AS company_domain,
        (${unavailableSql(d)}) AS unavailable
        FROM ${d}.mentions FINAL WHERE ${where} ORDER BY fetched_at DESC,external_id`);
  }

  /** 封存前用相同的线上候选条件复算未判原因。这里不能生成判断、外查或推进游标。 */
  async unjudgedReasons(ids: Set<string>) {
    const skipped = new Map<string,SkipReason>();
    if (!ids.size) return skipped;
    const [rows,accounts,evidence] = await Promise.all([this.sources(),this.leads.leads(),this.leads.evidenceRows('1',100000)]);
    const gates = candidateEvidence(accounts,evidence);
    for (const id of ids) skipped.set(id,'missingRecord');
    for (const row of rows) {
      const id = row.platform + ':' + row.external_id;
      if (!ids.has(id)) continue;
      const m = sourceMaterial(row);
      const reason = Number(row.unavailable) ? 'unavailable' :
        !m.url ? 'missingLink' : !publicUrl(m.url) ? 'invalidLink' :
        gates.match(m).reason ?? missingSource(m) ?? discoveryExclusion(m);
      if (reason) skipped.set(id,reason);
      else skipped.delete(id);
    }
    return skipped;
  }

  /** 原文和经营事件进入统一调查，是否值得交付由核实结果决定。 */
  private async candidates(days: number, ctx: Context) {
    const d = this.db.database;
    const plan = ctx.intake ?? intake({ days });
    const start = ctx.activation ?? await this.activation(false);
    const startMs = Date.parse(start.at), startSec = Math.floor(startMs / 1000) * 1000;
    const ties = new Set(start.ties);
    const beforeStart = (m: Material) => Date.parse(m.fetchedAt) < startSec || ties.has(sha1(m.origin));
    const history = historyCounts(start.at,plan.scope === 'incremental' ? 0 : days);
    const [rows, evidence, prior, accounts, ads, origins, direct, earlier, last] = await Promise.all([
      this.sources(ACTIVE_DAYS),
      this.leads.evidenceRows('1', 100000),
      this.db.query<Previous>(`SELECT key,JSONExtractString(value,'fingerprint') AS fingerprint,JSONExtractString(value,'basis') AS basis,
        JSONExtractString(value,'retryAt') AS due,JSONExtractString(value,'status') AS status,JSONExtractString(value,'scope') AS mode,
        JSONExtractString(value,'proof') AS proof,JSONExtractString(value,'kind') AS kind
        FROM ${d}.state FINAL WHERE scope='${SCOPE}' AND updated_at>=now()-INTERVAL ${ACTIVE_DAYS + 1} DAY`),
      this.leads.leads(),
      this.db.query<AdRow>(`SELECT network,ad_id,title,substringUTF8(text,1,1200) AS text,landing_url,advertiser,domain,
        source_id,started_at,fetched_at FROM ${d}.ads FINAL WHERE active=1 AND landing_url!=''
        AND fetched_at>=now()-INTERVAL ${ACTIVE_DAYS} DAY ORDER BY fetched_at DESC LIMIT 5000`),
      // 原文已写入但整页回执尚未写完的重启窗口，仍能用 discovery_run 关联审批范围。
      this.db.query<SearchOrigin>(`SELECT p.provider_run AS run,i.task AS task,i.parent AS parent,i.secondary AS secondary,
          if(i.task='${esc(ctx.runId)}',JSONExtract(p.value,'freshOrigins','Array(String)'),[]) AS fresh,
          (i.intake IN ('history','origin','backfill') OR i.task IN (SELECT run_id FROM ${d}.tasks FINAL
            WHERE kind='outreach' AND (JSONExtractString(input,'scope') IN ('history','origin','backfill')
              OR JSONExtractString(input,'origin')!=''))) AS restricted,
          i.day AS day,i.purpose AS purpose,p.key IN (SELECT JSONExtractString(value,'request') FROM ${d}.state FINAL
            WHERE scope='discovery_reuse' AND JSONExtractString(value,'type') IN ('regular','trial')) AS reused
        FROM (SELECT key,value,if(scope='discovery_run',JSONExtract(value,'String'),JSONExtractString(value,'run')) AS provider_run
          FROM ${d}.state FINAL WHERE scope IN ('discovery_run','discovery_page') AND updated_at>=now()-INTERVAL ${ACTIVE_DAYS + 1} DAY) AS p
        INNER JOIN (SELECT key,JSONExtractString(value,'task') AS task,JSONExtractString(value,'parentAttempt') AS parent,
          JSONExtractString(value,'intakeScope') AS intake,
          JSONExtractBool(value,'parentFollowup') AS secondary,JSONExtractString(value,'day') AS day,
          JSONExtractString(value,'type') AS purpose FROM ${d}.state FINAL
          WHERE scope='discovery_intent') AS i ON p.key=i.key`),
      // 原文按首次入库去重。查所有独立命中，以免把后来常规检索发现的同一条也锁为补证。
      this.db.query<{ origin: string; hitAt:string }>(`SELECT JSONExtractString(value,'origin') AS origin,
        max(JSONExtractString(value,'at')) AS hitAt
        FROM ${d}.state FINAL WHERE scope='source_hit' AND updated_at>=now()-INTERVAL ${ACTIVE_DAYS + 1} DAY
        AND JSONExtractString(value,'reason') NOT IN ('outside','outside_or_undated','cap')
        AND JSONExtractString(value,'request') NOT IN (SELECT key FROM ${d}.state FINAL
          WHERE scope='discovery_intent' AND JSONExtractString(value,'type')='inquiry') GROUP BY origin`),
      this.db.query<{ kind:string; origin:string }>(`SELECT scope AS kind,key AS origin FROM ${d}.state FINAL
        WHERE scope='buyer_discovery' OR (scope='discovery_fact' AND JSONExtractString(value,'scope') IN ('','incremental'))
        UNION ALL SELECT scope AS kind,JSONExtractString(value,'dossier','materials',1,'origin') AS origin FROM ${d}.state FINAL
        WHERE scope='discovery_progress' AND updated_at>=now()-INTERVAL ${ACTIVE_DAYS + 1} DAY
          AND JSONExtractString(value,'dossier','outcome')='decide' AND JSONLength(value,'dossier','routes')>0
          AND JSONExtractString(value,'dossier','reason')!=''
        UNION ALL SELECT scope AS kind,arrayJoin(JSONExtract(value,'ids','Array(String)')) AS origin FROM ${d}.state FINAL
        WHERE scope='discovery_incomplete' AND JSONExtractString(value,'step')='outreach'
          AND JSONExtractString(value,'scope') IN ('','incremental') AND updated_at>=now()-INTERVAL ${ACTIVE_DAYS + 1} DAY`),
      this.db.queryOne<{ lastStart: number }>(`SELECT toUnixTimestamp64Milli(max(started_at)) AS lastStart
        FROM ${d}.tasks FINAL WHERE kind='outreach' AND status IN ('done','failed')
          AND JSONExtractString(input,'scope') IN ('','incremental')`),
    ]);
    const previous = new Set(earlier.filter((r) => r.kind === 'buyer_discovery').map((r) => r.origin));
    const unfinished = new Set(earlier.filter((r) => ['discovery_fact','discovery_incomplete'].includes(r.kind)).map((r) => r.origin));
    const awaiting = new Set(earlier.filter((r) => r.kind === 'discovery_progress').map((r) => r.origin));
    const delivered = new Set(ctx.existing.map((v) => v.origin));
    const recent = Math.max(startSec,Math.floor(Number(last.lastStart)/1000)*1000);
    const from = Date.now() - days * 86400_000;
    const search = new Map(origins.map((r) => [r.run, r]));
    const independent = new Map(direct.map((r) => [r.origin, r.hitAt]));
    // 按首次真实回执计量，不以母案的来源、日期窗口裁掉刚取到的补证，也不按展示数或原文命中次数累加。
    const restrictedSupplemental = new Set(origins.filter((r) =>
      r.task === ctx.runId && r.purpose === 'inquiry' && r.restricted && !r.reused)
      .flatMap((r) => r.fresh).filter((key) => !independent.has(key))).size;
    const supporting = new Set<string>();
    ctx.materials.clear();
    ctx.profiles.clear();
    const gates = candidateEvidence(accounts,evidence);
    ctx.evidence = gates.evidenceByLead;
    const fingerprints = new Map(prior.map((r) => [r.key, r]));
    const ambiguous = new Set<string>();
    for (const l of accounts) {
      if (l.merged_into || l.suppressed || l.status === '无效' || l.kind !== 'company') continue;
      const name = normName(l.name);
      if (ctx.profiles.has(name)) ambiguous.add(name);
      if (name.length >= 4) ctx.profiles.set(name, l);
    }
    for (const name of ambiguous) ctx.profiles.delete(name);
    for (const ad of ads) {
      // 广告只能佐证业务活动，只有落地页与已知官网同域才会被取用。
      const domain = normDomain(ad.domain) || normDomain(ad.landing_url);
      if (!domain || !adLanding(ad.landing_url) || domain !== normDomain(ad.landing_url) || !publicUrl(ad.landing_url)) continue;
      append(ctx.materials, 'web:' + domain, {
        ref: '', origin: `ad:${ad.network}:${ad.ad_id}`, platform: ad.network, kind: '广告', author: ad.advertiser,
        url: ad.landing_url, sourceId: ad.source_id, query: domain, run: '', title: ad.title, text: ad.text,
        language: '', publishedAt: ad.started_at ? parseDate(ad.started_at).toISOString() : null,
        fetchedAt: parseDate(ad.fetched_at).toISOString(), independentKey: sha1(normalProof(ad.text || ad.title)),
      });
    }
    const pending: Candidate[] = [];
    const rules = sha1(ctx.scan + ctx.review + ctx.action + JSON.stringify([
      ctx.capabilities.map((v) => [v.capability_id, v.statement,v.limits]).sort(),
      ctx.policies.map((p) => [p.policy_id,p.statement,p.conflict,p.risk]).sort(),
    ]));
    for (const row of rows) {
      if (!publicUrl(row.url)) continue;
      const m = sourceMaterial(row);
      const receipt = search.get(m.run);
      const inquiry = receipt?.purpose === 'inquiry' && !receipt.reused && !independent.has(m.origin) ? receipt : undefined;
      // 限量核查获得的材料只归原案。另行指定这条原文，或日后由独立路径命中，才允许单独消费。
      if (inquiry?.restricted && plan.origin !== m.origin) continue;
      const freshTrial = receipt?.purpose === 'trial' && receipt.day === ctx.day;
      if (inquiry) supporting.add(m.origin);
      const { hash, lead, reason } = gates.match(m);
      if (reason) continue;
      if (missingSource(m)) continue;
      const score = discoveryPriority(m);
      if (!score) continue;
      const subject = subjectKey(m, lead);
      // 仅限制旧线索的旁证。首发本身仍可从任一合法业务信号开始调查。
      const previousRead = fingerprints.get(m.origin);
      if (previousRead?.kind !== 'exclude' && previousRead?.status !== 'evidence' &&
          (subject.startsWith('web:') || subject.startsWith('lead:') || subject.startsWith('author:'))) {
        append(ctx.materials, subject, m);
      }
      const related = lead ? ctx.evidence.get(lead.lead_id) ?? [] : [];
      const basis = sha1(JSON.stringify([Boolean(inquiry), m.kind,m.author,m.companyDomain,m.language,m.title,m.text,m.publishedAt,hash,
        related.filter((e) => e.mention_id !== m.origin && (e.added_by || e.mention_id)).map((e) => [e.url_hash, e.excerpt]).sort()]));
      const fact = sha1(JSON.stringify([ctx.scan,m.origin,m.kind,m.author,m.title,m.text,m.publishedAt,hash,Boolean(inquiry)]));
      // 排队轮换用发布者线索，不能凭同名自动归并档案或商机。
      const owner = (m.platform === 'jobs' || m.kind === '广告') && normName(m.author);
      const group = owner ? 'publisher:' + sha1(owner) : subject.startsWith('post:') ? m.independentKey : subject;
      pending.push({ primary: m, group, inquiry, freshTrial, followup: !!inquiry, score, lead, subject, basis, fingerprint: '', fact, rules, retry: '',
        attempt: '', pool: ctx.sourcePools.get(m.sourceId) === 'product_intel' ? 'product_intel' : 'leads',
        venue: ['reddit','reddit_comment','web'].includes(m.platform) && /^[a-zA-Z0-9_]{2,24}$/.test(row.community) ? row.community : '' });
    }
    // 新佐证会触发重新调查，只有查询词和抓取时间变化则不重复计费。
    const todo = pending.filter((c) => {
      // 搜索摘要和回读评论仍可作为材料，但不能单独令已经完成的母案重跑。
      const m = c.primary;
      const related = (ctx.materials.get(c.subject) ?? []).filter((v) =>
        v.origin !== m.origin && !supporting.has(v.origin) && v.independentKey !== m.independentKey &&
        urlHash(v.url) !== urlHash(m.url) && (v.run || v.publishedAt && Date.parse(v.publishedAt) >= from && discoveryPriority(v) > 0));
      const prior = fingerprints.get(m.origin);
      const due = !!prior?.due && Date.parse(prior.due) <= Date.now();
      // 来源筛选针对母案。它刚生成的补证往往有不同的来源编号，余额仍要记在本轮。
      const ownSupplement = plan.scope === 'incremental' && !!c.inquiry && c.inquiry.task === ctx.runId;
      const window = ownSupplement || ((!plan.origin || plan.origin === m.origin) &&
        (!plan.sources || plan.sources.has(m.sourceId)) &&
        Date.parse(plan.scope === 'incremental' ? m.fetchedAt : m.publishedAt ?? m.fetchedAt) >= from);
      if (beforeStart(m)) {
        if (delivered.has(m.origin)) { history.delivered++; return false; }
        // 重见旧链接、换搜索词或更新提示词都不能触发历史重算。须有新的独立命中及不同的业务材料。
        const hit = independent.get(m.origin);
        const proof = hit && hit > start.at ? related.filter((v) => v.run && !beforeStart(v)).map((v) => v.independentKey) : [];
        if (hit && hit > start.at && c.lead) for (const e of ctx.evidence.get(c.lead.lead_id) ?? []) {
          if (!e.added_by && e.url_hash !== urlHash(m.url) && e.excerpt.trim() && e.observed_at &&
              parseDate(e.updated_at).getTime() > startMs && parseDate(e.observed_at).getTime() > startMs) {
            proof.push(sha1(e.url_hash + e.excerpt));
          }
        }
        c.proof = incomingProof(proof, prior?.proof);
        const ongoing = !prior ? unfinished.has(m.origin) :
          prior.status === 'wait' && due && (!prior.mode || prior.mode === 'incremental');
        if (c.proof && c.proof !== prior?.proof) history.reactivated++;
        else if (!ongoing) {
          if (prior && !(prior.status === 'wait' && due)) return false;
          c.historical = true;
          history.pending++;
          if (prior || previous.has(m.origin)) history.previouslyJudged++;
          else history.unjudged++;
          if (plan.scope === 'incremental' || !window) return false;
          history.windowPending++;
        }
      } else c.proof = incomingProof(related.map((v) => v.independentKey), prior?.proof);
      if (!window || plan.scope === 'history' && !c.historical) return false;
      c.basis = sha1(c.basis + (c.proof ?? ''));
      const basis = decisionBasis(c,ctx);
      c.retry = due ? prior!.due : '';
      Object.assign(c,attemptFor(c,basis));
      return !prior || !!due || (plan.origin ? prior.fingerprint !== c.fingerprint : prior.basis !== basis);
    });
    todo.sort((a, b) => b.score - a.score || b.primary.fetchedAt.localeCompare(a.primary.fetchedAt));
    // 每五项保留一次轮转阅读，避免长尾原文在持续有新资料时永远等不到调查。
    const day = ctx.day;
    const randomRows = [...todo].sort((a,b) => sha1(day+a.fact).localeCompare(sha1(day+b.fact)));
    const positions = new Map(randomRows.map((v,i) => [v, i]));
    const order = new Map(todo.map((v,i) => [v, Math.min(i + Math.floor(i / 4), positions.get(v)! * 5 + 4)]));
    todo.sort((a,b) => order.get(a)! - order.get(b)!);
    const ordered = plan.scope === 'history' && plan.order === 'expiry'
      ? expiringFirst(todo,(c) => Date.parse(c.primary.publishedAt ?? c.primary.fetchedAt) + ACTIVE_DAYS * 86400000,
        (c) => c.score)
      : interleaveOrigins(todo);
    const fresh = (c: Candidate) => !c.historical && !beforeStart(c.primary) && Date.parse(c.primary.fetchedAt) >= recent;
    const queue = newestFirst(ordered.filter(fresh),ordered.filter((c) => !fresh(c)));
    // 只改变本轮已合格候选的读取顺序。历史隔离、人工锁、时效与实际断点键仍要重新核对。
    return { pending: plan.scope === 'incremental' && awaiting.size
      ? resumeReviews(queue,(candidate) => awaiting.has(candidate.primary.origin)) : queue, inspected: rows.length,
      history, restrictedSupplemental };
  }

  private async review(w:Work,ctx: Context): Promise<ScanResult> {
    const c = w.candidate;
    const { scan,model:scanModel,seq:scanSeq,task:scanRunId } = w.facts!;
    const m = c.primary;
    const acceptedIds = new Set<string>();
    let disposition = 'stop', retryAt = '', confirmed = false, corroborated = false;
    let commercial: ScanResult['commercial'] = 'unknown';
    let commercialQualified = 0;
    let unverifiedOriginal = false, missingContactRoute = false;
    let name = normName(businessName(m, scan));
    let verifiedDomain = c.lead?.domain ?? '';
    let cross = Boolean(name || c.lead?.kind === 'company' || ['service','watch','partner'].includes(scan.kind));
    const result = (outcome: string, checked = false): ScanResult => ({ id: m.origin, outcome, checked, accepted: acceptedIds,
      disposition: acceptedIds.size ? 'qualified' : disposition, retryAt: acceptedIds.size ? '' : retryAt,
      subject: c.subject, confirmed: confirmed || acceptedIds.size > 0, cross, corroborated,
      unverifiedOriginal: unverifiedOriginal && !acceptedIds.size && disposition === 'wait',
      missingContactRoute: missingContactRoute && !acceptedIds.size && disposition === 'wait',
      verifyDelivery: commercialQualified > 0 && !acceptedIds.size,
      commercial, commercialQualified,
      entity: verifiedDomain ? 'web:' + verifiedDomain : name ? 'org:' + sha1(name) : c.subject });
    if (scan.kind === 'exclude') return result(scan.kind);
    if (supportingContext(c.followup, scan)) {
      disposition = 'evidence';
      return result('补证背景，无独立业务活动');
    }
    if (c.lead?.suppressed || c.lead?.status === '无效') return result('不允许联系');
    const org = name;
    if (!c.lead && org.length >= 3) {
      c.lead = ctx.profiles.get(org);
      c.nameMatch = Boolean(c.lead);
      c.subject = subjectKey(m, c.lead);
    }
    if (c.lead?.suppressed || c.lead?.status === '无效' ||
      c.lead?.contact_permission === '仅观察' && c.lead.locked_fields.includes('contact_permission')) return result('不允许联系');
    if (!includesQuote(m, scan.request)) throw new Error('原文锚点缺失或失配');
    // 指定单条、历史复核与回采的事实沿用原案的提取和决定。不能覆盖自动检索已引用的原文锚点。
    if (ctx.intake.scope === 'incremental' && !ctx.intake.sources) {
      await this.journal.setState('discovery_fact', m.origin, {
        scope: ctx.intake.scope,
        operation: publicSnippet(scan.operation || scan.request), gap: publicSnippet(scan.gap), source: m.sourceId,
        trigger: publicSnippet(scan.trigger,120), constraint: publicSnippet(scan.constraint,120), kind: scan.kind,
        locale: m.language, venue: c.venue, anchor: sha1(scan.request), version: ctx.version,
      });
    }
    if (!ctx.investigations.has(c.attempt) && ctx.investigations.size >= ctx.policy.maxInvestigations) return result('留待本轮后续调查');
    timeLeft(ctx.deadlineMs);
    ctx.investigations.add(c.attempt);
    const evidence = c.lead ? ctx.evidence.get(c.lead.lead_id) ?? [] : [];
    const company = c.lead?.kind === 'company' && !c.nameMatch ? c.lead.domain : '';
    const linked = new Set(evidence.filter((e) => !e.irrelevant && e.added_by !== 'system:search').map((e) => e.mention_id).filter(Boolean));
    const related = (ctx.materials.get(c.subject) ?? []).filter((r) => r.origin !== m.origin)
      .map((r) => company && linked.has(r.origin) ? { ...r, attributedTo:company } : r);
    const now = new Date();
    const investigated = await this.inquiry.investigate(c, scan, related, evidence, ctx, c.attempt);
    const { materials, routes, checks, actions } = investigated;
    if (investigated.company) {
      name = normName(investigated.company);
      cross = true;
    }
    if (investigated.domain && (!c.nameMatch || investigated.support)) verifiedDomain = investigated.domain;
    // 免费索引常常不带时间。只对仍有核实价值的原帖回读详情，日期不从抓取时间猜。
    const detail = !m.publishedAt && needsPostCheck(m) && investigated.outcome !== 'stop' &&
      routes.some((r) => r.kind === 'reply') ? await this.inquiry.verifyPost(m, ctx) : undefined;
    if (detail?.post) {
      materials[0] = detail.post;
      checks.push('原始平台已核对发布时间与正文');
    } else if (detail) {
      disposition = 'stop'; return result('原帖已失效', true);
    }
    if (investigated.domain && investigated.outcome !== 'stop' && materials[0].kind !== '搜索摘要') {
      confirmed = await this.inquiry.attach(c, investigated, ctx.runId);
      if (confirmed && c.lead) {
        ctx.profiles.set(normName(c.lead.name), c.lead);
        verifiedDomain = c.lead.domain;
        // 核实官网会把原文挂到档案。若最后一步中断，只允许相同材料、身份、人工锁、规则
        // 及复核周期回到本次调查；新证据或权限变化则使用新的调查键。
        if (investigated.outcome === 'decide') {
          const expected = attemptFor(c,decisionBasis(c,ctx)).attempt;
          if (expected !== c.attempt) await this.journal.setState('discovery_extract',c.fact,{
            scan, model:scanModel, seq:scanSeq, task:scanRunId, resume:{ expected, attempt:c.attempt },
          } satisfies Extracted);
        }
      }
    }
    unverifiedOriginal = materials[0].kind === '搜索摘要' || !materials[0].publishedAt;
    missingContactRoute = !routes.length;
    disposition = investigated.outcome === 'stop' ? 'stop' : 'wait';
    retryAt = disposition === 'stop' ? '' : investigated.retryAt || new Date(Date.now() + 3 * 86400000).toISOString();
    const remember = async (support: ReturnType<typeof corroboration>) => {
      if (!support || corroborated || c.lead?.suppressed || investigated.outcome === 'stop') return;
      await this.journal.setState('discovery_corroboration',c.attempt,{
        origin:m.origin, entity:investigated.domain, anchor:support.anchor, support, task:ctx.runId,
      });
      corroborated = true;
    };
    await remember(investigated.support);
    if (c.nameMatch && !confirmed && routes.some((r) => ['email','form'].includes(r.kind))) return result('同名主体仍待核实', true);
    if (materials[0].kind === '搜索摘要') return result('尚未核实首发原文', true);
    if (investigated.outcome !== 'decide') return result(investigated.reason || '待查', true);
    if (jobOnly(m) && !materials.some((r) => !jobOnly(r) && !['商务联系页','LinkedIn 资料'].includes(r.kind))) {
      return result('只有招聘或主体信息', true);
    }
    const previous = () => ctx.existing.filter((r) => r.subject === c.subject || r.origin === m.origin || urlHash(r.data.trace.input[0].url) === urlHash(m.url));
    const policies = ctx.policies.map(({ policy_id, market, platform, statement, risk, conflict, verified_at, source_url }) =>
      ({ policy_id, market, platform, statement, risk, conflict, verified_at, source_url }));
    const input = {
      now: now.toISOString(), source: scan, investigation: actions.map(({ question,hypothesis,against,result }) => ({ question,hypothesis,against,result })),
      acceptance: '有具体业务事实、使用限制或选型依据即可验证。间接机会不要求求购原话。who 用简短身份或企业名称，省略用户名。',
      policies: policies.map(({ market, platform, statement, risk, conflict }) => ({ market, platform, statement, risk, conflict })),
      materials: materials.map((r) => ({ ref: r.ref, platform: r.platform, title: publicSnippet(r.title),
        text: publicSnippet(r.text, 3000), language: r.language, sameAuthor: Boolean(r.author && r.author === m.author),
        kind: r.kind, publishedAt: r.publishedAt,
        linked: linkedActivity(r,investigated.domain) })),
      routes: routes.map(({ ref, kind }) => ({ ref, kind })),
      capabilities: ctx.capabilities.map((cap) => ({ id: cap.capability_id, name: cap.name, statement: cap.statement.slice(0, 200), limits: cap.limits.slice(0, 100) })),
      existing: previous().slice(-15).map((x) => ({ id: x.id, topic: x.data.proposal.topic })),
    };
    w.atReview = true;
    const ask = async (correction?: string) => {
      const key = c.attempt + (correction ? ':repair' : ':first');
      const prior = await this.journal.getState<{ value: ReturnType<typeof ReviewBatch.parse>; usage: { model: string }; seq?: number; task: string } | null>('discovery_review_call', key, null);
      if (prior) return prior;
      // 终审用 max 档，思考 token 计入额度：2026-12-18 回放 max 档终审，思考加结果最多约 3 万 token。
      const response = await this.llm.object(ReviewBatch, ctx.review, JSON.stringify({ ...input, correction }), {
        tier: 'heavy', task: 'buyer_review', maxOutputTokens: 40000,
        // 终审仍受本案、业务时段与模型的共同截止约束，不能在第 180 秒另切一刀。
        deadlineMs: ctx.deadlineMs, beforeRequest:ctx.beforeRequest,
      });
      const log = { value: response.value, usage: { model: response.usage.model }, seq: response.seq, task: ctx.runId };
      await this.journal.setState('discovery_review_call', key, log);
      return log;
    };
    const basis = { ...investigated, now, lead: c.lead, domain: investigated.domain || c.lead?.domain || '',
      subject: c.subject, capabilities: ctx.capabilities };
    type Judged = { proposal: typeof review.value.opportunities[number];
      accepted?: Exclude<ReturnType<typeof validateOpportunity>, string>;
      commercial?: Exclude<ReturnType<typeof validateCommercial>, string>; reason?: string };
    const judge = (items: typeof review.value.opportunities): Judged[] => items.map((proposal) => {
      const ok = validateCommercial(proposal,basis);
      if (typeof ok === 'string') return { proposal, reason: ok };
      const accepted = validateOpportunity(proposal,basis);
      return typeof accepted === 'string' ? { proposal, commercial: ok, reason: accepted } : { proposal, commercial: ok, accepted };
    });
    let review = await ask();
    let judged = judge(review.value.opportunities);
    let verdicts = judged.map((v) => typeof v.accepted === 'string' || !v.accepted ? v.reason ?? '未通过校验' : v.accepted);
    // 只有逐字引用、数字或开场白格式出错时修正一次，不重试业务否决。
    const fixable = ['引文与原文不符', '使用了证据之外的数字', '开场白过长或没有说明身份', '时间或需求触发点缺少原话'];
    if (verdicts.length && verdicts.every((v) => typeof v === 'string' && fixable.includes(v))) {
      const reason = [...new Set(verdicts)].join('、');
      checks.push(`首轮复核未通过（调用 ${review.seq ?? '-'}）：${reason}`);
      review = await ask(`上轮校验发现${reason}。仍按原始证据独立判断。引文逐字连续，所有阿拉伯数字必须原样出现在引文里，不把 one 或 no 写成数字，不增写预算、数量或天数。开场白明确来自 Wizstar。没有合格需求仍返回空数组。`);
      judged = judge(review.value.opportunities);
      verdicts = judged.map((v) => !v.accepted ? v.reason ?? '未通过校验' : v.accepted);
    }
    const reasons = new Set<string>();
    const check = needsPostCheck(m) && judged.some((v) => v.accepted?.route.kind === 'reply')
      ? detail ?? await this.inquiry.verifyPost(m, ctx) : undefined;
    commercialQualified = judged.filter((v) => v.commercial).length;
    if (commercialQualified) commercial = 'qualified';
    for (const verdict of judged) {
      const accepted = verdict.accepted;
      if (!accepted) { reasons.add(verdict.reason || '未通过校验'); continue; }
      if (check && accepted.route.kind === 'reply') {
        if (!postMatches(accepted, check)) { reasons.add('原帖已失效或引文已变更'); continue; }
        accepted.route.verifiedAt = check.at;
      }
      const p = accepted.proposal;
      if (!p.direct) await remember(proposalSupport(p,materials,investigated.domain));
      const id = opportunityId(c.subject, accepted, m, previous(), review.value.opportunities.filter((o) => o.topic === p.topic).length === 1);
      if (acceptedIds.has(id)) continue;
      const trace = {
        input: materials, actions, original: m, postCheck: check ? postReceipt(check) : undefined, policies, scan, decision: review.value.decision, checks, runId: review.task, attempt: c.attempt, version: ctx.version,
        model: review.usage.model, prompt: PROMPT_FILES.buyer_review, promptHash: sha1(ctx.review).slice(0, 8),
        scanRunId, scanModel, scanHash: sha1(ctx.scan).slice(0, 8), capabilityIds: p.capabilityIds, scanSeq, reviewSeq: review.seq,
        capabilities: ctx.capabilities.filter((cap) => p.capabilityIds.includes(cap.capability_id)).map((cap) => ({
          id: cap.capability_id, name: cap.name, source: cap.source_url, verified: cap.verified_at,
          statement: cap.statement, limits: cap.limits,
        })),
      };
      const data = { ...accepted, trace };
      await this.store.save(id, c.subject, c.lead?.lead_id ?? '', data);
      const prior = previous().find((v) => v.id === id);
      if (prior) Object.assign(prior, { data, origin: m.origin, subject: c.subject, withdrawn: false });
      else ctx.existing.push({ id, subject: c.subject, data, leadId: c.lead?.lead_id ?? '', sourceId: m.sourceId,
        origin: m.origin, stage: 'new', owner: '', revision: '', updatedAt: now.toISOString(), history: [] });
      acceptedIds.add(id);
    }
    // 模型明确返回空 opportunities 是商业否决，必须结案；只有产物未通过本地校验时才留待复查。
    if (!acceptedIds.size && !judged.length) {
      disposition = 'unqualified';
      retryAt = '';
      commercial = 'unqualified';
    }
    return result(acceptedIds.size ? '已核实' : [...reasons].join('、') || review.value.decision || '保留观察', true);
  }

  /** 在常规采集轮每天重查一次未处理的原帖。原文变化时撤下，不再花钱让模型解释失效证据。 */
  private async refreshPosts(ctx: Context) {
    const stats = { checked: 0, withdrawn: 0, failed: 0 };
    for (const item of ctx.existing) {
      const m = item.data.trace.input[0];
      if (item.withdrawn || ['skipped', 'won'].includes(item.stage) || item.data.route.kind !== 'reply'
        || !needsPostCheck(m) || Date.parse(item.data.expiresAt) <= Date.now()
        || Date.parse(item.data.trace.postCheck?.at ?? '') > Date.now() - 86400_000) continue;
      try {
        const check = await this.inquiry.verifyPost(m, ctx);
        const reason = postMatches(item.data, check) ? '' : '原帖已失效或引文已变更';
        await this.store.recordCheck(item.id, item.origin, ctx.runId, reason, postReceipt(check));
        stats.checked++;
        if (reason) { item.withdrawn = true; stats.withdrawn++; }
      } catch (err) {
        // 上游故障与作者撤回分开处理，保留上次核对时间，下一轮再查。
        stats.failed++;
        this.log.warn(`原帖核对暂未完成 ${(err as Error).name}`);
      }
    }
    return stats;
  }

  /** 先批量恢复已完成的判断和事实。只有缺编号、引文失配的项才进入补读。 */
  private async extract(batch: Work[], ctx: Context, interrupted: (error: unknown) => void) {
    const states = await this.db.query<{ scope: string; key: string; value: string }>(
      `SELECT scope,key,value FROM ${this.db.database}.state FINAL WHERE
       (scope IN ('discovery_extract','discovery_declined') AND key IN (${batch.map((w) => "'" + w.candidate.fact + "'").join(',')}))
       OR (scope='discovery_decision' AND key IN (${batch.map((w) => "'" + w.candidate.attempt + "'").join(',')}))`);
    const cache = new Map(states.map((s) => [s.scope + ':' + s.key, s.value]));
    const restore: Row[] = [];
    const recovered: Row[] = [];
    const recoveredAt = new Date();
    for (const w of batch) {
      w.selected = true;
      const c = w.candidate;
      const decision = cache.get('discovery_decision:' + c.attempt);
      const facts = cache.get('discovery_extract:' + c.fact);
      if (decision) {
        const status = JSON.parse(decision).status;
        w.outcome = status === 'evidence' ? 'evidence' : 'reviewed';
        w.reused = true;
        restore.push({ scope: SCOPE, key: c.primary.origin, value: decision, updated_at: new Date() });
        recovered.push(discoveryErrorCleared(c.primary.origin, ctx.runId, recoveredAt));
      } else if (facts) {
        w.facts = JSON.parse(facts) as Extracted;
        if (w.facts.resume?.expected === c.attempt) c.attempt = w.facts.resume.attempt;
        const refusal = cache.get('discovery_declined:' + c.fact);
        if (refusal) {
          const previous: Declined = JSON.parse(refusal);
          if (previous.attempt === c.attempt) w.declined = previous;
        }
        w.reused = true;
        w.extracted = true;
        recovered.push(discoveryErrorCleared(c.primary.origin, ctx.runId, recoveredAt));
      }
    }
    if (restore.length || recovered.length) await this.db.insert('state', [...restore, ...recovered]);
    let missing = batch.filter((w) => !w.facts && !w.outcome);
    let failureKind: LlmErrKind | null = null;
    for (let attempt = 0; attempt < 2 && missing.length; attempt++) {
      const prompts = missing.map(({ candidate: { primary: m, followup } }, i) => ({
        id: 'm' + (i + 1), title: publicSnippet(m.title), text: publicSnippet(m.text, 2200), kind: m.kind,
        employer: m.platform === 'jobs' || m.kind === '广告' ? publicSnippet(m.author, 110) : '',
        platform: m.platform, date: m.publishedAt, ...(followup ? { supplement: true } : {}),
      }));
      let response;
      try {
        response = await this.llm.object(ScanBatch, ctx.scan, JSON.stringify(prompts), {
          // 思考 token 计入额度：2026-12-18 回放 high 档快筛，思考加结果最多约 1.4 万 token。
          task: 'buyer_scan', tier: 'fast', thinking: EFFORT_MID, maxOutputTokens: 32000, deadlineMs: ctx.deadlineMs,
        });
      } catch (e) {
        const kind = classifyErr(e);
        failureKind = kind;
        if (e instanceof DispatchDeadline) for (const w of missing) w.deadlineHeld = true;
        if (kind === 'rejected') for (const w of missing) w.rejected = true;
        interrupted(e);
        break;
      }
      const saved: Row[] = [];
      const cleared: Row[] = [];
      const clearedAt = new Date();
      for (const [index, w] of missing.entries()) {
        const matches = response.value.items.filter((v) => v.id === prompts[index].id);
        if (matches.length !== 1) continue;
        const scan = matches[0];
        if (scan.kind !== 'exclude' && !includesQuote(w.candidate.primary, scan.request)) continue;
        w.facts = { scan, model: response.usage.model, seq: response.seq, task: ctx.runId };
        w.extracted = true;
        saved.push({ scope: 'discovery_extract', key: w.candidate.fact, value: JSON.stringify(w.facts), updated_at: new Date() });
        cleared.push(discoveryErrorCleared(w.candidate.primary.origin, ctx.runId, clearedAt));
      }
      if (saved.length) await this.db.insert('state', [...saved, ...cleared]);
      missing = missing.filter((w) => !w.facts);
    }
    const failureAt = new Date().toISOString();
    const failures: Row[] = [];
    for (const w of missing) {
      if (w.deadlineHeld) continue;
      w.outcome = 'error';
      failures.push(discoveryErrorState(w.candidate.primary.origin, {
        runId: ctx.runId, stage: 'extract', errorKind: failureKind ?? 'invalid_output', at: failureAt,
      }));
    }
    if (failures.length) await this.db.insert('state', failures);
  }

  /** 每条决定连同最新游标一起落库。完成前不能单独推进游标。 */
  private async resolve(w: Work, ctx: Context) {
    const c = w.candidate;
    const { scan, model, seq, task } = w.facts!;
    // 补证仍能发现独立的业务活动，但不能自行扩张下一棵搜索树。独立路径命中后移除这一约束。
    // 预算从首次进入单案调查计算。重试、修正草稿和最终复核共用，在本轮不能重置。
    w.deadlineMs ??= Math.min(ctx.deadlineMs ?? Infinity, Date.now() + ctx.policy.maxSeconds * 1000);
    const beforeRequest = (fingerprint: string) => {
      const prior = w.declined;
      if (prior) {
        // 内容限制不靠定时器解除。一般拒绝先留到下个业务日，同一请求再被拒才按既有周期降频。
        const filtered = ['content_filter','content_policy_violation','content_filter_error','moderation_blocked'].includes(prior.code);
        if (filtered || prior.first === fingerprint && prior.nextDay > ctx.day) throw new WaitForNewRequest();
      }
      w.first = fingerprint;
    };
    const r = await this.review(w,{ ...ctx,sealedSearch:c.followup, deadlineMs:w.deadlineMs,beforeRequest });
    if (r.outcome === '留待本轮后续调查') return;
    const value = JSON.stringify({
      day: ctx.day, scope: ctx.intake.scope, proof: c.proof,
      followup: c.followup, parentAttempt: c.inquiry?.parent, secondary: !!c.inquiry?.secondary,
      checked: r.checked, cross: r.cross, corroborated: r.corroborated, entity: r.entity,
      unverifiedOriginal:r.unverifiedOriginal, missingContactRoute:r.missingContactRoute,
      commercial:r.commercial, commercialQualified:r.commercialQualified, deliveryBlocked:r.verifyDelivery,
      basis: decisionBasis(c,ctx,!!c.nameMatch && !r.confirmed), fingerprint: c.fingerprint,
      runId: ctx.runId, sourceId: c.primary.sourceId, attempt: c.attempt,
      kind: scan.kind, reason: scan.reason, result: r.outcome, model, seq, fact: c.fact, scanRunId: task,
      origin: r.id, subject: r.subject, confirmed: r.confirmed, status: r.disposition, retryAt: r.retryAt,
      version: ctx.version, opportunities: [...r.accepted],
    });
    const now = new Date();
    const updates = [
      { scope: 'discovery_decision', key: c.attempt, value, updated_at: now },
      { scope: SCOPE, key: r.id, value, updated_at: now },
      discoveryErrorCleared(r.id, ctx.runId, now),
      ...(r.checked ? [{ scope: 'discovery_progress', key: c.attempt, value: 'null', updated_at: now }] : []),
    ];
    return { updates, w, r };
  }

  async run(runId: string, params: Record<string, unknown> = {}, businessDay = bjDate(new Date()), round?: Round,
    backfill?: readonly string[]) {
    const plan = intake(params, backfill);
    const { days, limit, scope } = plan;
    const activation = await this.start();
    const [pinned, existing, caps, policies] = await Promise.all([
      this.strategy.pinned(), this.store.all(), this.leads.capabilities(), this.leads.policies(),
    ]);
    if (plan.dataset) {
      const ids = pinned.strategy.sources.filter((s) => s.dataset === plan.dataset && s.enabled).map((s) => s.id);
      if (plan.dataset === 'leads') ids.push(...(pinned.strategy.paths ?? []).map((s) => s.id));
      plan.sources = new Set(ids.filter((id) => !plan.sources || plan.sources.has(id)));
    }
    const prompt = (k: string) => pinned.strategy.prompts?.[k]?.trim() || this.strategy.promptDefault(k);
    const ctx: Context = { pageReads: new Map(), sites: new Map(), day: businessDay, deadlineMs: round?.deadline,
      intake: plan, activation,
      scan: prompt('buyer_scan'), review: prompt('buyer_review'), action: prompt('buyer_action'), sourcePools: new Map(pinned.strategy.sources.map((s) => [s.id, s.dataset])),
      policy: pinned.strategy.discovery!, version: pinned.version, investigations: new Set(), runId, existing, policies, profiles: new Map(), evidence: new Map(), materials: new Map(),
      capabilities: caps.filter((c) => c.status === '官方确认' && !c.conflict) };
    if (!ctx.capabilities.length) throw new Error('没有可用的官方能力基线');
    const { pending, inspected, history } = await this.candidates(days, ctx);
    const refresh = scope === 'incremental' ? await this.refreshPosts(ctx) : undefined;
    const work = new Map<string, Work>();
    const enqueue = (items: Candidate[], arrived: boolean) => {
      const fresh: Work[] = [];
      for (const candidate of items) {
        if (work.has(candidate.primary.origin)) continue;
        const w: Work = { candidate, followup: candidate.followup, arrived, selected: false, extracted: false, reused: false };
        work.set(candidate.primary.origin, w);
        fresh.push(w);
      }
      return fresh;
    };
    const locks = new Map<string, Promise<void>>();
    const resumed: string[] = [];
    const reasons: Record<string, number> = {};
    const deadline = round?.deadline ?? Infinity;
    let scanErrors = 0, denied = false, scanPaused = false, policyChanged = false;
    const timeouts = new Set<string>();
    let paused = '', capacityProbe = false, waitMs = 0;
    const checks: {waitMs:number; recovered:boolean}[] = [];
    const expired = () => Date.now() >= deadline;
    const stopRead = () => denied || policyChanged || expired() || scanPaused || scanErrors >= 3;
    const stillAuthorized = async () => {
      if (await this.strategy.currentVersion() === ctx.version) return true;
      policyChanged = true;
      paused = '策略有变，等待下一轮重新核查';
      return false;
    };
    const fail = (error: unknown, attempt: string) => {
      const kind = classifyErr(error);
      const delay = capacityDelay(error, Date.now());
      if (kind === 'auth') denied = true;
      else if (delay !== null) {
        paused = '模型容量不足';
        waitMs = Math.max(waitMs, delay);
      } else if (kind === 'timeout' || kind === 'server' || kind === 'network') {
        timeouts.add(attempt);
        if (timeouts.size >= 2) paused = '模型请求连续失败';
      }
    };

    const settle = async (rows: Work[]) => {
      if (!rows.length) return;
      const results = await Promise.all(rows.map((w) => this.resolve(w, ctx)));
      const complete = results.filter((result) => result !== undefined);
      await this.db.insert('state', complete.flatMap(({ updates }) => updates));
      // 逐项理由连同证据一同落库。这里只汇总有限的状态，保证 tasks.output 始终是一份完整 JSON。
      for (const { w, r } of complete) {
        w.checked = r.checked;
        w.qualified = r.accepted.size;
        w.commercialQualified = r.commercialQualified;
        if (r.disposition === 'evidence') w.outcome = 'evidence';
        else if (r.disposition === 'wait') w.outcome = 'waiting';
        else {
          w.outcome = 'reviewed';
          w.terminal = r.accepted.size ? 'qualified' : r.outcome === 'exclude' ? 'excluded'
            : r.disposition === 'unqualified' ? 'unqualified' : 'stopped';
        }
        reasons[r.disposition] = (reasons[r.disposition] ?? 0) + 1;
      }
    };
    const prepare = async (batch: Work[]) => {
      let interrupted = false;
      await this.extract(batch, ctx, (e) => {
        interrupted = true;
        scanErrors++;
        if (classifyErr(e) === 'auth') denied = true;
        else if (capacityDelay(e, Date.now()) !== null || e instanceof DispatchDeadline) scanPaused = true;
      });
      if (!interrupted && batch.some((w) => w.extracted && !w.reused)) scanErrors = 0;
      // 快筛可以独立消化无关信息和单纯佐证。重模型限流不应阻塞这些已经可以核实的原文。
      await settle(batch.filter((w) => {
        const scan = w.facts?.scan;
        return scan && (scan.kind === 'exclude' || supportingContext(w.followup, scan));
      }));
    };

    const investigate = async (rows: Work[], retry = false) => {
      let cursor = 0;
      const next = async () => {
        while (!denied && !expired() && !paused && cursor < rows.length) {
          const w = rows[cursor++];
          const c = w.candidate;
          if (!w.facts || w.deadlineHeld || w.outcome && w.outcome !== 'error') continue;
          if (w.deadlineMs !== undefined && Date.now() >= w.deadlineMs) {
            w.deadlineHeld = true;
            continue;
          }
          if (!ctx.investigations.has(c.attempt) && ctx.investigations.size >= ctx.policy.maxInvestigations) continue;
          if (retry && w.outcome === 'error') {
            // 写入确认可能在响应途中丢失。可回读到完整决定时不再次提交模型或销售事件。
            const saved = await this.journal.getState<{ status: string } | null>('discovery_decision', c.attempt, null);
            if (saved) {
              w.reused = true;
              w.outcome = saved.status === 'evidence' ? 'evidence' : saved.status === 'wait' ? 'waiting' : 'reviewed';
              continue;
            }
            resumed.push(c.primary.origin);
            w.outcome = undefined;
          }
          const subject = normName(businessName(c.primary, w.facts.scan)) || c.subject;
          // 同一主体的不同任务仍逐一判断，后一条能复用前一条已确认的主体和页面。
          const decision = (locks.get(subject) ?? Promise.resolve()).then(async () => {
            if (denied || paused) return;
            timeLeft(w.deadlineMs ?? deadline);
            await settle([w]);
          });
          locks.set(subject, decision.catch(() => undefined));
          try {
            await decision;
            if (w.checked) timeouts.clear();
          } catch (error) {
            if (error instanceof WaitForNewRequest) {
              w.rejectionHeld = true;
              if (!w.first) ctx.investigations.delete(c.attempt);
              continue;
            }
            if (error instanceof DispatchDeadline) {
              w.deadlineHeld = true;
              if (error.readyAt > Date.now()) {
                paused = '模型容量不足';
                waitMs = Math.max(waitMs, error.readyAt - Date.now());
              }
              continue;
            }
            const kind = classifyErr(error);
            w.outcome = 'error';
            w.rejected = kind === 'rejected';
            w.invalidOutput = kind === 'schema';
            await this.db.insert('state', [discoveryErrorState(c.primary.origin, {
              runId, stage: 'investigate', errorKind: kind, at: new Date().toISOString(),
            })]);
            if (error instanceof ModelRequestRejected) {
              const first = w.first ?? error.fingerprint;
              const retry = w.declined?.first === first ? ctx.policy.retryDays : 1;
              await this.journal.setState('discovery_declined',c.fact,{
                attempt:c.attempt, first, actual:error.fingerprint, code:error.code, nextDay:later(businessDay,retry), run:runId,
              } satisfies Declined);
            }
            fail(error,c.attempt);
            this.log.warn(`需求核验未完成，保留待判 ${(error as Error).name}`);
          }
        }
      };
      // 模型队列限制同时调查的主体数；恢复先派一个案子。
      const jobs = await Promise.allSettled(retry && capacityProbe ? [next()] : Array.from({ length: INVESTIGATE_PARALLEL }, () => next()));
      for (const job of jobs) if (job.status === 'rejected') throw job.reason;
    };

    // 终审已经用过完整时间窗，不能因业务层接着重发而让同一原文耗尽整轮。
    const retryable = (w: Work) => !w.rejected && !w.invalidOutput && !w.rejectionHeld && !w.deadlineHeld &&
      !w.atReview && (w.outcome === 'error' || !w.outcome);
    const inspectReady = async (window: Work[]) => {
      const active = window.filter((w) => w.facts && !w.outcome);
      if (!active.length) return;
      await investigate(active);
      if (paused && round && !capacityProbe && !denied) {
        // 一次短等待后按在途断点复查。进入长退避后不得再重发这个失败项。
        const delay = Math.max(waitMs, 60_000);
        if (!policyChanged && active.some((w) => retryable(w) &&
          Date.now() + delay < (w.deadlineMs ?? deadline))) {
          capacityProbe = true;
          await round.sleep(delay);
          if (expired() || !await stillAuthorized()) return;
          paused = '';
          timeouts.clear();
          waitMs = 0;
        }
      }
      if (!denied && !paused && !expired()) {
        const unfinished = active.filter(retryable);
        if (unfinished.length) await investigate(unfinished, true);
      }
    };

    // 社区轮之间常有数小时。短恢复失败后，只用已经提取、仍未深查的下一个项目探测。
    // 跨组共用既有的退避次数。重试不发新采集轮，不得重置已用调查名额。
    const resumeWaiting = async (rows: Work[]) => {
      const delays = round?.recoveryMins;
      if (!round || !delays || scope !== 'incremental' || limit !== undefined) return;
      const available = (w: Work) => w.facts && !w.outcome && !w.rejectionHeld && !w.deadlineHeld && w.deadlineMs === undefined;
      while (paused && !denied && !policyChanged && !expired() && checks.length < delays.length &&
          ctx.investigations.size < ctx.policy.maxInvestigations) {
        const next = rows.find(available);
        if (!next) break;
        const delay = Math.max(waitMs,delays[checks.length] * 60_000);
        // 至少保留一个完整的单案时限。没有空间就交给下一真实时段。
        if (Date.now() + delay + ctx.policy.maxSeconds * 1000 >= deadline) break;
        await round.sleep(delay);
        if (expired() || !await stillAuthorized()) break;
        const previous = paused;
        paused = '';
        timeouts.clear();
        waitMs = 0;
        await investigate([next]);
        const recovered = (next.outcome === 'reviewed' || next.outcome === 'waiting') && next.checked === true;
        checks.push({waitMs:delay,recovered});
        if (!recovered) {
          paused ||= previous;
          continue;
        }
        await investigate(rows.filter(available));
      }
    };

    // 手工确认范围之外的存量只在历史余额里展示，不能进入本任务的自动恢复键。
    const authorized = scope === 'incremental' ? pending : pending.slice(0,limit);
    let wave = enqueue(authorized, false).slice(0, limit);
    let restrictedSupplemental = 0;
    // 首发、补证都在相同的核验链内。只追加本轮新产生且尚未读过的材料，避免把同步采集和自身旧证据反复重算。
    for (;;) {
      const before = ctx.investigations.size;
      await screenAhead(wave, prepare, inspectReady, stopRead);
      if (paused) await resumeWaiting(wave);
      if (before === ctx.investigations.size && !(before === 0 && (refresh?.checked || refresh?.failed))) break;
      const more = await this.candidates(days, ctx);
      restrictedSupplemental = more.restrictedSupplemental;
      // 手工限量和定时调查都结清本轮实际新增的补证，只有自动增量可继续派发。
      if (scope !== 'incremental') break;
      wave = enqueue(more.pending.filter((c) => c.inquiry?.task === runId), true);
      if (!round || limit !== undefined || !wave.length || stopRead()) break;
    }

    const all = [...work.values()];
    if (expired()) for (const w of all) if (!w.outcome) w.deadlineHeld = true;
    const counts = queueTotals(all);
    const historical = all.filter((w) => w.candidate.historical);
    history.selected = historical.length;
    history.screened = historical.filter((w) => w.outcome === 'reviewed' || w.outcome === 'evidence').length;
    history.remaining = history.pending - history.screened;
    history.windowRemaining = history.windowPending - history.screened;
    const ids = all.filter((w) => !w.outcome || w.outcome === 'error').map((w) => w.candidate.primary.origin);
    const pause = !ids.length ? '' : denied ? '授权异常' : expired() ? '已到本轮处理时限' :
      paused || (counts.deadlineHeld ? '调查时间不足，保留未派发项' : scanPaused ? '快速模型容量不足' : scanErrors >= 3 ? '批量提取连续失败' :
        ctx.investigations.size >= ctx.policy.maxInvestigations ? '本轮调查额度用完' :
          counts.rejected ? '模型拒绝了部分请求，已保留待核查项' :
          counts.rejectionHeld ? '相同请求仍在等候恢复，未重复发送' :
            counts.unselected ? '本次指定条数已用完' : '有项目待恢复');
    const restored = resumed.filter((key) => {
      const outcome = work.get(key)?.outcome;
      return outcome === 'reviewed' || outcome === 'evidence' || outcome === 'waiting';
    });
    if (resumed.length) await this.journal.setState('discovery_resumed', runId, { day: businessDay, ids: resumed, restored });
    if (ids.length) await this.journal.setState('discovery_incomplete', runId, {
      day: businessDay, scope, ids, step: 'outreach', pause, queue: counts.queue,
      deadlineHeld: all.filter((w) => w.deadlineHeld).map((w) => w.candidate.primary.origin),
      rejected: all.filter((w) => w.rejected).map((w) => w.candidate.primary.origin),
      rejectionHeld: all.filter((w) => w.rejectionHeld).map((w) => w.candidate.primary.origin),
    });
    const output = { inspected, refresh, scope, history, restrictedSupplemental, outsideBatch: pending.length - authorized.length,
      ...counts, reasons, resumed: resumed.length, resolvedOnRetry: restored.length,
      capacityProbe, recoveryChecks: checks, recovered: !paused && (capacityProbe && restored.length > 0 || checks.some((c) => c.recovered)), pause,
      incomplete: ids.length, recovery: ids.length ? runId : '' };
    if (ids.length && !counts.screened && !counts.waiting && (denied || counts.errors)) {
      throw new IncompleteTask(`本次需求核验未完成（${ids.length} 条），保留原有游标：${pause}`, output);
    }
    return output;
  }
}
