// 共用的北京时间换算和任务记录。时刻表与补跑判定只在 schedule-v2.ts 定义。

/** 进程重启时把上个进程留下的「运行中」任务标成失败，error 用这句：补跑认它，被打断的流水线立刻重跑。 */
export const INTERRUPTED_ERROR = '进程重启，任务被中断';
/** 补跑判断用的一条任务记录（每个 run_id 取最新状态）。 */
export type TaskRun = { run_id: string; kind: string; status: string; error: string; started_at: Date };

export const BJ_OFFSET_MS = 8 * 3600_000;
const DAY_MS = 86400_000;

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
