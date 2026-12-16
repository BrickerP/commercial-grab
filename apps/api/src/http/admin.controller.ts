// /api/admin/* 管理接口（策略、提案、任务、费用、标签与话题），只给管理员；登录与成员在 auth/auth.controller.ts。
import { BadRequestException, Body, Controller, ConflictException, Get, HttpCode, NotFoundException, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { FeedbackDecisionSchema, OverrideSchema, ProposalDecisionSchema, RunTaskSchema, TASK_KINDS, SourceTestSchema, StrategyPutSchema, StrategyRollbackSchema, TopicUpdateSchema, type Change, type Source, type TaskKind, type StrategyEdit } from '@medo-radar/shared';
import { AnalyticsService } from '../analytics/analytics.service';
import { RawLedgerService } from '../analytics/raw-ledger.service';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { FeedbackService } from '../feedback/feedback.service';
import { ReviewService } from '../review/review.service';
import { DiscoveryService } from '../discovery/discovery.service';
import { StrategyService } from '../strategy/strategy.service';
import { PipelineService } from '../tasks/pipeline.service';
import { TaskBusyError, TasksService } from '../tasks/tasks.service';
import { TopicsService } from '../topics/topics.service';
import { CurrentMember, MemberGuard, RequirePermission, type MemberCtx } from './roles';
import { ZodPipe } from './zod.pipe';
import { PurseService } from '../sources/purse.service';

@Controller('api/admin')
@UseGuards(MemberGuard) @RequirePermission('admin')
export class AdminController {
  constructor(private readonly db: ClickHouseService, private readonly strategy: StrategyService, private readonly topics: TopicsService, private readonly pipeline: PipelineService,
    private readonly analytics: AnalyticsService, private readonly rawLedger: RawLedgerService, private readonly tasks: TasksService, private readonly review: ReviewService, private readonly feedback: FeedbackService,
    private readonly purse: PurseService, private readonly discovery: DiscoveryService) {}

  /** 限管理员，展示偏好和实际跟进单独查询。 */
  @Get('discovery')
  async discoveryAudit(@Query('day') day: string) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw new BadRequestException('需要 YYYY-MM-DD');
    return this.discovery.audit(day);
  }

  // ---------- 策略 ----------
  @Put('strategy')
  async putStrategy(@Body(new ZodPipe(StrategyPutSchema)) body: StrategyEdit, @CurrentMember() { email: user }: MemberCtx) {
    try {
      if ('op' in body) {
        const { key, value, op, expectedVersion, reason } = body;
        const id = key === 'sources' ? value.id : value.name;
        if (typeof id !== 'string' || !id.trim()) throw new BadRequestException('缺少信息源或产品的标识');
        return { ok:true, version:await this.strategy.applyChanges([{ key, value, op, id }],user,reason,expectedVersion) };
      }
      return { ok:true, version:await this.strategy.set(body.key, body.value, user, body.reason,body.expectedVersion) };
    } catch (e) {
      if (e instanceof ConflictException) throw e;
      throw new BadRequestException((e as Error).message);
    }
  }
  @Post('strategy/rollback') @HttpCode(200)
  async rollback(@Body(new ZodPipe(StrategyRollbackSchema)) body: { version: number; reason: string }, @CurrentMember() { email: user }: MemberCtx) {
    try { return { ok: true, version: await this.strategy.rollback(body.version, user, body.reason) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }
  @Post('strategy/preview') @HttpCode(200)
  async preview(@Body() body: { changes: Change[] }) {
    try { return await this.strategy.preview(Array.isArray(body?.changes) ? body.changes : []); } catch (e) { throw new BadRequestException((e as Error).message); }
  }
  @Post('source-test') @HttpCode(200)
  async sourceTest(@Body(new ZodPipe(SourceTestSchema)) body: { source: Pick<Source,'type'|'dataset'|'params'|'cap'|'product'|'language'> }) {
    const s: Source = { id: 'test', name: 'test', enabled: true, schedule: 'daily', note: '', added_by: '', added_at: '', ...body.source };
    try {
      const { items, costUsd } = await this.pipeline.sampleSource(s);
      return { costUsd, items: items.map((m) => ({ platform: m.platform, external_id: m.external_id, title: m.title, text: m.text.slice(0, 400), url: m.url, author: m.author, community: m.community, published_at: m.published_at, metrics: m.metrics })) };
    } catch (e) { throw new BadRequestException((e as Error).message); }
  }

  // ---------- 任务与费用（只给管理员） ----------
  /** 各数据集的预算状态：页面顶部的预算横幅读它（快到月上限黄色、闸门已停红色）。 */
  @Get('budget-status')
  budgetStatus() { return this.purse.status(); }
  @Get('annotation-stats')
  annotationStats(@Query('days') days = '30') { return this.review.annotationStats(Math.min(180, Math.max(1, Number(days) || 30))); }

  /** 全平台原始提及账本：每个 raw 只能归入一个分类，零值平台也返回。 */
  @Get('raw-ledger')
  rawLedgerReport() { return this.rawLedger.report(); }

  @Get('usage')
  async usage(@Query('month') month?: string) {
    return { ...(await this.analytics.usageSummary(month || undefined)), budget: await this.strategy.budget() };
  }
  @Get('tasks')
  async tasksList(@Query() q: Record<string, string>) {
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 60));
    return { items: await this.tasks.list(limit, q.kind ?? ''), running: TASK_KINDS.filter((k) => this.tasks.isRunning(k)) };
  }
  @Get('tasks/:id')
  async task(@Param('id') id: string) { const t = await this.tasks.get(id); if (!t) throw new NotFoundException('task not found'); return t; }

  // ---------- 访客建议 ----------
  @Get('feedback')
  async feedbackList(@Query('status') status?: string) { return { items: await this.feedback.list({ status: status || undefined }), pending: await this.feedback.pendingCount() }; }
  @Post('feedback/decide') @HttpCode(200)
  async feedbackDecide(@Body(new ZodPipe(FeedbackDecisionSchema)) body: { feedback_id: string; status: 'adopted' | 'dismissed' | 'pending'; note: string }, @CurrentMember() { email: user }: MemberCtx) {
    try { return { ok: true, item: await this.feedback.decide(body.feedback_id, body.status, body.note, user) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }

  // ---------- 提案 ----------
  @Get('proposals')
  async proposals(@Query('status') status?: string) { return { items: await this.strategy.proposals(status ?? ''), last_review: await this.review.last(), last_audit: await this.review.lastAudit() }; }
  @Post('proposals') @HttpCode(200)
  async createProposal(@Body() body: { title: string; reason?: string; evidence?: string; changes: Change[] }, @CurrentMember() { email: user }: MemberCtx) {
    if (!body?.title || !Array.isArray(body.changes)) throw new BadRequestException('title 与 changes 必填');
    try { return { ok: true, proposal_id: await this.strategy.createProposal({ title: body.title, reason: body.reason ?? '', evidence: body.evidence ?? '', changes: body.changes }, user) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }
  @Post('proposals/decide') @HttpCode(200)
  async decide(@Body(new ZodPipe(ProposalDecisionSchema)) body: { proposal_id: string; decision: 'approve' | 'reject'; note: string }, @CurrentMember() { email: user }: MemberCtx) {
    try { return { ok: true, ...(await this.strategy.decide(body.proposal_id, body.decision, user, body.note)) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }

  // ---------- 标签与话题 ----------
  @Post('overrides') @HttpCode(200)
  async override(@Body(new ZodPipe(OverrideSchema)) body: { platform: string; external_id: string; field: string; value: string }, @CurrentMember() { email: user }: MemberCtx) {
    await this.db.insert('label_overrides', [{ ...body, updated_by: user, updated_at: new Date() }]);
    return { ok: true };
  }
  @Post('topics') @HttpCode(200)
  async updateTopic(@Body(new ZodPipe(TopicUpdateSchema)) body: { topic_id: string; title?: string; status?: string; status_reason?: string; description?: string; merge_into?: string }, @CurrentMember() { email: user }: MemberCtx) {
    try { return { ok: true, topic: await this.topics.update(body.topic_id, body, user) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }

  // ---------- 任务 ----------
  @Post('tasks/run') @HttpCode(200)
  async runTask(@Body(new ZodPipe(RunTaskSchema)) body: { kind: TaskKind; params: Record<string, unknown> }, @CurrentMember() { email: user }: MemberCtx) {
    // 后台跑，立即返回 run_id；页面按任务列表轮询看结果（同步等会被 Ingress 超时切断）
    try { return await this.pipeline.runOne(body.kind, user, body.params, { detached: true }); } catch (e) {
      if (e instanceof TaskBusyError) throw new ConflictException(e.message);
      throw new BadRequestException((e as Error).message);
    }
  }
}
