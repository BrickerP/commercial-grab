// 复盘 Agent：读近期每个信息源的相关率 / 有用率 / 单位成本、每个多子句查询的分子句 ROI、名单外冒出来的产品与社区、上一轮提案的裁决，
// 判断当前策略抓得对不对，产出评估 + 提案。
// 提案默认进收件箱等人批；只有 autoApplyRule 认下的几类（加产品 / 加免费源 / 加 X 官号 / 停抓零产出源 / 只删子句地收窄查询）
// 会由本任务自己批准落地，每轮最多 AUTO_APPLY_MAX 条，全部记在策略版本与提案裁决里，随时可回滚。
// 付费源每天抓多少条不归复盘管：由预算分配器按数据算（sources/source-rules）。
import { Injectable } from '@nestjs/common';
import { AUTO_APPLY_MAX, AUTO_COOLDOWN_DAYS, DATASET_MONTHLY_BUDGET_KEY, SOURCE_PROVIDER, autoApplyRule, queryClauses, type AutoApplyCtx, type Change, type Proposal, type Source } from '@medo-radar/shared';
import { z } from 'zod';
import { AnalyticsService } from '../analytics/analytics.service';
import { FeedbackService } from '../feedback/feedback.service';
import { EFFORT_MID, LlmService } from '../llm/llm.service';
import { reachScore, valueScore, type AuditReport, type AuditSuspect } from '@medo-radar/shared';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';
import type { Strategy } from '@medo-radar/shared';
import { SourceStateService } from '../sources/source-state.service';

// op 不给默认值：写错的 op 让提案直接进 proposals_invalid，不要静默落到 update（update 是唯一能自动采纳的 op）
const ChangeSchema = z.object({ key: z.enum(['sources', 'products', 'budget', 'prompts']), op: z.enum(['add', 'update', 'remove', 'set']), id: z.string().optional(), field: z.string().optional(), value: z.unknown().optional() });
const ReviewSchema = z.object({
  assessment: z.string().catch(''),
  proposals: z.array(z.object({ title: z.string(), reason: z.string().catch(''), evidence: z.string().catch(''), changes: z.array(ChangeSchema).catch([]) })).catch([]),
});

function toMetrics(v: unknown): Record<string, number> {
  if (typeof v === 'string') { try { return JSON.parse(v) as Record<string, number>; } catch { return {}; } }
  return (v ?? {}) as Record<string, number>;
}
const AuditSchema = z.object({ items: z.array(z.object({ id: z.string(), ok: z.boolean().catch(true), problem: z.string().catch(''), fix: z.string().catch('') })).catch([]) });

/** 待处理超过这么多天的提案在复盘开始时自动驳回。 */
export const PROPOSAL_EXPIRE_DAYS = 14;

@Injectable()
export class ReviewService {
  constructor(private readonly analytics: AnalyticsService, private readonly strategy: StrategyService, private readonly llm: LlmService, private readonly store: StoreService, private readonly feedback: FeedbackService, private readonly sourceState: SourceStateService) {}

  async input(days = 7, cooldown?: string[]): Promise<Record<string, unknown>> {
    const s = await this.strategy.get();
    // 复盘只管产品情报：它的统计、判据与提示词都是按产品情报的「有用」写的；其他数据集有自己的复盘
    const own = s.sources.filter((x) => x.dataset === 'product_intel');
    const stats = await this.analytics.sourceStats(days);
    const known = new Set<string>();
    for (const p of s.products) { known.add(p.name); known.add(p.label.toLowerCase()); for (const a of p.aliases) known.add(a.toLowerCase()); }
    const knownSubs = new Set(own.filter((x) => x.type === 'reddit_subreddit').map((x) => x.params.subreddit.toLowerCase()));
    const emerging = await this.analytics.emerging(14, known, knownSubs);
    const states = await this.sourceState.states();
    const sources = own.map((x: Source) => {
      const st = stats[x.id];
      const state = states[x.id];
      return { health: state?.health ?? 'unknown', quality: state?.quality ?? null, quota_today: state && SOURCE_PROVIDER[x.type] !== 'free' ? state.quota : null, id: x.id, type: x.type, name: x.name, product: x.product, enabled: x.enabled, cap: x.cap, schedule: x.schedule, paid: SOURCE_PROVIDER[x.type] !== 'free', params: x.params,
        records: st?.records ?? 0, new_records: st?.new_records ?? 0, labeled: st?.labeled ?? 0, relevant: st?.relevant ?? 0, useful: st?.useful ?? 0, cost_usd: st?.cost ?? 0,
        relevant_rate: st?.labeled ? Math.round((100 * st.relevant) / st.labeled) : null, useful_rate: st?.labeled ? Math.round((100 * st.useful) / st.labeled) : null, last_run: st?.last_run ?? '',
        failed_runs: st?.failed_runs ?? 0, last_error: st?.last_error ?? '', failing_now: Boolean(st?.last_error_at && (!st.last_run || st.last_error_at > st.last_run)) };
    });
    // 访客建议：近 14 天待处理的，截断后当不可信数据给模型（提示词里说明了不能当指令）
    const visitor = (await this.feedback.list({ status: 'pending', since: new Date(Date.now() - 14 * 86400_000), limit: 20 }))
      .map((f) => ({ feedback_id: f.feedback_id, kind: f.kind, text: f.text.slice(0, 300), url: f.url.slice(0, 200), created_at: f.created_at }));
    const clauses = await this.analytics.clauseStats(days, own.filter((x) => x.enabled && typeof x.params.query === 'string').map((x) => ({ id: x.id, clauses: queryClauses(x.params.query) })));
    // 只回喂产品情报的提案：营销的对标账号与主题词提案（agent:ugc-review、改营销源的）不是它的事，混进来会被当成「已经提过」或照着去提。
    // 在库里按提案的数据集筛完再取 15 条；没有数据集字段的旧提案（dataset 为空）按建的人筛，代码里再按改到的源兜一遍
    const otherIds = new Set(s.sources.filter((x) => x.dataset !== 'product_intel').map((x) => x.id));
    const proposals = (await this.strategy.proposals('', 15, `(dataset = 'product_intel' OR (dataset = '' AND created_by != 'agent:ugc-review'))`)).filter((p) => isProductIntelProposal(p, otherIds))
      .map((p) => ({ title: p.title, status: p.status, decision_note: p.decision_note, created_at: p.created_at }));
    // 上一轮连入库都没通过的提案（changes 写错）：不回喂就会每轮重犯同一个错
    const lastRun = await this.store.getState<{ rejected?: string[] }>('review', 'last', {});
    // 预算占用按产品情报自己的花费对产品情报的月上限算
    const spend = Math.round((await this.store.monthSpend({ dataset: 'product_intel' })) * 100) / 100;
    const monthlyCap = Number(s.budget[DATASET_MONTHLY_BUDGET_KEY.product_intel] ?? 0);
    return { window_days: days, auto_cooldown_sources: cooldown ?? (await this.strategy.autoTouchedSources(AUTO_COOLDOWN_DAYS)), budget_used_pct: monthlyCap > 0 ? Math.round((100 * spend) / monthlyCap) : null, products: s.products.map((p) => ({ name: p.name, label: p.label, aliases: p.aliases, enabled: p.enabled, is_own: p.is_own, tier: p.tier, track: p.track, tracks: p.tracks })), budget: s.budget, month_spend_usd: spend,
      sources, clause_stats: clauses, pipeline_errors: (await this.analytics.pipelineErrors(days)).filter((e) => e.failing_now), emerging_products: emerging.products, emerging_communities: emerging.communities, recent_proposals: proposals, invalid_last_round: (lastRun?.rejected ?? []).slice(0, 5), visitor_feedback: visitor };
  }

  async run(by = 'agent:review', days = 7): Promise<Record<string, unknown>> {
    // 先清掉过期的：复盘看得到「最近提过什么」，过期提案留着会让它以为已经提过、不再按新数据提
    const expired = await this.strategy.expireProposals(PROPOSAL_EXPIRE_DAYS);
    const cooldown = await this.strategy.autoTouchedSources(AUTO_COOLDOWN_DAYS);
    const input = await this.input(days, cooldown);
    const template = await this.strategy.prompt('review');
    const r = await this.llm.object(ReviewSchema, template, JSON.stringify(input), { maxOutputTokens: 48000, task: 'review', thinking: EFFORT_MID });
    const created: string[] = [], rejected: string[] = [];
    for (const p of r.value.proposals.slice(0, 5)) {
      try {
        const id = await this.strategy.createProposal({ title: p.title, reason: p.reason, evidence: p.evidence, changes: p.changes as Change[] }, by);
        created.push(id);
      } catch (e) { rejected.push(`${p.title}: ${String((e as Error).message).slice(0, 160)}`); }
    }
    const auto = await this.autoApply(created, days, by, cooldown);
    await this.store.setState('review', 'last', { at: new Date().toISOString(), assessment: r.value.assessment, created, rejected, applied: auto.applied, auto_failed: auto.failed });
    return { assessment: r.value.assessment, proposals_expired: expired, proposals_created: created.length, proposals_invalid: rejected, proposals_applied: auto.applied, auto_apply_failed: auto.failed, usage: r.usage };
  }

  /** 把本轮提案里判据认下的（都可回滚、最坏结果有上界）自动批准掉，其余留在收件箱。判据在 autoApplyRule，这里只负责取上下文和记账。 */
  private async autoApply(ids: string[], days: number, by: string, cooldown: string[]): Promise<{ applied: { proposal_id: string; title: string; rule: string; version: number }[]; failed: { proposal_id: string; error: string }[] }> {
    let cs: AutoApplyCtx['clauseStats'];
    const applied: { proposal_id: string; title: string; rule: string; version: number }[] = [];
    const failed: { proposal_id: string; error: string }[] = [];
    if (!ids.length) return { applied, failed };
    const stats = await this.analytics.sourceStats(days);
    const monthSpendUsd = await this.store.monthSpend({ dataset: 'product_intel' });
    // 本轮已经落地的源要立刻进冷却名单：只查一次就固定的话，同一个源在一轮里能被连改三次，冷却期等于没有
    const touched = new Set(cooldown);
    const ctxOf = (cur: Strategy, clauseStats: AutoApplyCtx['clauseStats']): AutoApplyCtx => ({
      sources: Object.fromEntries(cur.sources.filter((x) => x.dataset === 'product_intel').map((x) => [x.id, { type: x.type, cap: x.cap, enabled: x.enabled, params: x.params, product: x.product }])),
      stats: Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, { labeled: v.labeled, useful: v.useful }])),
      ownProducts: cur.products.filter((x) => x.is_own).map((x) => x.name),
      clauseStats,
      cooldownSources: [...touched],
      budget: { monthSpendUsd, monthlyCapUsd: Number(cur.budget[DATASET_MONTHLY_BUDGET_KEY.product_intel] ?? 0) },
    });
    const clausesOf = async (cur: Strategy) => {
      const rows = await this.analytics.clauseStats(days, cur.sources.filter((x) => x.dataset === 'product_intel' && typeof x.params.query === 'string').map((x) => ({ id: x.id, clauses: queryClauses(x.params.query) })));
      return Object.fromEntries(Object.entries(rows).map(([id, list]) => [id, Object.fromEntries(list.map((r) => [r.clause, { labeled: r.labeled, useful: r.useful }]))]));
    };
    for (const id of ids) {
      if (applied.length >= AUTO_APPLY_MAX) break;
      try {
        const p = await this.strategy.proposal(id);
        if (!p || p.status !== 'pending') continue;
        const cur0 = await this.strategy.get();   // 每条都重新读：前一条已经改过策略
        cs ??= await clausesOf(cur0);             // 一轮只算一次：加源、停源都不影响已有子句的统计
        const verdict = autoApplyRule(p.changes, ctxOf(cur0, cs));
        if (!verdict) continue;
        // precheck 在批准的锁里再判一次：中间可能有人批了别的改同一个源的提案
        const res = await this.strategy.decide(id, 'approve', by, `自动采纳（${verdict.rule}）：${verdict.why}`,
          (pp, cur) => (autoApplyRule(pp.changes, ctxOf(cur, cs)) ? null : '判据在落地前失效了，留给人处理'));
        for (const ch of p.changes) if (ch.key === 'sources' && ch.id) touched.add(ch.id);
        applied.push({ proposal_id: id, title: p.title, rule: verdict.rule, version: res.version ?? 0 });
      } catch (e) { failed.push({ proposal_id: id, error: String((e as Error).message).slice(0, 200) }); }
    }
    return { applied, failed };
  }

  async last(): Promise<{ at: string; assessment: string } | null> { return this.store.getState('review', 'last', null); }

  /**
   * 质检：抽最近几天价值分最高的一批热点，逐条核对「话题短句」和原文是否相符（归因错 / 夸大 / 曲解）。
   * 只报疑似，不自动改 —— 改写由管理员一键采纳（写一条 topic 的人工修正），采纳过的也会成为评测黄金集的素材。
   * 官方来源不送检（产品当主语本来就对），人工改过 topic 的也不送。
   */
  async audit(days = 2, sample = 20): Promise<AuditReport> {
    const rows = await this.analytics.auditCandidates(days, 200);
    const picked = rows.map((r) => ({ r, value: valueScore({ useful: true, impact: Number(r.impact) || 2, reach: reachScore(String(r.platform), toMetrics(r.metrics)), source_role: String(r.source_role), module: String(r.module) }) }))
      .sort((a, b) => b.value - a.value).slice(0, sample).map((x) => x.r);
    if (!picked.length) { const empty = { at: new Date().toISOString(), checked: 0, suspects: [] }; await this.store.setState('audit', 'last', empty); return empty; }
    const input = picked.map((r) => ({ id: `${r.platform}:${r.external_id}`, topic: r.topic, source_role: r.source_role || 'user', product: r.brand, text: `${r.title ? `${r.title}\n` : ''}${String(r.text).slice(0, 900)}` }));
    const res = await this.llm.object(AuditSchema, await this.strategy.prompt('audit'), JSON.stringify(input), { maxOutputTokens: 48000, task: 'audit', thinking: EFFORT_MID });
    const byId = new Map(picked.map((r) => [`${r.platform}:${r.external_id}`, r]));
    const suspects: AuditSuspect[] = [];
    for (const it of res.value.items) {
      const r = byId.get(it.id);
      if (!r || it.ok || !it.fix.trim()) continue;
      suspects.push({ id: it.id, platform: String(r.platform), external_id: String(r.external_id), url: String(r.url), topic: String(r.topic), problem: it.problem.slice(0, 20), fix: it.fix.slice(0, 120), source_role: String(r.source_role) });
    }
    const report = { at: new Date().toISOString(), checked: picked.length, suspects };
    await this.store.setState('audit', 'last', report);
    return report;
  }
  async lastAudit(): Promise<AuditReport | null> { return this.store.getState('audit', 'last', null); }
}

/** 是不是产品情报的提案：营销复盘建的（agent:ugc-review）不算；动到别的数据集的源（改已有的、或新增 dataset 不是产品情报 / 营销类型的）也不算。 */
export function isProductIntelProposal(p: Pick<Proposal, 'created_by' | 'changes'>, otherSourceIds: Set<string>): boolean {
  if (p.created_by === 'agent:ugc-review') return false;
  return !(p.changes ?? []).some((c) => {
    if (c.key !== 'sources') return false;
    if (c.id && otherSourceIds.has(c.id)) return true;
    const v = c.value as { dataset?: string; type?: string; id?: string } | undefined;
    return Boolean(v && typeof v === 'object' && ((v.dataset && v.dataset !== 'product_intel') || String(v.type ?? '').startsWith('ugc_') || (v.id && otherSourceIds.has(v.id))));
  });
}
