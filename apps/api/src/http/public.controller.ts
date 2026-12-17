// /api/* 读接口：除健康检查外都要登录。花费、预算、任务记录只给管理员：这里按角色裁掉这些字段，任务与预算在 /api/admin 下。
import { BadRequestException, Controller, Get, NotFoundException, Param, Query, UseGuards } from '@nestjs/common';
import { DATASETS, STREAM_DATASETS, PROMPT_VERSION, SIGNAL_TYPES, TOPIC_KINDS, can } from '@medo-radar/shared';
import { allowed, CONTRACTS } from '../discovery/paths';
import { MonidService } from '../collectors/monid-client';
import { AnalyticsService, type Range } from '../analytics/analytics.service';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';
import { SourceStateService } from '../sources/source-state.service';
import { TopicsService } from '../topics/topics.service';
import { CurrentMember, MemberGuard, RequirePermission, type MemberCtx } from './roles';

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
  constructor(private readonly analytics: AnalyticsService, private readonly strategy: StrategyService, private readonly store: StoreService, private readonly topics: TopicsService,
    private readonly sourceState: SourceStateService, private readonly monid: MonidService) {}

  /** 唯一不要登录的 /api 接口（简报只读接口另算）。 */
  @Get('health')
  health() { return { status: 'ok', ts: new Date().toISOString().replace('Z', ''), db: 'clickhouse' }; }

  @Get('mentions') @UseGuards(MemberGuard)
  async mentions(@Query() q: Record<string, string>) {
    // 内容流只接 STREAM_DATASETS 的内容表（现在只有产品情报）
    if (q.dataset && !(STREAM_DATASETS as readonly string[]).includes(q.dataset)) { throw new BadRequestException(`数据集 ${q.dataset} 没有内容流`); }
    return { items: await this.analytics.mentionsQuery(rangeOf(num(q.days, 7), q.start, q.end), {
      brand: q.brand, product: q.product, platform: q.platform, signal_type: q.signal_type, source_id: q.source_id, topic_id: q.topic_id, q: q.q, kind: q.kind, module: q.module,
      relevant_only: bool(q.relevant_only, true), useful_only: bool(q.useful_only, false), order: q.order ?? 'published_at', limit: clampInt(q.limit, 50, 1, 200), offset: clampInt(q.offset, 0, 0, 100_000) }) };
  }

  @Get('topics') @UseGuards(MemberGuard)
  async topicsList(@Query() q: Record<string, string>) {
    const products = q.track ? (await this.strategy.get()).products.filter((p) =>
      p.enabled && (p.track === q.track || p.tracks.some((t) => t === q.track))).map((p) => p.name) : undefined;
    const o = { products, offset: clampInt(q.offset,0,0,1000000), kind: q.kind, status: q.status, q: q.q, product: q.product, limit: clampInt(q.limit, 100, 1, 500), order: (q.order as 'hot' | 'new' | 'count') || 'hot' };
    const min = clampInt(q.min_count, 0, 0, 1000);
    // 长尾：只有 1 条的话题默认收起，另给总数让页面能提示「还有 N 个单条话题」
    const items = await this.topics.list({ ...o, min_count: min });
    return { items, kinds: TOPIC_KINDS, hidden: min > 1 ? await this.topics.countBelow({ ...o, min_count: min }) : 0 };
  }
  @Get('topics/:id') @UseGuards(MemberGuard)
  async topic(@Param('id') id: string) {
    const t = await this.topics.get(id);
    if (!t) throw new NotFoundException('topic not found');
    return { topic: t, mentions: await this.topics.mentions(id, 60) };
  }

  /** 页面公共数据：产品名单（展示名）、已开放的数据集与枚举。比整份策略轻，首屏只要这个。 */
  @Get('meta') @UseGuards(MemberGuard)
  async meta() {
    const s = await this.strategy.get();
    return { products: s.products.filter((p) => p.enabled).map((p) => ({ name: p.name, label: p.label, is_own: p.is_own, website: p.website, tier: p.tier, track: p.track, tracks: p.tracks })), signal_types: SIGNAL_TYPES,
      datasets: DATASETS.filter((d) => d.open).map((d) => ({ id: d.id, name: d.name, stream: (STREAM_DATASETS as readonly string[]).includes(d.id) })) };
  }

  /** 产品可读采集与规则，只有管理员可以看到具体探索权限和费用。 */
  @Get('strategy') @UseGuards(MemberGuard) @RequirePermission('baseline_write')
  async strategyView(@CurrentMember() m: MemberCtx) {
    const admin = can(m.role, 'admin');
    const { strategy:s, version } = await this.strategy.pinned();
    const summary = { active:0, candidate:0, trial:0, cooldown:0, paused:0, probe:0, blocked:0 };
    if (admin) {
      for (const path of new Map((s.paths ?? []).map((p) => [p.id,p])).values()) {
        if (!allowed(path,s.discovery!)) summary.blocked++;
        else summary[path.status]++;
      }
    }
    const stats = await this.analytics.sourceStats(7);
    const states = await this.sourceState.states();
    const own = s.products.find((p) => p.is_own)?.name ?? '';
    // 非管理员只看健康与质量：报错原文、花费、额度和额度说明（里面有预算信息）只给管理员
    return { version, ...(admin ? { discovery:s.discovery, discoverySummary:summary,
      discoveryMaxUsd:Object.fromEntries(Object.entries(CONTRACTS).map(([k,c]) => [k,c.maxUsd])) } : {}),
      source_states: admin ? states : Object.fromEntries(Object.entries(states).map(([k, v]) => [k, { ...v, cost_usd: 0, last_error: '', quota: -1, cadence_days: 1, slow_since: '', note: '' }])),
      // day_spend.glasser 与 glasser_balance 是管理员接口沿用的历史字段名，值来自 Monid；保留原名以免已有调用方失配。
      day_spend: admin ? { glasser: Math.round((await this.store.daySpend('glasser', 'product_intel', own)) * 1000) / 1000 } : null,   // 页面上对照的是产品情报的日预算
      glasser_balance: admin ? await this.monid.balance() : null,
      products: s.products, sources: s.sources, budget: admin ? s.budget : {}, prompts: await this.strategy.promptsView(s), signal_types: SIGNAL_TYPES, prompt_version: PROMPT_VERSION,
      versions: await this.strategy.versions(30), source_stats: admin ? stats : Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, { ...v, cost: 0, cost_per_useful: undefined, last_error: v.last_error ? '（报错原文只对管理员显示）' : '' }])),
      month_spend: admin ? Math.round((await this.store.monthSpend({ dataset: 'product_intel' })) * 100) / 100 : 0,   // 页面上对照的是产品情报的月上限与停止线
      pipeline_errors: admin ? (await this.analytics.pipelineErrors(7)).filter((e) => e.failing_now) : [] };
  }
  @Get('strategy/versions/:v') @UseGuards(MemberGuard) @RequirePermission('baseline_write')
  async snapshot(@CurrentMember() m: MemberCtx, @Param('v') v: string) {
    const snap = await this.strategy.snapshot(Number(v));
    if (can(m.role, 'admin')) return snap;
    const { discovery: _contracts, paths: _paths, budget: _budget, ...publicVersion } = snap;
    return publicVersion;
  }

}

/** /v1 调用方看不到具体是谁改的：成员账号是邮箱，对外一律显示「管理员」；system / agent:review 这类系统身份照常显示。 */
export function maskActor(by: string | undefined): string {
  return by && by.includes('@') ? '管理员' : by ?? '';
}

/** 报告 stats 里的花费清零（非管理员看不到钱）；坏 JSON 原样返回，前端会退回实时统计。 */
export function stripCost(stats: string): string {
  try {
    const v = JSON.parse(stats || '{}');
    if (v && typeof v === 'object' && v.counts && typeof v.counts === 'object') v.counts.cost_usd = 0;
    return JSON.stringify(v);
  } catch { return stats; }
}
