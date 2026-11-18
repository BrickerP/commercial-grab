// 周报接口：列表与正文公开可读；改稿与历史版本只给管理员。生成走 /api/admin/tasks/run { kind: 'weekly_report' }。
import { BadRequestException, Body, Controller, Get, NotFoundException, Param, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { WeeklySaveSchema, weeklyDocument, type WeeklyDoc, type WeeklyMeta } from '@medo-radar/shared';
import type { Request, Response } from 'express';
import { WeeklyService } from '../weekly/weekly.service';
import { AdminSessionGuard, AdminUser } from './guards';
import { SessionService } from './session.service';
import { ZodPipe } from './zod.pipe';

const ID = /^[sw]-\d{4}-\d{2}-\d{2}$/;
const docId = (id: string) => { if (!ID.test(id)) throw new BadRequestException('doc_id 格式不对'); return id; };
/** 访客看不到改稿人的账号名。 */
const publicMeta = <T extends WeeklyMeta>(m: T): T => ({ ...m, built_by: m.built_by === 'system' ? 'system' : 'editor' });

@Controller('api/weekly')
export class WeeklyController {
  constructor(private readonly weekly: WeeklyService, private readonly session: SessionService) {}
  private isAdmin(req: Request): boolean { return Boolean(this.session.verify((req as Request & { cookies?: Record<string, string> }).cookies?.radar_session)); }

  @Get()
  async list(@Req() req: Request) {
    const items = await this.weekly.list(100);
    return { items: this.isAdmin(req) ? items : items.map(publicMeta) };
  }

  @Get(':id')
  async one(@Req() req: Request, @Param('id') id: string, @Query('version') version?: string): Promise<WeeklyDoc> {
    const doc = await this.weekly.get(docId(id), version ? Number(version) : undefined);
    if (!doc) throw new NotFoundException('没有这份周报');
    const { data: _data, ...rest } = doc;
    return this.isAdmin(req) ? rest : publicMeta(rest);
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
@UseGuards(AdminSessionGuard)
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
  async save(@Param('id') id: string, @Body(new ZodPipe(WeeklySaveSchema)) body: { body_html: string; title?: string; headline?: string; note: string }, @AdminUser() user: string) {
    try { return { ok: true, item: await this.weekly.saveEdit(docId(id), body, user) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }
}
