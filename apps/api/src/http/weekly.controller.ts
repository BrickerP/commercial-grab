// 周报接口：列表与正文成员可读；改稿与历史版本只给管理员。生成走 /api/admin/tasks/run { kind: 'weekly_report' }。
import { BadRequestException, Body, Controller, Get, NotFoundException, Param, Put, Query, Res, UseGuards } from '@nestjs/common';
import { WeeklySaveSchema, weeklyDocument, type WeeklyDoc } from '@medo-radar/shared';
import type { Response } from 'express';
import { WeeklyService } from '../weekly/weekly.service';
import { CurrentMember, MemberGuard, RequirePermission, type MemberCtx } from './roles';
import { ZodPipe } from './zod.pipe';

const ID = /^[sw]-\d{4}-\d{2}-\d{2}$/;
const docId = (id: string) => { if (!ID.test(id)) throw new BadRequestException('doc_id 格式不对'); return id; };

@Controller('api/weekly')
@UseGuards(MemberGuard)
export class WeeklyController {
  constructor(private readonly weekly: WeeklyService) {}

  @Get()
  async list() { return { items: await this.weekly.list(100) }; }

  @Get(':id')
  async one(@Param('id') id: string, @Query('version') version?: string): Promise<WeeklyDoc> {
    const doc = await this.weekly.get(docId(id), version ? Number(version) : undefined);
    if (!doc) throw new NotFoundException('没有这份周报');
    const { data: _data, ...rest } = doc;
    return rest;
  }

  /** 单个自包含的 HTML 文件，样式内联、没有外链。 */
  @Get(':id/download')
  async download(@Param('id') id: string, @Res() res: Response) {
    const doc = await this.weekly.get(docId(id));
    if (!doc) throw new NotFoundException('没有这份周报');
    const name = `MeDo雷达${doc.kind === 'summary' ? '汇总' : '周报'}-${doc.period_start}_${doc.period_end}.html`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="weekly-${doc.period_start}.html"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.send(weeklyDocument(doc));
  }
}

@Controller('api/admin/weekly')
@UseGuards(MemberGuard) @RequirePermission('admin')
export class WeeklyAdminController {
  constructor(private readonly weekly: WeeklyService) {}

  @Get(':id/versions')
  async versions(@Param('id') id: string) { return { items: await this.weekly.versions(docId(id)) }; }

  /** 生成时喂给模型的结构化数据：改稿时核对事实用。 */
  @Get(':id/data')
  async data(@Param('id') id: string) {
    const doc = await this.weekly.get(docId(id));
    if (!doc) throw new NotFoundException('没有这份周报');
    return { doc_id: doc.doc_id, version: doc.version, data: JSON.parse(doc.data || '{}') };
  }

  /** 改稿：存成新版本，不覆盖旧版本。 */
  @Put(':id')
  async save(@Param('id') id: string, @Body(new ZodPipe(WeeklySaveSchema)) body: { body_html: string; title?: string; headline?: string; note: string }, @CurrentMember() m: MemberCtx) {
    try { return { ok: true, item: await this.weekly.saveEdit(docId(id), body, m.email) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }
}
