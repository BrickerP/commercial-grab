// 流水线：每条定时流水线是一个外层任务（pipe_*），里面每一步是一条 tasks 记录；一个源、一步挂了不影响其它的。时刻表与补跑见 schedule-v2.ts。
// daily：每日来源 → 商机检索、调查和复盘 → 产品情报打标与能力建议。
// community：四轮社区增量 → 商机检索 → 续查商机与产品情报分别执行 → 汇总状态。
// digest：每日简报 → 质检 → 重算信源状态与额度。weekly、review、backup 各是一步。
// 每轮采集先问信源状态（sources/source-state.service）：失效的源跳过、付费源按当日额度抓。
import { COLLECT_DATASETS, PROMPT_VERSION, SOURCE_PROVIDER, SourceTestSchema, TASK_KINDS, type Source, type TaskKind } from '@medo-radar/shared';
import { Injectable, Logger } from '@nestjs/common';
import { AdsService } from '../ads/ads.service';
import { BackfillService } from '../collectors/backfill.service';
import { FreeSourcesService, isWizstarOfficialPage } from '../collectors/free-sources.service';
import { MonidService } from '../collectors/monid-client';
import { paidPreview } from '../collectors/source-payment';
import { PurseService } from '../sources/purse.service';
import { MonidCollectService } from '../collectors/monid.service';
import { newRunId } from '../common/util';
import { RedditService } from '../collectors/reddit.service';
import { XService } from '../collectors/x.service';
import { DigestService } from '../digest/digest.service';
import { IntelJobsService } from '../intel/intel-jobs.service';
import { LabelingService } from '../labeling/labeling.service';
import { DiscoveryService } from '../discovery/discovery.service';
import { LeadJudgeService } from '../leads/lead-judge.service';
import { LlmService, pricesFromBudget } from '../llm/llm.service';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';
import { ReviewService } from '../review/review.service';
import { SourceStateService } from '../sources/source-state.service';
import { SEED_BATCHES } from '../strategy/defaults';
import { StrategyService, validateSource } from '../strategy/strategy.service';
import { TopicsService } from '../topics/topics.service';
import { WeeklyService } from '../weekly/weekly.service';
import { BackupService } from './backup.service';
import { Optional } from '@nestjs/common';
import { LessonsService } from '../lessons/lessons.service';
import { applyLessonOps, type Lesson } from '../lessons/lessons.rules';
import { LeadStore } from '../leads/lead.store';
import { OutreachService } from '../leads/outreach.service';
import { intake } from '../leads/outreach.queue';
import { ACTIVE_DAYS } from '../leads/outreach.rules';
import { bjAt, bjDate } from './schedule';
import { lastSlotV2, nextSlotV2, PendingFollowupTracker, PIPELINES_V2, pipelineV2Spec, type OutreachHistoryBatch, type PipelineV2Name } from './schedule-v2';
import { TaskBusyError, TasksService, type QueuedTask } from './tasks.service';

const isReddit = (s: Source) => s.type === 'reddit_subreddit' || s.type === 'reddit_keyword';
const isCommunity = (s: Source) => String(s.schedule) === 'community';
type StepOut = Record<string, unknown>;
type RunOut = { run_id: string; output: unknown; detached?: boolean };
/** detached：写完「运行中」就返回；runId：沿用排队那一行的 run_id。 */
type RunOpts = { detached?: boolean; runId?: string };
type PreviewInput = Pick<Source, 'type' | 'dataset' | 'params' | 'cap' | 'product' | 'language'>;

/** 回采的天数、数据集、唯一来源与随后调查的窗口。 */
function backfillPlan(params: Record<string, unknown>) {
  const days = params.days === undefined ? 30 : params.days;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 90) throw new Error('回采天数须为 1 至 90 的整数');
  const dataset = COLLECT_DATASETS.find((id) => id === params.dataset);
  if (params.dataset !== undefined && !dataset) throw new Error('回采必须指定可采集的数据集');
  const ids = new Set(Array.isArray(params.source_ids) ? params.source_ids : []);
  const targets = [params.source, params.source_id, ...ids].filter((id) => id !== undefined);
  if (targets.length > 1 || targets.some((id) => typeof id !== 'string' || !id.trim())) throw new Error('请一次指定一个回采来源');
  const window = { days: Math.min(days, ACTIVE_DAYS), limit: params.limit === undefined ? 500 : params.limit };
  intake(window, []);
  return { days, dataset, source: targets[0] as string | undefined, window };
}

/**
 * 手动运行的参数校验。网页提交时不合法直接返回 400，不排进队列；worker 执行前再查一次，排队期间换了版本也不会带着坏参数跑。
 * 要到运行时才知道的条件（例如重新归并前还有没打标的内容）仍在任务里查，失败记在任务上。
 */
export function checkRunParams(kind: string, params: Record<string, unknown>): void {
  if (!(TASK_KINDS as readonly string[]).includes(kind)) throw new Error(`未知任务 ${kind}`);
  if (kind.startsWith('pipe_')) {
    if (!PIPELINES_V2.some((p) => p.kind === kind)) throw new Error(`未知任务 ${kind}`);
    return;
  }
  const ids = params.source_ids;
  if (ids !== undefined && (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === 'string' && id.trim()))) {
    throw new Error('source_ids 必须是非空信源 ID 列表');
  }
  if (kind === 'outreach') intake(params);
  if (kind === 'backfill') backfillPlan(params);
  if (kind === 'lead_enrich' && params.repair_contacts !== true && params.drafts_only !== true) {
    throw new Error('请明确选择档案联系方式清理或历史缺失草稿修复。商机调查统一使用 outreach');
  }
}

/** 试抓的信源：网页只传类型、归属和参数，其余字段补占位值。 */
export function previewSource(source: PreviewInput): Source {
  return { id: 'test', name: 'test', enabled: true, schedule: 'daily', note: '', added_by: '', added_at: '', ...source };
}

/** 试抓前的校验，网页提交时先查一遍，不合法的不排进队列。返回这次最多取几条。 */
export function previewLimit(s: Source, cap = 10): number {
  const bad = validateSource(s);
  if (bad) throw new Error(bad);
  if (s.type === 'ugc_ads') throw new Error('竞品广告源不支持试抓');
  const limit = Math.min(10, cap, s.cap || 10);
  if (!Number.isInteger(limit) || limit < 1) throw new Error('预览条数无效');
  return limit;
}

@Injectable()
export class PipelineService {
  private readonly log = new Logger('pipeline');
  private readonly followup = new PendingFollowupTracker();
  constructor(private readonly tasks: TasksService, private readonly strategy: StrategyService, private readonly x: XService, private readonly free: FreeSourcesService, private readonly reddit: RedditService,
    private readonly labeling: LabelingService, private readonly topics: TopicsService, private readonly digest: DigestService, private readonly review: ReviewService, private readonly llm: LlmService, private readonly store: StoreService, private readonly sourceState: SourceStateService, private readonly weekly: WeeklyService,
    private readonly leadJudge: LeadJudgeService, private readonly intel: IntelJobsService, private readonly backup: BackupService,
    private readonly ads: AdsService, private readonly monidCollect: MonidCollectService, private readonly backfillSvc: BackfillService, private readonly outreach: OutreachService, private readonly discovery: DiscoveryService,
    private readonly monid: MonidService, private readonly purse: PurseService, @Optional() private readonly lessonsSvc?: LessonsService, @Optional() private readonly leadStore?: LeadStore) {}

  /** 等待间隔，测试里替换成不等。 */
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  /**
   * 跑一步。同种任务正在跑（手动触发的、或上一条流水线还没跑完的）就等它结束再跑，最多等 maxWaitMs；
   * 失败只记在输出里，不打断后面的步骤。fn 拿到这一步自己的 run_id。
   */
  /**
   * 跑一步。若同种任务正被另一轮占用，记一次「待续」并等待；占用方结束后若仍有待续会自动补跑一次（最多连补 2 次防抖）。
   */
  private async step<T>(kind: string, trigger: string, input: unknown, fn: (runId: string) => Promise<T>, maxWaitMs = 3 * 3600_000): Promise<T | { error: string }> {
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      try {
        let out = (await this.tasks.run(kind, trigger, input, (s) => fn(s.runId))).output;
        // 刚刚跑的时候若有另一轮标记了待续，再补跑一轮把期间新入库的数据消化掉
        let extra = 0;
        while (this.followup.consume(kind) && extra < 2) {
          extra++;
          out = (await this.tasks.run(kind, `${trigger}:followup`, input, (s) => fn(s.runId))).output;
        }
        return out;
      } catch (e) {
        if (e instanceof TaskBusyError) {
          // 调查的等待方已经会在新业务日和新策略下接着查。持有者不应再用旧时段重复发放一轮额度。
          if (kind !== 'outreach') this.followup.mark(kind);
          if (Date.now() < deadline) { await this.sleep(30_000); continue; }
        }
        this.log.warn(`${kind} 失败: ${(e as Error).message}`);
        return { error: String((e as Error).message).slice(0, 300) };
      }
    }
  }

  /** 日报生成失败时整轮转入定时重试，采集与调查的单步错误留在输出中供续查。 */
  private pipe(name: PipelineV2Name, trigger: string, body: (out: StepOut) => Promise<void>, opts: RunOpts = {}): Promise<RunOut> {
    return this.tasks.run(pipelineV2Spec(name).kind, trigger, {}, async () => {
      const out: StepOut = {};
      await this.syncLlmPrice();
      await this.seedOnce();   // 启动时没补成（库抖了一下）就在这里再试：打标要用上补齐后的名单；补过了只多读一次状态
      await body(out);
      if (name === 'digest' && isErr(out.digest)) throw new Error(`digest 失败：${JSON.stringify(out).slice(0, 800)}`);
      return out;
    }, opts);
  }

  /** 商机单独留任务与断点。隔离执行也使用这段生产入口，不跑产品报表或另一套选案逻辑。 */
  async discover(trigger: string, cutoff = new Date(), resume = false, until = Infinity,
    intelligence?: () => Promise<void>): Promise<StepOut> {
    await this.outreach.start();
    const day = bjDate(cutoff);
    const out: StepOut = {};
    const complete = await this.store.getState<{ trialAt?: string } | null>('discovery_complete',day,null);
    const pending = !complete &&
      (!resume || (!this.tasks.isRunning('pipe_daily') && await this.store.getState('discovery_started', day, false)));
    if (pending && !await this.store.getState('discovery_searched', day, false)) {
      out.search = await this.step('discovery_search', trigger, { day }, (id) => this.discovery.search(id, cutoff, until));
    } else if (resume && complete?.trialAt && Date.parse(complete.trialAt) <= cutoff.getTime() &&
      !await this.store.getState('discovery_tested', day, false)) {
      out.search = await this.step('discovery_search', trigger, { day, followup: true },
        (id) => this.discovery.followup(id, cutoff, until));
    }
    const investigation = this.step('outreach', trigger, { day }, (runId) => {
      // 用真实启动时刻分配时间，给下一轮采集留出切换机会。恢复仍使用原有任务、策略及调查额度。
      const start = new Date();
      const deadline = Math.min(until,...(['daily','community'] as const)
        .map((name) => nextSlotV2(pipelineV2Spec(name), start).getTime()));
      const recoveryMins = resume && complete && (trigger === 'schedule' || trigger === 'observation')
        ? pipelineV2Spec('community').retryBackoffMins : undefined;
      return this.outreach.run(runId, {}, day, { deadline, sleep: this.sleep, recoveryMins });
    });
    // 商机开始等待模型时，不应将已采集产品资料的处理推迟几小时。父任务等两条工作都结束才释放锁。
    const [lead, product] = await Promise.allSettled([investigation, intelligence?.()]);
    if (lead.status === 'rejected') throw lead.reason;
    if (product.status === 'rejected') throw product.reason;
    const judged = lead.value;
    out.outreach = judged;
    const incomplete = (s: unknown) => isErr(s) || Number((s as { incomplete?: number } | undefined)?.incomplete) > 0;
    if (pending && Date.now() < until && !incomplete(out.search) && !('error' in judged)) {
      // 复盘只读已落库的决策。未完成键仍然显式上报，并由后续社区轮续查。
      const recovery = judged.recovery;
      out.discovery = await this.step('discovery_review', trigger, { day, recovery }, (id) => this.discovery.review(id, cutoff, recovery, until));
    }
    out.incomplete = ['search','outreach','discovery'].filter((k) => incomplete(out[k]));
    return out;
  }

  /**
   * 跑一条定时流水线（调度器与手动触发都走这里）。多步的流水线同步占住 pipe_* 的锁再开始第一次 await，
   * 调度器同一轮里先后启动的流水线（比如周一的 digest 与 weekly 一起到期）据此看得到谁在跑。
   */
  run(name: PipelineV2Name, trigger: string, opts: RunOpts = {}): Promise<RunOut> {
    switch (name) {
      // 每轮只有一个商机决定。每日结果落库后再单独复盘，不重跑产品打标。
      case 'daily': return this.pipe(name, trigger, async (out) => {
        const cutoff = new Date();
        out.collect = await this.step('collect_daily', trigger, {}, async () => this.collectSources((await this.roundSources()).daily));
        Object.assign(out, await this.discover(trigger, cutoff));
        out.label = await this.step('label', trigger, {}, () => this.labeling.labelPending());
        out.cluster = await this.step('cluster', trigger, {}, () => this.topics.clusterPending());
        out.consolidate = await this.step('consolidate', trigger, {}, () => this.topics.consolidate());
        out.cards = await this.step('cards', trigger, {}, (runId) => this.intel.cards({ runId }));
        out.suggest = await this.step('suggest', trigger, {}, (runId) => this.intel.suggest({ runId }));
        out.capability_diff = await this.step('capability_diff', trigger, {}, (runId) => this.intel.capabilityDiff({ runId }));
        out.source_state = await this.step('source_state', trigger, {}, () => this.sourceState.refresh());
      }, opts);
      case 'community': return this.pipe(name, trigger, async (out) => {
        const now = new Date();
        const comments = lastSlotV2(pipelineV2Spec('community'), now)?.getTime() === bjAt(now, 7).getTime();
        out.collect = await this.step('collect_community', trigger, { comments }, async () => this.collectSources((await this.roundSources()).community, { comments }));
        Object.assign(out, await this.discover(trigger, new Date(), true, Infinity, async () => {
          out.label = await this.step('label', trigger, {}, () => this.labeling.labelPending());
          out.cluster = await this.step('cluster', trigger, {}, () => this.topics.clusterPending());
          out.cards = await this.step('cards', trigger, {}, (runId) => this.intel.cards({ runId }));
          out.suggest = await this.step('suggest', trigger, {}, (runId) => this.intel.suggest({ runId }));
        }));
        out.source_state = await this.step('source_state', trigger, {}, () => this.sourceState.refresh());
      }, opts);
      case 'digest': return this.pipe(name, trigger, async (out) => {
        // 09:00 简报直接取当时库里已有的内容，不等任何一轮采集
        out.digest = await this.step('digest', trigger, {}, () => this.digest.build());
        out.audit = await this.step('audit', trigger, {}, () => this.review.audit());
        out.source_state = await this.step('source_state', trigger, {}, () => this.sourceState.refresh());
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

  /** 调度器发起的显式历史批次：沿用 outreach 的模型、策略和任务锁，不绕过 intake，不另设付费额度。 */
  async runScheduledHistory(plan: OutreachHistoryBatch): Promise<RunOut> {
    const checked = intake({ ...plan });
    const limit = checked.limit;
    if (checked.scope !== 'history' || checked.order !== 'expiry' || limit === undefined) {
      throw new Error('定时历史复核只接受显式天数、条数的临期优先批次');
    }
    const input = { scope: 'history' as const, days: checked.days, limit, order: 'expiry' as const };
    await this.syncLlmPrice();
    return this.tasks.run('outreach', 'schedule:history', input, (s) => this.outreach.run(s.runId, input));
  }

  /** 按量触发经验条目整理（同一范围 ≥5 条且 ≥2 人标注时提炼候选，写入管理员收件箱 proposals，不自动生效）。 */
  async distillLessons(by = 'agent:lessons'): Promise<Record<string, unknown>> {
    if (!this.lessonsSvc || !this.leadStore) return { skipped: 'lessons service unavailable' };
    const [annotations, existingLessons, state, template] = await Promise.all([
      this.leadStore.recentAnnotations(90, 5000),
      this.strategy.lessons(),
      this.store.getState<{ keys?: string[] }>('lessons', 'consumed', {}),
      this.strategy.prompt('lessons'),
    ]);
    const processed = new Set<string>(state.keys ?? []);
    for (const l of existingLessons) for (const k of l.annotation_keys) processed.add(k);
    const out = await this.lessonsSvc.distill({ annotations, processedKeys: processed, existingLessons, promptTemplate: template, llm: this.llm });
    const created: string[] = [];
    const consumedNew: string[] = [];
    for (const c of out.candidates) {
      if (c.kind === 'single_person_hint' || !c.ops.length) continue;
      const nextLessons: Lesson[] = applyLessonOps(existingLessons, c.ops, by, new Date().toISOString());
      const id = await this.strategy.createProposal({
        title: c.title,
        reason: c.reason,
        evidence: `${c.summary}${c.replay ? `｜回放：${c.replay.sample_size} 条，准确率 ${(c.replay.baseline_accuracy * 100).toFixed(1)}% → ${(c.replay.candidate_accuracy * 100).toFixed(1)}%` : ''}`,
        changes: [{ key: 'lessons', op: 'set', value: nextLessons }],
      }, by);
      created.push(id);
      consumedNew.push(...c.consumed_keys);
    }
    if (consumedNew.length) {
      const merged = [...new Set([...(state.keys ?? []), ...consumedNew])].slice(-5000);
      await this.store.setState('lessons', 'consumed', { keys: merged, updated_at: new Date().toISOString() });
    }
    return {
      buckets: out.candidates.length,
      proposals_created: created,
      hints: out.candidates.filter((c) => c.kind === 'single_person_hint').map((c) => c.title),
      skipped_replay: out.skipped_replay.length,
    };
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
    await this.outreach.start();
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
    if (has('ugc_ads')) res.ads = await safe(() => this.ads.collect(newRunId('ads'), { sources }));
    if (has('monid')) res.monid = await safe(() => this.monidCollect.runSources(sources, undefined, { quota: plan.quota }));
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

  /**
   * worker 执行网页排进队列的任务：沿用提交时的 run_id、触发人和参数，写完「运行中」就返回。
   * 同类任务正在跑时抛 TaskBusyError，任务留在队列里等下一轮认领。
   */
  async runQueued(t: QueuedTask): Promise<RunOut> {
    const input = t.input;
    if (!input) throw new Error('提交的参数读不出来');
    const opts = { detached: true, runId: t.run_id };
    if (t.kind === 'source_test') return this.tasks.run(t.kind, t.trigger, input, () => this.sourceTest(input), opts);
    if (t.kind === 'lead_rejudge') {
      const leadId = input.lead_id;
      if (typeof leadId !== 'string' || !leadId) throw new Error('缺少档案编号');
      return this.tasks.run(t.kind, t.trigger, input, async () => {
        await this.syncLlmPrice();
        const lead = await this.leadJudge.rejudgeLead(leadId);
        return { lead_id: lead.lead_id, status: lead.status, queue: lead.queue };
      }, opts);
    }
    const by = t.trigger.startsWith('manual:') ? t.trigger.slice('manual:'.length) : t.trigger;
    return this.runOne(t.kind as TaskKind, by, input, opts);
  }

  /** 手动跑单步或整条流水线（pipe_*）。网页提交的经 runQueued 由 worker 执行，命令行直接调。 */
  async runOne(kind: TaskKind, by: string, params: Record<string, unknown> = {}, opts: RunOpts = {}): Promise<RunOut> {
    checkRunParams(kind, params);
    const trigger = `manual:${by}`;
    if (kind.startsWith('pipe_')) {
      const spec = PIPELINES_V2.find((p) => p.kind === kind);
      if (!spec) throw new Error(`未知任务 ${kind}`);
      return this.run(spec.name, trigger, opts);
    }
    const sourceIds = new Set<string>(Array.isArray(params.source_ids) ? params.source_ids : []);
    const pick = (all: Source[]) => sourceIds.size ? all.filter((s) => sourceIds.has(s.id))
      : params.source_id ? all.filter((s) => s.id === params.source_id)
      : params.type ? all.filter((s) => s.type === params.type) : all;
    const force = Boolean(sourceIds.size || params.source_id || params.type || params.force);
    await this.syncLlmPrice();
    await this.seedOnce();   // 启动时没补成（库抖了一下）就在这里再试：打标要用上补齐后的名单；补过了只多读一次状态
    const run = <T>(fn: (runId: string) => Promise<T>) => this.tasks.run(kind, trigger, params, (s) => fn(s.runId), opts);
    switch (kind) {
      case 'collect_daily': return run(async () => this.collectSources(pick((await this.roundSources()).daily), { force }));
      case 'collect_community': return run(async () => this.collectSources(pick((await this.roundSources()).community), { force, comments: Boolean(params.comments) }));
      case 'collect_reddit': return run(async () => {
        const { daily, community } = await this.roundSources();
        return this.collectSources(pick([...daily, ...community].filter(isReddit)), { force, comments: Boolean(params.comments ?? true) });
      });
      case 'label': return run(() => (params.missed ? this.labeling.relabelMissed(params.days ? Number(params.days) : undefined) : this.labeling.labelPending(params.max_batches ? Number(params.max_batches) : undefined)));   // missed：把近几天模型漏判的补判一遍
      case 'outreach': return run((runId) => this.outreach.run(runId, params));
      case 'discovery_search': return run(async (id) => {
        await this.outreach.start();
        return this.discovery.search(id);
      });
      case 'discovery_review': return run((id) => this.discovery.review(id));
      case 'lead_merge': return run(() => this.leadJudge.mergeDuplicates());
      case 'lead_enrich': return run(async () => {
        if (params.repair_contacts === true) {
          if (!this.leadStore) throw new Error('线索存储服务不可用');
          return this.leadStore.repairCompanyContacts();
        }
        // checkRunParams 已确保没选联系方式清理时选了草稿修复
        return this.leadJudge.backfillMissingDrafts(params.limit ? Number(params.limit) : undefined);
      });
      case 'lessons_distill': return run(() => this.distillLessons(`manual:${by}`));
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
      case 'backfill': {
        const { days, dataset, source, window } = backfillPlan(params);
        return run(async (runId) => {
          await this.outreach.start();
          const collect = await this.backfillSvc.backfill(runId, days, { dataset,source });
          const approved = Object.keys(collect.sources);
          const outreach = await this.step('outreach',trigger,{ ...window, scope:'backfill', source,dataset },
            (id) => this.outreach.run(id,window,undefined,undefined,approved));
          // 产品打标现有入口面向全库，交由原定时轮消化，避免指定一个回采来源却额外付费重算其他资料。
          return { days, collect, outreach, label: { deferredToSchedule: true, pendingAllSources: await this.store.unlabeledCount(PROMPT_VERSION) } };
        });
      }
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
      default: throw new Error(`未知任务 ${kind}`);
    }
  }
  /** 模型单价与全局按档并发上限跟预算页走，每轮开始同步一次。 */
  async syncLlmPrice(): Promise<void> {
    const b = await this.strategy.budget();
    if (typeof this.llm.syncBudget === 'function') this.llm.syncBudget(b);
    else this.llm.prices = pricesFromBudget(b);
  }

  private readonly previews = new Set<string>();

  /** 网页的试抓：结果只留在这次任务的输出里（每条正文截前 400 字），不写内容库，也不推进采集游标。 */
  private async sourceTest(input: Record<string, unknown>) {
    const { source } = SourceTestSchema.parse(input);
    const { items, costUsd } = await this.sampleSource(previewSource(source));
    return { costUsd, items: items.map((m) => ({ platform: m.platform, external_id: m.external_id, title: m.title, text: m.text.slice(0, 400), url: m.url,
      author: m.author, community: m.community, published_at: m.published_at, metrics: m.metrics })) };
  }

  /** 预览只记账，不写原文和采集游标。实际采集参数与来源归属沿用保存时的校验。 */
  async sampleSource(s: Source, cap = 10): Promise<{ items: Mention[]; costUsd: number }> {
    const limit = previewLimit(s, cap);
    if (SOURCE_PROVIDER[s.type] === 'free' && !isWizstarOfficialPage(s)) {
      return { items: await this.free.sample(s,limit), costUsd: 0 };
    }
    return paidPreview(this.store,this.purse,this.monid.client(),this.previews,s,limit, (api) => {
      if (s.type === 'monid') return this.monidCollect.sample(s,limit,api);
      if (s.type === 'x_search' || s.type === 'x_account') return this.x.sample(s,limit,api);
      if (isReddit(s)) return this.reddit.sample(s,limit,api);
      return this.free.sample(s,limit,undefined,api);
    });
  }
}

function isErr(v: unknown): boolean {
  return Boolean(v && typeof v === 'object' && 'error' in v);
}

async function safe<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try { return await fn(); } catch (e) { return { error: `${(e as Error).name}: ${String((e as Error).message).slice(0, 300)}` }; }
}
