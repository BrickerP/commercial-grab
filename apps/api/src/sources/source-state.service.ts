// 信息源运行状态：每天早上复盘之后重算一次，写 source_stats（每源一行快照）。
// 采集时读它决定「这一轮抓不抓、付费源抓多少条」。定义在策略里，这里不改策略：长期没有产出的免费源
// 只出一条停抓提案，管理员批了才停。
import { Injectable, Logger } from '@nestjs/common';
import { DATASET_DAILY_BUDGET_KEY, DATASET_IDS, SOURCE_PROVIDER, isBloggerSource, type Change, type Source, type SourceHealth, type SourceState } from '@medo-radar/shared';
import { AnalyticsService, COLLECT_KINDS, sourceOutcomes } from '../analytics/analytics.service';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';
import { sourceEndpoints } from '../collectors/endpoint-routes';
import type { EndpointHealth } from './endpoint-health';
import { EndpointHealthService } from './endpoint-health.service';
import { DEGRADED_AFTER_FAILURES, allocate, dueToday, healthOf, qualityOf, type PaidSource } from './source-rules';

/** 发布型的源：自己会持续出内容，长期没有新内容说明停更或换了地址。搜索型的源没结果是正常的。 */
const PUBLISHER_TYPES = new Set(['feed', 'changelog', 'producthunt', 'x_account']);
/** 免费源判过这么多条、有用率还低于这个比例，就提议停掉：它不花采集费，但每条都要花钱打标 */
export const MUTE_MIN_LABELED = 20;
export const MUTE_USEFUL_RATE = 0.05;
/** 一天最多提议停几个，防止一次误判让收件箱堆满 */
export const MUTE_MAX_PER_DAY = 5;
/** 提议停过的源多少天内不再提：人驳回或批准后又重新启用就是明确的裁决，不能第二天又提 */
export const MUTE_COOLDOWN_DAYS = 30;
/** 一次请求最少拿回几条：Monid 按页计费，一页约 20 条，额度小于一页也是付一页的钱 */
const MIN_BATCH = 20;
export const STATS_WINDOW_DAYS = 14;

const asDate = (v: unknown): Date | undefined => {
  if (!v) return undefined;
  const s = String(v).replace(' ', 'T');
  const d = new Date(/[Z+]/.test(s.slice(10)) ? s : s + 'Z');
  return Number.isNaN(d.getTime()) || d.getTime() <= 0 ? undefined : d;
};
const iso = (d?: Date) => (d ? d.toISOString() : '');

@Injectable()
export class SourceStateService {
  private readonly log = new Logger('sources');
  private cache?: { at: number; m: Record<string, SourceState> };
  constructor(private readonly db: ClickHouseService, private readonly strategy: StrategyService, private readonly analytics: AnalyticsService, private readonly store: StoreService, private readonly endpointHealth: EndpointHealthService) {}
  private get d() { return this.db.database; }

  async states(): Promise<Record<string, SourceState>> {
    if (this.cache && Date.now() - this.cache.at < 30_000) return this.cache.m;
    const cols = ['health', 'consecutive_failures', 'failing_since', 'last_error', 'last_ok_at', 'last_item_at', 'items_per_day', 'labeled', 'useful', 'cost_usd', 'quality', 'quota', 'cadence_days', 'slow_since', 'note'];
    const rows = await this.db.query<Row>(`SELECT source_id, ${cols.map((c) => `argMax(${c}, updated_at) AS ${c}_`).join(', ')}, max(updated_at) AS updated_last FROM ${this.d}.source_stats GROUP BY source_id`);
    const m: Record<string, SourceState> = {};
    for (const r of rows) {
      m[String(r.source_id)] = { source_id: String(r.source_id), health: String(r.health_) as SourceHealth, consecutive_failures: Number(r.consecutive_failures_), failing_since: String(r.failing_since_), last_error: String(r.last_error_),
        last_ok_at: String(r.last_ok_at_), last_item_at: String(r.last_item_at_), items_per_day: Number(r.items_per_day_), labeled: Number(r.labeled_), useful: Number(r.useful_), cost_usd: Number(r.cost_usd_), quality: Number(r.quality_),
        quota: Number(r.quota_), cadence_days: Number(r.cadence_days_) || 1, slow_since: String(r.slow_since_), note: String(r.note_), updated_at: String(r.updated_last) };
    }
    this.cache = { at: Date.now(), m };
    return m;
  }

  /**
   * 这一轮该抓哪些源、付费源各抓多少条。
   * 失效的源平时跳过，每周一放行一次试抓；连续失败的源隔天再试；额度为 0 或今天没轮到（降频）的付费源跳过。
   * 还没有状态的源（新加的、或还没算过第一次）照常抓，付费源用它自己的上限。
   * 自家产品的源从不跳过：它断了要第一时间恢复，而不是等到周一。
   * force（手动指定了源或类型）时不按健康状态跳过：刚修好的源可以马上验证。
   */
  async plan(sources: Source[], now = new Date(), force = false): Promise<{ run: Source[]; quota: Record<string, number>; skipped: Record<string, string> }> {
    const st = await this.states();
    const endpoints = await this.endpointHealth.snapshot(now.getTime());
    const own = (await this.strategy.ownProduct())?.name ?? '';
    const probeDay = now.getUTCDay() === 1;
    const run: Source[] = [], quota: Record<string, number> = {}, skipped: Record<string, string> = {};
    for (const s of sources) {
      const x = st[s.id];
      // 端点冷却独立于源级健康：同一端点上的所有源都不再发 POST，也不因自家产品或手动指定而穿透；到期后自动半开探测。
      const keys = sourceEndpoints(s);
      const cooling = keys.map((key) => endpoints[key]).filter((e): e is EndpointHealth => Boolean(e) && Date.parse(e.next_retry) > now.getTime());
      if (keys.length && cooling.length === keys.length) {
        const earliest = cooling.slice().sort((a, b) => Date.parse(a.next_retry) - Date.parse(b.next_retry))[0];
        skipped[s.id] = `端点退避中（${earliest.failure_kind || 'unknown'}），${earliest.next_retry} 后再试`;
        continue;
      }
      if (!x || (own && s.product === own)) { run.push(s); continue; }
      const probing = x.health === 'failed' && (probeDay || force);
      if (x.health === 'failed' && !probing) { skipped[s.id] = '失效，等每周一试抓'; continue; }
      // 连续失败的源隔天再试：对方在限流或维护时，天天撞只会更糟。一天跑多轮的社区源不退避
      if (!force && x.health !== 'failed' && x.consecutive_failures >= DEGRADED_AFTER_FAILURES && s.schedule !== 'community' && !dueToday(s.id, 2, now)) { skipped[s.id] = `连续失败 ${x.consecutive_failures} 轮，隔天再试`; continue; }
      if (SOURCE_PROVIDER[s.type] !== 'free' && !probing) {
        if (x.quota === 0) { skipped[s.id] = x.note || '今天没有额度'; continue; }
        if (!force && !dueToday(s.id, x.cadence_days, now)) { skipped[s.id] = `每 ${x.cadence_days} 天抓一次，今天没轮到`; continue; }
        if (x.quota > 0) quota[s.id] = x.quota;
      }
      run.push(s);
    }
    return { run, quota, skipped };
  }

  /** 重算全部源的状态并落库。 */
  async refresh(now = new Date()): Promise<Record<string, unknown>> {
    const s = await this.strategy.get();
    const prev = await this.states();
    const stats = await this.analytics.sourceStats(STATS_WINDOW_DAYS);
    const d = this.d;
    const perDay = new Map((await this.db.query<Row>(`SELECT source_id, sum(new_records) / 7 AS n FROM ${d}.usage WHERE provider != 'llm' AND source != 'sample' AND ran_at >= now() - INTERVAL 7 DAY AND source_id != '' GROUP BY source_id`))
      .map((r) => [String(r.source_id), Number(r.n)]));
    const lastItem = new Map((await this.db.query<Row>(`SELECT source_id, max(published_at) AS t FROM ${d}.mentions
        WHERE fetched_at >= now() - INTERVAL 90 DAY AND source_id != '' GROUP BY source_id`))
      .map((r) => [String(r.source_id), asDate(r.t)]));
    const runs = await this.runLog(STATS_WINDOW_DAYS + FAILED_LOOKBACK_EXTRA);
    const own = new Set(s.products.filter((p) => p.is_own).map((p) => p.name));
    const unitPrice = Number(s.budget.glasser_price_per_item) || 0;   // 历史策略键，沿用线上已有预算快照

    const base = s.sources.map((src) => {
      const st = stats[src.id];
      const log = runs.get(src.id);
      const usageOk = asDate(st?.last_run);
      const lastOkAt = [log?.lastOkAt, usageOk].filter((x): x is Date => Boolean(x)).sort((a, b) => b.getTime() - a.getTime())[0];
      // 窗口里一次成功都没见到、上一份快照里也在失败：这一串失败开始得比窗口还早，起点沿用上一份的。
      // 窗口里成功过就以这一串的第一次失败为准 —— 否则「每次重算前那一轮恰好失败」的源会背着一个很老的起点被误判失效
      const prevSince = prev[src.id]?.consecutive_failures > 0 ? asDate(prev[src.id].failing_since) : undefined;
      const failingSince = log?.consecutiveFailures ? (!log.sawOk && prevSince ? prevSince : log.failingSince) : undefined;
      const health = healthOf({ lastOkAt, consecutiveFailures: log?.consecutiveFailures ?? 0, failingSince, lastItemAt: lastItem.get(src.id), publisher: PUBLISHER_TYPES.has(src.type) }, now);
      const itemsPerDay = perDay.get(src.id);
      return { src, st, health, lastOkAt, failingSince, log, itemsPerDay, lastItemAt: lastItem.get(src.id) };
    });

    const paid: PaidSource[] = base.filter((b) => b.src.enabled && SOURCE_PROVIDER[b.src.type] !== 'free').map((b) => ({
      id: b.src.id, pool: b.src.dataset, own: Boolean(b.src.product) && own.has(b.src.product), unitPrice, minBatch: MIN_BATCH,
      itemsPerDay: b.itemsPerDay, labeled: b.st?.labeled ?? 0, useful: b.st?.useful ?? 0, cost: b.st?.cost ?? 0, manualCap: b.src.cap, failed: b.health === 'failed', pinned: isBloggerSource(b.src), slowSince: prev[b.src.id]?.slow_since || undefined,
    }));
    // 每个数据集一份日预算，各分各的：一个数据集加源不会挤掉别的数据集的额度
    const daily = Object.fromEntries(DATASET_IDS.map((ds) => [ds, Number(s.budget[DATASET_DAILY_BUDGET_KEY[ds]] ?? 0)]));
    const alloc = allocate(paid, daily, now.toISOString().slice(0, 10));

    const rows = base.map((b) => {
      const a = alloc[b.src.id];
      return { source_id: b.src.id, health: b.health, consecutive_failures: Math.min(65535, b.log?.consecutiveFailures ?? 0), failing_since: iso(b.failingSince), last_error: (b.log?.consecutiveFailures ? b.log.lastError : '').slice(0, 300),
        last_ok_at: iso(b.lastOkAt), last_item_at: iso(b.lastItemAt), items_per_day: Math.round((b.itemsPerDay ?? 0) * 100) / 100, labeled: b.st?.labeled ?? 0, useful: b.st?.useful ?? 0, cost_usd: b.st?.cost ?? 0,
        quality: qualityOf({ health: b.health, lastItemAt: b.lastItemAt, itemsPerDay: b.itemsPerDay ?? 0, labeled: b.st?.labeled ?? 0, useful: b.st?.useful ?? 0 }, now),
        quota: a ? a.quota : -1, cadence_days: a?.cadence_days ?? 1, slow_since: a?.slow_since ?? '', note: a?.note ?? '', updated_at: now };
    });
    if (rows.length) await this.db.insert('source_stats', rows);
    this.cache = undefined;

    // 提议停低产出免费源看的是产品情报口径的「有用」（labels 表），只对产品情报的源做
    const muteProposed = await this.proposeMute(base.filter((b) => b.src.dataset === 'product_intel' && b.src.enabled && SOURCE_PROVIDER[b.src.type] === 'free' && !(b.src.product && own.has(b.src.product)) && b.src.type !== 'changelog').map((b) => b.src), now);
    const count = (h: SourceHealth) => rows.filter((r) => r.health === h).length;
    const paidRows = rows.filter((r) => alloc[r.source_id]);
    const endpoints = await this.endpointHealth.snapshot(now.getTime());
    const endpointList = Object.values(endpoints);
    return { sources: rows.length, healthy: count('healthy'), degraded: count('degraded'), failed: count('failed'), unknown: count('unknown'),
      paid: paidRows.length, paid_with_quota: paidRows.filter((r) => r.quota !== 0).length, paid_slow: paidRows.filter((r) => r.cadence_days > 1).length, mute_proposed: muteProposed,
      endpoint_cooling: endpointList.filter((e) => e.health === 'open').length, endpoint_degraded: endpointList.filter((e) => e.health === 'degraded').length };
  }

  /**
   * 长期没产出的免费源：出一条停抓提案进收件箱，管理员批了才停。自家产品的源不提；官方更新页不提 —— 它们量小，偶尔一条就值回来。
   * 只看**模型判过**的条数：被规则预筛掉的内容没花打标费，拿它当分母会把「大部分内容被免费筛掉」的社区误判成低产出。
   * 提过的源 MUTE_COOLDOWN_DAYS 天内不再提，免得驳回后天天重提。一天（含手动重算）最多提 MUTE_MAX_PER_DAY 个。
   */
  private async proposeMute(candidates: Source[], now: Date): Promise<string[]> {
    if (!candidates.length) return [];
    const today = now.toISOString().slice(0, 10);
    const log = await this.store.getState<{ at: Record<string, string> }>('source_mute', 'log', { at: {} });
    const recent = Object.entries(log.at).filter(([, d]) => (now.getTime() - Date.parse(d + 'T00:00:00Z')) / 86400_000 < MUTE_COOLDOWN_DAYS);
    const left = MUTE_MAX_PER_DAY - recent.filter(([, d]) => d === today).length;
    if (left <= 0) return [];
    const cooling = new Set(recent.map(([id]) => id));
    const d = this.d;
    const judged = new Map((await this.db.query<Row>(`
      SELECT m.source_id AS source_id, count() AS n, countIf(v.useful = 1) AS useful
      FROM ${d}.mentions AS m INNER JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE m.fetched_at >= now() - INTERVAL ${STATS_WINDOW_DAYS} DAY AND m.source_id != '' AND NOT startsWith(v.model, 'rule/') GROUP BY source_id`))
      .map((r) => [String(r.source_id), { n: Number(r.n), useful: Number(r.useful) }]));
    const mute = candidates.map((src) => ({ src, j: judged.get(src.id) })).filter((x): x is { src: Source; j: { n: number; useful: number } } => Boolean(x.j) && !cooling.has(x.src.id) && x.j!.n >= MUTE_MIN_LABELED && x.j!.useful / x.j!.n < MUTE_USEFUL_RATE)
      .sort((x, y) => y.j.n - x.j.n).slice(0, left);
    if (!mute.length) return [];
    const changes: Change[] = mute.map((x) => ({ key: 'sources', op: 'update', id: x.src.id, field: 'enabled', value: false }));
    const why = mute.map((x) => `${x.src.name}（模型判过 ${x.j.n} 条，有用 ${x.j.useful} 条）`).join('；');
    try {
      await this.strategy.createProposal({ title: `停抓 ${mute.length} 个低产出免费源`, reason: `近 ${STATS_WINDOW_DAYS} 天有用率低于 ${MUTE_USEFUL_RATE * 100}%，每条仍要花打标费`,
        evidence: why, changes }, 'system:source-quality');
      await this.store.setState('source_mute', 'log', { at: { ...Object.fromEntries(recent), ...Object.fromEntries(mute.map((x) => [x.src.id, today])) } });
      return mute.map((x) => x.src.id);
    } catch (e) { this.log.warn(`提议停抓低产出源失败: ${(e as Error).message}`); return []; }
  }

  /** 从采集任务的输出里还原每个源最近的成败：连续失败了几轮、从哪一轮开始、最近一次成功是什么时候。 */
  private async runLog(days: number): Promise<Map<string, { lastOkAt?: Date; consecutiveFailures: number; failingSince?: Date; lastError: string; sawOk: boolean }>> {
    // 开始时间取最新一行：排队的任务被认领后才真正开始
    const runs = await this.db.query<Row>(`SELECT argMax(output, updated_at) AS output, argMax(started_at, updated_at) AS started FROM ${this.d}.tasks
      WHERE kind IN (${COLLECT_KINDS}) AND started_at >= now() - INTERVAL ${Math.trunc(days)} DAY GROUP BY run_id ORDER BY started`);
    const out = new Map<string, { lastOkAt?: Date; consecutiveFailures: number; failingSince?: Date; lastError: string; sawOk: boolean }>();
    for (const r of runs) {
      let o: unknown;
      try { o = JSON.parse(String(r.output || '{}')); } catch { continue; }
      const at = asDate(r.started);
      for (const [id, err] of sourceOutcomes(o)) {
        const x = out.get(id) ?? { consecutiveFailures: 0, lastError: '', sawOk: false };
        if (err === null) { x.sawOk = true; x.lastOkAt = at; x.consecutiveFailures = 0; x.failingSince = undefined; x.lastError = ''; }
        else { x.consecutiveFailures++; x.failingSince ??= at; x.lastError = err; }
        out.set(id, x);
      }
    }
    return out;
  }
}

/** 任务记录多看几天：窗口刚好卡在失败开始之后时，至少还能看到它之前成功过 */
const FAILED_LOOKBACK_EXTRA = 3;
