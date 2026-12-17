// 产品情报接口：卡片、产品建议、能力基线、平台政策、变更建议、竞品档案。全部要成员登录，写操作按角色校验。
import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CapabilityUpsertBody, CardStatusBody, PolicyUpsertBody, ProposalDecideBody, SuggestionReviewBody } from '@medo-radar/shared';
import type { z } from 'zod';
import { CurrentMember, MemberGuard, RequirePermission, type MemberCtx } from '../http/roles';
import { ZodPipe } from '../http/zod.pipe';
import { IntelService } from './intel.service';
import { IntelStore } from './intel.store';

const offsetOf = (v: string) => /^\d{1,7}$/.test(v) ? Number(v) : 0;
const limitOf = (v: unknown, d = 100) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n > 0 ? Math.min(500, n) : d; };

@Controller('api')
@UseGuards(MemberGuard)
export class IntelController {
  constructor(private readonly store: IntelStore, private readonly intel: IntelService) {}

  @Get('cards')
  async cards(@Query() q: Record<string, string>) {
    return { items: await this.store.cards({ kind: q.kind || undefined, track: q.track || undefined, status: q.status || undefined, product: q.product || undefined, limit: limitOf(q.limit), offset: offsetOf(q.offset) }) };
  }
  @Get('cards/:id')
  card(@Param('id') id: string) { return this.intel.cardDetail(id); }

  /** 竞品叙事要 narrative_card，其余卡片要 product_review：按卡片类型在服务里校验 */
  @Post('cards/:id/status') @HttpCode(200)
  async cardStatus(@Param('id') id: string, @Body(new ZodPipe(CardStatusBody)) body: z.infer<typeof CardStatusBody>, @CurrentMember() m: MemberCtx) {
    return { ok: true, card: await this.intel.setCardStatus(id, body, m) };
  }

  @Get('suggestions')
  async suggestions(@Query() q: Record<string, string>) {
    return { items: await this.intel.suggestions({ track: q.track || undefined, status: q.status || undefined, limit: limitOf(q.limit), offset: offsetOf(q.offset) }) };
  }
  @Get('suggestions/:id')
  suggestion(@Param('id') id: string) { return this.intel.suggestionDetail(id); }

  @Post('suggestions/:id/review') @HttpCode(200) @RequirePermission('product_review')
  async review(@Param('id') id: string, @Body(new ZodPipe(SuggestionReviewBody)) body: z.infer<typeof SuggestionReviewBody>, @CurrentMember() m: MemberCtx) {
    return { ok: true, item: await this.intel.reviewSuggestion(id, body, m) };
  }

  @Get('capabilities')
  async capabilities() { return { items: await this.store.capabilities() }; }
  @Post('capabilities') @HttpCode(200) @RequirePermission('baseline_write')
  async upsertCapability(@Body(new ZodPipe(CapabilityUpsertBody)) body: z.infer<typeof CapabilityUpsertBody>, @CurrentMember() m: MemberCtx) {
    return { ok: true, item: await this.intel.upsertCapability(body, m) };
  }

  @Get('policies')
  async policies() { return { items: await this.store.policies() }; }
  @Post('policies') @HttpCode(200) @RequirePermission('baseline_write')
  async upsertPolicy(@Body(new ZodPipe(PolicyUpsertBody)) body: z.infer<typeof PolicyUpsertBody>, @CurrentMember() m: MemberCtx) {
    return { ok: true, item: await this.intel.upsertPolicy(body, m) };
  }

  @Get('change-proposals')
  async proposals(@Query('status') status?: string) { return { items: await this.store.proposals(status || undefined) }; }
  @Post('change-proposals/:id/decide') @HttpCode(200) @RequirePermission('baseline_write')
  async decide(@Param('id') id: string, @Body(new ZodPipe(ProposalDecideBody)) body: z.infer<typeof ProposalDecideBody>, @CurrentMember() m: MemberCtx) {
    await this.intel.decideProposal(id, body, m);
    return { ok: true };
  }

  @Get('competitors')
  async competitors() { return { items: await this.intel.competitors() }; }
}
