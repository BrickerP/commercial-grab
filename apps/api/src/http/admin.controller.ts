// /api/admin/* 写操作，先 POST /api/admin/login 拿会话 cookie。
import { BadRequestException, Body, Controller, ConflictException, Get, HttpCode, HttpException, HttpStatus, NotFoundException, Param, Post, Put, Query, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { FeedbackDecisionSchema, LoginSchema, OverrideSchema, ProposalDecisionSchema, RunTaskSchema, SourceTestSchema, StrategyPutSchema, StrategyRollbackSchema, TopicUpdateSchema, type Change, type Source, type StrategyKey } from '@medo-radar/shared';
import type { Request, Response } from 'express';
import { AnalyticsService } from '../analytics/analytics.service';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { RateLimiter } from '../common/rate-limit';
import { FeedbackService } from '../feedback/feedback.service';
import { ReviewService } from '../review/review.service';
import { StrategyService } from '../strategy/strategy.service';
import { PipelineService } from '../tasks/pipeline.service';
import { TaskBusyError, TasksService } from '../tasks/tasks.service';
import { TopicsService } from '../topics/topics.service';
import { AdminSessionGuard, AdminUser } from './guards';
import { SessionService } from './session.service';
import { ZodPipe } from './zod.pipe';
import { PurseService } from '../sources/purse.service';

@Controller('api/admin')
export class AdminController {
  // 登录失败：同一 IP 15 分钟内最多 5 次，之后锁到窗口过去；成功即清零
  private readonly loginFails = new RateLimiter(5, 15 * 60_000);
  // 换 IP 也挡住：全站每小时最多 50 次失败，超过后所有登录暂停到窗口过去
  private readonly globalFails = new RateLimiter(50, 3600_000);
  constructor(private readonly session: SessionService, private readonly db: ClickHouseService, private readonly strategy: StrategyService, private readonly topics: TopicsService, private readonly pipeline: PipelineService,
    private readonly analytics: AnalyticsService, private readonly tasks: TasksService, private readonly review: ReviewService, private readonly feedback: FeedbackService,
    private readonly purse: PurseService) {}

  @Post('login') @HttpCode(200)
  login(@Body(new ZodPipe(LoginSchema)) body: { user: string; password: string }, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const key = this.session.hashIp(req.ip ?? '');
    const lock = this.loginFails.blocked(key) ? this.loginFails.retryAfter(key) : this.globalFails.blocked('all') ? this.globalFails.retryAfter('all') : 0;
    if (lock) throw new HttpException(`尝试次数太多，${Math.ceil(lock / 60)} 分钟后再试`, HttpStatus.TOO_MANY_REQUESTS);
    const user = this.session.checkLogin(body.user, body.password);
    if (!user) { this.loginFails.hit(key); this.globalFails.hit('all'); throw new UnauthorizedException('账号或密码不对'); }
    this.loginFails.reset(key);
    const https = req.protocol === 'https' || req.header('x-forwarded-proto') === 'https';
    res.cookie('radar_session', this.session.issue(user), { httpOnly: true, sameSite: 'lax', secure: https, maxAge: 7 * 86400_000, path: '/' });
    return { ok: true, user };
  }
  @Post('logout') @HttpCode(200)
  logout(@Res({ passthrough: true }) res: Response) { res.clearCookie('radar_session', { path: '/' }); return { ok: true }; }

  /** 访客也会调（判断要不要显示管理入口），没登录返回空串而不是 401，免得每个页面都在控制台报错。 */
  @Get('me')
  me(@Req() req: Request) { return { user: this.session.verify((req as any).cookies?.radar_session) || '' }; }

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
  async sourceTest(@Body(new ZodPipe(SourceTestSchema)) body: { source: { type: Source['type']; dataset: Source['dataset']; params: Record<string, string>; cap: number } }) {
    const s: Source = { id: 'test', name: 'test', enabled: true, product: '', schedule: 'daily', note: '', added_by: '', added_at: '', ...body.source };
    try {
      const items = await this.pipeline.sampleSource(s, body.source.cap);
      return { items: items.map((m) => ({ platform: m.platform, external_id: m.external_id, title: m.title, text: m.text.slice(0, 400), url: m.url, author: m.author, community: m.community, published_at: m.published_at, metrics: m.metrics })) };
    } catch (e) { throw new BadRequestException((e as Error).message); }
  }

  // ---------- 任务与费用（只给管理员） ----------
  /** 各数据集的预算状态：页面顶部的预算横幅读它（快到月上限黄色、闸门已停红色）。 */
  @Get('budget-status') @UseGuards(AdminSessionGuard)
  budgetStatus() { return this.purse.status(); }
  @Get('usage') @UseGuards(AdminSessionGuard)
  async usage(@Query('month') month?: string) {
    return { ...(await this.analytics.usageSummary(month || undefined)), budget: await this.strategy.budget() };
  }
  @Get('tasks') @UseGuards(AdminSessionGuard)
  async tasksList(@Query() q: Record<string, string>) {
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 60));
    return { items: await this.tasks.list(limit, q.kind ?? ''), running: ['pipe_daily', 'pipe_community', 'pipe_morning', 'pipe_digest', 'collect_daily', 'collect_community', 'collect_reddit', 'label', 'lead_judge', 'cluster', 'consolidate', 'cards', 'suggest', 'digest', 'weekly_report', 'review', 'backup'].filter((k) => this.tasks.isRunning(k)) };
  }
  @Get('tasks/:id') @UseGuards(AdminSessionGuard)
  async task(@Param('id') id: string) { const t = await this.tasks.get(id); if (!t) throw new NotFoundException('task not found'); return t; }

  // ---------- 访客建议 ----------
  @Get('feedback') @UseGuards(AdminSessionGuard)
  async feedbackList(@Query('status') status?: string) { return { items: await this.feedback.list({ status: status || undefined }), pending: await this.feedback.pendingCount() }; }
  @Post('feedback/decide') @HttpCode(200) @UseGuards(AdminSessionGuard)
  async feedbackDecide(@Body(new ZodPipe(FeedbackDecisionSchema)) body: { feedback_id: string; status: 'adopted' | 'dismissed' | 'pending'; note: string }, @AdminUser() user: string) {
    try { return { ok: true, item: await this.feedback.decide(body.feedback_id, body.status, body.note, user) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }

  // ---------- 提案 ----------
  @Get('proposals') @UseGuards(AdminSessionGuard)
  async proposals(@Query('status') status?: string) { return { items: await this.strategy.proposals(status ?? ''), last_review: await this.review.last(), last_audit: await this.review.lastAudit(), quality: await this.analytics.qualityDrift(7).catch(() => null) }; }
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
