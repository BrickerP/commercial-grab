// 首页「数据底座总览」：每个已开放的数据集一张卡（规模、采集是否健康、亮点）。
// 每个数据集的卡怎么算写在 builders 里，按 OpenDatasetId 做键：开放新数据集却没写它的构建函数，编译就过不了。
import { Injectable } from '@nestjs/common';
import { autoHighlights, DATASETS, OPP_SCENARIO_LABEL, parseBriefStats, PROMPT_FILES, PROMPT_VERSION, SOURCE_HEALTH, UGC_PLATFORM_LABEL, ugcAnchor, type DatasetCard, type UgcPlatform, type DatasetId, type DatasetPeriodCount, type Highlight, type OpenDatasetId } from '@medo-radar/shared';
import { DigestService, periodOf } from '../digest/digest.service';
import { UgcCurateService } from '../marketing/ugc-curate.service';
import { UgcStore } from '../marketing/ugc.store';
import { StoreService } from '../mentions/store.service';
import { OppQueryService } from '../opportunities/opp-query.service';
import { OppStore } from '../opportunities/opp.store';
import { SourceStateService } from '../sources/source-state.service';
import { StrategyService } from '../strategy/strategy.service';
import { TasksService } from '../tasks/tasks.service';
import { AnalyticsService } from './analytics.service';

const HIGHLIGHTS = 5;
/** 营销卡的亮点用最近一份每日精选，精选日（北京时间）起 7 天内才算新，再老的不放首页 */
export const PICKS_FRESH_DAYS = 7;
const day = (d: Date) => d.toISOString().slice(0, 10);

type Builder = (admin: boolean) => Promise<DatasetCard>;

const md = (d: string) => `${Number(d.slice(5, 7))} 月 ${Number(d.slice(8, 10))} 日`;

@Injectable()
export class DatasetOverviewService {
  private readonly builders: Record<OpenDatasetId, Builder> = { product_intel: (admin) => this.productIntel(admin), marketing_ugc: (admin) => this.marketing(admin),
    opportunities: (admin) => this.opportunities(admin) };

  constructor(private readonly analytics: AnalyticsService, private readonly strategy: StrategyService, private readonly sourceState: SourceStateService,
    private readonly tasks: TasksService, private readonly store: StoreService, private readonly digest: DigestService,
    private readonly ugc: UgcStore, private readonly ugcCurate: UgcCurateService, private readonly opp: OppStore, private readonly oppQuery: OppQueryService) {}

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

  /**
   * 营销爆款：「今日」「近 7 天」用和产品情报同一个时间窗（periodOf），条数按发布时间算 ugc_items 入库的条数，「爆款」是其中打了营销标签、判为相关的条数。
   * 亮点取最近一份每日精选（7 天内）的前 5 条；待打标是已算爆款、还没打营销标签的条数。
   */
  private async marketing(admin: boolean): Promise<DatasetCard> {
    const meta = DATASETS.find((d) => d.id === 'marketing_ugc')!;
    const pd = periodOf('daily'), pw = periodOf('weekly');
    const [[cd, cw], sources, last, picks] = await Promise.all([
      this.ugc.periodCounts([pd.range, pw.range]), this.sourceHealth('marketing_ugc'), this.tasks.lastDone('ugc_collect'), this.ugc.latestPicks(HIGHLIGHTS),
    ]);
    const count = (p: typeof pd, v: { total: number; useful: number }): DatasetPeriodCount => ({ label: p.label, start: day(p.range.start), end: day(new Date(p.range.end.getTime() - 1)), ...v });
    const fresh = picks.day && Date.now() - Date.parse(picks.day + 'T00:00:00+08:00') < PICKS_FRESH_DAYS * 86400_000;
    const highlights: Highlight[] = fresh ? picks.rows.map((it) => {
      const what = it.hook_zh || it.summary_zh || it.title || it.text;
      // 点进去是网页「每日精选」里的那一条（to），原文链接也带着
      return { text: `${UGC_PLATFORM_LABEL[it.platform as UgcPlatform] ?? it.platform} · ${what.replace(/\s+/g, ' ').slice(0, 80)}`, signal: '', to: `/marketing?day=${picks.day}#${ugcAnchor(it.platform, it.external_id)}`, url: it.url };
    }) : [];
    return {
      id: meta.id, name: meta.name, description: meta.description, day: count(pd, cd), week: count(pw, cw), useful_label: '爆款',
      last_collect_at: last?.finished_at ?? null, sources,
      unlabeled: admin ? (await this.ugcCurate.pending()).todo.length : null,
      month_spend_usd: admin ? Math.round((await this.store.monthSpend({ dataset: 'marketing_ugc' })) * 100) / 100 : null,
      // 精选有，但超过 PICKS_FRESH_DAYS 没更新：不放旧亮点，标题如实说最近一份是哪天的
      headline: !picks.day ? '' : fresh ? `每日精选 · ${md(picks.day)}（北京时间）` : `每日精选已超过 ${PICKS_FRESH_DAYS} 天没有更新，最近一份是 ${md(picks.day)}`, highlights,
    };
  }
  /**
   * 社区机会帖：「今日」「近 7 天」同一个时间窗，条数按发布时间算入库（过了本地粗筛）的帖子，「合格」是判成合格且不是疑似托帖的。
   * 亮点取还能回复（没锁、7 天内）的合格帖，新发的在前。
   */
  private async opportunities(admin: boolean): Promise<DatasetCard> {
    const meta = DATASETS.find((d) => d.id === 'opportunities')!;
    const pd = periodOf('daily'), pw = periodOf('weekly');
    const [[cd, cw], sources, last, open] = await Promise.all([
      this.opp.periodCounts([pd.range, pw.range]), this.sourceHealth('opportunities'), this.tasks.lastDone('opp_collect'),
      this.oppQuery.list({ days: 7, qualified: true, openOnly: true, includePlanted: false }, HIGHLIGHTS),
    ]);
    const count = (p: typeof pd, v: { total: number; useful: number }): DatasetPeriodCount => ({ label: p.label, start: day(p.range.start), end: day(new Date(p.range.end.getTime() - 1)), ...v });
    const highlights: Highlight[] = open.data.map((it) => ({
      text: `r/${it.community} · ${OPP_SCENARIO_LABEL[it.judgment!.scenario] ?? it.judgment!.scenario} · ${(it.judgment!.summary_zh || it.title).replace(/\s+/g, ' ').slice(0, 80)}`, signal: '', url: it.url,
    }));
    return {
      id: meta.id, name: meta.name, description: meta.description, day: count(pd, cd), week: count(pw, cw), useful_label: '合格',
      last_collect_at: last?.finished_at ?? null, sources,
      unlabeled: admin ? await this.opp.pendingCount(PROMPT_FILES.opp_judge) : null,
      month_spend_usd: admin ? Math.round((await this.store.monthSpend({ dataset: 'opportunities' })) * 100) / 100 : null,
      headline: open.data.length ? '还能回复的合格机会帖' : '', highlights,
    };
  }

}
