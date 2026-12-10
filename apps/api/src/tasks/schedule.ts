// 定时流水线的时刻表与补跑规则（纯函数，调度器与流水线共用）。时刻按北京时间（固定 UTC+8，没有夏令时）。

/** 进程重启时把上个进程留下的「运行中」任务标成失败，error 用这句：补跑认它，被打断的流水线立刻重跑。 */
export const INTERRUPTED_ERROR = '进程重启，任务被中断';
/** 补跑判断用的一条任务记录（每个 run_id 取最新状态）。 */
export type TaskRun = { run_id: string; kind: string; status: string; error: string; started_at: Date };

export const BJ_OFFSET_MS = 8 * 3600_000;
const DAY_MS = 86400_000;

export const PIPELINE_NAMES = ['daily', 'community', 'backup', 'morning', 'digest', 'weekly', 'review'] as const;
export type PipelineName = (typeof PIPELINE_NAMES)[number];
/**
 * kind：这条流水线在 tasks 表里的记录种类，补跑按它判断跑没跑过。多步的流水线是一个外层任务（pipe_*），各步是它里面的任务；
 * 单步的直接用那一步的种类。hours：北京时间的整点；mondayOnly：只在周一；noRetry：失败了当天不重跑。
 * 顺序就是同一轮里启动的顺序（被依赖的在前）。
 */
export type PipelineSpec = { name: PipelineName; kind: string; hours: number[]; mondayOnly?: boolean; noRetry?: boolean };
export const PIPELINES: readonly PipelineSpec[] = [
  { name: 'daily', kind: 'pipe_daily', hours: [0] },
  { name: 'community', kind: 'pipe_community', hours: [1, 7, 13, 19] },
  { name: 'backup', kind: 'backup', hours: [3], noRetry: true },   // 失败多半是备份磁盘没配好，重跑也一样，等人看任务页
  { name: 'morning', kind: 'pipe_morning', hours: [8] },
  { name: 'digest', kind: 'pipe_digest', hours: [9] },
  { name: 'weekly', kind: 'weekly_report', hours: [9], mondayOnly: true },
  { name: 'review', kind: 'review', hours: [10], mondayOnly: true },
];
export const pipelineSpec = (name: PipelineName): PipelineSpec => PIPELINES.find((p) => p.name === name)!;

/** 北京时间当天 00:00 对应的 UTC 时刻。 */
export function bjDayStart(now: Date): Date {
  return new Date(Math.floor((now.getTime() + BJ_OFFSET_MS) / DAY_MS) * DAY_MS - BJ_OFFSET_MS);
}
/** 北京时间的日期 YYYY-MM-DD。 */
export function bjDate(now: Date): string {
  return new Date(now.getTime() + BJ_OFFSET_MS).toISOString().slice(0, 10);
}
/** 北京时间当天 hour:minute 对应的 UTC 时刻。 */
export function bjAt(now: Date, hour: number, minute = 0): Date {
  return new Date(bjDayStart(now).getTime() + hour * 3600_000 + minute * 60_000);
}
/** 北京时间的星期几（0 = 周日）。 */
export function bjWeekday(now: Date): number {
  return new Date(now.getTime() + BJ_OFFSET_MS).getUTCDay();
}

/** 当天（北京时间）最近一次该跑的时刻；当天还没到第一个时刻、或今天不是它跑的日子，返回 null（跨天不补）。 */
export function lastSlot(spec: PipelineSpec, now: Date): Date | null {
  if (spec.mondayOnly && bjWeekday(now) !== 1) return null;
  const due = spec.hours.map((h) => bjAt(now, h)).filter((t) => t.getTime() <= now.getTime());
  return due.length ? due[due.length - 1] : null;
}

/** 失败的记录过了这么久才重跑：重活模型断开这类失败，下一轮补跑时重试，但不每 20 秒打一次。 */
export const RETRY_FAILED_MS = 30 * 60_000;

/**
 * 该不该补跑：当天最近一次该跑的时刻之后，这条流水线有正在跑或跑完的记录就不跑；
 * 失败的记录在 RETRY_FAILED_MS 内也算跑过，过了就重跑（noRetry 的一直算跑过）；被进程重启打断的（启动时标成失败）立刻重跑。
 */
export function needsRun(spec: PipelineSpec, now: Date, runs: readonly TaskRun[]): boolean {
  const slot = lastSlot(spec, now);
  if (!slot) return false;
  return !runs.some((r) => r.kind === spec.kind && r.started_at.getTime() >= slot.getTime() && (
    r.status !== 'failed' || (!r.error.startsWith(INTERRUPTED_ERROR) && (spec.noRetry || now.getTime() - r.started_at.getTime() < RETRY_FAILED_MS))));
}

/** 这一轮该启动哪些流水线（按 PIPELINES 的顺序）；busy 是正在跑的，不重复启动。 */
export function duePipelines(now: Date, runs: readonly TaskRun[], busy: (spec: PipelineSpec) => boolean): PipelineName[] {
  return PIPELINES.filter((p) => !busy(p) && needsRun(p, now, runs)).map((p) => p.name);
}

/** 日志里的时刻表：从 PIPELINES 生成，改了时刻不会和日志对不上。 */
export function describePipelines(list: readonly PipelineSpec[] = PIPELINES): string {
  return list.map((p) => `${p.name} ${p.mondayOnly ? '周一 ' : ''}${p.hours.map((h) => `${String(h).padStart(2, '0')}:00`).join(' ')}`).join(' / ');
}
