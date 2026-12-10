// /api/* 公开读接口 + 访客建议。花费、预算、任务记录只给管理员：公开接口按会话裁掉这些字段，任务与费用在 /api/admin 下。
import { BadRequestException, Body, Controller, Get, HttpCode, HttpException, HttpStatus, NotFoundException, Param, Post, Query, Req } from '@nestjs/common';
import { DATASETS, STREAM_DATASETS, FeedbackSchema, PROMPT_VERSION, SIGNAL_TYPES, TOPIC_KINDS, type FeedbackKind } from '@medo-radar/shared';
import type { Request } from 'express';
import { RateLimiter } from '../common/rate-limit';
import { GlasserService } from '../collectors/glasser';
import { FeedbackService } from '../feedback/feedback.service';
import { AnalyticsService, type Range } from '../analytics/analytics.service';
import { DatasetOverviewService } from '../analytics/dataset-overview.service';
import { DigestService } from '../digest/digest.service';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';
import { TasksService } from '../tasks/tasks.service';
import { SourceStateService } from '../sources/source-state.service';
import { TopicsService } from '../topics/topics.service';
import { SessionService } from './session.service';
import { ZodPipe } from './zod.pipe';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export function rangeOf(days: number, start?: string, end?: string): Range {
  if (start && end && (!DAY.test(start) || !DAY.test(end) || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end)))) throw new BadRequestException('start / end 要是 YYYY-MM-DD');
  days = Math.min(3650, Math.max(1, Math.trunc(days) || 7));
  if (start && end) return { start: new Date(start + 'T00:00:00Z'), end: new Date(new Date(end + 'T00:00:00Z').getTime() + 86400_000) };
  const e = new Date(Date.now() + 3600_000);
  return { start: new Date(e.getTime() - days * 86400_000), end: e };
}
const num = (v: unknown, d: number) => { const n = Number(v); return Number.isFinite(n) && v !== '' && v !== undefined ? n : d; };
const clampInt = (v: unknown, d: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.trunc(num(v, d))));
const bool = (v: unknown, d: boolean) => (v === undefined || v === '' ? d : !['0', 'false', 'no'].includes(String(v).toLowerCase()));

@Controller('api')
export class PublicController {
  // 每个 IP 每小时 5 条、全站每天 300 条：挡住刷屏，正常访客碰不到
  private readonly perIp = new RateLimiter(5, 3600_000);
  private readonly global = new RateLimiter(300, 86400_000);
  constructor(private readonly analytics: AnalyticsService, private readonly strategy: StrategyService, private readonly store: StoreService, private readonly topics: TopicsService,
    private readonly digest: DigestService, private readonly tasks: TasksService, private readonly session: SessionService, private readonly feedback: FeedbackService, private readonly sourceState: SourceStateService, private readonly glasser: GlasserService,
    private readonly datasets: DatasetOverviewService) {}
  private isAdmin(req: Request): boolean { return Boolean(this.session.verify((req as Request & { cookies?: Record<string, string> }).cookies?.radar_session)); }

  @Get('health')
  health() { return { status: 'ok', ts: new Date().toISOString().replace('Z', ''), db: 'clickhouse' }; }


  @Get('mentions')
  async mentions(@Query() q: Record<string, string>) {
    // 内容流只接 STREAM_DATASETS 的内容表（现在只有产品情报）；营销爆款的原文走 /api/marketing
    if (q.dataset && !(STREAM_DATASETS as readonly string[]).includes(q.dataset)) { throw new BadRequestException(`数据集 ${q.dataset} 没有内容流`); }
    return { items: await this.analytics.mentionsQuery(rangeOf(num(q.days, 7), q.start, q.end), {
      brand: q.brand, product: q.product, platform: q.platform, signal_type: q.signal_type, source_id: q.source_id, topic_id: q.topic_id, q: q.q, kind: q.kind, module: q.module,
      relevant_only: bool(q.relevant_only, true), useful_only: bool(q.useful_only, false), order: q.order ?? 'published_at', limit: clampInt(q.limit, 50, 1, 200), offset: clampInt(q.offset, 0, 0, 100_000) }) };
  }

  @Get('topics')
  async topicsList(@Req() req: Request, @Query() q: Record<string, string>) {
    const o = { kind: q.kind, status: q.status, q: q.q, product: q.product, limit: clampInt(q.limit, 100, 1, 500), order: (q.order as 'hot' | 'new' | 'count') || 'hot' };
    const min = clampInt(q.min_count, 0, 0, 1000);
    // 长尾：只有 1 条的话题默认收起，另给总数让页面能提示「还有 N 个单条话题」
    const admin = this.isAdmin(req);
    const items = (await this.topics.list({ ...o, min_count: min })).map((t) => (admin ? t : { ...t, updated_by: maskActor(t.updated_by) }));
    return { items, kinds: TOPIC_KINDS, hidden: min > 1 ? await this.topics.countBelow({ ...o, min_count: min }) : 0 };
  }
  @Get('topics/:id')
  async topic(@Req() req: Request, @Param('id') id: string) {
    const t = await this.topics.get(id);
    if (!t) throw new NotFoundException('topic not found');
    return { topic: this.isAdmin(req) ? t : { ...t, updated_by: maskActor(t.updated_by) }, mentions: await this.topics.mentions(id, 60) };
  }

  /** 页面公共数据：产品名单（展示名）、已开放的数据集与枚举。比整份策略轻，首屏只要这个。 */
  @Get('meta')
  async meta() {
    const s = await this.strategy.get();
    return { products: s.products.filter((p) => p.enabled).map((p) => ({ name: p.name, label: p.label, is_own: p.is_own, website: p.website, tier: p.tier, track: p.track, tracks: p.tracks })), signal_types: SIGNAL_TYPES,
      datasets: DATASETS.filter((d) => d.open).map((d) => ({ id: d.id, name: d.name, stream: (STREAM_DATASETS as readonly string[]).includes(d.id) })) };
  }

  /** 首页「数据底座总览」：每个已开放数据集一张卡。待打标与本月花费只给管理员。 */
  @Get('datasets')
  async datasetCards(@Req() req: Request) {
    return { items: await this.datasets.cards(this.isAdmin(req)) };
  }

  /** 简报页：最新日报或近 7 天简报（结构化 + 正文）；没有报告时现算结构化部分。 */
  @Get('brief')
  async brief(@Req() req: Request, @Query('type') type?: string) {
    const t: 'daily' | 'weekly' = type === 'weekly' ? 'weekly' : 'daily';
    const latest = await this.digest.latest(t);
    const live = await this.digest.brief(t);
    const [h, d] = await Promise.all([this.tasks.lastDone('collect_hourly'), this.tasks.lastDone('collect_daily')]);
    const lastCollect = [h, d].filter(Boolean).sort((a, b) => String(b!.finished_at).localeCompare(String(a!.finished_at)))[0];
    const admin = this.isAdmin(req);
    // 花费只给管理员：访客拿到的实时统计与报告里的 cost_usd 都置 0
    const report = latest && !admin ? { ...latest, stats: stripCost(latest.stats) } : latest;
    const liveBrief = admin ? live.brief : { ...live.brief, counts: { ...live.brief.counts, cost_usd: 0 } };
    return { report: report ?? null, live: liveBrief, period: { start: live.period.range.start.toISOString().slice(0, 10), end: new Date(live.period.range.end.getTime() - 1).toISOString().slice(0, 10), label: live.period.label },
      updated_at: lastCollect?.finished_at ?? null, unlabeled: admin ? await this.store.unlabeledCount(PROMPT_VERSION) : 0 };
  }
  @Get('reports')
  async reports(@Req() req: Request, @Query() q: Record<string, string>) {
    const items = await this.digest.list(q.report_type ?? '', clampInt(q.limit, 30, 1, 100));
    return { items: this.isAdmin(req) ? items : items.map((r) => ({ ...r, stats: stripCost(r.stats) })) };
  }

  /** 策略是白盒的，谁都能看抓什么、怎么判断；预算、本月花费、每源花费只给管理员。 */
  @Get('strategy')
  async strategyView(@Req() req: Request) {
    const admin = this.isAdmin(req);
    const s = await this.strategy.get();
    const stats = await this.analytics.sourceStats(7);
    const states = await this.sourceState.states();
    const own = s.products.find((p) => p.is_own)?.name ?? '';
    // 访客只看健康与质量：报错原文、花费、额度和额度说明（里面有预算信息）只给管理员
    return { source_states: admin ? states : Object.fromEntries(Object.entries(states).map(([k, v]) => [k, { ...v, cost_usd: 0, last_error: '', quota: -1, cadence_days: 1, slow_since: '', note: '' }])),
      day_spend: admin ? { glasser: Math.round((await this.store.daySpend('glasser', 'product_intel', own)) * 1000) / 1000 } : null,   // 页面上对照的是产品情报的日预算
      glasser_balance: admin ? await this.glasser.balance() : null,
      products: s.products, sources: s.sources, budget: admin ? s.budget : {}, prompts: await this.strategy.promptsView(), signal_types: SIGNAL_TYPES, prompt_version: PROMPT_VERSION,
      versions: (await this.strategy.versions(30)).map((v) => (admin ? v : { ...v, created_by: maskActor(v.created_by) })), source_stats: admin ? stats : Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, { ...v, cost: 0, cost_per_useful: undefined, last_error: v.last_error ? '（报错原文只对管理员显示）' : '' }])),
      month_spend: admin ? Math.round((await this.store.monthSpend({ dataset: 'product_intel' })) * 100) / 100 : 0,   // 页面上对照的是产品情报的月上限与停止线
      pipeline_errors: admin ? (await this.analytics.pipelineErrors(7)).filter((e) => e.failing_now) : [] };
  }
  @Get('strategy/versions/:v')
  async snapshot(@Req() req: Request, @Param('v') v: string) {
    const snap = await this.strategy.snapshot(Number(v));
    return this.isAdmin(req) ? snap : { ...snap, budget: {} };
  }

  /** 访客建议：匿名、限流、带机器人陷阱字段。只写不读，列表只对管理员开放。 */
  @Post('feedback') @HttpCode(200)
  async submitFeedback(@Body(new ZodPipe(FeedbackSchema)) body: { kind: FeedbackKind; text: string; url: string; contact: string; website: string }, @Req() req: Request) {
    const key = this.session.hashIp(req.ip ?? '');
    if (this.perIp.blocked(key) || this.global.blocked('all')) throw new HttpException('提交太频繁了，过一会儿再试', HttpStatus.TOO_MANY_REQUESTS);
    this.perIp.hit(key); this.global.hit('all');
    if (body.website) return { ok: true }; // 机器人填了陷阱字段：假装成功，不入库
    return { ok: true, feedback_id: await this.feedback.create(body, key) };
  }
}

/** 报告 stats 里的花费清零（访客看不到钱）；坏 JSON 原样返回，前端会退回实时统计。 */
/** 访客看不到具体是谁改的：管理员账号是邮箱，对外一律显示「管理员」；system / agent:review 这类系统身份照常显示。 */
export function maskActor(by: string | undefined): string {
  return by && by.includes('@') ? '管理员' : by ?? '';
}

export function stripCost(stats: string): string {
  try {
    const v = JSON.parse(stats || '{}');
    if (v && typeof v === 'object' && v.counts && typeof v.counts === 'object') v.counts.cost_usd = 0;
    return JSON.stringify(v);
  } catch { return stats; }
}
