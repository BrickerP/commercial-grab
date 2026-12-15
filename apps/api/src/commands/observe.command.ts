import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command, CommandRunner, Option } from 'nest-commander';
import { z } from 'zod';
import { DiscoveryRequests, type PageReceipt } from '../discovery/requests.service';
import { digest, evaluate, pathProof, type Decision, type Trial } from '../discovery/evaluation';
import { displayOrder, OutreachStore } from '../leads/outreach.store';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';
import { PipelineService } from '../tasks/pipeline.service';
import { bjDate, bjDayStart } from '../tasks/schedule';
import { needsRunV2, pipelineV2Spec } from '../tasks/schedule-v2';
import { TasksService } from '../tasks/tasks.service';
import { observationLedger } from './observation';

const hashes = z.array(z.string().regex(/^[a-f0-9]{64}$/));
const Baseline = z.object({ keys: hashes, texts: hashes, actors: hashes, names: hashes, subjects: hashes, hosts: hashes, communities: hashes }).strict();
type Seal = { version: string; policy: string; baseline: string; started: string; seed: string; days: number };

/** 只在独立的全新验证库里运行。时间取真实北京时间，调用的商机主链与 daily 完全相同。 */
@Command({ name: 'observe', arguments: '<baseline>', description: '封存排重基线，在隔离库连续观察商机主链。短观察只作诊断。' })
export class ObserveCommand extends CommandRunner {
  constructor(private readonly store: StoreService, private readonly strategy: StrategyService,
    private readonly api: DiscoveryRequests, private readonly pipeline: PipelineService, private readonly tasks: TasksService,
    private readonly outreach: OutreachStore) { super(); }

  @Option({ flags: '--days <n>', description: '跨越的北京业务日数，包含首次启动日和末日' })
  days(s: string) { return z.coerce.number().int().min(1).max(90).parse(s); }

  private async identity() {
    const v = (await this.strategy.pinned()).strategy;
    if (v.sources.some((s) => s.enabled)) throw new Error('隔离验证库不运行常规采集');
    if (!v.discovery?.channels.length || !v.discovery.dailyCalls || !v.discovery.exploratoryCalls) throw new Error('独立试验尚未授权');
    const { paths: _paths, ...policy } = v;
    return digest(JSON.stringify(policy));
  }

  async run([file]: string[], options: { days?: number }) {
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
    if (seal) {
      if (seal.version !== version || seal.policy !== policy || digest(bytes) !== seal.baseline || seal.days !== days) {
        throw new Error('版本、策略、观察期或基线已改变，原观察期保持封存');
      }
      if (await this.store.getState('observation', 'closed', false)) throw new Error('已结束的观察不能再次运行');
    } else {
      const counts = await this.store.db.query<{ n: number }>(`SELECT (SELECT count() FROM ${this.store.d}.mentions)
        + (SELECT count() FROM ${this.store.d}.leads) + (SELECT count() FROM ${this.store.d}.outreach_events)
        + (SELECT count() FROM ${this.store.d}.state FINAL WHERE scope != 'seed') AS n`);
      if (Number(counts[0]?.n) || (await this.strategy.get()).paths?.length) throw new Error('验证必须从空库启动');
      seal = { started: new Date().toISOString(), seed: randomBytes(32).toString('hex'), policy, days, version, baseline: digest(bytes) };
      await this.store.setState('observation', 'seal', seal);
    }
    const start = bjDayStart(new Date(seal.started)).getTime();
    const stamp = new Date();
    await this.tasks.sweepInterrupted(stamp);
    await this.store.setState('observation_boot', stamp.toISOString(), { version, at: stamp.toISOString() });
    const spec = pipelineV2Spec('daily');
    await this.pipeline.syncLlmPrice();
    for (;;) {
      const now = new Date();
      const index = Math.floor((bjDayStart(now).getTime() - start) / 86400000);
      if (index >= days) throw new Error('观察期存在缺口，不能补造业务日');
      if (policy !== await this.identity()) throw new Error('观察时策略变更，停止混合计量');
      const day = bjDate(now);
      const done = await this.store.getState('observation_day', day, false);
      if (!done && needsRunV2(spec, now, await this.tasks.runsSince([spec.kind], bjDayStart(now)))) {
        const result = await this.tasks.run(spec.kind, 'observation', { day, version }, async () => {
          const run = await this.pipeline.discover('observation', now);
          const report = await this.store.getState<{ recovery?: string } | null>('discovery_complete', day, null);
          if (Array.isArray(run.incomplete) && run.incomplete.some((k) => k !== 'outreach' || !report?.recovery)) {
            throw new Error('未完成 ' + run.incomplete.join(','));
          }
          if (!report) throw new Error('未封存当日商机复盘');
          return report;
        }).catch((err: Error) => { console.warn('当轮保留断点', err.name); return null; });
        if (result) {
          await this.store.setState('observation_day', day, { run: result.run_id, day, version, recovery: result.output.recovery ?? '' });
          console.log(JSON.stringify({ day, output: result.output }));
        }
      }
      if (await this.store.getState('observation_day', day, false)) {
        const report = await this.store.getState<{ trialAt?: string } | null>('discovery_complete',day,null);
        if (report?.trialAt && !await this.store.getState('observation_followup',day,false)) {
          const slot = Date.parse(report.trialAt);
          if (Date.now() < slot) {
            await this.pipeline.sleep(slot - Date.now());
            continue;
          }
          const actual = new Date();
          if (bjDate(actual) === day && policy === await this.identity()) {
            const probe = await this.tasks.run(pipelineV2Spec('community').kind, 'observation', { day, slot: report.trialAt },
              () => this.pipeline.discover('observation', actual, true));
            await this.store.setState('observation_followup', day, { day, run: probe.run_id, at: actual.toISOString(),
              incomplete: probe.output.incomplete });
          }
        }
        if (index + 1 >= days) break;
        const next = bjDayStart(now).getTime() + 86400000;
        await this.pipeline.sleep(Math.max(1, next - Date.now()));
      } else {
        const runs = await this.tasks.runsSince([spec.kind], bjDayStart(now));
        if (runs.filter((r) => r.status === 'failed').length > spec.retryBackoffMins.length) throw new Error('自动补跑已用完，保留断点');
        await this.pipeline.sleep(30000);
      }
    }
    if (policy !== await this.identity()) throw new Error('观察期策略不一致');
    const paths = (await this.strategy.pinned()).strategy.paths ?? [];
    const trials = await this.api.read<Trial>('discovery_trial','');
    const pages = await this.api.read<PageReceipt>('discovery_page','');
    const decisions = await this.api.read<Decision>('discovery_decision','');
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
    const ledger = observationLedger(intents, pages, proof, await this.api.read<Decision>('buyer_decision_v2',''));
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
    const drained = last?.status === 'done' && last.remaining === 0 && !last.incomplete && !ledger.primaryUndecided;
    const boots = (await this.api.read('observation_boot','')).length;
    const probes = (await this.api.read<{ probe: boolean; status: string }>('discovery_result','')).filter((r) => r.probe && ['active','trial'].includes(r.status)).length;
    // 头尾日不完整，正式抽样至少包含中间七个完整自然日。结果只供用户盲评，不自判意愿。
    const complete = ledger.settled && drained && !partialDays && total === days && days >= 9 && boots >= 2 && probes > 0 && proof.length > 0;
    const publishers = await this.store.db.query<{ origin: string; platform: string; author: string; kind: string }>(
      `SELECT concat(platform,':',external_id) AS origin,platform,author,kind FROM ${this.store.d}.mentions FINAL WHERE author!=''`);
    const metrics = evaluate(cohort,baseline,seal.seed,proof,decisions,hits,complete,publishers);
    const order = [1,0,-1].map((w) => displayOrder(cohort,{ production:w, recurring:w, pressure:w, integration:w }).map((r) => r.id));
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
    const result = { ended: new Date().toISOString(), version, total, followups: followups.length, partialDays, boots, probes, complete, metrics, financial, unknownModelCalls, usage, ledger, queues, drained, proof,
      eligibleHash: frozen, rankingHashes: order.map((r) => digest(JSON.stringify(r))) };
    await this.store.setState('observation','closed',result);
    console.log(JSON.stringify({ total, followups: followups.length, partialDays, boots, probes, complete, ...metrics, financial, unknownModelCalls, drained, ledger, proofCount: proof.length }));
  }
}
