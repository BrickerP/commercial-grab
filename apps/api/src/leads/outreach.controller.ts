import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { OutreachUpdate } from '@medo-radar/shared';
import type { z } from 'zod';
import { CurrentMember, MemberGuard, RequirePermission, type MemberCtx } from '../http/roles';
import { ZodPipe } from '../http/zod.pipe';
import { OutreachStore } from './outreach.store';

@Controller('api/outreach')
@UseGuards(MemberGuard)
export class OutreachController {
  constructor(private readonly store: OutreachStore) {}

  @Get()
  inbox(@CurrentMember() member: MemberCtx) { return this.store.inbox(member); }

  @Get(':id/proof')
  proof(@Param('id') id: string) { return this.store.proof(id); }

  @Post(':id/stage') @HttpCode(200) @RequirePermission('lead_write')
  change(@Param('id') id: string, @Body(new ZodPipe(OutreachUpdate)) body: z.infer<typeof OutreachUpdate>, @CurrentMember() member: MemberCtx) {
    return this.store.change(id, body.stage, body.revision, member);
  }

  @Get(':id/trace') @RequirePermission('admin')
  trace(@Param('id') id: string) { return this.store.trace(id); }
}
