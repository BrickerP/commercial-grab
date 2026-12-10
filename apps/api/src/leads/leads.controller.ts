// /api/leads、/api/annotations、/api/evidence：线索与建联页、共享证据库、人工标注。都要成员登录，写操作按 PERMISSIONS 校验角色。
import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { AnnotationBody, EvidenceAddBody, LeadListQuery, LeadMergeBody, LeadStatusBody, LeadSuppressBody } from '@medo-radar/shared';
import type { z } from 'zod';
import { CurrentMember, MemberGuard, RequirePermission, type MemberCtx } from '../http/roles';
import { ZodPipe } from '../http/zod.pipe';
import { LeadsService } from './leads.service';

@Controller('api')
@UseGuards(MemberGuard)
export class LeadsController {
  constructor(private readonly leads: LeadsService) {}

  @Get('leads')
  list(@Query(new ZodPipe(LeadListQuery)) q: z.infer<typeof LeadListQuery>) { return this.leads.list(q); }

  @Get('leads/:id')
  detail(@Param('id') id: string) { return this.leads.detail(id); }

  @Post('leads/merge') @HttpCode(200) @RequirePermission('lead_write')
  async merge(@Body(new ZodPipe(LeadMergeBody)) b: z.infer<typeof LeadMergeBody>, @CurrentMember() m: MemberCtx) {
    return { ok: true, lead: await this.leads.merge(b.keep, b.merge, m) };
  }

  @Post('leads/:id/claim') @HttpCode(200) @RequirePermission('lead_write')
  async claim(@Param('id') id: string, @CurrentMember() m: MemberCtx) { return { ok: true, lead: await this.leads.claim(id, m) }; }

  @Post('leads/:id/status') @HttpCode(200) @RequirePermission('lead_write')
  async status(@Param('id') id: string, @Body(new ZodPipe(LeadStatusBody)) b: z.infer<typeof LeadStatusBody>, @CurrentMember() m: MemberCtx) {
    return { ok: true, lead: await this.leads.setStatus(id, b, m) };
  }

  @Post('leads/:id/suppress') @HttpCode(200) @RequirePermission('admin')
  async suppress(@Param('id') id: string, @Body(new ZodPipe(LeadSuppressBody)) b: z.infer<typeof LeadSuppressBody>, @CurrentMember() m: MemberCtx) {
    await this.leads.suppress(id, b.suppressed, b.note, m);
    return { ok: true };
  }

  /** 权限按标注对象分（见 LeadsService.annotationPermission），这里只要求登录 */
  @Post('annotations') @HttpCode(200)
  async annotate(@Body(new ZodPipe(AnnotationBody)) b: z.infer<typeof AnnotationBody>, @CurrentMember() m: MemberCtx) {
    return { ok: true, annotation: await this.leads.annotate(b, m) };
  }

  @Get('annotations')
  async annotations(@Query('target_type') type = '', @Query('target_id') id = '') {
    return { items: type ? await this.leads.annotations(type, id) : [] };
  }

  @Get('evidence')
  async evidence(@Query() q: Record<string, string>) { return { items: await this.leads.evidenceList(q) }; }

  @Post('evidence') @HttpCode(200) @RequirePermission('evidence_add')
  async addEvidence(@Body(new ZodPipe(EvidenceAddBody)) b: z.infer<typeof EvidenceAddBody>, @CurrentMember() m: MemberCtx) {
    return { ok: true, ...(await this.leads.addEvidence(b, m)) };
  }
}
