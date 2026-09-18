// /api/* 网页读接口，办公网内网可达即可读。
import { Controller, Get, NotFoundException, Param, Query } from '@nestjs/common';
import { PROMPT_VERSION, SIGNAL_TYPES, TOPIC_KINDS } from '@medo-radar/shared';
import { AnalyticsService, type Range } from '../analytics/analytics.service';
import { DigestService } from '../digest/digest.service';
import { StoreService } from '../mentions/store.service';
import { ReviewService } from '../review/review.service';
import { StrategyService } from '../strategy/strategy.service';
import { TasksService } from '../tasks/tasks.service';
import { TopicsService } from '../topics/topics.service';

export function rangeOf(days: number, start?: string, end?: string): Range {
  if (start && end) return { start: new Date(start + 'T00:00:00Z'), end: new Date(new Date(end + 'T00:00:00Z').getTime() + 86400_000) };
  const e = new Date(Date.now() + 3600_000);
  return { start: new Date(e.getTime() - days * 86400_000), end: e };
}
const num = (v: unknown, d: number) => { const n = Number(v); return Number.isFinite(n) && v !== '' && v !== undefined ? n : d; };
const bool = (v: unknown, d: boolean) => (v === undefined || v === '' ? d : !['0', 'false', 'no'].includes(String(v).toLowerCase()));

@Controller('api')
export class PublicController {
  constructor(private readonly analytics: AnalyticsService, private readonly strategy: StrategyService, private readonly store: StoreService, private readonly topics: TopicsService,
    private readonly digest: DigestService, private readonly tasks: TasksService, private readonly review: ReviewService) {}

  @Get('health')
  health() { return { status: 'ok', ts: new Date().toISOString().replace('Z', ''), db: 'clickhouse' }; }

  @Get('overview')
  overview(@Query() q: Record<string, string>) { return this.analytics.overview(rangeOf(num(q.days, 7), q.start, q.end), q.brand ?? ''); }

  @Get('mentions')
  async mentions(@Query() q: Record<string, string>) {
    return { items: await this.analytics.mentionsQuery(rangeOf(num(q.days, 7), q.start, q.end), {
      brand: q.brand, product: q.product, platform: q.platform, signal_type: q.signal_type, source_id: q.source_id, topic_id: q.topic_id, q: q.q, kind: q.kind,
      relevant_only: bool(q.relevant_only, true), useful_only: bool(q.useful_only, false), order: q.order ?? 'published_at', limit: Math.min(200, num(q.limit, 50)), offset: num(q.offset, 0) }) };
  }

  @Get('topics')
  async topicsList(@Query() q: Record<string, string>) {
    return { items: await this.topics.list({ kind: q.kind, status: q.status, q: q.q, product: q.product, limit: Math.min(500, num(q.limit, 100)), order: (q.order as 'hot' | 'new' | 'count') || 'hot' }), kinds: TOPIC_KINDS };
  }
  @Get('topics/:id')
  async topic(@Param('id') id: string) {
    const t = await this.topics.get(id);
    if (!t) throw new NotFoundException('topic not found');
    return { topic: t, mentions: await this.topics.mentions(id, 60) };
  }

  /** 首页：最新日报（结构化 + 正文）；没有日报时现算结构化部分。 */
  @Get('brief')
  async brief(@Query('type') type?: string) {
    const t: 'daily' | 'weekly' = type === 'weekly' ? 'weekly' : 'daily';
    const latest = await this.digest.latest(t);
    const live = await this.digest.brief(t);
    const [h, d] = await Promise.all([this.tasks.lastDone('collect_hourly'), this.tasks.lastDone('collect_daily')]);
    const lastCollect = [h, d].filter(Boolean).sort((a, b) => String(b!.finished_at).localeCompare(String(a!.finished_at)))[0];
    return { report: latest ?? null, live: live.brief, period: { start: live.period.range.start.toISOString().slice(0, 10), end: new Date(live.period.range.end.getTime() - 1).toISOString().slice(0, 10), label: live.period.label },
      updated_at: lastCollect?.finished_at ?? null, unlabeled: await this.store.unlabeledCount(PROMPT_VERSION) };
  }
  @Get('reports')
  async reports(@Query() q: Record<string, string>) { return { items: await this.digest.list(q.report_type ?? '', Math.min(100, num(q.limit, 30))) }; }

  @Get('usage')
  async usage(@Query('month') month?: string) {
    const u = await this.analytics.usageSummary(month || undefined);
    return { ...u, budget: await this.strategy.budget() };
  }
  @Get('strategy')
  async strategyView() {
    const s = await this.strategy.get();
    return { products: s.products, sources: s.sources, budget: s.budget, prompts: await this.strategy.promptsView(), signal_types: SIGNAL_TYPES, prompt_version: PROMPT_VERSION,
      versions: await this.strategy.versions(30), source_stats: await this.analytics.sourceStats(7), month_spend: Math.round((await this.store.monthSpend()) * 100) / 100 };
  }
  @Get('strategy/versions/:v')
  snapshot(@Param('v') v: string) { return this.strategy.snapshot(Number(v)); }
  @Get('proposals')
  async proposals(@Query('status') status?: string) { return { items: await this.strategy.proposals(status ?? ''), last_review: await this.review.last() }; }
  @Get('tasks')
  async tasksList(@Query() q: Record<string, string>) { return { items: await this.tasks.list(Math.min(500, num(q.limit, 60)), q.kind ?? ''), running: ['collect_hourly', 'collect_daily', 'label', 'cluster', 'digest', 'review'].filter((k) => this.tasks.isRunning(k)) }; }
  @Get('tasks/:id')
  async task(@Param('id') id: string) { const t = await this.tasks.get(id); if (!t) throw new NotFoundException('task not found'); return t; }
}
