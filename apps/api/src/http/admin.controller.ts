// /api/admin/* 写操作，先 POST /api/admin/login 拿会话 cookie。
import { BadRequestException, Body, Controller, ConflictException, Get, HttpCode, Post, Put, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { LoginSchema, OverrideSchema, ProposalDecisionSchema, RunTaskSchema, SourceTestSchema, StrategyPutSchema, StrategyRollbackSchema, TopicUpdateSchema, type Change, type Source, type StrategyKey } from '@medo-radar/shared';
import type { Request, Response } from 'express';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { StrategyService } from '../strategy/strategy.service';
import { PipelineService } from '../tasks/pipeline.service';
import { TaskBusyError } from '../tasks/tasks.service';
import { TopicsService } from '../topics/topics.service';
import { AdminSessionGuard, AdminUser } from './guards';
import { SessionService } from './session.service';
import { ZodPipe } from './zod.pipe';

@Controller('api/admin')
export class AdminController {
  constructor(private readonly session: SessionService, private readonly db: ClickHouseService, private readonly strategy: StrategyService, private readonly topics: TopicsService, private readonly pipeline: PipelineService) {}

  @Post('login') @HttpCode(200)
  login(@Body(new ZodPipe(LoginSchema)) body: { user: string; password: string }, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    if (!this.session.checkPassword(body.password)) throw new UnauthorizedException('bad password');
    const https = req.protocol === 'https' || req.header('x-forwarded-proto') === 'https';
    res.cookie('radar_session', this.session.issue(body.user), { httpOnly: true, sameSite: 'lax', secure: https, maxAge: 7 * 86400_000, path: '/' });
    return { ok: true, user: body.user };
  }
  @Post('logout') @HttpCode(200)
  logout(@Res({ passthrough: true }) res: Response) { res.clearCookie('radar_session', { path: '/' }); return { ok: true }; }

  @Get('me') @UseGuards(AdminSessionGuard)
  me(@AdminUser() user: string) { return { user }; }

  // ---------- 策略 ----------
  @Put('strategy') @UseGuards(AdminSessionGuard)
  async putStrategy(@Body(new ZodPipe(StrategyPutSchema)) body: { key: StrategyKey; value: unknown; reason: string }, @AdminUser() user: string) {
    try { return { ok: true, version: await this.strategy.set(body.key, body.value, user, body.reason) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }
  @Post('strategy/rollback') @HttpCode(200) @UseGuards(AdminSessionGuard)
  async rollback(@Body(new ZodPipe(StrategyRollbackSchema)) body: { version: number; reason: string }, @AdminUser() user: string) {
    try { return { ok: true, version: await this.strategy.rollback(body.version, user, body.reason) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }
  @Post('strategy/preview') @HttpCode(200) @UseGuards(AdminSessionGuard)
  async preview(@Body() body: { changes: Change[] }) {
    try { return await this.strategy.preview(Array.isArray(body?.changes) ? body.changes : []); } catch (e) { throw new BadRequestException((e as Error).message); }
  }
  @Post('source-test') @HttpCode(200) @UseGuards(AdminSessionGuard)
  async sourceTest(@Body(new ZodPipe(SourceTestSchema)) body: { source: { type: Source['type']; params: Record<string, string>; cap: number } }) {
    const s: Source = { id: 'test', name: 'test', enabled: true, product: '', schedule: 'daily', note: '', added_by: '', added_at: '', ...body.source };
    try {
      const items = await this.pipeline.sampleSource(s, body.source.cap);
      await this.pipeline.recordSampleCost(s, items.length);
      return { items: items.map((m) => ({ platform: m.platform, external_id: m.external_id, title: m.title, text: m.text.slice(0, 400), url: m.url, author: m.author, community: m.community, published_at: m.published_at, metrics: m.metrics })) };
    } catch (e) { throw new BadRequestException((e as Error).message); }
  }

  // ---------- 提案 ----------
  @Post('proposals') @HttpCode(200) @UseGuards(AdminSessionGuard)
  async createProposal(@Body() body: { title: string; reason?: string; evidence?: string; changes: Change[] }, @AdminUser() user: string) {
    if (!body?.title || !Array.isArray(body.changes)) throw new BadRequestException('title 与 changes 必填');
    try { return { ok: true, proposal_id: await this.strategy.createProposal({ title: body.title, reason: body.reason ?? '', evidence: body.evidence ?? '', changes: body.changes }, user) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }
  @Post('proposals/decide') @HttpCode(200) @UseGuards(AdminSessionGuard)
  async decide(@Body(new ZodPipe(ProposalDecisionSchema)) body: { proposal_id: string; decision: 'approve' | 'reject'; note: string }, @AdminUser() user: string) {
    try { return { ok: true, ...(await this.strategy.decide(body.proposal_id, body.decision, user, body.note)) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }

  // ---------- 标签与话题 ----------
  @Post('overrides') @HttpCode(200) @UseGuards(AdminSessionGuard)
  async override(@Body(new ZodPipe(OverrideSchema)) body: { platform: string; external_id: string; field: string; value: string }, @AdminUser() user: string) {
    await this.db.insert('label_overrides', [{ ...body, updated_by: user, updated_at: new Date() }]);
    return { ok: true };
  }
  @Post('topics') @HttpCode(200) @UseGuards(AdminSessionGuard)
  async updateTopic(@Body(new ZodPipe(TopicUpdateSchema)) body: { topic_id: string; title?: string; status?: string; status_reason?: string; description?: string; merge_into?: string }, @AdminUser() user: string) {
    try { return { ok: true, topic: await this.topics.update(body.topic_id, body, user) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }

  // ---------- 任务 ----------
  @Post('tasks/run') @HttpCode(200) @UseGuards(AdminSessionGuard)
  async runTask(@Body(new ZodPipe(RunTaskSchema)) body: { kind: string; params: Record<string, unknown> }, @AdminUser() user: string) {
    // 后台跑，立即返回 run_id；页面按任务列表轮询看结果（同步等会被 Ingress 超时切断）
    try { return await this.pipeline.runOne(body.kind, user, body.params, { detached: true }); } catch (e) {
      if (e instanceof TaskBusyError) throw new ConflictException(e.message);
      throw new BadRequestException((e as Error).message);
    }
  }
}
