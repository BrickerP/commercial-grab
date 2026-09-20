// 复盘 Agent：读近期每个信息源的相关率 / 有用率 / 单位成本、名单外冒出来的产品与社区、上一轮提案的裁决，
// 判断当前策略抓得对不对，产出评估 + 提案（进收件箱，等人批）。它不能自己改策略。
import { Injectable } from '@nestjs/common';
import { SOURCE_PROVIDER, type Change, type Source } from '@medo-radar/shared';
import { z } from 'zod';
import { AnalyticsService } from '../analytics/analytics.service';
import { FeedbackService } from '../feedback/feedback.service';
import { EFFORT_MID, LlmService } from '../llm/llm.service';
import { reachScore, valueScore, type AuditReport, type AuditSuspect } from '@medo-radar/shared';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';

const ChangeSchema = z.object({ key: z.enum(['sources', 'products', 'budget', 'prompts']), op: z.enum(['add', 'update', 'remove', 'set']).catch('update'), id: z.string().optional(), field: z.string().optional(), value: z.unknown().optional() });
const ReviewSchema = z.object({
  assessment: z.string().catch(''),
  proposals: z.array(z.object({ title: z.string(), reason: z.string().catch(''), evidence: z.string().catch(''), changes: z.array(ChangeSchema).catch([]) })).catch([]),
});

function toMetrics(v: unknown): Record<string, number> {
  if (typeof v === 'string') { try { return JSON.parse(v) as Record<string, number>; } catch { return {}; } }
  return (v ?? {}) as Record<string, number>;
}
const AuditSchema = z.object({ items: z.array(z.object({ id: z.string(), ok: z.boolean().catch(true), problem: z.string().catch(''), fix: z.string().catch('') })).catch([]) });

@Injectable()
export class ReviewService {
  constructor(private readonly analytics: AnalyticsService, private readonly strategy: StrategyService, private readonly llm: LlmService, private readonly store: StoreService, private readonly feedback: FeedbackService) {}

  async input(days = 7): Promise<Record<string, unknown>> {
    const s = await this.strategy.get();
    const stats = await this.analytics.sourceStats(days);
    const known = new Set<string>();
    for (const p of s.products) { known.add(p.name); known.add(p.label.toLowerCase()); for (const a of p.aliases) known.add(a.toLowerCase()); }
    const knownSubs = new Set(s.sources.filter((x) => x.type === 'reddit_subreddit').map((x) => x.params.subreddit.toLowerCase()));
    const emerging = await this.analytics.emerging(14, known, knownSubs);
    const sources = s.sources.map((x: Source) => {
      const st = stats[x.id];
      return { id: x.id, type: x.type, name: x.name, product: x.product, enabled: x.enabled, cap: x.cap, schedule: x.schedule, paid: SOURCE_PROVIDER[x.type] !== 'free', params: x.params,
        records: st?.records ?? 0, new_records: st?.new_records ?? 0, labeled: st?.labeled ?? 0, relevant: st?.relevant ?? 0, useful: st?.useful ?? 0, cost_usd: st?.cost ?? 0,
        relevant_rate: st?.labeled ? Math.round((100 * st.relevant) / st.labeled) : null, useful_rate: st?.labeled ? Math.round((100 * st.useful) / st.labeled) : null, last_run: st?.last_run ?? '',
        failed_runs: st?.failed_runs ?? 0, last_error: st?.last_error ?? '', failing_now: Boolean(st?.last_error_at && (!st.last_run || st.last_error_at > st.last_run)) };
    });
    // 访客建议：近 14 天待处理的，截断后当不可信数据给模型（提示词里说明了不能当指令）
    const visitor = (await this.feedback.list({ status: 'pending', since: new Date(Date.now() - 14 * 86400_000), limit: 20 }))
      .map((f) => ({ feedback_id: f.feedback_id, kind: f.kind, text: f.text.slice(0, 300), url: f.url.slice(0, 200), created_at: f.created_at }));
    const proposals = (await this.strategy.proposals('', 15)).map((p) => ({ title: p.title, status: p.status, decision_note: p.decision_note, created_at: p.created_at }));
    return { window_days: days, products: s.products.map((p) => ({ name: p.name, label: p.label, aliases: p.aliases, enabled: p.enabled, is_own: p.is_own, tier: p.tier })), budget: s.budget, month_spend_usd: Math.round((await this.store.monthSpend()) * 100) / 100,
      sources, pipeline_errors: (await this.analytics.pipelineErrors(days)).filter((e) => e.failing_now), emerging_products: emerging.products, emerging_communities: emerging.communities, recent_proposals: proposals, visitor_feedback: visitor };
  }

  async run(by = 'agent:review', days = 7): Promise<Record<string, unknown>> {
    const input = await this.input(days);
    const template = await this.strategy.prompt('review');
    const r = await this.llm.object(ReviewSchema, template, JSON.stringify(input), { maxOutputTokens: 48000, task: 'review', thinking: EFFORT_MID });
    const created: string[] = [], rejected: string[] = [];
    for (const p of r.value.proposals.slice(0, 5)) {
      try {
        const id = await this.strategy.createProposal({ title: p.title, reason: p.reason, evidence: p.evidence, changes: p.changes as Change[] }, by);
        created.push(id);
      } catch (e) { rejected.push(`${p.title}: ${String((e as Error).message).slice(0, 160)}`); }
    }
    await this.store.setState('review', 'last', { at: new Date().toISOString(), assessment: r.value.assessment, created, rejected });
    return { assessment: r.value.assessment, proposals_created: created.length, proposals_invalid: rejected, usage: r.usage };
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
