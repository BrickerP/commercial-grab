import { Injectable, Logger } from '@nestjs/common';
import { PROMPT_FILES, type Capability, type Lead, type LeadEvidence } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { parseDate, sha1 } from '../common/util';
import { EFFORT_MID, LlmService } from '../llm/llm.service';
import { StrategyService } from '../strategy/strategy.service';
import { isSuppressed, normName, suppressSetOf, urlHash } from './lead-rules';
import { LeadStore } from './lead.store';
import { BuyerResearch } from './outreach.research';
import {
  ACTIVE_DAYS, ReviewBatch, ScanBatch, articleText, compactText, discoveryPriority, includesQuote, jobOnly,
  normalProof, publicUrl, subjectKey, validateOpportunity,
  type ContactCandidate, type Material, type Scan,
} from './outreach.rules';
import { OutreachStore, opportunityId, type StoredOpportunity } from './outreach.store';

const SCOPE = 'buyer_discovery';
const BATCH = 10;
type Candidate = ContactCandidate & { fingerprint: string };
type SourceRow = Row & {
  platform: string; external_id: string; url: string; title: string; text: string;
  author: string; lang: string; kind: string; keyword: string; source_id: string;
  published_at: string; fetched_at: string; source_run: string;
};
type Context = {
  scan: string; review: string; version: number; runId: string;
  profiles: Map<string, Lead>; evidence: Map<string, LeadEvidence[]>;
  materials: Map<string, Material[]>; existing: StoredOpportunity[]; capabilities: Capability[];
};
type ScanResult = { id: string; outcome: string; added: number; checked: boolean };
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
    url: m.url, sourceId: m.source_id, query: m.keyword, run: m.source_run, author: m.author,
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
  private async candidates(days: number, ctx: Context) {
    const d = this.db.database;
    const [rows, evidence, prior, accounts] = await Promise.all([
      this.db.query<SourceRow>(`SELECT platform,external_id,source_id,source_run,keyword,kind,title,
        substringUTF8(text,1,3000) AS text,url,author,lang,published_at,fetched_at
        FROM ${d}.mentions FINAL WHERE fetched_at >= now() - INTERVAL ${days} DAY AND url!=''
          AND NOT match(lowerUTF8(substringUTF8(raw,1,6000)), '"(locked|archived|is_removed|comments_disabled)" *: *true')
          AND author NOT IN ('[deleted]', '[removed]') ORDER BY fetched_at DESC,external_id`),
      this.leads.evidenceRows('1', 100000),
      this.db.query<{ key: string; fingerprint: string }>(`SELECT key,JSONExtractString(value,'fingerprint') AS fingerprint
        FROM ${d}.state FINAL WHERE scope='${SCOPE}' AND updated_at>=now()-INTERVAL ${ACTIVE_DAYS + 1} DAY`),
      this.leads.leads(),
    ]);
    const bySource = new Map<string, Lead>();
    const byHash = new Map<string, Lead>();
    const ignored = new Set<string>();
    const suppressed = suppressSetOf(accounts);
    const fingerprints = new Map(prior.map((r) => [r.key, r.fingerprint]));
    const profiles = new Map(accounts.map((l) => [l.lead_id, l]));
    for (const l of accounts) {
      if (l.merged_into || l.suppressed || l.status === '无效' || l.kind !== 'company') continue;
      const name = normName(l.name);
      if (name.length >= 4) ctx.profiles.set(name, l);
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
    const rules = sha1(ctx.scan + ctx.review + 'outreach-1');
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
      const fingerprint = sha1(`${rules}|${m.independentKey}|${related.map((e) => e.url_hash).sort().join('|')}`);
      if (fingerprints.get(m.origin) === fingerprint) continue;
      pending.push({ primary: m, score, lead, subject, fingerprint });
    }
    pending.sort((a, b) => b.score - a.score || b.primary.fetchedAt.localeCompare(a.primary.fetchedAt));
    return { pending, inspected: rows.length };
  }

  private async review(c: Candidate, scan: Scan, scanModel: string, ctx: Context): Promise<ScanResult> {
    const m = c.primary;
    const result = (outcome: string, checked = false, added = 0) => ({ id: m.origin, outcome, checked, added });
    if (scan.kind === 'exclude' || scan.kind === 'service') return result(scan.kind);
    if (!includesQuote(m, scan.request)) return result('没有可核实原话');
    const org = normName(scan.organization);
    if (!c.lead && org.length >= 4 && normName(articleText(m)).includes(org)) {
      c.lead = ctx.profiles.get(org);
      c.subject = subjectKey(m, c.lead);
    }
    if (c.lead?.contact_permission === '仅观察' || c.lead?.suppressed || c.lead?.status === '无效') return result('不允许联系');
    const related = (ctx.materials.get(c.subject) ?? []).filter((r) => r.origin !== m.origin);
    const evidence = c.lead ? ctx.evidence.get(c.lead.lead_id) ?? [] : [];
    if ((scan.kind === 'watch' || jobOnly(m)) && !c.lead?.domain && !related.length) return result('缺少调查对象');
    const now = new Date();
    const investigated = await this.research.investigate(c, related, evidence, now);
    const { materials, routes, checks } = investigated;
    if (!routes.length) return result('没有核实到联系入口', true);
    if (jobOnly(m) && !materials.some((r) => !jobOnly(r) && r.kind !== '官网' && r.kind !== 'LinkedIn 资料')) {
      return result('只有招聘或主体信息', true);
    }
    const previous = ctx.existing.filter((r) => r.subject === c.subject);
    const input = {
      now: now.toISOString(), source: scan,
      materials: materials.map((r) => ({ ref: r.ref, platform: r.platform, title: r.title, text: r.text,
        language: r.language, author: r.author, kind: r.kind, publishedAt: r.publishedAt })),
      routes: routes.map(({ ref, kind }) => ({ ref, kind })),
      capabilities: ctx.capabilities.map((cap) => ({ id: cap.capability_id, name: cap.name, statement: cap.statement.slice(0, 200), limits: cap.limits.slice(0, 100) })),
      existing: previous.slice(-15).map((x) => ({ id: x.id, project: x.data.proposal.project, topic: x.data.proposal.topic, need: x.data.proposal.headline })),
    };
    const review = await this.llm.object(ReviewBatch, ctx.review, JSON.stringify(input), {
      tier: 'heavy', task: 'buyer_review', thinking: EFFORT_MID, maxOutputTokens: 10000,
    });
    let added = 0;
    const reasons = new Set<string>();
    const stored = new Set<string>();
    for (const p of review.value.opportunities) {
      const accepted = validateOpportunity(p, { ...investigated, now, lead: c.lead, subject: c.subject, capabilities: ctx.capabilities });
      if (typeof accepted === 'string') { reasons.add(accepted); continue; }
      const id = opportunityId(c.subject, accepted, m, previous);
      if (stored.has(id)) continue;
      const trace = {
        input: materials, scan, decision: review.value.decision, checks, runId: ctx.runId, version: ctx.version,
        model: review.usage.model, prompt: PROMPT_FILES.buyer_review, promptHash: sha1(ctx.review).slice(0, 8),
        scanModel, scanHash: sha1(ctx.scan).slice(0, 8), capabilityIds: p.capabilityIds,
      };
      const data = { ...accepted, trace };
      await this.store.save(id, c.subject, c.lead?.lead_id ?? '', data);
      const prior = previous.find((v) => v.id === id);
      if (prior) prior.data = data;
      else ctx.existing.push({ id, subject: c.subject, data, leadId: c.lead?.lead_id ?? '', sourceId: m.sourceId,
        origin: m.origin, stage: 'new', owner: '', revision: '', updatedAt: now.toISOString(), history: [] });
      stored.add(id);
      added++;
    }
    return result(added ? '已核实' : [...reasons].join('、') || review.value.decision || '保留观察', true, added);
  }

  async run(runId: string, params: Record<string, unknown> = {}) {
    const days = Math.max(1, Math.min(ACTIVE_DAYS, Math.trunc(Number(params.days) || ACTIVE_DAYS)));
    const limit = Math.max(1, Math.min(500, Math.trunc(Number(params.limit) || 50)));
    const [scan, review, version, existing, caps] = await Promise.all([
      this.strategy.prompt('buyer_scan'), this.strategy.prompt('buyer_review'), this.strategy.currentVersion(),
      this.store.all(), this.leads.capabilities(),
    ]);
    const ctx: Context = { scan, review, version, runId, existing, profiles: new Map(), evidence: new Map(), materials: new Map(),
      capabilities: caps.filter((c) => c.status === '官方确认' && !c.conflict) };
    if (!ctx.capabilities.length) throw new Error('没有可用的官方能力基线');
    const { pending, inspected } = await this.candidates(days, ctx);
    const stats = { inspected, pending: pending.length, screened: 0, researched: 0, qualified: 0, errors: 0,
      reasons: {} as Record<string, number>, remaining: pending.length };
    const selected = pending.slice(0, limit);
    const failures: string[] = [];
    for (let start = 0; start < selected.length; start += BATCH) {
      const batch = selected.slice(start, start + BATCH);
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
        if (failures.length >= 3) break;
        continue;
      }
      const results = new Map(screening.value.items.map((s) => [s.id, s]));
      for (let i = 0; i < batch.length; i += 2) {
        const slice = batch.slice(i, i + 2);
        const completed = await Promise.allSettled(slice.map(async (candidate, j) => {
          const item = results.get(prompt[i + j].id);
          if (!item) throw new Error('缺少对应的初判');
          const decision = await this.review(candidate, item, screening.usage.model, ctx);
          await this.db.insert('state', [{
            scope: SCOPE, key: decision.id, updated_at: new Date(),
            value: JSON.stringify({ fingerprint: candidate.fingerprint, runId, sourceId: candidate.primary.sourceId,
              kind: item.kind, result: decision.outcome, model: screening.usage.model }),
          }]);
          return decision;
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
          stats.qualified += r.added;
          stats.reasons[r.outcome] = (stats.reasons[r.outcome] ?? 0) + 1;
        }
      }
    }
    stats.remaining -= stats.screened;
    if (stats.errors && !stats.screened) throw new Error(`本次需求核验未完成（${stats.errors} 条），保留原有游标${failures.length ? '：' + failures[0] : ''}`);
    return stats;
  }
}
