// 产品情报的重活任务：卡片（差异点、可借鉴功能、竞品叙事、新兴竞品）、产品建议、能力与政策变更建议；以及出厂能力基线与平台政策的写入。
// 每一步都是：代码备好输入 → 重活模型出结构化结果 → rules.ts 的底线规则过滤 → 写库。系统不自动发布、不自动建需求，全部等人处理。
import { Injectable } from '@nestjs/common';
import {
  PROMPT_EFFORT, PROMPT_FILES,
  type Capability, type ChangeProposal, type IntelCard, type PlatformPolicy, type Suggestion,
} from '@medo-radar/shared';
import { z } from 'zod';
import { AnalyticsService } from '../analytics/analytics.service';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { clip, esc, sha1 } from '../common/util';
import { classifyErr, EFFORT_MID, extractTransport, LlmService, type LlmEffort } from '../llm/llm.service';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';
import { IncompleteTask } from '../tasks/task-context';
import { normTitle, TopicsService } from '../topics/topics.service';
import { seedCapabilities, seedPolicies } from './baseline-seed';
import { IntelStore } from './intel.store';
import {
  bjDate, CARD_INITIAL_STATUS, checkCard, checkProposal, checkSuggestion, feedbackAccounts, findDuplicateCard, NEWCOMER_PER_DAY, policyKey, titleSimilar,
  type CardDraft, type CheckedProposal, type EvidenceRef,
} from './rules';

const looseStr = z.unknown().transform((v) => (v === null || v === undefined ? '' : typeof v === 'string' ? v : Array.isArray(v) ? v.join('\n') : String(v)));
const ids = z.array(z.unknown()).catch([]).transform((xs) => xs.map(String));
const CardsSchema = z.object({
  cards: z.array(z.object({ kind: looseStr, product: looseStr, title: looseStr, evidence_ids: ids, capability_ids: ids, fields: z.record(z.string(), z.unknown()).catch({}) })).catch([]),
  newcomers: z.array(z.object({ name: looseStr, title: looseStr, evidence_ids: ids, fields: z.record(z.string(), z.unknown()).catch({}) })).catch([]),
});
const SuggestSchema = z.object({
  suggestions: z.array(z.object({
    card_id: looseStr, title: looseStr, change_type: looseStr, verdict: looseStr,
    q_user_problem: looseStr, q_evidence: looseStr, evidence_ids: ids, q_current: looseStr, capability_ids: ids, q_gap: looseStr, q_change: looseStr, q_acceptance: looseStr, q_unknown: looseStr,
  })).catch([]),
});
const DiffSchema = z.object({
  proposals: z.array(z.object({ target: looseStr, target_key: looseStr, after: z.record(z.string(), z.unknown()).catch({}), source_url: looseStr, excerpt: looseStr, reason: looseStr })).catch([]),
});

/** 每次喂给卡片模型的内容上限（按赛道一次调用）与每次建议调用带几张卡片 */
const CARD_ITEMS_PER_TRACK = 150;
const SUGGEST_CARDS_PER_CALL = 12;
const DIFF_PAGES_PER_CALL = 8;
/** 变更建议只看最近有变化的官方页与政策页：第一次跑往回看这么多天 */
const DIFF_FIRST_LOOKBACK_DAYS = 2;
const STATE_SCOPE = 'intel';
const CARD_INPUT_SCOPE = 'intel_cards';
const effortOf = (task: string): LlmEffort => PROMPT_EFFORT[task] ?? EFFORT_MID;
const compactCap = (c: Capability) => ({ id: c.capability_id, basis: c.basis, domain: c.domain, name: c.name, status: c.status, statement: clip(c.statement, 400), limits: clip(c.limits, 200), languages: c.languages, source_type: c.source_type, conflict: c.conflict });

@Injectable()
export class IntelJobsService {
  constructor(private readonly db: ClickHouseService, private readonly intel: IntelStore, private readonly store: StoreService, private readonly strategy: StrategyService,
    private readonly llm: LlmService, private readonly analytics: AnalyticsService, private readonly topics: TopicsService) {}
  private get d() { return this.db.database; }

  // ---------- 卡片 ----------
  /** 近 days 天入库、打过标且相关有用的产品情报内容（带原文链接），按赛道分组交给模型出卡片；与已有卡片相近的只补证据 */
  async cards(opts: { runId: string; days?: number }): Promise<{ cards: number; newcomers: number; cost: number }> {
    const days = Math.max(1, Math.trunc(opts.days ?? 1));
    const s = await this.strategy.get();
    const otherSources = s.sources.filter((x) => x.dataset !== 'product_intel').map((x) => x.id);
    const fetched = await this.db.query<Row>(`
      SELECT m.platform AS platform, m.external_id AS external_id, m.url AS url, m.title AS title, m.text AS text, m.author AS author, m.source_id AS source_id, toString(m.published_at) AS published_at,
             v.signal_type AS signal_type, v.source_role AS source_role, v.brand AS brand, v.products AS products, v.track AS track, v.summary_zh AS summary_zh,
             v.quote AS quote, v.quote_zh AS quote_zh, v.topic AS topic, v.impact AS impact, ta.topic_id AS topic_id
      FROM ${this.d}.mentions AS m
      INNER JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      LEFT JOIN ${this.analytics.assignmentsSql()} AS ta ON ta.platform = m.platform AND ta.external_id = m.external_id
      WHERE v.relevant = 1 AND v.useful = 1 AND startsWith(m.url, 'http') AND m.fetched_at >= now() - INTERVAL ${days} DAY
        ${otherSources.length ? `AND m.source_id NOT IN (${otherSources.map((x) => `'${esc(x)}'`).join(',')})` : ''}
      ORDER BY v.impact DESC, m.published_at DESC LIMIT 2000`);
    // 同一份已判内容被日采、社区轮和手动任务反复扫到，不能每次都为它重新调用重模型。
    // 以原文 id 为键记住最近一次实际送给模型的输入指纹；只有新证据或证据字段变化才再生成。
    const seenRows = await this.db.query<{ key: string; value: string }>(`SELECT key,value FROM ${this.d}.state FINAL WHERE scope='${CARD_INPUT_SCOPE}'`);
    const seen = new Map(seenRows.map((r) => [r.key, JSON.parse(r.value) as string]));
    const signatures = new Map<string, string>();
    const rows = fetched.filter((r) => {
      const id = `${r.platform}:${r.external_id}`;
      const signature = sha1(JSON.stringify([id, r.url, r.title, r.text, r.author, r.published_at, r.signal_type, r.source_role, r.brand, r.products, r.track, r.summary_zh, r.quote, r.quote_zh, r.topic, r.impact, r.topic_id]));
      signatures.set(id, signature);
      return seen.get(id) !== signature;
    });
    if (!rows.length) return { cards: 0, newcomers: 0, cost: 0 };

    const evidence = new Map<string, EvidenceRef>();
    const byTrack = new Map<string, Row[]>();
    for (const r of rows) {
      const id = `${r.platform}:${r.external_id}`;
      evidence.set(id, { id, url: String(r.url), author: String(r.author ?? ''), source_role: String(r.source_role ?? '') });
      const tr = String(r.track || '');
      const list = byTrack.get(tr) ?? [];
      if (list.length < CARD_ITEMS_PER_TRACK) list.push(r);
      byTrack.set(tr, list);
    }
    const caps = await this.intel.capabilities();
    const capIds = new Set(caps.map((c) => c.capability_id));
    const known = new Set<string>();
    for (const p of s.products) { known.add(p.name.toLowerCase()); known.add(p.label.toLowerCase()); for (const a of p.aliases) known.add(a.toLowerCase()); }
    const productList = s.products.map((p) => ({ name: p.name, label: p.label, aliases: p.aliases, tier: (p as typeof p & { tier?: string }).tier ?? 'fixed', is_own: p.is_own }));
    const allTopics = await this.topics.list({ limit: 300 });
    const existing = await this.intel.cards({ limit: 5000 });
    const template = await this.strategy.prompt('cards');
    const now = new Date();
    const today = bjDate(now);
    let newcomerSlots = Math.max(0, NEWCOMER_PER_DAY - existing.filter((c) => c.kind === 'newcomer' && bjDate(chTime(c.created_at)) === today).length);
    let cost = 0, written = 0, newcomers = 0;
    const dropped: Record<string, number> = {};

    // 各赛道并行跑卡片生成（受 LlmService 重活档 heavy=2 并发信号量限流，不再逐赛道干等）。
    // 必须等所有赛道收尾：单个赛道失败不能提前释放任务锁，让其他在途请求的写入和费用落空。
    const trackEntries = [...byTrack.entries()];
    const settled = await Promise.allSettled(trackEntries.map(async ([track, items]) => {
      const topicIds = new Set(items.map((r) => String(r.topic_id || '')).filter(Boolean));
      const brands = new Set(items.map((r) => String(r.brand || '')).filter(Boolean));
      const topics = allTopics.filter((t) => topicIds.has(t.topic_id) || t.products.some((p) => brands.has(p))).slice(0, 40)
        .map((t) => ({ topic_id: t.topic_id, kind: t.kind, title: t.title_override || t.title, people: t.author_count, mentions: t.mention_count, products: t.products, status: t.status }));
      const groups = new Map<string, unknown[]>();
      for (const r of items) {
        const g = String(r.brand || '') || 'other';
        groups.set(g, [...(groups.get(g) ?? []), {
          id: `${r.platform}:${r.external_id}`, url: r.url, platform: r.platform, author: r.author, source_role: r.source_role, signal_type: r.signal_type, products: r.products,
          title: clip(r.title, 200), quote: clip(r.quote, 400), quote_zh: clip(r.quote_zh, 400), summary_zh: clip(r.summary_zh, 300), excerpt: clip(r.text, 600), published_at: r.published_at, topic_id: r.topic_id || '',
        }]);
      }
      const input = {
        date: today, track, products: productList, capabilities: caps.map(compactCap), topics,
        existing_cards: existing.filter((c) => c.track === track || c.kind === 'newcomer').slice(0, 200).map((c) => ({ card_id: c.card_id, kind: c.kind, product: c.product, title: c.title, status: c.status })),
        groups: [...groups].map(([product, list]) => ({ product, items: list })),
      };
      // 思考 token 计入额度：2026-12-18 回放 high 档卡片，思考加结果约 2.9 万 token。网关对非流式响应 300 秒断开，额度再高也写不完。
      const r = await this.llm.object(CardsSchema, template, JSON.stringify(input), { maxOutputTokens: 40000, task: 'cards', thinking: effortOf('cards') });
      cost += r.usage.cost_usd;
      const judged_by = `heavy:${r.usage.model}`;
      const drafts: CardDraft[] = [
        ...r.value.cards.filter((c) => c.kind !== 'newcomer').map((c) => ({ kind: c.kind, track, product: c.product, title: c.title, evidence_ids: c.evidence_ids, capability_ids: c.capability_ids, fields: c.fields })),
        ...r.value.newcomers.map((c) => ({ kind: 'newcomer', track, product: c.name, title: c.title || c.name, evidence_ids: c.evidence_ids, capability_ids: [], fields: c.fields })),
      ];
      const out: IntelCard[] = [];
      for (const draft of drafts) {
        const checked = checkCard(draft, { evidence, capabilities: capIds, knownProducts: known, now });
        if (!checked.ok) { dropped[checked.reason] = (dropped[checked.reason] ?? 0) + 1; continue; }
        const c = checked.value;
        const dup = findDuplicateCard(c, existing) ?? existing.find((x) => x.card_id === cardId(c));
        if (dup) {
          const merged = await this.mergeEvidence(dup, c, now);
          if (merged) out.push(merged);
          continue;
        }
        if (c.kind === 'newcomer') { if (newcomerSlots <= 0) continue; newcomerSlots--; newcomers++; }
        const card: IntelCard = {
          card_id: cardId(c), kind: c.kind as IntelCard['kind'], track, product: c.product, title: c.title, evidence_ids: c.evidence_ids, capability_ids: c.capability_ids, fields: c.fields,
          status: CARD_INITIAL_STATUS[c.kind as IntelCard['kind']], status_reason: '', decided_by: '', decided_at: null, judged_by, prompt_version: PROMPT_FILES.cards,
          created_at: now.toISOString(), updated_at: now.toISOString(),
        };
        out.push(card);
        existing.push(card);
      }
      if (out.length) written += await this.intel.writeCards(out.map((c) => ({ ...c, created_at: chTime(c.created_at), updated_at: now }) as unknown as IntelCard));
      // 只有成功交给模型的这一组才记输入指纹；某赛道请求失败时，下一轮只重试失败组，不重复处理已成功组。
      await this.db.insert('state', items.map((r) => {
        const id = `${r.platform}:${r.external_id}`;
        return { scope: CARD_INPUT_SCOPE, key: id, value: JSON.stringify(signatures.get(id)), updated_at: new Date() };
      }));
    }));
    // 只汇总安全分类和诊断；已成功赛道的卡片、输入指纹和费用继续保留，失败赛道下轮按原指纹重试。
    const failedTracks = settled.flatMap((result, index) => {
      if (result.status === 'fulfilled') return [];
      const diagnostic = extractTransport(result.reason);
      return [{ track: trackEntries[index][0], kind: classifyErr(result.reason), ...diagnostic }];
    });
    const output = { cards: written, newcomers, cost: Math.round(cost * 1e5) / 1e5,
      ...(Object.keys(dropped).length ? { dropped } : {}),
      ...(failedTracks.length ? { failedTracks } : {}) };
    if (failedTracks.length) {
      throw new IncompleteTask(`卡片生成有 ${failedTracks.length} 个赛道未完成：${failedTracks.map((f) => f.track).join('、')}`, output);
    }
    return output;
  }

  /** 相近的已有卡片：补上新证据和对照能力，差异点重算去重独立用户数；状态和人的处理不动 */
  private async mergeEvidence(card: IntelCard, add: CardDraft, now: Date): Promise<IntelCard | null> {
    const evidence_ids = [...new Set([...card.evidence_ids, ...add.evidence_ids])];
    const capability_ids = [...new Set([...card.capability_ids, ...add.capability_ids])];
    const fields = { ...card.fields };
    if (card.kind === 'gap') {
      const refs = await this.intel.evidenceRefs(evidence_ids, this.analytics.labeledViewSql());
      const users = feedbackAccounts([...refs.values()]);
      fields['去重独立用户数'] = users;
      fields['单案例标记'] = users < 2;
    }
    // 没有新证据、新能力引用或字段变化时不写新版本，避免无变化卡片反复触发下游建议生成。
    if (evidence_ids.length === card.evidence_ids.length && capability_ids.length === card.capability_ids.length
      && JSON.stringify(fields) === JSON.stringify(card.fields)) return null;
    const next: IntelCard = { ...card, evidence_ids, capability_ids, fields, updated_at: now.toISOString() };
    Object.assign(card, next);
    return next;
  }

  // ---------- 产品建议 ----------
  /** 待评估与已采纳的差异点、可借鉴功能（上次跑之后新出或有更新的）对照能力基线出建议；已有建议不自动重写，保留原证据与人工评审结果 */
  async suggest(_opts: { runId: string }): Promise<{ suggestions: number; cost: number }> {
    const started = new Date();
    const cursor = await this.store.getState<string>(STATE_SCOPE, 'suggest_cursor', '');
    const cards = await this.intel.cards({ kinds: ['gap', 'learnable'], statuses: ['待评估', '已采纳'], updatedAfter: cursor || undefined, limit: 500 });
    if (!cards.length) { await this.store.setState(STATE_SCOPE, 'suggest_cursor', started.toISOString()); return { suggestions: 0, cost: 0 }; }
    const caps = await this.intel.capabilities();
    const capMap = new Map(caps.map((c) => [c.capability_id, c]));
    const evidence = await this.intel.evidenceRefs(cards.flatMap((c) => c.evidence_ids), this.analytics.labeledViewSql());
    const excerpts = await this.excerpts([...evidence.keys()]);
    const existing = await this.intel.suggestions({ limit: 5000 });
    const template = await this.strategy.prompt('suggest');
    const cardIds = new Set(cards.map((c) => c.card_id));
    let cost = 0, written = 0;
    const dropped: Record<string, number> = {};

    const byTrack = new Map<string, IntelCard[]>();
    for (const c of cards) byTrack.set(c.track, [...(byTrack.get(c.track) ?? []), c]);
    const suggestJobs: { track: string; batch: IntelCard[] }[] = [];
    for (const [track, list] of byTrack) {
      for (let i = 0; i < list.length; i += SUGGEST_CARDS_PER_CALL) suggestJobs.push({ track, batch: list.slice(i, i + SUGGEST_CARDS_PER_CALL) });
    }
    await Promise.all(suggestJobs.map(async ({ track, batch }) => {
        const input = {
          track,
          cards: batch.map((c) => ({ card_id: c.card_id, kind: c.kind, product: c.product, title: c.title, status: c.status, fields: c.fields, capability_ids: c.capability_ids,
            evidence: c.evidence_ids.map((id) => evidence.get(id)).filter(Boolean).map((e) => ({ ...e, independent_user: e!.source_role === 'user' || e!.source_role === '用户自述', ...excerpts.get(e!.id) })) })),
          capabilities: caps.map(compactCap),
          existing_suggestions: existing.filter((x) => batch.some((c) => c.card_id === x.card_id)).map((x) => ({ suggestion_id: x.suggestion_id, card_id: x.card_id, title: x.title, status: x.status })),
        };
        const r = await this.llm.object(SuggestSchema, template, JSON.stringify(input), { maxOutputTokens: 32000, task: 'suggest', thinking: effortOf('suggest') });
        cost += r.usage.cost_usd;
        const now = new Date();
        const out: Suggestion[] = [];
        for (const raw of r.value.suggestions) {
          const checked = checkSuggestion({ ...raw, track }, { evidence, capabilities: capMap, cards: cardIds });
          if (!checked.ok) { dropped[checked.reason] = (dropped[checked.reason] ?? 0) + 1; continue; }
          const v = checked.value;
          const dup = existing.find((x) => x.track === track && titleSimilar(x.title, v.title));
          // 待评审与已评审的建议都不静默改写：否则新证据/模型重跑会改掉人工正在看的支持数与证据范围。
          if (dup) continue;
          const row: Suggestion = {
            ...v, suggestion_id: sha1(`${v.card_id}|${track}|${normTitle(v.title)}`).slice(0, 16),
            status: '待评审', status_reason: '', reviewed_by: '', reviewed_at: null, judged_by: `heavy:${r.usage.model}`, prompt_version: PROMPT_FILES.suggest,
            created_at: now.toISOString(), updated_at: now.toISOString(),
          };
          existing.push(row);
          out.push(row);
        }
        if (out.length) written += await this.intel.writeSuggestions(out.map((x) => ({ ...x, created_at: chTime(x.created_at), updated_at: now }) as unknown as Suggestion));
    }));
    await this.store.setState(STATE_SCOPE, 'suggest_cursor', started.toISOString());
    return { suggestions: written, cost: Math.round(cost * 1e5) / 1e5, ...(Object.keys(dropped).length ? { dropped } : {}) };
  }

  /** 原文片段：建议要引用用户原话 */
  private async excerpts(idList: string[]): Promise<Map<string, { quote: string; summary_zh: string; excerpt: string }>> {
    const out = new Map<string, { quote: string; summary_zh: string; excerpt: string }>();
    const pairs = idList.map((id) => { const i = id.indexOf(':'); return `('${esc(id.slice(0, i))}', '${esc(id.slice(i + 1))}')`; });
    for (let i = 0; i < pairs.length; i += 300) {
      const rows = await this.db.query<Row>(`
        SELECT m.platform AS platform, m.external_id AS external_id, any(m.text) AS text, any(v.quote) AS quote, any(v.summary_zh) AS summary_zh
        FROM ${this.d}.mentions AS m LEFT JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
        WHERE (m.platform, m.external_id) IN (${pairs.slice(i, i + 300).join(',')}) GROUP BY m.platform, m.external_id`);
      for (const r of rows) out.set(`${r.platform}:${r.external_id}`, { quote: clip(r.quote, 400), summary_zh: clip(r.summary_zh, 300), excerpt: clip(r.text, 500) });
    }
    return out;
  }

  // ---------- 能力与政策变更建议 ----------
  /** Wizstar 官方页与平台政策页（changelog 源，params.role 为 wizstar_official / policy）上次之后新抓到的内容，对照现有基线出变更建议，等人审批 */
  async capabilityDiff(_opts: { runId: string }): Promise<{ proposals: number; cost: number }> {
    const sources = (await this.strategy.get()).sources.filter((x) => x.type === 'changelog' && (x.params.role === 'wizstar_official' || x.params.role === 'policy'));
    if (!sources.length) return { proposals: 0, cost: 0 };
    const bySource = new Map(sources.map((x) => [x.id, x]));
    const cursor = await this.store.getState<string>(STATE_SCOPE, 'capability_diff_cursor', '');
    const since = cursor ? `parseDateTime64BestEffort('${esc(cursor)}', 3, 'UTC')` : `now() - INTERVAL ${DIFF_FIRST_LOOKBACK_DAYS} DAY`;
    const pages = await this.db.query<Row>(`
      SELECT platform, external_id, source_id, url, title, text, toString(fetched_at) AS fetched FROM ${this.d}.mentions
      WHERE platform = 'changelog' AND source_id IN (${sources.map((x) => `'${esc(x.id)}'`).join(',')}) AND fetched_at > ${since}
      ORDER BY fetched_at LIMIT 200`);
    if (!pages.length) return { proposals: 0, cost: 0 };
    const caps = await this.intel.capabilities();
    const policies = await this.intel.policies();
    const capMap = new Map(caps.filter((c) => c.basis === '公开资料').map((c) => [c.capability_id, c]));
    const polMap = new Map(policies.map((p) => [policyKey(p), p]));
    const pending = await this.intel.proposals('pending');
    const template = await this.strategy.prompt('capability_diff');
    const today = bjDate();
    let cost = 0, written = 0;

    for (let i = 0; i < pages.length; i += DIFF_PAGES_PER_CALL) {
      const batch = pages.slice(i, i + DIFF_PAGES_PER_CALL);
      const pageUrls = new Set<string>();
      const input = {
        date: today,
        pages: batch.map((p) => {
          const src = bySource.get(String(p.source_id))!;
          if (p.url) pageUrls.add(String(p.url));
          pageUrls.add(src.params.url);
          return { source_id: src.id, role: src.params.role, source_name: src.name, page_url: src.params.url, url: p.url || src.params.url, title: clip(p.title, 300), text: clip(p.text, 6000), fetched_at: p.fetched };
        }),
        capabilities: caps, policies,
        pending: pending.map((p) => ({ target: p.target, target_key: p.target_key, after: p.after })),
      };
      const r = await this.llm.object(DiffSchema, template, JSON.stringify(input), { maxOutputTokens: 32000, task: 'capability_diff', thinking: effortOf('capability_diff') });
      cost += r.usage.cost_usd;
      const now = new Date();
      const accepted: CheckedProposal[] = [];
      for (const raw of r.value.proposals) {
        const c = checkProposal(raw, { capabilities: capMap, policies: polMap, pageUrls, today });
        if (c.ok) accepted.push(c.value);
      }
      const withIds = accepted.map((p) => ({ p, id: proposalId(p) }));
      const seen = await this.intel.proposalIds(withIds.map((x) => x.id));
      const rows: (ChangeProposal & { updated_at: Date })[] = [];
      for (const { p, id } of withIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        rows.push({ ...p, proposal_id: id, status: 'pending', decided_by: '', decided_at: null, judged_by: `heavy:${r.usage.model}`, created_at: now as unknown as string, updated_at: now });
      }
      if (rows.length) written += await this.intel.writeProposals(rows);
    }
    await this.store.setState(STATE_SCOPE, 'capability_diff_cursor', String(pages[pages.length - 1].fetched));
    return { proposals: written, cost: Math.round(cost * 1e5) / 1e5 };
  }

  // ---------- 出厂基线 ----------
  /** 空库首次启动写入出厂能力基线与平台政策（每个环境只写一次；表里已有数据的不写，之后由人维护） */
  async seedBaseline(): Promise<{ capabilities: number; policies: number }> {
    if (await this.store.getState<boolean>('seed', 'wizstar_baseline', false)) return { capabilities: 0, policies: 0 };
    const now = new Date();
    const capabilities = (await this.intel.count('capabilities')) ? 0 : await this.intel.writeCapabilities(seedCapabilities(now).map((c) => ({ ...c, updated_at: now }) as unknown as Capability));
    const policies = (await this.intel.count('platform_policies')) ? 0 : await this.intel.writePolicies(seedPolicies(now).map((p) => ({ ...p, updated_at: now }) as unknown as PlatformPolicy));
    await this.store.setState('seed', 'wizstar_baseline', true);
    return { capabilities, policies };
  }
}

export const cardId = (c: Pick<CardDraft, 'kind' | 'track' | 'product' | 'title'>): string =>
  sha1(`${c.kind}|${c.track}|${c.product.toLowerCase()}|${c.kind === 'newcomer' ? '' : normTitle(c.title)}`).slice(0, 16);
const proposalId = (p: CheckedProposal): string => sha1(`${p.target}|${p.target_key}|${JSON.stringify(p.after, Object.keys(p.after).sort())}`).slice(0, 16);
/** 库里读出来的时间（'YYYY-MM-DD HH:MM:SS.mmm'，UTC）或 ISO 串 → Date，原样写回新行 */
const chTime = (s: string): Date => new Date(/[zZ]$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
