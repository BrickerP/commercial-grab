// 首页「数据底座总览」：每个已开放的数据集一张卡（规模、采集是否健康、亮点）。
// 每个数据集的卡怎么算写在 builders 里，按 OpenDatasetId 做键：开放新数据集却没写它的构建函数，编译就过不了。
import { Injectable } from '@nestjs/common';
import { autoHighlights, DATASETS, parseBriefStats, PROMPT_VERSION, SOURCE_HEALTH, type DatasetCard, type DatasetId, type DatasetPeriodCount, type Highlight, type OpenDatasetId } from '@medo-radar/shared';
import { DigestService, periodOf } from '../digest/digest.service';
import { StoreService } from '../mentions/store.service';
import { SourceStateService } from '../sources/source-state.service';
import { StrategyService } from '../strategy/strategy.service';
import { TasksService } from '../tasks/tasks.service';
import { AnalyticsService } from './analytics.service';

const HIGHLIGHTS = 5;
const day = (d: Date) => d.toISOString().slice(0, 10);

type Builder = (admin: boolean) => Promise<DatasetCard>;

@Injectable()
export class DatasetOverviewService {
  private readonly builders: Record<OpenDatasetId, Builder> = { product_intel: (admin) => this.productIntel(admin) };

  constructor(private readonly analytics: AnalyticsService, private readonly strategy: StrategyService, private readonly sourceState: SourceStateService,
    private readonly tasks: TasksService, private readonly store: StoreService, private readonly digest: DigestService) {}

  async cards(admin: boolean): Promise<DatasetCard[]> {
    const out: DatasetCard[] = [];
    for (const d of DATASETS.filter((x) => x.open)) { out.push(await this.builders[d.id as OpenDatasetId](admin)); }
    return out;
  }

  /** 数据集里启用的信息源按健康状态计数；还没重算过状态的源算「还没跑过」。 */
  private async sourceHealth(dataset: DatasetId): Promise<DatasetCard['sources']> {
    const [sources, states] = await Promise.all([this.strategy.sources(dataset), this.sourceState.states()]);
    const counts = { total: sources.length, ...Object.fromEntries(SOURCE_HEALTH.map((h) => [h, 0])) } as DatasetCard['sources'];
    for (const s of sources) { counts[states[s.id]?.health ?? 'unknown'] += 1; }
    return counts;
  }

  /**
   * 产品情报的「今日」「近 7 天」与简报页完全一致：同一个 periodOf；当期报告已经生成就用报告里的条数与要点（简报页头部「从 X 条里挑出 Y 条」就是它），
   * 否则用实时统计；要点没有时按简报页的 autoHighlights 从实时的动态、新产品、做法里摘。
   */
  private async productIntel(admin: boolean): Promise<DatasetCard> {
    const meta = DATASETS.find((d) => d.id === 'product_intel')!;
    const pd = periodOf('daily'), pw = periodOf('weekly');
    const [live, sources, runs, daily, weekly] = await Promise.all([
      this.analytics.volumes([pd.range, pw.range]), this.sourceHealth('product_intel'),
      Promise.all(['collect_hourly', 'collect_daily', 'collect_reddit'].map((k) => this.tasks.lastDone(k))),
      this.digest.latest('daily'), this.digest.latest('weekly'),
    ]);
    const current = (r: typeof daily, start: Date) => (r && r.period_start === day(start) ? parseBriefStats(r.stats) : null);
    const dStats = current(daily, pd.range.start), wStats = current(weekly, pw.range.start);
    const count = (p: typeof pd, v: { total: number; useful: number }, stats: typeof dStats): DatasetPeriodCount =>
      ({ label: p.label, start: day(p.range.start), end: day(new Date(p.range.end.getTime() - 1)), total: stats?.counts.total ?? v.total, useful: stats?.counts.useful ?? v.useful });
    let highlights: Highlight[] = wStats?.highlights ?? [];
    if (!highlights.length) { highlights = autoHighlights((await this.digest.brief('weekly')).brief); }
    const lastCollect = runs.map((t) => t?.finished_at).filter((x): x is string => Boolean(x)).sort().pop() ?? null;
    return {
      id: meta.id, name: meta.name, description: meta.description, day: count(pd, live[0], dStats), week: count(pw, live[1], wStats), useful_label: '有用', last_collect_at: lastCollect, sources,
      unlabeled: admin ? await this.store.unlabeledCount(PROMPT_VERSION) : null,
      month_spend_usd: admin ? Math.round((await this.store.monthSpend({ dataset: 'product_intel' })) * 100) / 100 : null,
      headline: wStats?.headline ?? '', highlights: highlights.slice(0, HIGHLIGHTS),
    };
  }
}
