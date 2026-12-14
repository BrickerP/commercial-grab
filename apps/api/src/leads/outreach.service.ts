import { Injectable, Logger } from '@nestjs/common';
import { PROMPT_FILES, type Capability, type Lead, type LeadEvidence, type PlatformPolicy } from '@medo-radar/shared';
import { adLanding } from '../ads/normalize';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { parseDate, sha1 } from '../common/util';
import { capacityDelay, classifyErr, EFFORT_MID, LlmService } from '../llm/llm.service';
import { StrategyService } from '../strategy/strategy.service';
import { isSuppressed, normDomain, normName, suppressSetOf, urlHash } from './lead-rules';
import { LeadStore } from './lead.store';
import { StoreService } from '../mentions/store.service';
import { publicSnippet } from '../discovery/paths';
import { bjDate } from '../tasks/schedule';
import { BuyerInquiry, businessName, type CaseContext } from './buyer-inquiry.service';
import { needsPostCheck, postMatches, postReceipt } from './outreach.research';
import {
  ACTIVE_DAYS, unavailableSql, ReviewBatch, ScanBatch, compactText, discoveryPriority, includesQuote, jobOnly,
  normalProof, publicUrl, subjectKey, validateOpportunity,
  type ContactCandidate, type Material, type Scan,
} from './outreach.rules';
import { OutreachStore, opportunityId, type StoredOpportunity } from './outreach.store';

const SCOPE = 'buyer_decision_v2';
const BATCH = 10;
type Candidate = ContactCandidate & { followup: boolean; group: string; fingerprint: string; fact: string; attempt: string; venue: string };
type Extracted = { scan: Scan; model: string; seq?: number; task: string };
type AdRow = Row & {
  network: string; ad_id: string; title: string; text: string; landing_url: string;
  domain: string; advertiser: string; fetched_at: string; started_at: string | null; source_id: string;
};
type SourceRow = Row & {
  platform: string; external_id: string; url: string; title: string; text: string;
  author: string; lang: string; community: string; kind: string; keyword: string; source_id: string;
  published_at: string; fetched_at: string; source_run: string;
};
type Context = CaseContext & {
  investigations: Set<string>; day: string;
  scan: string; review: string; version: number; runId: string;
  profiles: Map<string, Lead>; policies: PlatformPolicy[]; evidence: Map<string, LeadEvidence[]>;
  materials: Map<string, Material[]>; existing: StoredOpportunity[]; capabilities: Capability[];
};
type ScanResult = { cross: boolean; corroborated: boolean; entity: string; id: string; outcome: string; accepted: Set<string>; checked: boolean; retryAt: string; disposition: string; subject: string; confirmed: boolean };
const append = <T>(map: Map<string, T[]>, key: string, value: T) => {
  const items = map.get(key) ?? [];
  items.push(value);
  map.set(key, items);
};

function sourceMaterial(m: SourceRow): Material {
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

/** 补证发现的新内容仍可独立调查。两类队列互相让出空位，连续派生页面不能占满整个批次。 */
export function interleaveOrigins<T extends { followup: boolean; group?: string }>(ordered: readonly T[]): T[] {
  const rotate = (followup: boolean) => {
    const used = new Map<string,number>();
    const levels: T[][] = [];
    for (const r of ordered) {
      if (r.followup !== followup) continue;
      const n = r.group ? used.get(r.group) ?? 0 : 0;
      if (r.group) used.set(r.group,n+1);
      (levels[n] ??= []).push(r);
    }
    return levels.flat();
  };
  const first = rotate(false);
  const extra = rotate(true);
  const result: T[] = [];
  let i = 0, j = 0;
  while (i < first.length || j < extra.length) {
    for (let n = 0; n < 4 && i < first.length; n++) result.push(first[i++]);
    if (j < extra.length) result.push(extra[j++]);
  }
  return result;
}

/** 保留最多三批在途。先完成的读取任务可以继续，不等待其他主体缓慢的最终复核。 */
export async function readBatches<T>(rows: T[], run: (batch: T[]) => Promise<void>, stopped: () => boolean) {
  let next = 0;
  const take = async () => {
    while (next < rows.length && !stopped()) {
      const start = next;
      next += BATCH;
      await run(rows.slice(start, next));
    }
  };
  const jobs = await Promise.allSettled([take(),take(),take()]);
  for (const task of jobs) if (task.status === 'rejected') throw task.reason;
  return rows.slice(next);
}

@Injectable()
export class OutreachService {
  private readonly log = new Logger('outreach');
  constructor(
    private readonly db: ClickHouseService,
    private readonly leads: LeadStore,
    private readonly store: OutreachStore,
    private readonly strategy: StrategyService,
    private readonly llm: LlmService,
    private readonly inquiry: BuyerInquiry,
    private readonly journal: StoreService,
  ) {}

  /** 原文和经营事件进入统一调查，是否值得交付由核实结果决定。 */
  private async candidates(days: number, ctx: Context, origin = '') {
    const d = this.db.database;
    const [rows, evidence, prior, accounts, ads, supplemental] = await Promise.all([
      this.db.query<SourceRow>(`SELECT platform,external_id,source_id,source_run,keyword,community,kind,title,
        substringUTF8(text,1,3000) AS text,url,author,lang,published_at,fetched_at,
        if(kind='广告',JSONExtractString(raw,'link_url'),'') AS company_domain
        FROM ${d}.mentions FINAL WHERE fetched_at >= now() - INTERVAL ${days} DAY AND url!=''
          AND NOT (${unavailableSql(d)}) ORDER BY fetched_at DESC,external_id`),
      this.leads.evidenceRows('1', 100000),
      this.db.query<{ key: string; fingerprint: string; due: string }>(`SELECT key,JSONExtractString(value,'fingerprint') AS fingerprint,
        JSONExtractString(value,'retryAt') AS due
        FROM ${d}.state FINAL WHERE scope='${SCOPE}' AND updated_at>=now()-INTERVAL ${ACTIVE_DAYS + 1} DAY`),
      this.leads.leads(),
      this.db.query<AdRow>(`SELECT network,ad_id,title,substringUTF8(text,1,1200) AS text,landing_url,advertiser,domain,
        source_id,started_at,fetched_at FROM ${d}.ads FINAL WHERE active=1 AND landing_url!=''
        AND fetched_at>=now()-INTERVAL ${ACTIVE_DAYS} DAY ORDER BY fetched_at DESC LIMIT 5000`),
      this.db.query<{ run: string }>(`SELECT JSONExtractString(value,'run') AS run FROM ${d}.state FINAL
        WHERE scope='discovery_page' AND updated_at>=now()-INTERVAL ${days + 1} DAY
          AND key IN (SELECT key FROM ${d}.state FINAL WHERE scope='discovery_intent'
            AND JSONExtractString(value,'type')='inquiry')`),
    ]);
    const followups = new Set(supplemental.map((r) => r.run));
    const bySource = new Map<string, Lead>();
    const byHash = new Map<string, Lead>();
    const ignored = new Set<string>();
    const suppressed = suppressSetOf(accounts);
    const fingerprints = new Map(prior.map((r) => [r.key, r]));
    const profiles = new Map(accounts.map((l) => [l.lead_id, l]));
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
    for (const e of evidence) {
      const lead = profiles.get(e.lead_id);
      if (!lead || lead.merged_into) continue;
      if (e.irrelevant || lead.suppressed || lead.status === '无效') {
        ignored.add(e.url_hash);
        continue;
      }
      if (e.mention_id) bySource.set(e.mention_id, lead);
      byHash.set(e.url_hash, lead);
      append(ctx.evidence, lead.lead_id, e);
    }
    const pending: Candidate[] = [];
    const rules = sha1(ctx.scan + ctx.review + ctx.action + JSON.stringify([
      ctx.capabilities.map((v) => [v.capability_id, v.statement,v.limits]).sort(),
      ctx.policies.map((p) => [p.policy_id,p.statement,p.conflict,p.risk]).sort(),
    ]));
    for (const row of rows) {
      if (!publicUrl(row.url)) continue;
      const m = sourceMaterial(row);
      const hash = urlHash(m.url);
      const lead = bySource.get(m.origin) ?? byHash.get(hash);
      if (ignored.has(hash) || isSuppressed({ urls: [m.url], domain: lead?.domain }, suppressed)) continue;
      const subject = subjectKey(m, lead);
      if (subject.startsWith('web:') || subject.startsWith('lead:') || subject.startsWith('author:')) append(ctx.materials, subject, m);
      if (!m.sourceId || !m.run || !m.origin || (m.publishedAt && Date.parse(m.publishedAt) < Date.now() - ACTIVE_DAYS * 86400_000)) continue;
      const score = discoveryPriority(m);
      if (!score) continue;
      const related = lead ? ctx.evidence.get(lead.lead_id) ?? [] : [];
      const fingerprint = sha1(JSON.stringify([rules, m.title, m.text, m.publishedAt, hash,
        lead?.locked_fields.map((k) => [k, lead[k as keyof Lead]]).sort() ?? [],
        related.filter((e) => e.mention_id !== m.origin && (e.added_by || e.mention_id)).map((e) => [e.url_hash, e.excerpt]).sort()]));
      const fact = sha1(JSON.stringify([ctx.scan,m.origin,m.title,m.text,m.publishedAt,hash]));
      // 排队轮换用发布者线索，不能凭同名自动归并档案或商机。
      const owner = (m.platform === 'jobs' || m.kind === '广告') && normName(m.author);
      const group = owner ? 'publisher:' + sha1(owner) : subject.startsWith('post:') ? m.independentKey : subject;
      pending.push({ primary: m, group, followup: followups.has(m.run), score, lead, subject, fingerprint, fact, attempt: '', venue: ['reddit','reddit_comment','web'].includes(m.platform) && /^[a-zA-Z0-9_]{2,24}$/.test(row.community) ? row.community : '' });
    }
    // 新佐证会触发重新调查，只有查询词和抓取时间变化则不重复计费。
    const todo = pending.filter((c) => {
      const other = (ctx.materials.get(c.subject) ?? []).filter((m) => m.origin !== c.primary.origin)
        .slice(0, 4).map((m) => m.independentKey).sort();
      c.fingerprint = sha1(c.fingerprint + other.join('|'));
      const prior = fingerprints.get(c.primary.origin);
      const due = !!prior?.due && Date.parse(prior.due) <= Date.now();
      c.attempt = sha1(c.primary.origin + c.fingerprint + (due ? prior!.due : ''));
      return origin ? c.primary.origin === origin : prior?.fingerprint !== c.fingerprint || !!due;
    });
    todo.sort((a, b) => b.score - a.score || b.primary.fetchedAt.localeCompare(a.primary.fetchedAt));
    // 每五项保留一次轮转阅读，避免长尾原文在持续有新资料时永远等不到调查。
    const day = ctx.day;
    const randomRows = [...todo].sort((a,b) => sha1(day+a.fact).localeCompare(sha1(day+b.fact)));
    const positions = new Map(randomRows.map((v,i) => [v, i]));
    const order = new Map(todo.map((v,i) => [v, Math.min(i + Math.floor(i / 4), positions.get(v)! * 5 + 4)]));
    todo.sort((a,b) => order.get(a)! - order.get(b)!);
    return { pending: interleaveOrigins(todo), inspected: rows.length };
  }

  private async review(c: Candidate, scan: Scan, scanModel: string, scanSeq: number | undefined, ctx: Context, scanRunId: string): Promise<ScanResult> {
    const m = c.primary;
    const acceptedIds = new Set<string>();
    let disposition = 'stop', retryAt = '', confirmed = false, corroborated = false;
    let name = normName(businessName(m, scan));
    let verifiedDomain = c.lead?.domain ?? '';
    let cross = Boolean(name || c.lead?.kind === 'company' || ['service','watch','partner'].includes(scan.kind));
    const result = (outcome: string, checked = false): ScanResult => ({ id: m.origin, outcome, checked, accepted: acceptedIds,
      disposition: acceptedIds.size ? 'qualified' : disposition, retryAt: acceptedIds.size ? '' : retryAt,
      subject: c.subject, confirmed: confirmed || acceptedIds.size > 0, cross, corroborated,
      entity: verifiedDomain ? 'web:' + verifiedDomain : name ? 'org:' + sha1(name) : c.subject });
    if (scan.kind === 'exclude') return result(scan.kind);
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
    await this.journal.setState('discovery_fact', m.origin, {
      operation: publicSnippet(scan.operation || scan.request), gap: publicSnippet(scan.gap), source: m.sourceId,
      locale: m.language, venue: c.venue, anchor: sha1(scan.request), version: ctx.version,
    });
    if (!ctx.investigations.has(c.attempt) && ctx.investigations.size >= ctx.policy.maxInvestigations) return result('留待本轮后续调查');
    ctx.investigations.add(c.attempt);
    const related = (ctx.materials.get(c.subject) ?? []).filter((r) => r.origin !== m.origin);
    const evidence = c.lead ? ctx.evidence.get(c.lead.lead_id) ?? [] : [];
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
      }
    }
    disposition = investigated.outcome === 'stop' ? 'stop' : 'wait';
    retryAt = disposition === 'stop' ? '' : investigated.retryAt || new Date(Date.now() + 3 * 86400000).toISOString();
    if (investigated.support && !c.lead?.suppressed && investigated.outcome !== 'stop') {
      corroborated = true;
      await this.journal.setState('discovery_corroboration', c.attempt, {
        origin: m.origin, entity: investigated.domain, anchor: scan.request, support: investigated.support, task: ctx.runId,
      });
    }
    if (c.nameMatch && !confirmed && routes.some((r) => ['email','form'].includes(r.kind))) return result('同名主体仍待核实', true);
    if (materials[0].kind === '搜索摘要') return result('尚未核实首发原文', true);
    if (investigated.outcome !== 'decide') return result(investigated.reason || '待查', true);
    if (!routes.length) return result('没有核实到联系入口', true);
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
        kind: r.kind, publishedAt: r.publishedAt })),
      routes: routes.map(({ ref, kind }) => ({ ref, kind })),
      capabilities: ctx.capabilities.map((cap) => ({ id: cap.capability_id, name: cap.name, statement: cap.statement.slice(0, 200), limits: cap.limits.slice(0, 100) })),
      existing: previous().slice(-15).map((x) => ({ id: x.id, topic: x.data.proposal.topic })),
    };
    const ask = async (correction?: string) => {
      const key = c.attempt + (correction ? ':repair' : ':first');
      const prior = await this.journal.getState<{ value: ReturnType<typeof ReviewBatch.parse>; usage: { model: string }; seq?: number; task: string } | null>('discovery_review_call', key, null);
      if (prior) return prior;
      const response = await this.llm.object(ReviewBatch, ctx.review, JSON.stringify({ ...input, correction }), {
        tier: 'heavy', task: 'buyer_review', thinking: EFFORT_MID, maxOutputTokens: 10000,
      });
      const log = { value: response.value, usage: { model: response.usage.model }, seq: response.seq, task: ctx.runId };
      await this.journal.setState('discovery_review_call', key, log);
      return log;
    };
    const basis = { ...investigated, now, lead: c.lead, subject: c.subject, capabilities: ctx.capabilities };
    let review = await ask();
    let verdicts = review.value.opportunities.map((p) => validateOpportunity(p, basis));
    // 只有逐字引用、数字或开场白格式出错时修正一次，不重试业务否决。
    const fixable = ['引文与原文不符', '使用了证据之外的数字', '开场白过长或没有说明身份', '时间或需求触发点缺少原话'];
    if (verdicts.length && verdicts.every((v) => typeof v === 'string' && fixable.includes(v))) {
      const reason = [...new Set(verdicts)].join('、');
      checks.push(`首轮复核未通过（调用 ${review.seq ?? '-'}）：${reason}`);
      review = await ask(`上轮校验发现${reason}。仍按原始证据独立判断。引文逐字连续，所有阿拉伯数字必须原样出现在引文里，不把 one 或 no 写成数字，不增写预算、数量或天数。开场白明确来自 Wizstar。没有合格需求仍返回空数组。`);
      verdicts = review.value.opportunities.map((p) => validateOpportunity(p, basis));
    }
    const reasons = new Set<string>();
    const check = needsPostCheck(m) && verdicts.some((v) => typeof v !== 'string' && v.route.kind === 'reply')
      ? detail ?? await this.inquiry.verifyPost(m, ctx) : undefined;
    for (const accepted of verdicts) {
      if (typeof accepted === 'string') { reasons.add(accepted); continue; }
      if (check && accepted.route.kind === 'reply') {
        if (!postMatches(accepted, check)) { reasons.add('原帖已失效或引文已变更'); continue; }
        accepted.route.verifiedAt = check.at;
      }
      const p = accepted.proposal;
      if (!p.direct && confirmed) corroborated = true;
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

  async run(runId: string, params: Record<string, unknown> = {}, businessDay = bjDate(new Date())) {
    const days = Math.max(1, Math.min(ACTIVE_DAYS, Math.trunc(Number(params.days) || ACTIVE_DAYS)));
    const limit = Math.max(1, Math.min(500, Math.trunc(Number(params.limit) || 100)));
    const [pinned, existing, caps, policies] = await Promise.all([
      this.strategy.pinned(), this.store.all(), this.leads.capabilities(), this.leads.policies(),
    ]);
    const prompt = (k: string) => pinned.strategy.prompts?.[k]?.trim() || this.strategy.promptDefault(k);
    const ctx: Context = { pageReads: new Map(), sites: new Map(), day: businessDay, scan: prompt('buyer_scan'), review: prompt('buyer_review'), action: prompt('buyer_action'),
      policy: pinned.strategy.discovery!, version: pinned.version, investigations: new Set(), runId, existing, policies, profiles: new Map(), evidence: new Map(), materials: new Map(),
      capabilities: caps.filter((c) => c.status === '官方确认' && !c.conflict) };
    if (!ctx.capabilities.length) throw new Error('没有可用的官方能力基线');
    if (params.origin !== undefined && (typeof params.origin !== 'string' || !/^[a-z0-9_]+:.{1,200}$/i.test(params.origin))) {
      throw new Error('单条复核需填写完整的 platform:external_id');
    }
    const { pending, inspected } = await this.candidates(days, ctx, params.origin);
    const refresh = params.origin ? undefined : await this.refreshPosts(ctx);
    const stats = { inspected, refresh, pending: pending.length, screened: 0, researched: 0, qualified: 0, errors: 0,
      reasons: {} as Record<string, number>, remaining: pending.length };
    const selected = pending.slice(0, limit);
    const failures: string[] = [];
    const unfinished: string[] = [];
    const locks = new Map<string, Promise<void>>();
    const interrupted: Candidate[] = [];
    const resumed: string[] = [];
    let pause = '';
    const checkProvider = (error: unknown) => {
      if (classifyErr(error) === 'auth') pause = '授权异常';
      else if (capacityDelay(error, Date.now()) !== null) pause = '模型容量不足';
    };
    const stop = () => Boolean(pause) || failures.length >= 3;
    const processBatch = async (batch: Candidate[], recovery = false) => {
      const byOrigin = new Map<string, Extracted>();
      const todo: Candidate[] = [];
      for (const c of batch) {
        const value = await this.journal.getState<Extracted | null>('discovery_extract', c.fact, null);
        if (value) byOrigin.set(c.primary.origin, value);
        else todo.push(c);
      }
      // 一轮只补漏回、重复或引文失配的编号，正确项已单独写入。
      let missing = todo;
      for (let attempt = 0; attempt < 2 && missing.length; attempt++) {
        const prompts = missing.map(({ primary: m }, i) => ({
          id: 'm' + (i + 1), title: publicSnippet(m.title), text: publicSnippet(m.text, 2200), kind: m.kind,
          employer: m.platform === 'jobs' || m.kind === '广告' ? publicSnippet(m.author, 110) : '',
          platform: m.platform, date: m.publishedAt,
        }));
        try {
          const response = await this.llm.object(ScanBatch, ctx.scan, JSON.stringify(prompts), {
            task: 'buyer_scan', tier: 'fast', thinking: 'off', maxOutputTokens: 10000,
          });
          for (const [index, c] of missing.entries()) {
            const matches = response.value.items.filter((v) => v.id === prompts[index].id);
            if (matches.length !== 1) continue;
            const scan = matches[0];
            if (scan.kind !== 'exclude' && !includesQuote(c.primary, scan.request)) continue;
            const item = { scan, model: response.usage.model, seq: response.seq, task: ctx.runId };
            await this.journal.setState('discovery_extract', c.fact, item);
            byOrigin.set(c.primary.origin, item);
          }
          missing = missing.filter((c) => !byOrigin.has(c.primary.origin));
        } catch (e) {
          failures.push((e as Error).name);
          checkProvider(e);
          break;
        }
      }
      for (let i = 0; i < batch.length; i += 2) {
        if (stop()) {
          unfinished.push(...batch.slice(i).map((c) => c.primary.origin));
          break;
        }
        const slice = batch.slice(i, i + 2);
        const completed = await Promise.allSettled(slice.map(async (candidate) => {
          const extracted = byOrigin.get(candidate.primary.origin);
          if (!extracted) throw new Error('缺少可核实的初判');
          const item = extracted.scan;
          if (recovery) resumed.push(candidate.primary.origin);
          // 同一主体的相邻帖子要看见上一份调查，避免两个并行复核各建一条。
          const subject = normName(businessName(candidate.primary, item)) || candidate.subject;
          const decision = (locks.get(subject) ?? Promise.resolve()).then(async () => {
            const already = await this.journal.getState<{ origin: string; result: string; confirmed: boolean; subject: string;
              status: string; retryAt: string; opportunities: string[] } | null>('discovery_decision', candidate.attempt, null);
            if (!already) return this.review(candidate, item, extracted.model, extracted.seq, ctx, extracted.task);
            await this.journal.setState(SCOPE, already.origin, already);
            return { id: already.origin, outcome: already.result, checked: false, replayed: true, confirmed: already.confirmed,
              cross: false, corroborated: false, entity: already.subject,
              subject: already.subject, disposition: already.status, retryAt: already.retryAt, accepted: new Set<string>() };
          });
          locks.set(subject, decision.then(() => undefined, () => undefined));
          const reviewed = await decision;
          if ('replayed' in reviewed || reviewed.outcome === '留待本轮后续调查') return reviewed;
          // 迟到材料、网络中断或暂缓不能充当销售撤回操作。原文失效由独立的原帖核对处理。
          const record = { day: ctx.day, followup: candidate.followup, checked: reviewed.checked, cross: reviewed.cross, corroborated: reviewed.corroborated,
            entity: reviewed.entity, fingerprint: candidate.fingerprint, runId, sourceId: candidate.primary.sourceId, attempt: candidate.attempt,
            kind: item.kind, reason: item.reason, result: reviewed.outcome, model: extracted.model, seq: extracted.seq,
            fact: candidate.fact, scanRunId: extracted.task, origin: reviewed.id, subject: reviewed.subject,
            confirmed: reviewed.confirmed, status: reviewed.disposition, retryAt: reviewed.retryAt, version: ctx.version,
            opportunities: [...reviewed.accepted] };
          await this.journal.setState('discovery_decision', candidate.attempt, record);
          await this.journal.setState(SCOPE, reviewed.id, record);
          // 每次动作另有不可变记录，结案后不再保留临时全文副本。
          if (reviewed.checked) await this.journal.setState('discovery_progress', candidate.attempt, null);
          return reviewed;
        }));
        for (const item of completed) {
          if (item.status === 'rejected') {
            const c = slice[completed.indexOf(item)];
            checkProvider(item.reason);
            // 已抽取且没有落判的单项可从动作断点恢复一次。批内坏编号已经单独补过，不再整批重发。
            if (!recovery && !stop() && byOrigin.has(c.primary.origin)) {
              interrupted.push(c);
              continue;
            }
            stats.errors++;
            unfinished.push(c.primary.origin);
            this.log.warn(`需求核验未完成，保留待判 ${(item.reason as Error).name}`);
            continue;
          }
          const r = item.value;
          if (r.outcome === '留待本轮后续调查') continue;
          stats.screened++;
          stats.researched += Number(r.checked);
          stats.qualified += r.accepted.size;
          stats.reasons[r.outcome] = (stats.reasons[r.outcome] ?? 0) + 1;
        }
      }
    };
    const unstarted = await readBatches(selected, processBatch, stop);
    unfinished.push(...unstarted.map((c) => c.primary.origin));
    if (interrupted.length) {
      // 模型服务已用完自身重试时，本轮不能继续用每条线索轮番试探。
      const deferred = await readBatches(interrupted, (items) => processBatch(items,true), stop);
      unfinished.push(...deferred.map((c) => c.primary.origin));
      if (resumed.length) await this.journal.setState('discovery_resumed', runId, { day: businessDay, ids: resumed });
    }
    stats.remaining -= stats.screened;
    if (unfinished.length) await this.journal.setState('discovery_incomplete', runId, { day: businessDay, ids: unfinished, step: 'outreach', pause });
    if (unfinished.length && !stats.screened) throw new Error(`本次需求核验未完成（${unfinished.length} 条），保留原有游标${failures.length ? '：' + failures[0] : ''}`);
    return { ...stats, resumed: resumed.length, pause, incomplete: unfinished.length, recovery: unfinished.length ? runId : '' };
  }
}
