// 产品情报的人工操作：卡片流转、建议评审、维护能力基线与平台政策、审批变更建议，以及竞品档案的汇总。
// 忽略卡片、停止关注、不采纳建议、审批变更建议时同时留一条人工标注，仅用于反馈统计，不自动改写判断。
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  PROMPT_FILES, can,
  type Capability, type CapabilityUpsertBody, type ChangeProposal, type IntelCard, type PlatformPolicy, type PolicyUpsertBody, type ProposalDecideBody, type Suggestion, type SuggestionReviewBody,
} from '@medo-radar/shared';
import type { z } from 'zod';
import { AnalyticsService } from '../analytics/analytics.service';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import type { MemberCtx } from '../http/roles';
import { StrategyService } from '../strategy/strategy.service';
import { IntelStore } from './intel.store';
import { bjDate, cardDecisionAnnotated, cardStatusError, feedbackAccountStats, policyKey } from './rules';

export type CompetitorView = { name: string; label: string; tier: 'fixed' | 'extended' | 'newcomer'; track: string; tracks: string[]; website: string; note: string; mentions_7d: number; cards: number };

@Injectable()
export class IntelService {
  constructor(private readonly store: IntelStore, private readonly strategy: StrategyService, private readonly analytics: AnalyticsService, private readonly db: ClickHouseService) {}

  async cardDetail(id: string) {
    const card = await this.store.card(id);
    if (!card) throw new NotFoundException('找不到这条产品信号');
    return { card, ...await this.store.citations(card.evidence_ids, this.analytics.labeledViewSql()) };
  }

  async suggestionDetail(id: string) {
    const raw = await this.store.suggestion(id);
    if (!raw) throw new NotFoundException('找不到这项产品建议');
    const suggestion = (await this.withFeedbackAccounts([raw]))[0];
    const card = suggestion.card_id ? await this.store.card(suggestion.card_id) : null;
    return { suggestion, card:card ?? null, ...await this.store.citations(suggestion.evidence_ids, this.analytics.labeledViewSql()) };
  }

  /** 列表和详情统一在这里重算：数字只来自原始 mentions 的稳定账号与标签出处，不读库里的旧快照。 */
  private async withFeedbackAccounts(items: Suggestion[]): Promise<Suggestion[]> {
    if (!items.length) return [];
    const refs = await this.store.evidenceRefs(items.flatMap((s) => s.evidence_ids ?? []), this.analytics.labeledViewSql());
    return items.map((s) => ({ ...s, ...feedbackAccountStats(s.evidence_ids ?? [], refs) }));
  }

  async suggestions(q: { offset?: number; track?: string; status?: string; cardIds?: string[]; limit?: number } = {}): Promise<Suggestion[]> {
    return this.withFeedbackAccounts(await this.store.suggestions(q));
  }

  async setCardStatus(id: string, body: { status: string; reason: string }, m: MemberCtx): Promise<IntelCard> {
    const card = await this.store.card(id);
    if (!card) throw new NotFoundException('卡片不存在');
    if (!can(m.role, card.kind === 'narrative' ? 'narrative_card' : 'product_review')) throw new ForbiddenException('没有权限');
    const err = cardStatusError(card.kind, body.status, body.reason);
    if (err) throw new BadRequestException(err);
    const now = new Date();
    const next: IntelCard = { ...card, status: body.status, status_reason: body.reason.trim(), decided_by: m.email, decided_at: now.toISOString(), updated_at: now.toISOString() };
    await this.store.writeCards([{ ...next, decided_at: now, updated_at: now } as unknown as IntelCard]);
    if (cardDecisionAnnotated(body.status)) {
      await this.store.annotate([{ target_type: 'card', target_id: id, field: 'suggestion_quality', model_value: card.status, human_value: body.status, note: body.reason.trim(),
        prompt_version: card.prompt_version, model_tier: 'heavy', track: card.track, annotator_email: m.email }]);
    }
    return next;
  }

  async reviewSuggestion(id: string, body: z.infer<typeof SuggestionReviewBody>, m: MemberCtx): Promise<Suggestion> {
    const raw = await this.store.suggestion(id);
    if (!raw) throw new NotFoundException('建议不存在');
    const s = (await this.withFeedbackAccounts([raw]))[0];
    const now = new Date();
    const next: Suggestion = { ...s, status: body.status, status_reason: body.reason.trim(), reviewed_by: m.email, reviewed_at: now.toISOString(), updated_at: now.toISOString() };
    await this.store.writeSuggestions([{ ...next, reviewed_at: now, updated_at: now } as unknown as Suggestion]);
    if (body.status === '不采纳') {
      await this.store.annotate([{ target_type: 'suggestion', target_id: id, field: 'suggestion_quality', model_value: s.status, human_value: body.status, note: body.reason.trim(),
        prompt_version: s.prompt_version, model_tier: 'heavy', track: s.track, annotator_email: m.email }]);
    }
    return next;
  }

  /** 人工维护能力基线：「内部确认」单独一条（依据也是内部确认），记确认人；核验日期不填就记今天 */
  async upsertCapability(body: z.infer<typeof CapabilityUpsertBody>, m: MemberCtx): Promise<Capability> {
    if ((body.basis === '内部确认') !== (body.status === '内部确认')) throw new BadRequestException('内部确认的条目依据和状态都要是「内部确认」，公开资料的条目不能标内部确认');
    const now = new Date();
    const item: Capability = { ...body, verified_at: body.verified_at || bjDate(now), confirmed_by: body.basis === '内部确认' ? m.email : '', updated_by: m.email, updated_at: now.toISOString() };
    await this.store.writeCapabilities([{ ...item, updated_at: now } as unknown as Capability]);
    return item;
  }
  async upsertPolicy(body: z.infer<typeof PolicyUpsertBody>, m: MemberCtx): Promise<PlatformPolicy> {
    const now = new Date();
    const item: PlatformPolicy = { ...body, verified_at: body.verified_at || bjDate(now), confirmed_by: m.email, updated_by: m.email, updated_at: now.toISOString() };
    await this.store.writePolicies([{ ...item, updated_at: now } as unknown as PlatformPolicy]);
    return item;
  }

  /** 审批变更建议：批准时把新值写成能力基线 / 平台政策的新行（批准前基线不变） */
  async decideProposal(id: string, body: z.infer<typeof ProposalDecideBody>, m: MemberCtx): Promise<ChangeProposal> {
    const p = await this.store.proposal(id);
    if (!p) throw new NotFoundException('变更建议不存在');
    if (p.status !== 'pending') throw new ConflictException('这条变更建议已经处理过');
    const now = new Date();
    if (body.decision === 'accepted') {
      const today = bjDate(now);
      if (p.target === 'capability') {
        const a = p.after as unknown as Capability;
        await this.store.writeCapabilities([{ ...a, basis: '公开资料', verified_at: a.verified_at || today, confirmed_by: '', updated_by: m.email, updated_at: now } as unknown as Capability]);
      } else {
        const a = p.after as unknown as PlatformPolicy;
        await this.store.writePolicies([{ ...a, verified_at: a.verified_at || today, confirmed_by: '', updated_by: m.email, updated_at: now } as unknown as PlatformPolicy]);
      }
    }
    const next: ChangeProposal = { ...p, status: body.decision, decided_by: m.email, decided_at: now.toISOString() };
    await this.store.writeProposals([{ ...next, decided_at: now as unknown as string, updated_at: now }]);
    const key = p.target_key || (p.target === 'capability' ? String(p.after.capability_id ?? '') : policyKey(p.after as unknown as PlatformPolicy));
    await this.store.annotate([{ target_type: 'capability_diff', target_id: id, field: 'capability_match', model_value: p.status, human_value: body.decision,
      note: [`${p.target}:${key}`, body.note.trim()].filter(Boolean).join(' '), prompt_version: PROMPT_FILES.capability_diff, model_tier: 'heavy', annotator_email: m.email }]);
    return next;
  }

  /** 竞品档案：策略里的产品名单（不含自家）加观察中的新兴竞品，各带近 7 天提及数和卡片数 */
  async competitors(): Promise<CompetitorView[]> {
    const d = this.db.database;
    const [products, mentionRows, cardRows, newcomers] = await Promise.all([
      this.strategy.products(true),
      this.db.query<{ p: string; c: number }>(`
        SELECT p, count() AS c FROM (
          SELECT arrayDistinct(arrayFilter(x -> x != '', arrayConcat([lower(v.brand)], arrayMap(x -> lower(x), v.products)))) AS ps
          FROM ${d}.mentions AS m INNER JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
          WHERE v.relevant = 1 AND m.published_at >= now() - INTERVAL 7 DAY) ARRAY JOIN ps AS p GROUP BY p`),
      this.db.query<{ p: string; c: number }>(`SELECT lower(product) AS p, count() AS c FROM ${d}.intel_cards FINAL WHERE product != '' GROUP BY p`),
      this.store.cards({ kind: 'newcomer', statuses: ['观察中', '继续观察'] }),
    ]);
    const mentions = new Map(mentionRows.map((r) => [r.p, Number(r.c)]));
    const cards = new Map(cardRows.map((r) => [r.p, Number(r.c)]));
    const out: CompetitorView[] = products.filter((p) => !p.is_own).map((p) => {
      const x = p as typeof p & { tier?: string; tracks?: string[] };
      const keys = [p.name, p.label, ...p.aliases].map((k) => k.toLowerCase());
      return {
        name: p.name, label: p.label, tier: (x.tier === 'extended' ? 'extended' : 'fixed'), track: p.track, tracks: x.tracks?.length ? x.tracks : [p.track], website: p.website, note: p.note,
        mentions_7d: mentions.get(p.name.toLowerCase()) ?? 0, cards: Math.max(...keys.map((k) => cards.get(k) ?? 0)),
      };
    });
    for (const c of newcomers) {
      out.push({ name: c.product, label: c.product, tier: 'newcomer', track: c.track, tracks: [c.track], website: String(c.fields['官方来源'] ?? ''), note: c.title,
        mentions_7d: mentions.get(c.product.toLowerCase()) ?? 0, cards: cards.get(c.product.toLowerCase()) ?? 0 });
    }
    return out;
  }
}
