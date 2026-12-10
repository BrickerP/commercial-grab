// 流水线：每条定时流水线是一个外层任务（pipe_*），里面每一步是一条 tasks 记录；一个源、一步挂了不影响其它的。时刻表与补跑见 schedule.ts。
// daily：全部「每天 1 次」的源 → 打标 → 线索判定与复核（含建联草稿、合并去重）→ 能力与政策变更建议。
// community：「每天 4 轮」的源（Source.schedule = 'community'）→ 打标 → 线索判定与复核；07:00 那一轮顺带抓已判有用帖子的评论，供 09:00 简报用。
// morning：等 07:00 那轮跑完 → 补打标、补判定 → 话题归并与去重 → 卡片（含新兴竞品）→ 产品建议。
// digest：每日简报 → 质检 → 重算信源状态与额度。weekly、review、backup 各是一步。
// 每轮采集先问信源状态（sources/source-state.service）：失效的源跳过、付费源按当日额度抓。
import { PROMPT_VERSION, UGC_PLATFORMS, type Source, type UgcPlatform } from '@medo-radar/shared';
import { Injectable, Logger } from '@nestjs/common';
import { FreeSourcesService } from '../collectors/free-sources.service';
import { RedditService } from '../collectors/reddit.service';
import { XService } from '../collectors/x.service';
import { DigestService } from '../digest/digest.service';
import { IntelJobsService } from '../intel/intel-jobs.service';
import { LabelingService } from '../labeling/labeling.service';
import { LeadJudgeService } from '../leads/lead-judge.service';
import { LlmService, pricesFromBudget } from '../llm/llm.service';
import { UgcCollectService } from '../marketing/ugc-collect.service';
import { UgcCurateService } from '../marketing/ugc-curate.service';
import { StoreService } from '../mentions/store.service';
import { mention, type Mention } from '../mentions/types';
import { OppService } from '../opportunities/opp.service';
import { ReviewService } from '../review/review.service';
import { SourceStateService } from '../sources/source-state.service';
import { SEED_BATCHES } from '../strategy/defaults';
import { StrategyService } from '../strategy/strategy.service';
import { TopicsService } from '../topics/topics.service';
import { WeeklyService } from '../weekly/weekly.service';
import { BackupService } from './backup.service';
import { bjAt, lastSlot, pipelineSpec, type PipelineName } from './schedule';
import { TaskBusyError, TasksService } from './tasks.service';

/** 情报类的源：线索与产品情报两个数据集都按这个时刻表采。 */
const COLLECT_DATASETS = ['product_intel', 'leads'] as const;
const isReddit = (s: Source) => s.type === 'reddit_subreddit' || s.type === 'reddit_keyword';
const isCommunity = (s: Source) => String(s.schedule) === 'community';
/** 外层任务里哪些步失败了要让整条流水线记失败（补跑会在 30 分钟后重跑）：当天只出一次的产物。采集、打标、判定没跑完的，下一轮会接着处理，不必重跑。 */
const CRITICAL: Partial<Record<PipelineName, string[]>> = { morning: ['cards', 'suggest'], digest: ['digest'] };

type StepOut = Record<string, unknown>;
type RunOut = { run_id: string; output: unknown; detached?: boolean };

@Injectable()
export class PipelineService {
  private readonly log = new Logger('pipeline');
  constructor(private readonly tasks: TasksService, private readonly strategy: StrategyService, private readonly x: XService, private readonly free: FreeSourcesService, private readonly reddit: RedditService,
    private readonly labeling: LabelingService, private readonly topics: TopicsService, private readonly digest: DigestService, private readonly review: ReviewService, private readonly llm: LlmService, private readonly store: StoreService, private readonly sourceState: SourceStateService, private readonly weekly: WeeklyService,
    private readonly leadJudge: LeadJudgeService, private readonly intel: IntelJobsService, private readonly backup: BackupService,
    private readonly ugcCollect: UgcCollectService, private readonly ugcCurate: UgcCurateService, private readonly opp: OppService) {}

  /** 等待间隔，测试里替换成不等。 */
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  /**
   * 跑一步。同种任务正在跑（手动触发的、或上一条流水线还没跑完的）就等它结束再跑，最多等 maxWaitMs；
   * 失败只记在输出里，不打断后面的步骤。fn 拿到这一步自己的 run_id。
   */
  private async step<T>(kind: string, trigger: string, input: unknown, fn: (runId: string) => Promise<T>, maxWaitMs = 3 * 3600_000): Promise<T | { error: string }> {
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      try { return (await this.tasks.run(kind, trigger, input, (s) => fn(s.runId))).output; } catch (e) {
        if (e instanceof TaskBusyError && Date.now() < deadline) { await this.sleep(30_000); continue; }
        this.log.warn(`${kind} 失败: ${(e as Error).message}`);
        return { error: String((e as Error).message).slice(0, 300) };
      }
    }
  }

  /** 外层任务：先同步单价、补出厂名单，再跑各步；CRITICAL 里的步失败时整条记失败（各步输出照样写在 error 里）。 */
  private pipe(name: PipelineName, trigger: string, body: (out: StepOut) => Promise<void>, opts: { detached?: boolean } = {}): Promise<RunOut> {
    return this.tasks.run(pipelineSpec(name).kind, trigger, {}, async () => {
      const out: StepOut = {};
      await this.syncLlmPrice();
      await this.seedOnce();   // 启动时没补成（库抖了一下）就在这里再试：打标要用上补齐后的名单；补过了只多读一次状态
      await body(out);
      const failed = (CRITICAL[name] ?? []).filter((k) => isErr(out[k]));
      if (failed.length) throw new Error(`${failed.join('、')} 失败：${JSON.stringify(out).slice(0, 800)}`);
      return out;
    }, opts);
  }

  /**
   * 跑一条定时流水线（调度器与手动触发都走这里）。多步的流水线同步占住 pipe_* 的锁再开始第一次 await，
   * 调度器同一轮里先后启动的流水线（比如补跑时 morning 与 digest 一起到期）据此看得到谁在跑。
   */
  run(name: PipelineName, trigger: string, opts: { detached?: boolean } = {}): Promise<RunOut> {
    switch (name) {
      case 'daily': return this.pipe(name, trigger, async (out) => {
        out.collect = await this.step('collect_daily', trigger, {}, async () => this.collectSources((await this.roundSources()).daily));
        out.label = await this.step('label', trigger, {}, () => this.labeling.labelPending());
        out.leads = await this.step('lead_judge', trigger, {}, (runId) => this.leadJudge.run({ runId }));
        out.capability_diff = await this.step('capability_diff', trigger, {}, (runId) => this.intel.capabilityDiff({ runId }));
      }, opts);
      case 'community': return this.pipe(name, trigger, async (out) => {
        const comments = lastSlot(pipelineSpec('community'), new Date())?.getTime() === bjAt(new Date(), 7).getTime();
        out.collect = await this.step('collect_community', trigger, { comments }, async () => this.collectSources((await this.roundSources()).community, { comments }));
        out.label = await this.step('label', trigger, {}, () => this.labeling.labelPending());
        out.leads = await this.step('lead_judge', trigger, {}, (runId) => this.leadJudge.run({ runId }));
      }, opts);
      case 'morning': return this.pipe(name, trigger, async (out) => {
        // 等 07:00 那轮社区跑完再用它的数据：最多等到 08:20；补跑（过了 08:20 才开始）时最多等 20 分钟
        const start = Date.now();
        out.waited_ms = await this.waitIdle(['pipe_community'], Math.max(bjAt(new Date(), 8, 20).getTime(), start + 20 * 60_000) - start, 30_000);
        // 09:00 前要跑完：前一轮的打标、判定还占着锁时只等 20 分钟
        const wait = 20 * 60_000;
        out.label = await this.step('label', trigger, {}, () => this.labeling.labelPending(), wait);
        out.leads = await this.step('lead_judge', trigger, {}, (runId) => this.leadJudge.run({ runId }), wait);
        out.cluster = await this.step('cluster', trigger, {}, () => this.topics.clusterPending(), wait);
        out.consolidate = await this.step('consolidate', trigger, {}, () => this.topics.consolidate(), wait);
        out.cards = await this.step('cards', trigger, {}, (runId) => this.intel.cards({ runId }), wait);
        out.suggest = await this.step('suggest', trigger, {}, (runId) => this.intel.suggest({ runId }), wait);
      }, opts);
      case 'digest': return this.pipe(name, trigger, async (out) => {
        out.morning = await this.ensureMorning(trigger);
        out.digest = await this.step('digest', trigger, {}, () => this.digest.build());
        out.audit = await this.step('audit', trigger, {}, () => this.review.audit());   // 每天抽检热点的标题与原文是否相符
        out.source_state = await this.step('source_state', trigger, {}, () => this.sourceState.refresh());   // 最后重算：用上这一轮刚打完的标签，算出今天各付费源的额度
      }, opts);
      case 'weekly': return (async () => {
        // 周一 09:00 与每日简报同时到期：简报先占住 pipe_digest，这里等它出完再写周报
        if (this.tasks.isRunning('pipe_digest')) await this.waitIdle(['pipe_digest'], 2 * 3600_000, 30_000);
        await this.syncLlmPrice();
        return this.tasks.run('weekly_report', trigger, {}, () => this.weekly.build({ by: 'system' }), opts);
      })();
      case 'review': return this.syncLlmPrice().then(() => this.tasks.run('review', trigger, {}, () => this.review.run(), opts));
      case 'backup': return this.tasks.run('backup', trigger, {}, () => this.backup.run(), opts);
    }
  }

  /** 补跑 digest 前，当天该跑的 morning 还没跑过就先跑；正在跑就等它（最多 1 小时）。 */
  private async ensureMorning(trigger: string): Promise<unknown> {
    if (this.tasks.isRunning('pipe_morning')) return { waited_ms: await this.waitIdle(['pipe_morning'], 3600_000, 30_000) };
    const slot = lastSlot(pipelineSpec('morning'), new Date());
    if (!slot) return { skipped: '今天还没到 08:00' };
    if ((await this.tasks.runsSince(['pipe_morning'], slot)).length) return { skipped: '今天已跑过' };
    try { return (await this.run('morning', trigger)).output; } catch (e) { return { error: String((e as Error).message).slice(0, 300) }; }
  }

  /** 这一轮要采的源：线索与产品情报两个数据集里启用的源，schedule = 'community' 的进社区轮，其余进 daily。 */
  private async roundSources(): Promise<{ daily: Source[]; community: Source[] }> {
    const all = (await Promise.all(COLLECT_DATASETS.map((d) => this.strategy.sources(d)))).flat();
    return { daily: all.filter((s) => !isCommunity(s)), community: all.filter(isCommunity) };
  }

  /**
   * 采集一批信息源（按类型分发），每个源独立失败。
   * force：手动指定了源或类型时用，不按健康状态跳过（刚修好的源不用等到周一），额度照常。comments：Reddit 顺带抓已判有用帖子的评论。
   */
  async collectSources(all: Source[], opts: { force?: boolean; comments?: boolean } = {}): Promise<Record<string, unknown>> {
    const res: Record<string, unknown> = {};
    const plan = await this.sourceState.plan(all, new Date(), opts.force);
    const sources = plan.run;
    if (Object.keys(plan.skipped).length) res.skipped = plan.skipped;
    const has = (t: string) => sources.some((s) => s.type === t);
    if (has('x_search') || has('x_account')) res.x = await safe(() => this.x.runSources(sources, undefined, plan.quota));
    if (has('hn_query')) res.hn = await safe(() => this.free.runHn(sources));
    if (has('producthunt')) res.producthunt = await safe(() => this.free.runProductHunt(sources.find((s) => s.type === 'producthunt')));
    if (has('changelog') || has('feed')) res.pages = await safe(() => this.free.runPages(sources));
    if (sources.some(isReddit)) res.reddit = await safe(() => this.reddit.runPosts(sources.filter(isReddit)));
    if (opts.comments) res.reddit_comments = await safe(() => this.reddit.runComments());
    return res;
  }

  /**
   * 出厂名单每个批次在每个环境只自动补一次，在定时任务开始之前做完。
   * 必须抢在第一轮打标之前：提示词换版会让近 7 天的内容重新打标，名单没补齐就打，新产品的内容会按旧名单落成「其他」，而且已是新版本、不会再重打。
   * 之后人删掉的不会被加回来；需要重补时手动运行 seed_defaults。能力基线与平台政策由 IntelJobsService.seedBaseline 自己保证每个环境只写一次。
   */
  async seedOnce(): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const b of SEED_BATCHES) {
      if ((await this.store.getState<{ at?: string }>('seed', b.id, {})).at) { out[b.id] = { skipped: 'already seeded' }; continue; }
      const r = await this.step('seed_defaults', 'boot', { batch: b.id }, () => this.strategy.seedDefaults('system', b.sources, b.products));
      if (!isErr(r)) await this.store.setState('seed', b.id, { at: new Date().toISOString() });
      out[b.id] = r;
    }
    out.baseline = await safe(() => this.intel.seedBaseline());
    return out;
  }

  /** 等这几类任务都不在跑（连续两次看到空闲，跨过两步之间的空档），最多等 maxMs；返回等了多久。 */
  async waitIdle(kinds: string[], maxMs = 3 * 3600_000, stepMs = 60_000): Promise<number> {
    const busy = () => kinds.some((k) => this.tasks.isRunning(k));
    let waited = 0;
    while (waited < maxMs) {
      if (!busy()) { await this.sleep(5_000); if (!busy()) return waited; }
      await this.sleep(stepMs); waited += stepMs;
    }
    return waited;
  }

  /** 手动跑单步或整条流水线（pipe_*）。 */
  async runOne(kind: string, by: string, params: Record<string, unknown> = {}, opts: { detached?: boolean } = {}): Promise<RunOut> {
    const trigger = `manual:${by}`;
    if (kind.startsWith('pipe_')) {
      const name = kind.slice(5) as PipelineName;
      if (!['daily', 'community', 'morning', 'digest'].includes(name)) throw new Error(`未知任务 ${kind}`);
      return this.run(name, trigger, opts);
    }
    await this.syncLlmPrice();
    await this.seedOnce();   // 启动时没补成（库抖了一下）就在这里再试：打标要用上补齐后的名单；补过了只多读一次状态
    const run = <T>(fn: (runId: string) => Promise<T>) => this.tasks.run(kind, trigger, params, (s) => fn(s.runId), opts);
    const pick = (all: Source[]) => params.source_id ? all.filter((s) => s.id === params.source_id) : params.type ? all.filter((s) => s.type === params.type) : all;
    const force = Boolean(params.source_id || params.type || params.force);
    switch (kind) {
      case 'collect_daily': return run(async () => this.collectSources(pick((await this.roundSources()).daily), { force }));
      case 'collect_community': return run(async () => this.collectSources(pick((await this.roundSources()).community), { force, comments: Boolean(params.comments) }));
      case 'collect_reddit': return run(async () => {
        const { daily, community } = await this.roundSources();
        return this.collectSources(pick([...daily, ...community].filter(isReddit)), { force, comments: Boolean(params.comments ?? true) });
      });
      case 'label': return run(() => (params.missed ? this.labeling.relabelMissed(params.days ? Number(params.days) : undefined) : this.labeling.labelPending(params.max_batches ? Number(params.max_batches) : undefined)));   // missed：把近几天模型漏判的补判一遍
      case 'lead_judge': return run((runId) => this.leadJudge.run({ runId, days: params.days ? Number(params.days) : undefined, limit: params.limit ? Number(params.limit) : undefined }));
      case 'cluster': return run(() => this.topics.clusterPending('agent:cluster', params.max_batches ? Number(params.max_batches) : 40));
      case 'consolidate': return run(() => this.topics.consolidate(`agent:consolidate`, params.per_kind ? Math.min(400, Number(params.per_kind)) : 350));
      case 'cards': return run((runId) => this.intel.cards({ runId, days: params.days ? Number(params.days) : undefined }));
      case 'suggest': return run((runId) => this.intel.suggest({ runId }));
      case 'capability_diff': return run((runId) => this.intel.capabilityDiff({ runId }));
      case 'digest': return run(() => this.digest.build(params.day ? String(params.day) : undefined, by));
      case 'review': return run(() => this.review.run(`agent:review`, params.days ? Number(params.days) : 7));
      case 'audit': return run(() => this.review.audit(params.days ? Number(params.days) : 2, params.sample ? Math.min(60, Number(params.sample)) : 20));
      case 'weekly_report': return run(() => this.weekly.build({ weekStart: params.week_start ? String(params.week_start) : undefined, force: Boolean(params.force), by }));
      case 'backup': return run(() => this.backup.run());
      case 'backfill': return run(async (runId) => {
        const days = Math.min(90, Math.max(1, Number(params.days) || 30));
        // TODO(采集块)：接上采集块的 backfill(runId, days)（各源按 days 回看历史并入库），接上后删掉下面这行占位；打标与线索判定照常跟在后面
        const collect: unknown = { skipped: '回灌采集还没接入' };
        return { days, collect, label: await this.labeling.labelPending(), leads: await this.leadJudge.run({ runId, days }) };
      });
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
      case 'source_state': return run(() => this.sourceState.refresh());
      case 'seed_defaults': return run(() => this.strategy.seedDefaults(by, SEED_BATCHES.flatMap((b) => b.sources)));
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
    this.llm.prices = pricesFromBudget(await this.strategy.budget());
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
    return this.free.sample(s, cap);
  }
}

function isErr(v: unknown): boolean {
  return Boolean(v && typeof v === 'object' && 'error' in v);
}

async function safe<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try { return await fn(); } catch (e) { return { error: `${(e as Error).name}: ${String((e as Error).message).slice(0, 300)}` }; }
}
