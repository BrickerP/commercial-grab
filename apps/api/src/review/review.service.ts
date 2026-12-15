// 复盘 Agent：读近期每个信息源的相关率 / 有用率 / 单位成本、每个多子句查询的分子句 ROI、名单外冒出来的产品与社区、上一轮提案的裁决，
// 判断当前策略抓得对不对，产出评估 + 提案。
// 提案全部进收件箱，管理员批准后才落成新的策略版本，复盘自己不批。
// 付费源每天抓多少条不归复盘管：由预算分配器按数据算（sources/source-rules）。
import { Injectable, Optional } from '@nestjs/common';
import { DATASET_MONTHLY_BUDGET_KEY, SOURCE_PROVIDER, queryClauses, type Change, type Source } from '@medo-radar/shared';
import { z } from 'zod';
import { AnalyticsService } from '../analytics/analytics.service';
import { FeedbackService } from '../feedback/feedback.service';
import { EFFORT_MID, LlmService } from '../llm/llm.service';
import { reachScore, valueScore, type AuditReport, type AuditSuspect } from '@medo-radar/shared';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';
import { SourceStateService } from '../sources/source-state.service';
import { LeadStore } from '../leads/lead.store';
import { OutreachStore } from '../leads/outreach.store';
import { checkLessonFloor } from '../lessons/lessons.rules';
import { AnnotationReplayService, REVIEW_MIN_FIELD_SAMPLES, buildAnnotationDigest, type AnnotationDigest } from './annotation-replay.service';

// op 不给默认值：写错的 op 让提案直接进 proposals_invalid，不要静默落到 update
const ChangeSchema = z.object({ key: z.enum(['sources', 'products', 'budget', 'prompts', 'lessons']), op: z.enum(['add', 'update', 'remove', 'set']), id: z.string().optional(), field: z.string().optional(), value: z.unknown().optional() });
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
  constructor(private readonly analytics: AnalyticsService, private readonly strategy: StrategyService, private readonly llm: LlmService, private readonly store: StoreService, private readonly feedback: FeedbackService, private readonly sourceState: SourceStateService, private readonly outreach: OutreachStore, @Optional() private readonly leadStore?: LeadStore, @Optional() private readonly replaySvc?: AnnotationReplayService) {}

  async input(days = 7): Promise<Record<string, unknown>> {
    const s = await this.strategy.get();
    // 周治理模型不读联系人名单、展示、跳过或实际跟进结果。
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
    // 只回喂产品情报的提案：别的数据集的提案不是它的事，混进来会被当成「已经提过」或照着去提
    const proposals = (await this.strategy.proposals('', 15, `dataset = 'product_intel'`))
      .map((p) => ({ title: p.title, status: p.status, decision_note: p.decision_note, created_at: p.created_at }));
    // 上一轮连入库都没通过的提案（changes 写错）：不回喂就会每轮重犯同一个错
    const lastRun = await this.store.getState<{ rejected?: string[] }>('review', 'last', {});
    // 预算占用按产品情报自己的花费对产品情报的月上限算
    const spend = Math.round((await this.store.monthSpend({ dataset: 'product_intel' })) * 100) / 100;
    const monthlyCap = Number(s.budget[DATASET_MONTHLY_BUDGET_KEY.product_intel] ?? 0);
    const annotationDigest: AnnotationDigest | null = this.leadStore
      ? buildAnnotationDigest((await this.leadStore.recentAnnotations(Math.max(days, 30), 5000))
        .filter((r) => r.target_type !== 'lead' && r.target_type !== 'evidence'))
      : null;
    const activeLessons = (await this.strategy.lessons()).filter((l) =>
      l.status === 'active' && l.prompt !== 'lead_judge' && l.prompt !== 'lead_recheck');
    return { window_days: days, budget_used_pct: monthlyCap > 0 ? Math.round((100 * spend) / monthlyCap) : null, products: s.products.map((p) => ({ name: p.name, label: p.label, aliases: p.aliases, enabled: p.enabled, is_own: p.is_own, tier: p.tier, track: p.track, tracks: p.tracks })), budget: s.budget, month_spend_usd: spend,
      sources, clause_stats: clauses, pipeline_errors: (await this.analytics.pipelineErrors(days)).filter((e) => e.failing_now), emerging_products: emerging.products, emerging_communities: emerging.communities, recent_proposals: proposals, invalid_last_round: (lastRun?.rejected ?? []).slice(0, 5), visitor_feedback: visitor,
      annotation_digest: annotationDigest, active_lessons: activeLessons.map((l) => ({ lesson_id: l.lesson_id, prompt: l.prompt, scope: l.scope, body: l.body, used_count: l.used_count, annotator_count: l.annotator_count })) };
  }

  async run(by = 'agent:review', days = 7): Promise<Record<string, unknown>> {
    // 先清掉过期的：复盘看得到「最近提过什么」，过期提案留着会让它以为已经提过、不再按新数据提
    const expired = await this.strategy.expireProposals(PROPOSAL_EXPIRE_DAYS);
    const input = await this.input(days);
    const template = await this.strategy.prompt('review');
    const r = await this.llm.object(ReviewSchema, template, JSON.stringify(input), { maxOutputTokens: 48000, task: 'review', thinking: EFFORT_MID });
    const created: string[] = [], rejected: string[] = [];
    const digest = (input.annotation_digest ?? null) as AnnotationDigest | null;
    for (const p of r.value.proposals.slice(0, 5)) {
      try {
        const changes = p.changes as Change[];
        const touchesPrompt = changes.some((c) => c.key === 'prompts');
        if (touchesPrompt && digest && digest.eligible_fields.length === 0) {
          throw new Error(`标注样本未达最小门槛（任一字段需 ≥${REVIEW_MIN_FIELD_SAMPLES} 条才允许改提示词，当前总计 ${digest.total} 条）`);
        }
        for (const c of changes) {
          if (c.key === 'prompts' && typeof c.value === 'string') {
            const floorErr = checkLessonFloor(c.value.slice(0, 300));
            if (floorErr && !floorErr.includes('超过 300 字')) throw new Error(`提示词改动违反底线规则：${floorErr}`);
          }
        }
        const replaySummary = touchesPrompt && this.replaySvc && digest
          ? `｜标注样本：总 ${digest.total} 条，达标字段 ${digest.eligible_fields.join('、')}`
          : '';
        const id = await this.strategy.createProposal({ title: p.title, reason: p.reason, evidence: `${p.evidence}${replaySummary}`, changes }, by);
        created.push(id);
      } catch (e) { rejected.push(`${p.title}: ${String((e as Error).message).slice(0, 160)}`); }
    }
    await this.store.setState('review', 'last', { at: new Date().toISOString(), assessment: r.value.assessment, created, rejected });
    // 销售计数只在提案生成后本地合计，不能参与渠道改动。
    const sales = (await this.outreach.performance()).reduce((s, r) => ({
      contacted: s.contacted + r.contacted, replied: s.replied + r.replied, demos: s.demos + r.demos, won: s.won + r.won,
    }), { contacted: 0, replied: 0, demos: 0, won: 0 });
    return { assessment: r.value.assessment, sales, proposals_expired: expired, proposals_created: created.length, proposals_invalid: rejected, usage: r.usage };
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
  /** 管理页标注统计（按赛道×用户类型×模型档改判率、每人标注数、信源负样本、预筛漏判率）。 */
  async annotationStats(days = 30): Promise<Record<string, unknown>> {
    const anns = this.leadStore ? await this.leadStore.recentAnnotations(days, 5000) : [];
    const digest = buildAnnotationDigest(anns);
    const lessons = await this.strategy.lessons();
    let missRates: { source_id: string; language: string; sampled: number; relevant: number; miss_rate: number }[] = [];
    try {
      const rows = await this.store.db.query<{ source_id: string; lang: string; sampled: string | number; rel: string | number }>(`
        SELECT m.source_id AS source_id, m.lang AS lang, count() AS sampled, countIf(l.relevant = 1) AS rel
        FROM ${this.store.d}.labels AS l FINAL
        INNER JOIN ${this.store.d}.mentions AS m FINAL ON m.platform = l.platform AND m.external_id = l.external_id
        WHERE l.sampled_audit = 1 AND l.judged_at >= now() - INTERVAL ${Math.max(1, Math.trunc(days))} DAY
        GROUP BY m.source_id, m.lang ORDER BY sampled DESC LIMIT 50`);
      missRates = rows.map((r) => {
        const sampled = Number(r.sampled) || 0, relevant = Number(r.rel) || 0;
        return { source_id: String(r.source_id), language: String(r.lang || 'unknown'), sampled, relevant, miss_rate: sampled ? Math.round((relevant / sampled) * 1000) / 1000 : 0 };
      }).sort((a, b) => b.miss_rate - a.miss_rate);
    } catch { /* 兼容旧库未跑 018 DDL 的情况 */ }
    return {
      window_days: days,
      min_field_samples: REVIEW_MIN_FIELD_SAMPLES,
      ...digest,
      lessons_active: lessons.filter((l) => l.status === 'active').length,
      lessons_total: lessons.length,
      lessons: lessons.slice(0, 100),
      prefilter_miss_rates: missRates,
    };
  }
}
