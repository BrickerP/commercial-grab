// 管线：采集 → 打标 → 归并 → 简报 → 复盘。每一步都是一条 tasks 记录；一个源挂了不影响其它源。
// hourly：自家产品的 X 源 + 收 Bright Data 快照 + 打标 + 归并。
// daily：全部每日源（X 竞品 / 官号、HN、PH、更新页）+ 打标 + 归并。
// reddit：Reddit 走免费 RSS，每分钟只能请求一次，一轮要跑半小时左右，所以单独成任务，不挡每日采集；入库后由下一轮 hourly 打标。
// morning：收快照 + 打标 + 归并 + 话题去重 + 日报 + 近 7 天简报 + 复盘。
import { PROMPT_VERSION, SOURCE_PROVIDER } from '@medo-radar/shared';
import { Injectable, Logger } from '@nestjs/common';
import type { Source } from '@medo-radar/shared';
import { BrightDataService } from '../collectors/brightdata.service';
import { FreeSourcesService } from '../collectors/free-sources.service';
import { RedditRssService, fallbackCap } from '../collectors/reddit-rss.service';
import { XService } from '../collectors/x.service';
import { DigestService } from '../digest/digest.service';
import { LabelingService } from '../labeling/labeling.service';
import { LlmService } from '../llm/llm.service';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';
import { ReviewService } from '../review/review.service';
import { StrategyService } from '../strategy/strategy.service';
import { TopicsService } from '../topics/topics.service';
import { TasksService } from './tasks.service';

@Injectable()
export class PipelineService {
  private readonly log = new Logger('pipeline');
  constructor(private readonly tasks: TasksService, private readonly strategy: StrategyService, private readonly x: XService, private readonly bd: BrightDataService, private readonly free: FreeSourcesService, private readonly reddit: RedditRssService,
    private readonly labeling: LabelingService, private readonly topics: TopicsService, private readonly digest: DigestService, private readonly review: ReviewService, private readonly llm: LlmService, private readonly store: StoreService) {}

  private async step<T>(kind: string, trigger: string, input: unknown, fn: () => Promise<T>): Promise<T | { error: string }> {
    try { return (await this.tasks.run(kind, trigger, input, fn)).output; } catch (e) { this.log.warn(`${kind} 失败: ${(e as Error).message}`); return { error: String((e as Error).message).slice(0, 300) }; }
  }

  /** 采集一批信息源（按类型分发），每个源独立失败。 */
  async collectSources(sources: Source[]): Promise<Record<string, unknown>> {
    const res: Record<string, unknown> = {};
    const has = (t: string) => sources.some((s) => s.type === t);
    if (has('x_search') || has('x_account')) res.x = await safe(() => this.x.runSources(sources));
    if (has('hn_query')) res.hn = await safe(() => this.free.runHn(sources));
    if (has('producthunt')) res.producthunt = await safe(() => this.free.runProductHunt(sources.find((s) => s.type === 'producthunt')));
    if (has('changelog') || has('feed')) res.pages = await safe(() => this.free.runPages(sources));
    return res;
  }

  /**
   * Reddit：先走免费 RSS；RSS 已经连续 24 小时拿不到任何内容时，这一轮改由 Bright Data 兜底
   * （条数上限按各源近 7 天的真实新帖量给，快照由 hourly 的 bd_collect 收）。comments=true 的那一轮顺带抓评论。
   */
  async collectReddit(sources: Source[], comments: boolean): Promise<Record<string, unknown>> {
    const reddit = sources.filter((s) => s.type === 'reddit_subreddit' || s.type === 'reddit_keyword');
    if (!reddit.length) return { skipped: 'no reddit source' };
    const res: Record<string, unknown> = { rss: await safe(() => this.reddit.runPosts(reddit)) };
    if (await this.reddit.rssDown()) {
      const daily = await this.reddit.dailyNew();
      const caps = Object.fromEntries(reddit.map((s) => [s.id, fallbackCap(daily[s.id], s.cap)]));
      res.fallback = 'brightdata';
      res.reddit_trigger = await safe(() => this.bd.triggerRedditPosts(reddit, undefined, caps));
      if (comments) res.reddit_comments = await safe(() => this.bd.triggerRedditComments());
    } else if (comments) res.reddit_comments = await safe(() => this.reddit.runComments());
    return res;
  }

  async redditRun(comments: boolean, trigger = 'schedule'): Promise<Record<string, unknown>> {
    return { collect: await this.step('collect_reddit', trigger, { comments }, async () => this.collectReddit(await this.strategy.sources(), comments)) };
  }

  async hourly(trigger = 'schedule'): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    await this.syncLlmPrice();
    out.collect = await this.step('collect_hourly', trigger, {}, async () => {
      const sources = await this.strategy.sources(true, 'hourly');
      const r = await this.collectSources(sources);
      r.bd_collect = await safe(() => this.bd.collect());
      return r;
    });
    out.label = await this.step('label', trigger, {}, () => this.labeling.labelPending());
    out.cluster = await this.step('cluster', trigger, {}, () => this.topics.clusterPending());
    return out;
  }

  async daily(trigger = 'schedule'): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    await this.syncLlmPrice();
    out.collect = await this.step('collect_daily', trigger, {}, async () => {
      const sources = await this.strategy.sources(true, 'daily');
      return this.collectSources(sources);
    });
    out.label = await this.step('label', trigger, {}, () => this.labeling.labelPending());
    out.cluster = await this.step('cluster', trigger, {}, () => this.topics.clusterPending());
    return out;
  }

  async morning(trigger = 'schedule'): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    await this.syncLlmPrice();
    // 早上先把夜里到的快照收掉再写简报
    out.collect = await this.step('collect_hourly', trigger, { morning: true }, async () => ({ bd_collect: await safe(() => this.bd.collect()) }));
    out.label = await this.step('label', trigger, {}, () => this.labeling.labelPending());
    out.cluster = await this.step('cluster', trigger, {}, () => this.topics.clusterPending());
    out.consolidate = await this.step('consolidate', trigger, {}, () => this.topics.consolidate()); // 写简报前先把重复话题并掉，简报里的计数才有意义
    out.digest = await this.step('digest', trigger, {}, () => this.digest.build('daily'));
    out.weekly = await this.step('weekly_digest', trigger, {}, () => this.digest.build('weekly')); // 近 7 天简报每天滚动更新
    out.review = await this.step('review', trigger, {}, () => this.review.run());
    out.audit = await this.step('audit', trigger, {}, () => this.review.audit()); // 每天抽检热点的标题与原文是否相符
    return out;
  }

  /** 手动跑单步。 */
  async runOne(kind: string, by: string, params: Record<string, unknown> = {}, opts: { detached?: boolean } = {}): Promise<{ run_id: string; output: unknown; detached?: boolean }> {
    const trigger = `manual:${by}`;
    await this.syncLlmPrice();
    const run = <T>(fn: () => Promise<T>) => this.tasks.run(kind, trigger, params, fn, opts);
    switch (kind) {
      case 'collect_hourly': return run(async () => { const r = await this.collectSources(await this.strategy.sources(true, 'hourly')); r.bd_collect = await safe(() => this.bd.collect()); return r; });
      case 'collect_daily': return run(async () => {
        const all = await this.strategy.sources(true, 'daily');
        const sources = params.source_id ? all.filter((s) => s.id === params.source_id) : params.type ? all.filter((s) => s.type === params.type) : all;
        return this.collectSources(sources);
      });
      case 'collect_reddit': return run(async () => {
        const all = await this.strategy.sources();
        return this.collectReddit(params.source_id ? all.filter((s) => s.id === params.source_id) : all, Boolean(params.comments ?? true));
      });
      case 'label': return run(() => this.labeling.labelPending(params.max_batches ? Number(params.max_batches) : undefined));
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
      case 'audit': return run(() => this.review.audit(params.days ? Number(params.days) : 2, params.sample ? Math.min(60, Number(params.sample)) : 20));
      case 'pipeline': return run(async () => ({ label: await this.labeling.labelPending(), cluster: await this.topics.clusterPending() }));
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

  /** 试抓一个信息源（不写库）。 */
  /** X 的试抓按条收费，记到 usage 里，provider 按类型、source 固定 sample；其余类型的试抓不花钱。 */
  async recordSampleCost(s: Source, n: number): Promise<void> {
    const b = await this.strategy.budget();
    const provider = SOURCE_PROVIDER[s.type];
    const cost = provider === 'x_api' ? n * Number(b.x_price_per_post) : 0;
    await this.store.recordUsage(provider, 'sample', s.product, n, 0, `sample-${Date.now().toString(36)}`, cost, '');
  }
  async sampleSource(s: Source, cap = 10): Promise<Mention[]> {
    if (s.type === 'x_search' || s.type === 'x_account') return this.x.sample(s, cap);
    if (s.type === 'reddit_subreddit' || s.type === 'reddit_keyword') return this.reddit.sample(s, cap);
    return this.free.sample(s, cap);
  }
}

async function safe<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try { return await fn(); } catch (e) { return { error: `${(e as Error).name}: ${String((e as Error).message).slice(0, 300)}` }; }
}
