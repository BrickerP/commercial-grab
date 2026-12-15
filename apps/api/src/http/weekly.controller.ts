// 周报正文和下载共用同一份可见性判断。重新生成复用 weekly_report 任务，只追加新版本。
import { BadRequestException, Controller, ForbiddenException, Get, NotFoundException, Param, Query, Res, UseGuards } from '@nestjs/common';
import { weeklyDocument, type WeeklyDoc } from '@medo-radar/shared';
import type { Response } from 'express';
import { WeeklyService } from '../weekly/weekly.service';
import { CurrentMember, MemberGuard, RequirePermission, type MemberCtx } from './roles';

function docId(id: string) {
  if (!/^[sw]-\d{4}-\d{2}-\d{2}$/.test(id)) throw new BadRequestException('周报编号格式不正确');
  return id;
}

@Controller('api/weekly')
@UseGuards(MemberGuard)
export class WeeklyController {
  constructor(private readonly weekly: WeeklyService) {}

  @Get()
  async list() { return { items: await this.weekly.list() }; }

  private async read(id: string, member: MemberCtx, version?: string): Promise<WeeklyDoc> {
    if (version !== undefined) {
      if (member.role !== 'admin') throw new ForbiddenException('仅管理员可以查看历史版本');
      if (typeof version !== 'string' || !/^[1-9]\d{0,9}$/.test(version) || Number(version) > 0xffffffff) {
        throw new BadRequestException('请输入有效的周报版本');
      }
    }
    const doc = await this.weekly.get(docId(id), version === undefined ? undefined : Number(version));
    if (!doc) throw new NotFoundException('没有这份周报或所选版本');
    const { data: _data, markdown: _markdown, ...rest } = doc;
    return rest;
  }

  @Get(':id')
  one(@Param('id') id: string, @CurrentMember() member: MemberCtx, @Query('version') version?: string) {
    return this.read(id, member, version);
  }

  @Get(':id/download')
  async download(@Param('id') id: string, @CurrentMember() member: MemberCtx, @Res() res: Response,
    @Query('version') version?: string) {
    const doc = await this.read(id, member, version);
    const name = `Wizstar雷达${doc.kind === 'summary' ? '汇总' : '周报'}-${doc.period_start}_${doc.period_end}-v${doc.version}.html`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="weekly-${doc.period_start}-v${doc.version}.html"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.send(weeklyDocument(doc));
  }
}

@Controller('api/admin/weekly')
@UseGuards(MemberGuard) @RequirePermission('admin')
export class WeeklyAdminController {
  constructor(private readonly weekly: WeeklyService) {}

  @Get(':id/versions')
  async versions(@Param('id') id: string) { return { items: await this.weekly.versions(docId(id)) }; }
}
