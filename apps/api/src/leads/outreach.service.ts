import { Injectable, Logger } from '@nestjs/common';
import { PROMPT_FILES, type Capability, type Lead, type LeadEvidence, type PlatformPolicy } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { parseDate, sha1 } from '../common/util';
import { EFFORT_MID, LlmService } from '../llm/llm.service';
import { StrategyService } from '../strategy/strategy.service';
import { isSuppressed, normDomain, normName, suppressSetOf, urlHash } from './lead-rules';
import { LeadStore } from './lead.store';
import { BuyerResearch, needsPostCheck, postMatches, postReceipt } from './outreach.research';
import {
  ACTIVE_DAYS, unavailableSql, ReviewBatch, ScanBatch, articleText, compactText, discoveryPriority, includesQuote, jobOnly,
  hasBusinessTask, normalProof, publicUrl, subjectKey, validateOpportunity,
  type ContactCandidate, type Material, type Scan,
} from './outreach.rules';
import { OutreachStore, opportunityId, type StoredOpportunity } from './outreach.store';

const SCOPE = 'buyer_discovery';
const BATCH = 10;
type Candidate = ContactCandidate & { fingerprint: string };
type AdRow = Row & {
  network: string; ad_id: string; title: string; text: string; landing_url: string;
  advertiser: string; fetched_at: string; started_at: string | null; source_id: string;
};
type SourceRow = Row & {
  platform: string; external_id: string; url: string; title: string; text: string;
  author: string; lang: string; community: string; kind: string; keyword: string; source_id: string;
  published_at: string; fetched_at: string; source_run: string;
};
type Context = {
  scan: string; review: string; version: number; runId: string;
  profiles: Map<string, Lead>; policies: PlatformPolicy[]; evidence: Map<string, LeadEvidence[]>;
  materials: Map<string, Material[]>; existing: StoredOpportunity[]; capabilities: Capability[];
};
type ScanResult = { id: string; outcome: string; accepted: Set<string>; checked: boolean };
const append = <T>(map: Map<string, T[]>, key: string, value: T) => {
  const items = map.get(key) ?? [];
  items.push(value);
  map.set(key, items);
};

function sourceMaterial(m: SourceRow): Material {
  const published = parseDate(m.published_at);
  const fetched = parseDate(m.fetched_at);
  // 旧采集器在来源没给日期时填抓取时刻。相等就视作发布时间待核实。
  const dated = Math.abs(published.getTime() - fetched.getTime()) >= 1000 && published <= fetched;
  const title = compactText(m.title);
  const text = compactText(m.text);
  return {
    ref: 'm1', origin: m.platform + ':' + m.external_id, platform: m.platform, kind: m.kind,
    url: m.url, sourceId: m.source_id, query: m.keyword || m.community || m.source_id, run: m.source_run, author: m.author,
    language: m.lang, title, text, fetchedAt: fetched.toISOString(), publishedAt: dated ? published.toISOString() : null,
    independentKey: sha1(normalProof(text || title).replace(/https?:\/\/\S+/g, '').slice(0, 450)),
  };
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
    private readonly research: BuyerResearch,
  ) {}

  /** 原文进入商业筛查和产品打标两条独立路径，招聘、广告只提供佐证。 */
  private async candidates(days: number, ctx: Context, origin = '') {
    const d = this.db.database;
    const [rows, evidence, prior, accounts, ads] = await Promise.all([
      this.db.query<SourceRow>(`SELECT platform,external_id,source_id,source_run,keyword,community,kind,title,
        substringUTF8(text,1,3000) AS text,url,author,lang,published_at,fetched_at
        FROM ${d}.mentions FINAL WHERE fetched_at >= now() - INTERVAL ${days} DAY AND url!=''
          AND NOT (${unavailableSql(d)}) ORDER BY fetched_at DESC,external_id`),
      this.leads.evidenceRows('1', 100000),
      this.db.query<{ key: string; fingerprint: string }>(`SELECT key,JSONExtractString(value,'fingerprint') AS fingerprint
        FROM ${d}.state FINAL WHERE scope='${SCOPE}' AND updated_at>=now()-INTERVAL ${ACTIVE_DAYS + 1} DAY`),
      this.leads.leads(),
      this.db.query<AdRow>(`SELECT network,ad_id,title,substringUTF8(text,1,1200) AS text,landing_url,advertiser,
        source_id,started_at,fetched_at FROM ${d}.ads FINAL WHERE active=1 AND landing_url!=''
        AND fetched_at>=now()-INTERVAL ${ACTIVE_DAYS} DAY ORDER BY fetched_at DESC LIMIT 5000`),
    ]);
    const bySource = new Map<string, Lead>();
    const byHash = new Map<string, Lead>();
    const ignored = new Set<string>();
    const suppressed = suppressSetOf(accounts);
    const fingerprints = new Map(prior.map((r) => [r.key, r.fingerprint]));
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
      const domain = normDomain(ad.landing_url);
      if (!domain || !publicUrl(ad.landing_url)) continue;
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
    const rules = sha1(ctx.scan + ctx.review + 'outreach-2');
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
      const fingerprint = sha1(JSON.stringify([rules, m.title, m.text, hash, lead?.contact_permission,
        related.map((e) => [e.url_hash, e.excerpt]).sort()]));
      pending.push({ primary: m, score, lead, subject, fingerprint });
    }
    // 新佐证会触发重新调查，只有查询词和抓取时间变化则不重复计费。
    const todo = pending.filter((c) => {
      const other = (ctx.materials.get(c.subject) ?? []).filter((m) => m.origin !== c.primary.origin)
        .slice(0, 4).map((m) => m.independentKey).sort();
      c.fingerprint = sha1(c.fingerprint + other.join('|'));
      return origin ? c.primary.origin === origin : fingerprints.get(c.primary.origin) !== c.fingerprint;
    });
    todo.sort((a, b) => b.score - a.score || b.primary.fetchedAt.localeCompare(a.primary.fetchedAt));
    return { pending: todo, inspected: rows.length };
  }

  private async review(c: Candidate, scan: Scan, scanModel: string, scanSeq: number | undefined, ctx: Context): Promise<ScanResult> {
    const m = c.primary;
    const acceptedIds = new Set<string>();
    const result = (outcome: string, checked = false) => ({ id: m.origin, outcome, checked, accepted: acceptedIds });
    if (scan.kind === 'exclude' || scan.kind === 'service') return result(scan.kind);
    if (!hasBusinessTask(m)) return result('只有泛运营咨询或起步设想');
    if (!includesQuote(m, scan.request)) return result('没有可核实原话');
    const org = normName(scan.organization);
    if (!c.lead && org.length >= 4 && normalProof(articleText(m)).includes(normalProof(scan.organization))) {
      c.lead = ctx.profiles.get(org);
      c.subject = subjectKey(m, c.lead);
    }
    if (c.lead?.contact_permission === '仅观察' || c.lead?.suppressed || c.lead?.status === '无效') return result('不允许联系');
    const related = (ctx.materials.get(c.subject) ?? []).filter((r) => r.origin !== m.origin);
    const evidence = c.lead ? ctx.evidence.get(c.lead.lead_id) ?? [] : [];
    if ((scan.kind === 'watch' || jobOnly(m)) && c.lead?.contact_permission !== '商务联系' && !related.length) return result('缺少调查对象');
    const now = new Date();
    const investigated = await this.research.investigate(c, related, evidence, now);
    const { materials, routes, checks } = investigated;
    if (!routes.length) return result('没有核实到联系入口', true);
    if (jobOnly(m) && !materials.some((r) => !jobOnly(r) && r.kind !== '官网' && r.kind !== 'LinkedIn 资料')) {
      return result('只有招聘或主体信息', true);
    }
    const previous = () => ctx.existing.filter((r) => r.subject === c.subject || r.origin === m.origin || urlHash(r.data.trace.input[0].url) === urlHash(m.url));
    const policies = ctx.policies.map(({ policy_id, market, platform, statement, risk, conflict, verified_at, source_url }) =>
      ({ policy_id, market, platform, statement, risk, conflict, verified_at, source_url }));
    const input = {
      now: now.toISOString(), source: scan,
      acceptance: '只接受有实际交付背景、已开工或有明确选型条件的制作需求。至少一条 operation 或 constraint 原话。排除单纯起号、涨粉、求教程、泛经营和创意设想。平台限制本身不构成制作需求。who 用简短身份或企业名称，省略检索平台、发帖者字样和用户名。',
      policies: policies.map(({ market, platform, statement, risk, conflict }) => ({ market, platform, statement, risk, conflict })),
      materials: materials.map((r) => ({ ref: r.ref, platform: r.platform, title: r.title, text: r.text,
        language: r.language, author: r.author, kind: r.kind, publishedAt: r.publishedAt })),
      routes: routes.map(({ ref, kind }) => ({ ref, kind })),
      capabilities: ctx.capabilities.map((cap) => ({ id: cap.capability_id, name: cap.name, statement: cap.statement.slice(0, 200), limits: cap.limits.slice(0, 100) })),
      existing: previous().slice(-15).map((x) => ({ id: x.id, project: x.data.proposal.project, topic: x.data.proposal.topic, need: x.data.proposal.headline })),
    };
    const ask = (correction?: string) => this.llm.object(ReviewBatch, ctx.review, JSON.stringify({ ...input, correction }), {
      tier: 'heavy', task: 'buyer_review', thinking: EFFORT_MID, maxOutputTokens: 10000,
    });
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
      ? await this.research.checkPost(m) : undefined;
    for (const accepted of verdicts) {
      if (typeof accepted === 'string') { reasons.add(accepted); continue; }
      if (check && accepted.route.kind === 'reply') {
        if (!postMatches(accepted, check)) { reasons.add('原帖已失效或引文已变更'); continue; }
        accepted.route.verifiedAt = check.at;
      }
      const p = accepted.proposal;
      const id = opportunityId(c.subject, accepted, m, previous(), review.value.opportunities.filter((o) => o.topic === p.topic).length === 1);
      if (acceptedIds.has(id)) continue;
      const trace = {
        input: materials, original: m, postCheck: check ? postReceipt(check) : undefined, policies, scan, decision: review.value.decision, checks, runId: ctx.runId, version: ctx.version,
        model: review.usage.model, prompt: PROMPT_FILES.buyer_review, promptHash: sha1(ctx.review).slice(0, 8),
        scanModel, scanHash: sha1(ctx.scan).slice(0, 8), capabilityIds: p.capabilityIds, scanSeq, reviewSeq: review.seq,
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
        const check = await this.research.checkPost(m);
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

  async run(runId: string, params: Record<string, unknown> = {}) {
    const days = Math.max(1, Math.min(ACTIVE_DAYS, Math.trunc(Number(params.days) || ACTIVE_DAYS)));
    const limit = Math.max(1, Math.min(500, Math.trunc(Number(params.limit) || 100)));
    const [scan, review, version, existing, caps, policies] = await Promise.all([
      this.strategy.prompt('buyer_scan'), this.strategy.prompt('buyer_review'), this.strategy.currentVersion(),
      this.store.all(), this.leads.capabilities(), this.leads.policies(),
    ]);
    const ctx: Context = { scan, review, version, runId, existing, policies, profiles: new Map(), evidence: new Map(), materials: new Map(),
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
    const locks = new Map<string, Promise<void>>();
    const processBatch = async (batch: Candidate[]) => {
      const prompt = batch.map(({ primary: m }, i) => ({
        id: `m${i + 1}`, title: m.title, text: m.text.slice(0, 1550), kind: m.kind, platform: m.platform, date: m.publishedAt,
      }));
      let screening;
      try {
        screening = await this.llm.object(ScanBatch, scan, JSON.stringify(prompt), {
          task: 'buyer_scan', tier: 'fast', thinking: EFFORT_MID, maxOutputTokens: 10000,
        });
      } catch (e) {
        stats.errors += batch.length;
        failures.push((e as Error).name);
        return;
      }
      const results = new Map(screening.value.items.map((s) => [s.id, s]));
      const duplicates = new Set(screening.value.items.filter((item, idx, list) => list.findIndex((s) => s.id === item.id) !== idx).map((s) => s.id));
      for (let i = 0; i < batch.length; i += 2) {
        const slice = batch.slice(i, i + 2);
        const completed = await Promise.allSettled(slice.map(async (candidate, j) => {
          const item = results.get(prompt[i + j].id);
          if (!item || duplicates.has(item.id)) throw new Error('初判编号缺失或重复');
          // 同一主体的相邻帖子要看见上一份调查，避免两个并行复核各建一条。
          const subject = candidate.subject;
          const decision = (locks.get(subject) ?? Promise.resolve()).then(() =>
            this.review(candidate, item, screening.usage.model, screening.seq, ctx));
          locks.set(subject, decision.then(() => undefined, () => undefined));
          const reviewed = await decision;
          for (const prior of ctx.existing) {
            if (prior.origin === reviewed.id && !prior.withdrawn && !reviewed.accepted.has(prior.id)) {
              await this.store.recordCheck(prior.id, reviewed.id, runId, reviewed.outcome);
              prior.withdrawn = true;
            }
          }
          await this.db.insert('state', [{
            scope: SCOPE, key: reviewed.id, updated_at: new Date(),
            value: JSON.stringify({ fingerprint: candidate.fingerprint, runId, sourceId: candidate.primary.sourceId,
              kind: item.kind, request: item.request, reason: item.reason, result: reviewed.outcome, model: screening.usage.model, seq: screening.seq }),
          }]);
          return reviewed;
        }));
        for (const item of completed) {
          if (item.status === 'rejected') {
            stats.errors++;
            this.log.warn(`需求核验未完成，保留待判 ${(item.reason as Error).name}`);
            continue;
          }
          const r = item.value;
          stats.screened++;
          stats.researched += Number(r.checked);
          stats.qualified += r.accepted.size;
          stats.reasons[r.outcome] = (stats.reasons[r.outcome] ?? 0) + 1;
        }
      }
    };
    // 只让少量批次在途。实际模型并发仍由全局快档和重活档限流器控制。
    for (let start = 0; start < selected.length && failures.length < 3; start += 3 * BATCH) {
      const group = [0, 1, 2].map((i) => selected.slice(start + i * BATCH, start + (i + 1) * BATCH));
      await Promise.all(group.filter((b) => b.length).map(processBatch));
    }
    stats.remaining -= stats.screened;
    if (stats.errors && !stats.screened) throw new Error(`本次需求核验未完成（${stats.errors} 条），保留原有游标${failures.length ? '：' + failures[0] : ''}`);
    return stats;
  }
}
