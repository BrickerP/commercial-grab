// 管线：采集 → 打标 → 归并 → 简报 → 复盘。每一步都是一条 tasks 记录；一个源挂了不影响其它源。
// hourly：自家产品的源（X 提及与官号）+ 打标 + 归并。
// daily：全部每日源（X 搜索与官号经 Glasser、HN、PH、更新页与订阅源）+ 打标 + 归并。
// 每轮采集先问信源状态（sources/source-state.service）：失效的源跳过、付费源按当日额度抓。
// reddit：Reddit 经 Glasser 抓帖子（每天两轮），晚上那一轮顺带抓已判有用帖子的评论；单独成任务，入库后由下一轮 hourly 打标。
// morning：打标 + 归并 + 话题去重 + 日报 + 近 7 天简报 + 复盘 + 重算信源状态与当日额度。
// ugc*：营销爆款数据集（marketing_ugc），与产品情报各自一套源、预算和标签，见 docs/design/features/marketing-ugc.md。
// opp*：社区机会帖数据集（opportunities），每天两轮采集 + 判定，见 docs/design/features/opportunities.md。
import { PROMPT_VERSION, UGC_PLATFORMS, type UgcPlatform } from '@medo-radar/shared';
import { Injectable, Logger } from '@nestjs/common';
import type { Source, SourceSchedule } from '@medo-radar/shared';
import { FreeSourcesService } from '../collectors/free-sources.service';
import { MonidCollectService } from '../collectors/monid.service';
import { RedditService } from '../collectors/reddit.service';
import { XService } from '../collectors/x.service';
import { DigestService } from '../digest/digest.service';
import { LabelingService } from '../labeling/labeling.service';
import { LlmService } from '../llm/llm.service';
import { UgcCollectService } from '../marketing/ugc-collect.service';
import { UgcCurateService } from '../marketing/ugc-curate.service';
import { StoreService } from '../mentions/store.service';
import { OppService } from '../opportunities/opp.service';
import { SEED_BATCHES } from '../strategy/defaults';
import { mention, type Mention } from '../mentions/types';
import { ReviewService } from '../review/review.service';
import { SourceStateService } from '../sources/source-state.service';
import { StrategyService } from '../strategy/strategy.service';
import { TopicsService } from '../topics/topics.service';
import { WeeklyService } from '../weekly/weekly.service';
import { TasksService } from './tasks.service';

@Injectable()
export class PipelineService {
  private readonly log = new Logger('pipeline');
  constructor(private readonly tasks: TasksService, private readonly strategy: StrategyService, private readonly x: XService, private readonly free: FreeSourcesService, private readonly reddit: RedditService,
    private readonly labeling: LabelingService, private readonly topics: TopicsService, private readonly digest: DigestService, private readonly review: ReviewService, private readonly llm: LlmService, private readonly store: StoreService, private readonly sourceState: SourceStateService, private readonly weekly: WeeklyService,
    private readonly ugcCollect: UgcCollectService, private readonly ugcCurate: UgcCurateService, private readonly opp: OppService, private readonly monid: MonidCollectService) {}

  /** 有采集的数据集（产品情报与线索）的启用信源；schedule 只取每天 1 次或每天 4 轮的 */
  private async collectable(schedule?: SourceSchedule): Promise<Source[]> {
    return [...(await this.strategy.sources('product_intel', true, schedule)), ...(await this.strategy.sources('leads', true, schedule))];
  }

  private async step<T>(kind: string, trigger: string, input: unknown, fn: () => Promise<T>): Promise<T | { error: string }> {
    try { return (await this.tasks.run(kind, trigger, input, fn)).output; } catch (e) { this.log.warn(`${kind} 失败: ${(e as Error).message}`); return { error: String((e as Error).message).slice(0, 300) }; }
  }

  /** 采集一批信息源（按类型分发），每个源独立失败。 */
  /** force：手动指定了源或类型时用，不按健康状态跳过（刚修好的源不用等到周一），额度照常。 */
  async collectSources(all: Source[], opts: { force?: boolean } = {}): Promise<Record<string, unknown>> {
    const res: Record<string, unknown> = {};
    const plan = await this.sourceState.plan(all, new Date(), opts.force);
    const sources = plan.run;
    if (Object.keys(plan.skipped).length) res.skipped = plan.skipped;
    const has = (t: string) => sources.some((s) => s.type === t);
    if (has('x_search') || has('x_account')) res.x = await safe(() => this.x.runSources(sources, undefined, plan.quota));
    if (has('hn_query')) res.hn = await safe(() => this.free.runHn(sources));
    if (has('producthunt')) res.producthunt = await safe(() => this.free.runProductHunt(sources.find((s) => s.type === 'producthunt')));
    if (has('changelog') || has('feed')) res.pages = await safe(() => this.free.runPages(sources));
    if (has('monid')) res.monid = await safe(() => this.monid.runSources(sources, undefined, { quota: plan.quota }));
    return res;
  }

  /** Reddit：每个源一次请求抓最新帖；comments=true 的那一轮顺带抓评论。按信源状态筛（失效跳过、降频的没轮到跳过）。 */
  async collectReddit(sources: Source[], comments: boolean, opts: { force?: boolean } = {}): Promise<Record<string, unknown>> {
    const reddit = sources.filter((s) => s.type === 'reddit_subreddit' || s.type === 'reddit_keyword');
    if (!reddit.length) return { skipped: 'no reddit source' };
    const plan = await this.sourceState.plan(reddit, new Date(), opts.force);
    const res: Record<string, unknown> = { posts: await safe(() => this.reddit.runPosts(plan.run)) };
    if (Object.keys(plan.skipped).length) res.skipped = plan.skipped;
    if (comments) res.reddit_comments = await safe(() => this.reddit.runComments());
    return res;
  }

  /**
   * 出厂名单每个批次在每个环境只自动补一次，在定时任务开始之前做完。
   * 必须抢在第一轮打标之前：提示词换版会让近 7 天的内容重新打标，名单没补齐就打，新产品的内容会按旧名单落成「其他」，而且已是新版本、不会再重打。
   * 之后人删掉的不会被加回来；需要重补时手动运行 seed_defaults。
   */
  async seedOnce(): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const b of SEED_BATCHES) {
      if ((await this.store.getState<{ at?: string }>('seed', b.id, {})).at) { out[b.id] = { skipped: 'already seeded' }; continue; }
      const r = await this.step('seed_defaults', 'boot', { batch: b.id }, () => this.strategy.seedDefaults('system', b.sources, b.products));
      if (!('error' in r)) await this.store.setState('seed', b.id, { at: new Date().toISOString() });
      out[b.id] = r;
    }
    return out;
  }

  async redditRun(comments: boolean, trigger = 'schedule'): Promise<Record<string, unknown>> {
    return { collect: await this.step('collect_reddit', trigger, { comments }, async () => this.collectReddit(await this.collectable(), comments)) };
  }

  async hourly(trigger = 'schedule'): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    await this.syncLlmPrice();
    await this.seedOnce();   // 启动时没补成（库抖了一下）就在这里再试：打标要用上补齐后的名单；补过了只多读一次状态
    out.collect = await this.step('collect_hourly', trigger, {}, async () => {
      const sources = await this.collectable('community');
      return this.collectSources(sources);
    });
    out.label = await this.step('label', trigger, {}, () => this.labeling.labelPending());
    out.cluster = await this.step('cluster', trigger, {}, () => this.topics.clusterPending());
    return out;
  }

  async daily(trigger = 'schedule'): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    await this.syncLlmPrice();
    await this.seedOnce();   // 启动时没补成（库抖了一下）就在这里再试：打标要用上补齐后的名单；补过了只多读一次状态
    out.collect = await this.step('collect_daily', trigger, {}, async () => {
      const sources = await this.collectable('daily');
      return this.collectSources(sources);
    });
    out.label = await this.step('label', trigger, {}, () => this.labeling.labelPending());
    out.cluster = await this.step('cluster', trigger, {}, () => this.topics.clusterPending());
    return out;
  }

  async morning(trigger = 'schedule'): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    await this.syncLlmPrice();
    await this.seedOnce();   // 启动时没补成（库抖了一下）就在这里再试：打标要用上补齐后的名单；补过了只多读一次状态
    out.label = await this.step('label', trigger, {}, () => this.labeling.labelPending());
    out.cluster = await this.step('cluster', trigger, {}, () => this.topics.clusterPending());
    out.consolidate = await this.step('consolidate', trigger, {}, () => this.topics.consolidate()); // 写简报前先把重复话题并掉，简报里的计数才有意义
    out.digest = await this.step('digest', trigger, {}, () => this.digest.build('daily'));
    out.weekly = await this.step('weekly_digest', trigger, {}, () => this.digest.build('weekly')); // 近 7 天简报每天滚动更新
    // 周三（UTC 与北京同一天）写上一周三到本周二的周报；放在复盘之前，赶在早上推送之前写完
    if (new Date().getUTCDay() === 3) out.weekly_report = await this.step('weekly_report', trigger, {}, () => this.weekly.build({ by: 'system' }));
    out.review = await this.step('review', trigger, {}, () => this.review.run());
    out.audit = await this.step('audit', trigger, {}, () => this.review.audit()); // 每天抽检热点的标题与原文是否相符
    out.source_state = await this.step('source_state', trigger, {}, () => this.sourceState.refresh()); // 最后重算：用上这一轮刚打完的标签，算出今天各付费源的额度
    return out;
  }

  /** 营销爆款一轮：采集（platforms 给了只跑这些平台的主题搜索与突击）→ 挑爆款打营销标签。 */
  async ugcRun(platforms?: UgcPlatform[], trigger = 'schedule'): Promise<Record<string, unknown>> {
    await this.syncLlmPrice();
    await this.seedOnce();
    return {
      collect: await this.step('ugc_collect', trigger, { platforms }, () => this.ugcCollect.collect({ platforms })),
      label: await this.step('ugc_label', trigger, {}, () => this.ugcCurate.label()),
    };
  }
  async ugcSnapshot(trigger = 'schedule'): Promise<Record<string, unknown>> {
    return { snapshot: await this.step('ugc_snapshot', trigger, {}, () => this.ugcCollect.snapshots()) };
  }
  /** 等待间隔，测试里替换成不等。 */
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  /** 等这几类任务都不在跑（连续两次看到空闲，跨过采集与打标之间的空档），最多等 maxMs；返回等了多久。 */
  async waitIdle(kinds: string[], maxMs = 3 * 3600_000, stepMs = 60_000): Promise<number> {
    const busy = () => kinds.some((k) => this.tasks.isRunning(k));
    let waited = 0;
    while (waited < maxMs) {
      if (!busy()) { await this.sleep(5_000); if (!busy()) return waited; }
      await this.sleep(stepMs); waited += stepMs;
    }
    return waited;
  }

  /**
   * 对标账号与主题的自我进化：候选、基线、收紧、提案。要用上当天第一轮采集打标的结果：
   * 定时触发时先等 ugc_collect / ugc_label 跑完（对标账号多了以后 04:40 那一轮可能超过 70 分钟），
   * 否则会按没打完的标签计命中，并用开头读到的旧快照把采集刚写的基线与资料盖回去。
   */
  async ugcEvolve(trigger = 'schedule'): Promise<Record<string, unknown>> {
    if (trigger === 'schedule') await this.waitIdle(['ugc_collect', 'ugc_label']);
    return { creators: await this.step('ugc_creators', trigger, {}, async () => ({ creators: await this.ugcCurate.creators(), themes: await this.ugcCurate.themes() })) };
  }
  /**
   * 每日精选（UTC 23:50，北京 07:50，9 点前可用）：先把还没打的爆款打完再选。
   * onlyIfMissing：01:50 的补跑用——23:50 那一轮被发版重启打断时当天就没有精选，这里看当天（北京日期）还没出就补一次，出过了不动。
   */
  async ugcPicks(trigger = 'schedule', onlyIfMissing = false, now = new Date()): Promise<Record<string, unknown>> {
    if (onlyIfMissing) {
      // 23:50 那一轮还在打标或选：别拿没打完的标签抢先出一份，等它自己出
      if (this.tasks.isRunning('ugc_label') || this.tasks.isRunning('ugc_picks')) return { skipped: '23:50 那一轮还在跑' };
      const built = await this.ugcCurate.picksBuilt(now);
      if (built) return { skipped: `${built} 的精选已生成` };
    }
    await this.syncLlmPrice();
    return {
      label: await this.step('ugc_label', trigger, {}, () => this.ugcCurate.label()),
      picks: await this.step('ugc_picks', trigger, {}, () => this.ugcCurate.picks()),
    };
  }

  /** 机会帖一轮：采集（第一次是 30 天回补）→ 判定。 */
  async oppRun(trigger = 'schedule'): Promise<Record<string, unknown>> {
    await this.syncLlmPrice();
    await this.seedOnce();
    return {
      collect: await this.step('opp_collect', trigger, {}, () => this.opp.collect()),
      judge: await this.step('opp_judge', trigger, {}, () => this.opp.judge()),
    };
  }

  /** 手动跑单步。 */
  async runOne(kind: string, by: string, params: Record<string, unknown> = {}, opts: { detached?: boolean } = {}): Promise<{ run_id: string; output: unknown; detached?: boolean }> {
    const trigger = `manual:${by}`;
    await this.syncLlmPrice();
    await this.seedOnce();   // 启动时没补成（库抖了一下）就在这里再试：打标要用上补齐后的名单；补过了只多读一次状态
    const run = <T>(fn: () => Promise<T>) => this.tasks.run(kind, trigger, params, fn, opts);
    switch (kind) {
      case 'collect_hourly': return run(async () => this.collectSources(await this.collectable('community')));
      case 'collect_daily': return run(async () => {
        const all = await this.collectable('daily');
        const sources = params.source_id ? all.filter((s) => s.id === params.source_id) : params.type ? all.filter((s) => s.type === params.type) : all;
        return this.collectSources(sources, { force: Boolean(params.source_id || params.type || params.force) });
      });
      case 'collect_reddit': return run(async () => {
        const all = await this.collectable();
        return this.collectReddit(params.source_id ? all.filter((s) => s.id === params.source_id) : all, Boolean(params.comments ?? true), { force: Boolean(params.source_id || params.force) });
      });
      case 'label': return run(() => (params.missed ? this.labeling.relabelMissed(params.days ? Number(params.days) : undefined) : this.labeling.labelPending(params.max_batches ? Number(params.max_batches) : undefined)));   // missed：把近几天模型漏判的补判一遍
      case 'cluster': return run(() => this.topics.clusterPending('agent:cluster', params.max_batches ? Number(params.max_batches) : 40));
      case 'consolidate': return run(() => this.topics.consolidate(`agent:consolidate`, params.per_kind ? Math.min(400, Number(params.per_kind)) : 350));
      case 'digest': return run(() => this.digest.build('daily', params.day ? new Date(String(params.day) + 'T00:00:00Z') : new Date()));
      case 'weekly_digest': return run(() => this.digest.build('weekly', params.day ? new Date(String(params.day) + 'T00:00:00Z') : new Date()));
      case 'review': return run(() => this.review.run(`agent:review`, params.days ? Number(params.days) : 7));
      case 'recluster': return run(async () => {
        // 换了打标提示词之后用：等标签重洗完再跑。放掉归属 → 反复归并直到没有待归并的 → 去重
        const remaining = await this.store.unlabeledCount(PROMPT_VERSION);
        if (remaining > 0 && !params.force) throw new Error(`还有 ${remaining} 条没按新提示词打标，先跑 label；确认要用旧标签重新归并的话传 force`);
        const out: Record<string, unknown> = { release: await this.topics.recluster() };
        const rounds: unknown[] = [];
        for (let i = 0; i < 6; i++) { const r = await this.topics.clusterPending('agent:cluster', 40); rounds.push(r); if (Number(r.pending) < 800 || !Number(r.assigned)) break; } // 一轮最多 800 条；不足 800 说明已经清空，没有进展也停
        out.cluster = rounds; out.consolidate = await this.topics.consolidate();
        return out;
      });
      case 'weekly_report': return run(() => {
        if (params.backfill) return this.weekly.backfill({ from: String(params.from || '2026-09-16'), by, force: Boolean(params.force) });
        if (params.summary) return this.weekly.buildSummary({ by, force: Boolean(params.force) });
        return this.weekly.build({ weekStart: params.week_start ? String(params.week_start) : undefined, force: Boolean(params.force), by });
      });
      case 'source_state': return run(() => this.sourceState.refresh());
      case 'seed_defaults': return run(() => this.strategy.seedDefaults(by, SEED_BATCHES.flatMap((b) => b.sources)));
      case 'audit': return run(() => this.review.audit(params.days ? Number(params.days) : 2, params.sample ? Math.min(60, Number(params.sample)) : 20));
      case 'pipeline': return run(async () => ({ label: await this.labeling.labelPending(), cluster: await this.topics.clusterPending() }));
      case 'ugc_collect': return run(() => {
        const platforms = typeof params.platform === 'string' && (UGC_PLATFORMS as readonly string[]).includes(params.platform) ? [params.platform as UgcPlatform] : undefined;
        return this.ugcCollect.collect({ platforms, force: true });
      });
      case 'ugc_snapshot': return run(() => this.ugcCollect.snapshots());
      case 'ugc_label': return run(() => this.ugcCurate.label(params.max_batches ? Number(params.max_batches) : undefined));
      case 'ugc_creators': return run(async () => ({ creators: await this.ugcCurate.creators(), themes: await this.ugcCurate.themes() }));
      case 'ugc_picks': return run(() => this.ugcCurate.picks());
      // backfill：再回看一次 30 天（花费照过机会帖闸门）
      case 'opp_collect': return run(() => this.opp.collect({ force: true, backfill: Boolean(params.backfill) }));
      case 'opp_judge': return run(() => this.opp.judge(params.max_batches ? Number(params.max_batches) : undefined));
      default: throw new Error(`未知任务 ${kind}`);
    }
  }
  /** 模型单价跟预算页走，每轮开始同步一次。 */
  private async syncLlmPrice(): Promise<void> {
    const b = await this.strategy.budget();
    if (Number(b.llm_in_per_1m) > 0 && Number(b.llm_out_per_1m) > 0) {
      // 缓存单价可以是 0（等于不给缓存优惠），所以只看有没有配，不要求 > 0
      const cache = Number(b.llm_cache_in_per_1m);
      this.llm.price = { in_per_1m: Number(b.llm_in_per_1m), out_per_1m: Number(b.llm_out_per_1m), cache_in_per_1m: Number.isFinite(cache) && cache >= 0 ? cache : 0.003 };
    }
  }

  /** 试抓一个信息源（不写库）。X、Reddit 与营销源经 Glasser，花费记到 usage（source 固定 sample）；其余类型试抓不花钱。 */
  async sampleSource(s: Source, cap = 10): Promise<Mention[]> {
    if (s.type === 'ugc_search' || s.type === 'ugc_creator') {
      return (await this.ugcCollect.sample(s, cap)).map((p) => mention({ platform: p.platform, external_id: p.external_id, title: p.title, text: p.text, url: p.url, author: p.author,
        published_at: p.published_at ?? new Date(0), metrics: p.metrics as Record<string, number> }));
    }
    if (s.type === 'opp_search') {
      return (await this.opp.sample(s, cap)).map((p) => mention({ platform: 'reddit', external_id: p.external_id, community: p.community, title: p.title, text: p.text, url: p.url, author: p.author, published_at: p.published_at,
        metrics: { comments: p.comments } }));
    }
    if (s.type === 'ugc_ads') throw new Error('竞品广告源不支持试抓：保存后手动运行 ugc_collect 看结果');
    if (s.type === 'x_search' || s.type === 'x_account' || s.type === 'reddit_subreddit' || s.type === 'reddit_keyword') {
      const [items, charge] = s.type.startsWith('x_') ? await this.x.sample(s, cap) : await this.reddit.sample(s, cap);
      await this.store.recordUsage({ provider: 'glasser', source: 'sample', brand: s.product, records: items.length, newRecords: 0, runId: `sample-${Date.now().toString(36)}`, costUsd: charge, dataset: s.dataset });
      return items;
    }
    if (s.type === 'monid') {
      const [items, charge] = await this.monid.sample(s, cap);
      await this.store.recordUsage({ provider: 'glasser', source: 'sample', brand: s.product, records: items.length, newRecords: 0, runId: `sample-${Date.now().toString(36)}`, costUsd: charge, dataset: s.dataset });
      return items;
    }
    return this.free.sample(s, cap);
  }
}

async function safe<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try { return await fn(); } catch (e) { return { error: `${(e as Error).name}: ${String((e as Error).message).slice(0, 300)}` }; }
}
