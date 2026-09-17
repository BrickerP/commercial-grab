// /api/admin/* 写操作，先 POST /api/admin/login 拿会话 cookie。
import { Body, Controller, Get, HttpCode, NotFoundException, Post, Put, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ConfigPutSchema, DemandUpdateSchema, LoginSchema, OverrideSchema } from '@medo-radar/shared';
import type { Request, Response } from 'express';
import { AnalyticsService, toDate } from '../analytics/analytics.service';
import { BrandsService } from '../brands/brands.service';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { AdminSessionGuard, AdminUser } from './guards';
import { SessionService } from './session.service';
import { ZodPipe } from './zod.pipe';

@Controller('api/admin')
export class AdminController {
  constructor(private readonly session: SessionService, private readonly db: ClickHouseService, private readonly brands: BrandsService, private readonly analytics: AnalyticsService) {}

  @Post('login') @HttpCode(200)
  login(@Body(new ZodPipe(LoginSchema)) body: { user: string; password: string }, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    if (!this.session.checkPassword(body.password)) throw new UnauthorizedException('bad password');
    const https = req.protocol === 'https' || req.header('x-forwarded-proto') === 'https';
    res.cookie('radar_session', this.session.issue(body.user), { httpOnly: true, sameSite: 'lax', secure: https, maxAge: 7 * 86400_000, path: '/' });
    return { ok: true, user: body.user };
  }

  @Get('me') @UseGuards(AdminSessionGuard)
  me(@AdminUser() user: string) { return { user }; }

  @Put('config') @UseGuards(AdminSessionGuard)
  async putConfig(@Body(new ZodPipe(ConfigPutSchema)) body: { key: string; value: unknown }, @AdminUser() user: string) {
    await this.brands.setConfig(body.key, body.value, user);
    return { ok: true };
  }

  @Post('overrides') @HttpCode(200) @UseGuards(AdminSessionGuard)
  async override(@Body(new ZodPipe(OverrideSchema)) body: { platform: string; external_id: string; field: string; value: string }, @AdminUser() user: string) {
    await this.db.insert('label_overrides', [{ ...body, updated_by: user, updated_at: new Date() }]);
    return { ok: true };
  }

  @Post('demands') @HttpCode(200) @UseGuards(AdminSessionGuard)
  async updateDemand(@Body(new ZodPipe(DemandUpdateSchema)) body: { demand_id: string; status?: string; status_reason?: string; icafe_card?: string; title?: string }, @AdminUser() user: string) {
    const cur: any = (await this.analytics.demandsList('', '', 1000)).find((d) => d.demand_id === body.demand_id);
    if (!cur) throw new NotFoundException('demand not found');
    for (const k of ['status', 'status_reason', 'icafe_card', 'title'] as const) if (body[k] !== undefined) cur[k] = body[k];
    cur.updated_by = user; cur.updated_at = new Date();
    cur.first_seen = toDate(cur.first_seen); cur.last_seen = toDate(cur.last_seen);
    await this.db.insert('demands', [cur]);
    return { ok: true };
  }

  @Post('demands/rebuild') @HttpCode(200) @UseGuards(AdminSessionGuard)
  rebuild(@AdminUser() user: string) { return this.analytics.rebuildDemands(90, user); }
}
