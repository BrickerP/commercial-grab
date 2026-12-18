// 任务记录：每次采集 / 打标 / 归并 / 简报 / 复盘一行 tasks。网页提交的任务先写 status=queued，worker 认领后沿用 run_id 写 running，
// 结束回填输出、耗时、费用与 token。每次模型调用之后就把明细写进 llm_calls，进程被打断也有账。
// 同类任务不并行（进程内锁）：任务都在 worker 进程里跑；命令行在自己的进程里跑任务，看不到这把锁。
import { Injectable } from '@nestjs/common';
import { TASK_DATASET, type InternalTaskKind, type Task, type TaskKind } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { chDate, chDateTime, esc, newRunId, parseDate } from '../common/util';
import { StoreService } from '../mentions/store.service';
import { INTERRUPTED_ERROR, type TaskRun } from './schedule';
import { IncompleteTask, TaskContext, newRunState, type RunState } from './task-context';

export class TaskBusyError extends Error { constructor(kind: string) { super(`任务 ${kind} 正在运行`); } }

/** 排队中的任务。input 是提交时的参数，读不出来时为 null。 */
export type QueuedTask = { run_id: string; kind: string; trigger: string; input: Record<string, unknown> | null; submitted_at: Date };

/** 提交参数的长度上限，和 tasks.input 的截断长度一致：排队的参数必须能原样读回来。 */
const INPUT_MAX = 20000;

const datasetOf = (kind: string) => TASK_DATASET[kind as TaskKind | InternalTaskKind] ?? '';

/**
 * SDK 的 warning（参数被丢弃、能力不支持等）以前完全静默。挂到任务输出里，任务页能直接看见，
 * 不用去翻 llm_calls。只挂前 5 条，且只在输出本来就是对象时挂。
 */
export function withWarnings(output: unknown, s: RunState): unknown {
  const warnings = [...new Set(s.calls.filter((c) => c.warnings).map((c) => `${c.task}: ${c.warnings}`))].slice(0, 5);
  if (!warnings.length || !output || typeof output !== 'object' || Array.isArray(output)) return output;
  return { ...(output as Record<string, unknown>), llm_warnings: warnings };
}

/** 一轮任务的模型费用记一行 usage，记到任务所属的数据集。 */
function llmUsage(kind: string, s: RunState) {
  return { provider: 'llm', source: kind, brand: '', records: s.llm_calls, newRecords: 0, runId: s.runId, costUsd: s.llm_cost_usd,
    tokens: [s.tokens_in, s.tokens_out] as [number, number], dataset: datasetOf(kind) };
}

function parseInput(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

@Injectable()
export class TasksService {
  private readonly running = new Set<string>();
  constructor(private readonly db: ClickHouseService, private readonly store: StoreService, private readonly ctx: TaskContext) {}
  private get d() { return this.db.database; }

  isRunning(kind: string): boolean { return this.running.has(kind); }
  /** 本进程没有在跑的任务。worker 等换版时看它。 */
  idle(): boolean { return !this.running.size; }

  /**
   * 跑一个任务。detached=true 时只等「running」行写完就返回 run_id，任务在后台继续（worker 认领排队任务用）；runId 沿用排队那一行。
   * 锁的加与释放在同一个 try/finally 里，首次写库失败也不会把 kind 永久锁死。
   */
  async run<T>(kind: string, trigger: string, input: unknown, fn: (state: RunState) => Promise<T>, opts: { detached?: boolean; runId?: string } = {}): Promise<{ run_id: string; output: T; cost_usd: number; ms: number; detached?: boolean }> {
    if (this.running.has(kind)) throw new TaskBusyError(kind);
    this.running.add(kind);
    const state: RunState = newRunState(opts.runId ?? newRunId(kind.replace(/_/g, '')), kind);
    const started = new Date();
    try { await this.write(state, 'running', trigger, input, null, '', started, null); } catch (e) { this.running.delete(kind); throw e; }
    let written = 0;
    let pending = Promise.resolve();
    const append = async () => {
      const end = state.calls.length;
      if (end <= written) return;
      await this.writeCalls(state,started,written,end);
      written = end;
    };
    const checkpoint = () => {
      pending = pending.then(append,append);
      return pending;
    };
    // 每次模型调用之后写明细：进程被打断时，打断前的调用都在 llm_calls 里，worker 重启收尾时据此补记费用
    state.checkpoint = checkpoint;
    const body = async () => {
      try {
        const output = await this.ctx.run(state, () => fn(state));
        if (state.calls.length) await this.store.recordUsage(llmUsage(kind, state));
        await checkpoint();
        await this.write(state, 'done', trigger, input, withWarnings(output, state), '', started, new Date());
        return { run_id: state.runId, output, cost_usd: state.cost_usd, ms: Date.now() - started.getTime() };
      } catch (e) {
        const msg = `${(e as Error).name}: ${String((e as Error).message).slice(0, 1000)}`;
        if (state.calls.length) await this.store.recordUsage(llmUsage(kind, state)).catch(() => undefined);
        await checkpoint().catch(() => undefined);
        const output = e instanceof IncompleteTask ? withWarnings(e.output, state) : null;
        await this.write(state, 'failed', trigger, input, output, msg, started, new Date()).catch(() => undefined);
        throw e;
      } finally {
        // 模型费已经记进 usage（成功、失败两条路径都在上面记过），这时才放掉打标先占的预算
        for (const r of state.afterUsage.splice(0)) r();
        this.running.delete(kind);
      }
    };
    if (!opts.detached) return body();
    body().catch(() => undefined);
    return { run_id: state.runId, output: null as T, cost_usd: 0, ms: 0, detached: true };
  }
  /**
   * worker 启动时调用：库里还标着 running、且开始时间早于本进程的，一定是被上次重启打断的。
   * 不收尾的话任务页会永远显示「运行中」。只改状态，不动它已经写下的产物；排队中的不动，等 worker 认领。
   */
  async sweepInterrupted(before: Date): Promise<number> {
    const cut = before.toISOString().slice(0, 23).replace('T', ' ');
    const rows = (await this.list(1000)).filter((t) => t.status === 'running' && String(t.started_at) < cut);
    if (!rows.length) return 0;
    const now = new Date();
    // 模型明细逐次写进了 llm_calls，任务总账没来得及写的按明细补记。重启回放不调用模型或供应商。
    const ids = rows.map((r) => `'${esc(r.run_id)}'`).join(',');
    const usage = await this.db.query<{ run_id: string; n: number; cost: number; ti: number; tx: number; recorded: number }>(
      `SELECT run_id,countIf(outcome!='error') AS n,sum(cost_usd) AS cost,sum(tokens_in) AS ti,sum(tokens_out) AS tx,
        run_id IN (SELECT run_id FROM ${this.d}.usage FINAL WHERE provider='llm' AND run_id IN (${ids})) AS recorded
        FROM ${this.d}.llm_calls FINAL WHERE run_id IN (${ids}) GROUP BY run_id`);
    for (const u of usage) {
      const r = rows.find((v) => v.run_id === u.run_id);
      if (!r) continue;
      r.tokens_in = Number(u.ti); r.tokens_out = Number(u.tx); r.cost_usd = Math.max(r.cost_usd,Number(u.cost));
      if (!Number(u.recorded)) await this.store.recordUsage({ provider: 'llm', dataset: datasetOf(r.kind), source: r.kind, brand: '',
        runId: r.run_id, records: Number(u.n), newRecords: 0, costUsd: Number(u.cost), tokens: [r.tokens_in,r.tokens_out],
        occurredAt: parseDate(r.started_at) });
    }
    await this.db.insert('tasks', rows.map((t) => ({ run_id: t.run_id, kind: t.kind, status: 'failed', trigger: t.trigger, input: t.input, output: t.output,
      error: INTERRUPTED_ERROR, cost_usd: t.cost_usd, tokens_in: t.tokens_in, tokens_out: t.tokens_out, started_at: t.started_at, finished_at: now, updated_at: now })));
    return rows.length;
  }

  /** 网页提交的任务先记一行「排队中」，worker 认领后沿用这个 run_id 执行。 */
  async submit(kind: string, trigger: string, input: Record<string, unknown>): Promise<string> {
    if (JSON.stringify(input).length > INPUT_MAX) throw new Error('任务参数太长');
    const s = newRunState(newRunId(kind.replace(/_/g, '')), kind);
    const now = new Date();
    await this.write(s, 'queued', trigger, input, null, '', now, null);
    return s.runId;
  }
  /** 排队中的任务，先提交的在前。排队那一行的 started_at 就是提交时刻。 */
  async queued(): Promise<QueuedTask[]> {
    const rows = await this.db.query<Row>(`SELECT run_id, argMax(kind, updated_at) AS kind, argMax(status, updated_at) AS st, argMax(trigger, updated_at) AS trigger,
        argMax(input, updated_at) AS input, argMax(started_at, updated_at) AS submitted
      FROM ${this.d}.tasks WHERE run_id IN (SELECT run_id FROM ${this.d}.tasks WHERE status = 'queued')
      GROUP BY run_id HAVING st = 'queued' ORDER BY submitted`);
    return rows.map((r) => ({ run_id: String(r.run_id), kind: String(r.kind), trigger: String(r.trigger), input: parseInput(String(r.input)), submitted_at: parseDate(r.submitted) }));
  }
  /** 排队的任务没法执行（参数不合法等）：直接记失败。 */
  async reject(t: QueuedTask, error: string): Promise<void> {
    await this.write(newRunState(t.run_id, t.kind), 'failed', t.trigger, t.input ?? {}, null, error.slice(0, 1000), t.submitted_at, new Date());
  }
  /** 库里排队中和运行中的任务种类。isRunning 只看得到本进程，网页按这里判断能不能再提交。 */
  async pendingKinds(): Promise<{ running: string[]; queued: string[] }> {
    const rows = await this.db.query<{ kind: string; st: string }>(`SELECT argMax(kind, updated_at) AS kind, argMax(status, updated_at) AS st
      FROM ${this.d}.tasks WHERE run_id IN (SELECT run_id FROM ${this.d}.tasks WHERE status IN ('queued', 'running'))
      GROUP BY run_id HAVING st IN ('queued', 'running')`);
    const of = (st: string) => [...new Set(rows.filter((r) => r.st === st).map((r) => String(r.kind)))];
    return { running: of('running'), queued: of('queued') };
  }
  /**
   * 某类任务按一个参数找最近的一次，例如某个档案最近一次重新核查。按开始时刻排（排队中的是提交时刻）：
   * 同类任务按提交顺序一个接一个跑，后提交的开始得晚。不按 updated_at 排：表按 run_id 合并后只留最后一行。
   */
  async latest(kind: string, key: string, value: string): Promise<Task | undefined> {
    const [row] = await this.db.query<{ run_id: string }>(`SELECT run_id FROM ${this.d}.tasks
      WHERE kind = '${esc(kind)}' AND JSONExtractString(input, '${esc(key)}') = '${esc(value)}'
      GROUP BY run_id ORDER BY argMax(started_at, updated_at) DESC LIMIT 1`);
    return row ? this.get(row.run_id) : undefined;
  }

  /** 单次调用流水落 llm_calls。保留失败尝试。只用成功项统计产出，所有返回用量的尝试都计费。 */
  private writeCalls(s: RunState, started: Date, from: number, end: number) {
    const dt = chDate(started);
    return this.db.insert('llm_calls', s.calls.slice(from,end).map((c, i) => ({ dt, run_id: s.runId, kind: s.kind, task: c.task, seq: from + i + 1, model: c.model, effort: c.effort,
      attempt: c.attempt, outcome: c.outcome, prompt_sha: c.prompt_sha, tokens_in: c.tokens_in, cached_in: c.cached_in, tokens_out: c.tokens_out,
      reasoning_out: c.reasoning_out, cost_usd: Math.round(c.cost_usd * 1e5) / 1e5, ms: c.ms, warnings: c.warnings.slice(0, 500), error: c.error.slice(0, 300),
      transport: c.transport || '{}', lesson_ids: c.lesson_ids ?? [], ran_at: new Date() })));
  }

  private write(s: RunState, status: string, trigger: string, input: unknown, output: unknown, error: string, started: Date, finished: Date | null) {
    return this.db.insert('tasks', [{ run_id: s.runId, kind: s.kind, status, trigger, input: JSON.stringify(input ?? {}).slice(0, INPUT_MAX), output: JSON.stringify(output ?? {}).slice(0, 60000),
      error, cost_usd: Math.round(s.cost_usd * 1e5) / 1e5, tokens_in: s.tokens_in, tokens_out: s.tokens_out, started_at: started, finished_at: finished, updated_at: new Date() }]);
  }

  /** started_at 取最新一行：排队的任务被认领后，开始时间是真正开始执行的时刻，排队等待不算进用时。 */
  async list(limit = 50, kind = '', runId = ''): Promise<Task[]> {
    const rows = await this.db.query<Row>(`SELECT run_id, argMax(kind, updated_at) AS kind, argMax(status, updated_at) AS status, argMax(trigger, updated_at) AS trigger, argMax(input, updated_at) AS input,
        argMax(output, updated_at) AS output, argMax(error, updated_at) AS error, argMax(cost_usd, updated_at) AS cost_usd, argMax(tokens_in, updated_at) AS tokens_in, argMax(tokens_out, updated_at) AS tokens_out,
        argMax(started_at, updated_at) AS started_last, argMax(finished_at, updated_at) AS finished_at
      FROM ${this.d}.tasks ${runId ? `WHERE run_id = '${esc(runId)}'` : ''} GROUP BY run_id ${kind ? `HAVING kind = '${esc(kind)}'` : ''} ORDER BY started_last DESC LIMIT ${Math.trunc(limit)}`);
    return rows.map(({ started_last, ...r }) => ({ ...r, started_at: started_last, cost_usd: Number(r.cost_usd), tokens_in: Number(r.tokens_in), tokens_out: Number(r.tokens_out) })) as unknown as Task[];
  }
  async get(runId: string): Promise<Task | undefined> {
    const [row] = await this.list(1, '', runId);
    return row;
  }
  /** 这几类任务在 since 之后开始的记录（补跑判断用，只查当天，量很小）。排队中的还没开始，不算跑过。 */
  async runsSince(kinds: string[], since: Date): Promise<TaskRun[]> {
    if (!kinds.length) return [];
    const rows = await this.db.query<Row>(`SELECT run_id, argMax(kind, updated_at) AS k, argMax(status, updated_at) AS st, argMax(error, updated_at) AS err, argMax(started_at, updated_at) AS started
      FROM ${this.d}.tasks WHERE started_at >= '${chDateTime(since)}' AND kind IN (${kinds.map((k) => `'${esc(k)}'`).join(', ')}) GROUP BY run_id HAVING st != 'queued'`);
    return rows.map((r) => ({ run_id: String(r.run_id), kind: String(r.k), status: String(r.st), error: String(r.err ?? ''), started_at: new Date(`${String(r.started).replace(' ', 'T')}Z`) }));
  }
  /** 最近一次成功的某类任务，简报页 / 首页显示「数据更新于」。 */
  async lastDone(kind: string): Promise<Task | undefined> { return (await this.list(1, kind)).find((t) => t.status === 'done'); }
  /** 批量查询多种任务最近一次成功完成的时刻（用于页面时间标记，返回 ISO 字符串）。 */
  async lastDoneMap(kinds: readonly string[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = Object.fromEntries(kinds.map((k) => [k, null]));
    if (!kinds.length) return out;
    const rows = await this.db.query<Row>(`
      SELECT k, max(fin) AS last_fin FROM (
        SELECT run_id, argMax(kind, updated_at) AS k, argMax(status, updated_at) AS st, argMax(finished_at, updated_at) AS fin
        FROM ${this.d}.tasks WHERE kind IN (${kinds.map((k) => `'${esc(k)}'`).join(', ')}) GROUP BY run_id HAVING st = 'done'
      ) GROUP BY k`);
    for (const r of rows) {
      if (r.last_fin) out[String(r.k)] = new Date(`${String(r.last_fin).replace(' ', 'T')}Z`).toISOString();
    }
    return out;
  }
}
