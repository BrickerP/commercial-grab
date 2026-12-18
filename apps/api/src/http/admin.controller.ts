// /api/admin/* 管理接口（策略、提案、任务、预算、标签与话题），只给管理员；登录与成员在 auth/auth.controller.ts。
import { BadRequestException, Body, Controller, ConflictException, Get, HttpCode, NotFoundException, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { FeedbackDecisionSchema, OverrideSchema, ProposalDecisionSchema, RunTaskSchema, SourceTestSchema, StrategyPutSchema, StrategyRollbackSchema, TopicUpdateSchema, type Change, type Source, type TaskKind, type StrategyEdit } from '@medo-radar/shared';
import { RawLedgerService } from '../analytics/raw-ledger.service';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { FeedbackService } from '../feedback/feedback.service';
import { ReviewService } from '../review/review.service';
import { DiscoveryService } from '../discovery/discovery.service';
import { StrategyService } from '../strategy/strategy.service';
import { checkRunParams, previewLimit, previewSource } from '../tasks/pipeline.service';
import { TasksService } from '../tasks/tasks.service';
import { WorkerService } from '../tasks/worker.service';
import { TopicsService } from '../topics/topics.service';
import { CurrentMember, MemberGuard, RequirePermission, type MemberCtx } from './roles';
import { ZodPipe } from './zod.pipe';
import { PurseService } from '../sources/purse.service';
import { LeadsService } from '../leads/leads.service';

@Controller('api/admin')
@UseGuards(MemberGuard) @RequirePermission('admin')
export class AdminController {
  constructor(private readonly db: ClickHouseService, private readonly strategy: StrategyService, private readonly topics: TopicsService, private readonly worker: WorkerService,
    private readonly rawLedger: RawLedgerService, private readonly tasks: TasksService, private readonly review: ReviewService, private readonly feedback: FeedbackService,
    private readonly purse: PurseService, private readonly discovery: DiscoveryService, private readonly leads: LeadsService) {}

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
  /** 试抓排进队列，由 worker 去抓（付费调用只在 worker）；页面按 run_id 轮询任务，结果在任务输出里。 */
  @Post('source-test') @HttpCode(200)
  async sourceTest(@Body(new ZodPipe(SourceTestSchema)) body: { source: Pick<Source,'type'|'dataset'|'params'|'cap'|'product'|'language'> }, @CurrentMember() { email: user }: MemberCtx) {
    try {
      previewLimit(previewSource(body.source));
      return { run_id: await this.tasks.submit('source_test', `manual:${user}`, { source: body.source }) };
    } catch (e) { throw new BadRequestException((e as Error).message); }
  }

  // ---------- 任务与预算（只给管理员） ----------
  /** 各数据集的预算状态：预算视图和自主检索授权读它（快到月上限黄色、闸门已停红色）。 */
  @Get('budget-status')
  budgetStatus() { return this.purse.status(); }
  @Get('annotation-stats')
  annotationStats(@Query('days') days = '30') { return this.review.annotationStats(Math.min(180, Math.max(1, Number(days) || 30))); }

  /** 历史线索草稿只读审计：仅管理员，只返回渠道状态，不返回草稿正文、联系方式或证据编号，不触发回填。 */
  @Get('lead-draft-audit')
  leadDraftAudit(@Query('state') state = '') { return this.leads.draftAudit(state); }

  /** 全平台原始提及账本：每个 raw 只能归入一个分类，零值平台也返回。 */
  @Get('raw-ledger')
  rawLedgerReport() { return this.rawLedger.report(); }

  /** running、queued：库里正在跑、排队中的任务种类。 */
  @Get('tasks')
  async tasksList(@Query() q: Record<string, string>) {
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 60));
    const [items, pending] = await Promise.all([this.tasks.list(limit, q.kind ?? ''), this.tasks.pendingKinds()]);
    return { items, ...pending };
  }
  @Get('tasks/:id')
  async task(@Param('id') id: string) { const t = await this.tasks.get(id); if (!t) throw new NotFoundException('task not found'); return t; }
  /** worker 的版本、最近一次心跳和是否在等换版。 */
  @Get('worker')
  workerStatus() { return this.worker.status(); }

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
  /** 写一条排队记录，立即返回 run_id，由 worker 几秒内认领执行；页面按 run_id 轮询看结果。 */
  @Post('tasks/run') @HttpCode(200)
  async runTask(@Body(new ZodPipe(RunTaskSchema)) body: { kind: TaskKind; params: Record<string, unknown> }, @CurrentMember() { email: user }: MemberCtx) {
    try { checkRunParams(body.kind, body.params); } catch (e) { throw new BadRequestException((e as Error).message); }
    const { running, queued } = await this.tasks.pendingKinds();
    if (running.includes(body.kind) || queued.includes(body.kind)) throw new ConflictException(`任务 ${body.kind} 正在运行或排队`);
    try {
      return { run_id: await this.tasks.submit(body.kind, `manual:${user}`, body.params), status: 'queued' };
    } catch (e) { throw new BadRequestException((e as Error).message); }
  }
}
