// 回灌：新库上线或新加一批源后，把过去 N 天的内容补进来。支持时间窗的源按窗口抓（Reddit 搜索的时间范围、HN 的 created_at_i、
// X 搜索的 since:、Google News 的 when:Nd、Monid 端点的日期参数，YouTube / TikTok 搜索按发布时间多翻几页），不支持的正常抓一轮。
// 每个源的条数都有上限（各采集器的 BACKFILL_* 常量）；花费照过各自的闸门。结束时按源汇总条数与花费。
import { Injectable } from '@nestjs/common';
import type { DatasetId, Source } from '@medo-radar/shared';
import { esc } from '../common/util';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';
import { FreeSourcesService } from './free-sources.service';
import { MonidCollectService } from './monid.service';
import { RedditService } from './reddit.service';
import { XService } from './x.service';

/** 有采集的数据集：产品情报与线索（产品建议不采集） */
export const BACKFILL_DATASETS: readonly DatasetId[] = ['product_intel', 'leads'];
/** 回灌最多回看多少天 */
export const BACKFILL_MAX_DAYS = 365;
/** 回灌认的源类型（营销、机会帖的源和竞品广告不在这里） */
const TYPES = new Set(['x_search', 'x_account', 'reddit_subreddit', 'reddit_keyword', 'hn_query', 'feed', 'changelog', 'producthunt', 'monid']);

export type BackfillRow = { name: string; type: string; dataset: string; records: number; new: number; cost: number; error?: string };
export type BackfillResult = { run_id: string; days: number; sources: Record<string, BackfillRow>; total: { sources: number; records: number; new: number; cost: number }; detail: Record<string, unknown> };

const safe = async <T>(fn: () => Promise<T>): Promise<T | { error: string }> => {
  try { return await fn(); } catch (e) { return { error: String((e as Error).message).slice(0, 300) }; }
};

@Injectable()
export class BackfillService {
  constructor(private readonly strategy: StrategyService, private readonly store: StoreService, private readonly x: XService, private readonly reddit: RedditService,
    private readonly free: FreeSourcesService, private readonly monid: MonidCollectService) {}

  /** 回灌全部启用的源（产品情报与线索）；dataset / source 只回灌某个数据集或某个源（源 id）。供 backfill 任务与命令行调用。 */
  async backfill(runId: string, days: number, opts: { dataset?: DatasetId; source?: string } = {}): Promise<BackfillResult> {
    const d = Math.min(BACKFILL_MAX_DAYS, Math.max(1, Math.trunc(days) || 30));
    const datasets = opts.dataset ? [opts.dataset] : BACKFILL_DATASETS;
    const all: Source[] = [];
    for (const ds of datasets) all.push(...(await this.strategy.sources(ds)));
    const sources = all.filter((s) => TYPES.has(s.type) && (!opts.source || s.id === opts.source));
    const has = (...t: string[]) => sources.some((s) => t.includes(s.type));
    const detail: Record<string, unknown> = {};
    if (has('x_search', 'x_account')) detail.x = await safe(() => this.x.runSources(sources, undefined, {}, new Date(), d));
    if (has('reddit_subreddit', 'reddit_keyword')) detail.reddit = await safe(() => this.reddit.runPosts(sources, undefined, new Date(), d));
    if (has('hn_query')) detail.hn = await safe(() => this.free.runHn(sources, undefined, d));
    if (has('producthunt')) detail.producthunt = await safe(() => this.free.runProductHunt(sources.find((s) => s.type === 'producthunt')));
    if (has('feed', 'changelog')) detail.pages = await safe(() => this.free.runPages(sources, undefined, d));
    if (has('monid')) detail.monid = await safe(() => this.monid.runSources(sources, undefined, { backfillDays: d }));
    return { run_id: runId, days: d, ...(await this.summarize(sources, detail)), detail };
  }

  /** 按源汇总：条数与花费从 usage 里按各采集器这一轮的 run 前缀取，错误从采集器的输出里取。 */
  private async summarize(sources: Source[], detail: Record<string, unknown>): Promise<Pick<BackfillResult, 'sources' | 'total'>> {
    const runs: string[] = [];
    const errors = new Map<string, string>();
    for (const v of Object.values(detail)) {
      const o = (v ?? {}) as { run?: unknown; sources?: Record<string, unknown> };
      if (typeof o.run === 'string') runs.push(o.run);
      for (const [id, r] of Object.entries(o.sources ?? {})) {
        if (typeof r === 'string') errors.set(id, r);
        else if (r && typeof (r as { error?: unknown }).error === 'string') errors.set(id, (r as { error: string }).error);
      }
    }
    const usage = new Map<string, { records: number; new: number; cost: number }>();
    if (runs.length) {
      const rows = await this.store.db.query<{ source_id: string; records: number | string; nw: number | string; cost: number | string }>(`
        SELECT source_id, sum(records) AS records, sum(new_records) AS nw, sum(cost_usd) AS cost FROM ${this.store.d}.usage
        WHERE dt >= today() - 1 AND source_id != '' AND arrayExists(r -> startsWith(run_id, concat(r, ':')), [${runs.map((r) => `'${esc(r)}'`).join(',')}])
        GROUP BY source_id`);
      for (const r of rows) usage.set(String(r.source_id), { records: Number(r.records) || 0, new: Number(r.nw) || 0, cost: Number(r.cost) || 0 });
    }
    const out: Record<string, BackfillRow> = {};
    const total = { sources: sources.length, records: 0, new: 0, cost: 0 };
    for (const s of sources) {
      const u = usage.get(s.id) ?? { records: 0, new: 0, cost: 0 };
      out[s.id] = { name: s.name, type: s.type, dataset: s.dataset, records: u.records, new: u.new, cost: Math.round(u.cost * 1e5) / 1e5, ...(errors.has(s.id) ? { error: errors.get(s.id) } : {}) };
      total.records += u.records; total.new += u.new; total.cost += u.cost;
    }
    total.cost = Math.round(total.cost * 1e5) / 1e5;
    return { sources: out, total };
  }
}
