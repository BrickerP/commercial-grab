import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command, CommandRunner, Option } from 'nest-commander';
import { z } from 'zod';
import { DiscoveryRequests, type PageReceipt } from '../discovery/requests.service';
import { digest, evaluate, pathProof, type Decision, type Trial } from '../discovery/evaluation';
import { OutreachService } from '../leads/outreach.service';
import { displayOrder, OutreachStore } from '../leads/outreach.store';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';
import { PipelineService } from '../tasks/pipeline.service';
import { INTERRUPTED_ERROR, bjDate, bjDayStart } from '../tasks/schedule';
import { needsRunV2, pipelineV2Spec } from '../tasks/schedule-v2';
import { TasksService } from '../tasks/tasks.service';
import {
  diagnosticDeadline, fullBusinessDays, observationLedger, observationSlot, receiptCheck, windowCohort,
  type DailyReview, type Delivery, type ObservedStep, type PriorDecision, type Publication,
} from './observation';

const hashes = z.array(z.string().regex(/^[a-f0-9]{64}$/));
const Baseline = z.object({ keys: hashes, texts: hashes, actors: hashes, names: hashes, subjects: hashes, hosts: hashes, communities: hashes }).strict();
type Seal = { version: string; policy: string; baseline: string; started: string; seed: string; days: number; until?: string };

/** 只在独立的全新验证库里运行。时间取真实北京时间，调用的商机主链与 daily 完全相同。 */
@Command({ name: 'observe', arguments: '<baseline>', description: '封存排重基线，在隔离库连续观察商机主链。短观察只作诊断。' })
export class ObserveCommand extends CommandRunner {
  constructor(private readonly store: StoreService, private readonly strategy: StrategyService,
    private readonly api: DiscoveryRequests, private readonly pipeline: PipelineService, private readonly tasks: TasksService,
    private readonly outreach: OutreachStore, private readonly investigation: OutreachService) { super(); }

  @Option({ flags: '--days <n>', description: '跨越的北京业务日数，包含首次启动日和末日' })
  days(s: string) { return z.coerce.number().int().min(1).max(90).parse(s); }

  @Option({ flags: '--until <iso>', description: '可选，短诊断最后派发时间，须带时区并在启动前封存' })
  until(s: string) { return new Date(z.iso.datetime({ offset:true }).parse(s)).toISOString(); }

  private async identity() {
    const v = (await this.strategy.pinned()).strategy;
    if (v.sources.some((s) => s.enabled)) throw new Error('隔离验证库不运行常规采集');
    if (!v.discovery?.channels.length || !v.discovery.dailyCalls || !v.discovery.exploratoryCalls) throw new Error('独立试验尚未授权');
    const { paths: _paths, ...policy } = v;
    const models = [process.env.MEDO_RADAR_LLM_MODEL,process.env.MEDO_RADAR_LLM_HEAVY_MODEL,
      process.env.MEDO_RADAR_LLM_HEAVY_MODELS];
    return digest(JSON.stringify({ policy, models }));
  }

  private async observeDays(start: number, days: number, version: string, policy: string, deadline = Infinity) {
    const spec = pipelineV2Spec('daily'), community = pipelineV2Spec('community');
    await this.pipeline.syncLlmPrice();
    // 复盘先落库，外层任务随后写成功。中断在这两次写入之间，只能按真实复盘补齐标记。
    const sealDay = async (report: DailyReview, run: string) => {
      await this.store.setState('observation_day', report.day, {
        run, day: report.day, version, recovery: report.recovery ?? '', review: report.task,
      });
    };
    for (const r of await this.api.read<DailyReview>('discovery_complete','')) {
      if (!await this.store.getState('observation_day',r.day,false)) await sealDay(r,r.task);
    }
    for (;;) {
      const now = new Date();
      const midnight = bjDayStart(now);
      const index = Math.floor((midnight.getTime() - start) / 86400000);
      if (index >= days || now.getTime() >= deadline) break;
      if (policy !== await this.identity()) throw new Error('观察时策略变更，停止混合计量');
      const day = bjDate(now);
      const report = await this.store.getState<DailyReview | null>('discovery_complete',day,null);
      if (report && (report.day !== day || !Number.isFinite(Date.parse(report.closedAt)))) throw new Error('当日复盘记录不完整');
      if (!report) {
        const runs = await this.tasks.runsSince([spec.kind],midnight);
        if (runs.some((r) => r.status === 'done')) throw new Error('当日任务已完成但缺少真实复盘，不能重造结果');
        if (needsRunV2(spec,now,runs)) {
          const result = await this.tasks.run(spec.kind,'observation',{ day,version },async (state) => {
            const run = await this.pipeline.discover('observation',now,false,deadline);
            const saved = await this.store.getState<DailyReview | null>('discovery_complete',day,null);
            if (!saved || saved.day !== day || !saved.closedAt) throw new Error('未封存当日商机复盘');
            if (Array.isArray(run.incomplete) && run.incomplete.some((k) => k !== 'outreach' || !saved.recovery)) {
              throw new Error('未完成 ' + run.incomplete.join(','));
            }
            await sealDay(saved,state.runId);
            return saved;
          }).catch((err: Error) => { console.warn('当轮保留断点',err.name); return null; });
          if (result) console.log(JSON.stringify({ day,output:result.output }));
          continue;
        }
        if (runs.filter((r) => r.status === 'failed' && !r.error.startsWith(INTERRUPTED_ERROR)).length >
            spec.retryBackoffMins.length) {
          if (index + 1 >= days) break;
          // 当前业务日没有真实复盘，保留缺口。不能丢弃本日费用，也不能额外发放一次配额。
          await this.pipeline.sleep(Math.max(1,midnight.getTime() + 86400000 - Date.now()));
          continue;
        }
        await this.pipeline.sleep(30000);
        continue;
      }
      if (!await this.store.getState('observation_day',day,false)) await sealDay(report,report.task);
      const steps = await this.api.read<ObservedStep>('observation_followup',day + ':');
      const slot = observationSlot(now,report,steps);
      if (!slot) {
        if (index + 1 >= days) break;
        await this.pipeline.sleep(Math.max(1,midnight.getTime() + 86400000 - Date.now()));
        continue;
      }
      if (slot.getTime() >= deadline) break;
      if (slot > now) {
        await this.pipeline.sleep(Math.max(1,slot.getTime()-Date.now()));
        continue;
      }
      // 先持久化本时段处理结果再放掉父任务锁。复盘只触发一次，后续时段按同一生产入口消费积压。
      const runs = await this.tasks.runsSince([community.kind],slot);
      if (!needsRunV2(community,now,runs)) {
        if (runs.some((r) => r.status === 'done')) throw new Error('社区任务缺少真实处理记录');
        if (runs.filter((r) => r.status === 'failed' && !r.error.startsWith(INTERRUPTED_ERROR)).length >
            community.retryBackoffMins.length) {
          const failed = [...runs].sort((a,b) => b.started_at.getTime() - a.started_at.getTime())[0];
          await this.store.setState('observation_followup',day + ':' + slot.toISOString(), {
            day,run:failed.run_id,at:failed.started_at.toISOString(),incomplete:['community'],
          });
          continue;
        }
        await this.pipeline.sleep(30000);
        continue;
      }
      await this.tasks.run(community.kind,'observation',{ day,slot:slot.toISOString() },async (state) => {
        const outcome = await this.pipeline.discover('observation',now,true,deadline);
        const incomplete = Array.isArray(outcome.incomplete) ? outcome.incomplete.map(String) : [];
        const step: ObservedStep = { day,run:state.runId,at:now.toISOString(),incomplete };
        await this.store.setState('observation_followup',day + ':' + slot.toISOString(),step);
        return outcome;
      }).catch((err: Error) => console.warn('社区轮保留断点',err.name));
    }
  }

  async run([file]: string[], options: { days?: number; until?: string }) {
    if (!/^autonomy_[a-z0-9_]+$/.test(this.store.d) || process.env.MEDO_CH_HOST !== '127.0.0.1' ||
        process.env.MEDO_RADAR_SCHEDULER !== '0' || process.env.MEDO_CH_PORT === '18125') throw new Error('只能连接隔离验证库');
    const version = readFileSync(join(process.cwd(), '../../COMMIT'), 'utf8').trim();
    if (!/^[0-9a-f]{40}$/.test(version)) throw new Error('缺少远端运行包版本');
    const bytes = readFileSync(file, 'utf8');
    const baseline = Baseline.parse(JSON.parse(bytes));
    if (!baseline.keys.length || !baseline.hosts.length) throw new Error('历史排重基线为空');
    const policy = await this.identity();
    const days = options.days ?? 2;
    let seal = await this.store.getState<Seal | null>('observation', 'seal', null);
    const started = seal?.started ?? new Date().toISOString();
    const deadline = diagnosticDeadline(new Date(started),days,options.until);
    if (seal) {
      if (seal.until !== options.until || seal.version !== version || seal.policy !== policy || digest(bytes) !== seal.baseline || seal.days !== days) {
        throw new Error('版本、策略、观察期或基线已改变，原观察期保持封存');
      }
      if (await this.store.getState('observation', 'closed', false)) throw new Error('已结束的观察不能再次运行');
    } else {
      const counts = await this.store.db.query<{ n: number }>(`SELECT (SELECT count() FROM ${this.store.d}.mentions)
        + (SELECT count() FROM ${this.store.d}.leads) + (SELECT count() FROM ${this.store.d}.outreach_events)
        + (SELECT count() FROM ${this.store.d}.state FINAL WHERE scope != 'seed') AS n`);
      if (Number(counts[0]?.n) || (await this.strategy.get()).paths?.length) throw new Error('验证必须从空库启动');
      seal = { started, until:options.until, seed: randomBytes(32).toString('hex'), policy, days, version, baseline: digest(bytes) };
      await this.store.setState('observation', 'seal', seal);
    }
    const stamp = new Date();
    await this.tasks.sweepInterrupted(stamp);
    await this.store.setState('observation_boot', stamp.toISOString(), { version, at: stamp.toISOString() });
    const frozen = seal;
    await this.watch(frozen, () => this.finish(frozen,baseline,deadline));
  }

  /** 连接中断不能当成成功或新一次启动。只等原库原端口和同一封存恢复，绝不重开空库。 */
  private async watch(seal: Seal, resume: () => Promise<void>) {
    const localFailure = (e: unknown) => {
      const err = e as NodeJS.ErrnoException & { address?:string; port?:number };
      return err?.address === '127.0.0.1' && err.port === Number(process.env.MEDO_CH_PORT) &&
        ['ECONNREFUSED','ETIMEDOUT','ECONNRESET'].includes(err.code ?? '');
    };
    for (let interruptions = 0; ; interruptions++) {
      try { return await resume(); } catch (error) {
        if (interruptions >= 3 || !localFailure(error)) throw error;
        const at = new Date().toISOString();
        let restored = false;
        for (const delay of [5,15,30,60,90]) {
          await this.pipeline.sleep(delay * 1000);
          try {
            const current = await this.store.getState<Seal | null>('observation','seal',null);
            if (!current || current.version !== seal.version || current.seed !== seal.seed || current.started !== seal.started ||
                current.policy !== seal.policy || current.baseline !== seal.baseline || current.days !== seal.days ||
                current.until !== seal.until || await this.identity() !== seal.policy) {
              throw new Error('恢复后库、策略或排重基线不一致，保留原封存');
            }
            // 最后一次写入若成功而应答丢失，收尾结果直接沿用，不能重跑当天。
            if (await this.store.getState('observation','closed',false)) return;
            const interrupted = await this.tasks.sweepInterrupted(new Date());
            await this.store.setState('observation_recovery',at,{ at, resumed:new Date().toISOString(), interrupted });
            restored = true;
            break;
          } catch (e) { if (!localFailure(e)) throw e; }
        }
        if (!restored) throw error;
      }
    }
  }

  private async finish(seal: Seal, baseline: z.infer<typeof Baseline>, deadline: number) {
    const start = bjDayStart(new Date(seal.started)).getTime();
    const { days,version,policy } = seal;
    await this.observeDays(start,days,version,policy,deadline);
    if (policy !== await this.identity()) throw new Error('观察期策略不一致');
    const paths = (await this.strategy.pinned()).strategy.paths ?? [];
    const trials = await this.api.read<Trial>('discovery_trial','');
    const pages = await this.api.read<PageReceipt>('discovery_page','');
    const decisions = await this.api.read<Decision & PriorDecision>('discovery_decision','');
    const intents = await this.api.read<{ id: string; type: string }>('discovery_intent','');
    const supporting = new Set(intents.filter((r) => r.type === 'inquiry').map((r) => r.id));
    const hits = (await this.api.read<{ origin: string; source: string; request: string }>('source_hit',''))
      .filter((r) => !supporting.has(r.request));
    const facts = await this.store.db.query<{ key: string; value: string }>(`SELECT key,value FROM ${this.store.d}.state FINAL WHERE scope='discovery_fact'`);
    const proof = pathProof(paths,trials,pages.map((p) => supporting.has(p.id) ? { ...p, type:'inquiry' as const } : p),new Map(facts.map((r) => [r.key,JSON.parse(r.value)])));
    const cohort = await this.outreach.eligible();
    const frozen = digest(JSON.stringify({ paths, decisions, trials, hits, ids: cohort.map((r) => r.id).sort() }));
    const daily = await this.api.read<{ day: string; recovery?: string }>('observation_day','');
    const total = daily.length;
    const followups = await this.api.read<{ day: string; incomplete: string[] }>('observation_followup','');
    const partialDays = new Set([...daily.filter((d) => d.recovery), ...followups.filter((r) => r.incomplete.length)]
      .map((v) => v.day)).size;
    const latest = await this.api.read<Decision>('buyer_decision_v2','');
    const decided = new Set(latest.map((d) => d.origin));
    const missing = new Set(pages.flatMap((p) => p.freshOrigins).filter((id) => !decided.has(id)));
    const skipped = await this.investigation.unjudgedReasons(missing);
    const primary = observationLedger(intents,pages,proof,latest,skipped);
    const postLog = await this.store.db.query<{ scope: string; key: string; value: string }>(
      `SELECT scope,key,value FROM ${this.store.d}.state FINAL WHERE scope IN ('post_intent','post_run','post_accounted')`);
    const billed = await this.store.db.query<{ id: string; amount: number }>(
      `SELECT run_id AS id,cost_usd AS amount FROM ${this.store.d}.usage FINAL WHERE provider='glasser'`);
    const payments = receiptCheck(pages,postLog,billed);
    const ledger = { ...primary, payments, settled:primary.settled && payments.settled };
    // 只并列各轮快照。续查会再次选中旧项，跨轮相加会重复计算。
    const rounds = await this.store.db.query<{ run_id: string; started_at: string; output: string; status: string }>(
      `SELECT run_id,started_at,output,status FROM ${this.store.d}.tasks FINAL
       WHERE kind='outreach' AND trigger='observation' ORDER BY started_at,run_id`);
    const queues = rounds.map((r) => {
      const { pending, screened, remaining, incomplete, queue, errors, pause } = JSON.parse(r.output || '{}');
      return { run: r.run_id, started: r.started_at, status: r.status, pending, screened, remaining, incomplete,
        queue, errors, pause };
    });
    const last = queues.at(-1);
    const drained = last?.status === 'done' && last.remaining === 0 && !last.incomplete && !ledger.primaryUndecided && !ledger.supplementalUndecided;
    const fullDays = fullBusinessDays(new Date(seal.started),days);
    const boots = await this.api.read<{ at: string }>('observation_boot','');
    const recoveries = await this.api.read<{ at:string; resumed:string; interrupted:number }>('observation_recovery','');
    const rebooted = boots.slice(1).some((r) => fullDays.has(bjDate(new Date(r.at))));
    type Probe = { probe: boolean; status: string; reviewed: string; score: { issued: number; fresh: number; subjects: number; failed: boolean } };
    const recoveredPaths = (await this.api.read<Probe>('discovery_result','')).filter((r) => r.probe &&
      ['active','trial'].includes(r.status) && r.score.issued > 0 && r.score.fresh > 0 && r.score.subjects > 0 && !r.score.failed);
    const probes = recoveredPaths.length;
    const windowProbes = recoveredPaths.filter((r) => fullDays.has(r.reviewed)).length;
    const dailyReports = await this.api.read<DailyReview>('discovery_complete','');
    const tested = new Set((await this.api.read<{ day: string }>('discovery_tested','')).map((r) => r.day));
    const missedTrials = dailyReports.filter((r) => r.trialAt && !tested.has(r.day)).map((r) => r.day);
    const inWindow = new Set(pages.filter((p) => fullDays.has(p.day) && p.receivedAt &&
      fullDays.has(bjDate(new Date(p.receivedAt)))).map((r) => r.id));
    const fullProof = proof.filter((r) => inWindow.has(r.request) && inWindow.has(r.trigger));
    const manual = Number((await this.store.db.queryOne<{ n: number }>(`SELECT
      (SELECT count() FROM ${this.store.d}.outreach_events WHERE action NOT IN ('review','verify','withdraw')) +
      (SELECT count() FROM ${this.store.d}.tasks FINAL WHERE kind!='seed_defaults' AND trigger NOT IN ('observation','observation:followup')) +
      (SELECT count() FROM ${this.store.d}.annotations) AS n`)).n);
    // 历史积压单列。后续真实时段已消化的断点不再按当前积压计，但漏掉的付费检索或整日不可补造。
    const covered = new Set(daily.map((r) => r.day));
    const missingDays = Array.from({length:days},(_,i) => bjDate(new Date(start+i*86400000))).filter((day) => !covered.has(day));
    const complete = ledger.settled && drained && !manual && !missedTrials.length && !missingDays.length && total === days &&
      fullDays.size >= 7 && rebooted && windowProbes > 0 && fullProof.length > 0;
    const publishers = await this.store.db.query<Publication>(
      `SELECT concat(platform,':',external_id) AS origin,platform,author,kind FROM ${this.store.d}.mentions FINAL WHERE author!=''`);
    const deliveries = await this.store.db.query<Delivery>(`SELECT opportunity_id AS id,subject,
      toString(toDate(at,'Asia/Shanghai')) AS day FROM ${this.store.d}.outreach_events WHERE action='review'`);
    const formal = windowCohort(cohort,fullDays,pages,decisions,deliveries,publishers);
    const diagnostic = evaluate(cohort,baseline,seal.seed,proof,decisions,hits,false,publishers);
    const metrics = complete ? evaluate(formal,baseline,seal.seed,fullProof,
      decisions.filter((d) => fullDays.has(d.day)),hits,true,publishers) : diagnostic;
    const order = [1,0,-1].map((w) => displayOrder(cohort,{ production:w, recurring:w, pressure:w, integration:w, agency:w }).map((r) => r.id));
    if (order.some((o) => [...o].sort().join() !== cohort.map((r) => r.id).sort().join()) ||
      digest(JSON.stringify({ paths, decisions, trials, hits, ids: cohort.map((r) => r.id).sort() })) !== frozen) throw new Error('偏好影响了封存结果');
    const financial = await this.store.db.query(`SELECT provider,count() AS calls,sum(cost_usd) AS usd FROM ${this.store.d}.usage FINAL GROUP BY provider`);
    // 失败也可能有用量。采集费用来自实收回执，模型金额按逐次用量估算，未返回用量的尝试单列。
    const usage = await this.store.db.query<{ model: string; task: string; outcome: string; reason: string;
      calls: number; estimatedUsd: number; unreported: number }>(
      `SELECT model,task,outcome,if(outcome='error',splitByChar(':',error)[1],'') AS reason,
        count() AS calls,round(sum(cost_usd),6) AS estimatedUsd,
        countIf(position(warnings,'usage_not_reported')>0) AS unreported
       FROM ${this.store.d}.llm_calls FINAL GROUP BY 1,2,3,4 ORDER BY 1,2,3,4`);
    const unknownModelCalls = usage.reduce((n,r) => n + Number(r.unreported),0);
    const mode = fullDays.size < 7 ? 'diagnostic' : 'prospective';
    const result = { ended: new Date().toISOString(), until:seal.until, version, total, recoveries, followups: followups.length, partialDays, boots:boots.length,
      mode, fullDays:[...fullDays], missingDays, missedTrials, manual, rebooted, probes, windowProbes, complete, metrics, diagnostic,
      financial, unknownModelCalls, usage, ledger, queues, drained, proof,
      eligibleHash: frozen, rankingHashes: order.map((r) => digest(JSON.stringify(r))) };
    await this.store.setState('observation','closed',result);
    console.log(JSON.stringify({ mode, total, followups:followups.length, partialDays, boots:boots.length, probes, complete,
      ...metrics, financial, unknownModelCalls, drained, ledger, proofCount:proof.length }));
  }
}
