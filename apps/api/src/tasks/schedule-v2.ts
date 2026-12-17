// 唯一的业务时刻表。调度、手动流水线、隔离观察和页面时间标记都从这里读取。
import type { TaskKind } from '@medo-radar/shared';
import { BJ_OFFSET_MS, INTERRUPTED_ERROR, bjAt, bjWeekday, type TaskRun } from './schedule';

export const PIPELINE_V2_NAMES = ['daily', 'community', 'backup', 'digest', 'weekly', 'review'] as const;
export type PipelineV2Name = (typeof PIPELINE_V2_NAMES)[number];

export type PipelineV2Spec = {
  name: PipelineV2Name;
  kind: TaskKind;
  /** 北京时间整点 */
  hours: readonly number[];
  /** 限定星期几（0 = 周日，1 = 周一），省略表示每天 */
  weekday?: number;
  /** 退避间隔（分钟），长度即最大重试次数；空数组表示失败当天不自动重试 */
  retryBackoffMins: readonly number[];
  /** 超过北京时间的该整点后停止重试（例如简报 11:00 停止重试） */
  retryDeadlineHour?: number;
  /** 重试是否按固定间隔（简报每 15 分钟重跑直到 11:00，不限 3 次） */
  fixedRetryUntilDeadline?: boolean;
};

export const PIPELINES_V2: readonly PipelineV2Spec[] = [
  { name: 'daily', kind: 'pipe_daily', hours: [0], retryBackoffMins: [15, 30, 60] },
  { name: 'community', kind: 'pipe_community', hours: [1, 7, 13, 19], retryBackoffMins: [15, 30, 60] },
  { name: 'backup', kind: 'backup', hours: [3], retryBackoffMins: [] },
  { name: 'digest', kind: 'pipe_digest', hours: [9], retryBackoffMins: [15], retryDeadlineHour: 11, fixedRetryUntilDeadline: true },
  { name: 'weekly', kind: 'weekly_report', hours: [9], weekday: 1, retryBackoffMins: [15, 30, 60] },
  { name: 'review', kind: 'review', hours: [22], weekday: 0, retryBackoffMins: [15, 30, 60] },
];

export const pipelineV2Spec = (name: PipelineV2Name): PipelineV2Spec => PIPELINES_V2.find((p) => p.name === name)!;

/** 当天（北京时间）最近一次该跑的时刻；当天未到或不是对应星期几返回 null（跨天不补）。 */
export function lastSlotV2(spec: PipelineV2Spec, now: Date): Date | null {
  if (spec.weekday !== undefined && bjWeekday(now) !== spec.weekday) return null;
  const due = spec.hours.map((h) => bjAt(now, h)).filter((t) => t.getTime() <= now.getTime());
  return due.length ? due[due.length - 1] : null;
}

/** 从 now 往后最近一次该跑的时刻（用于页面「下一轮 XX:XX」时间标记）。 */
export function nextSlotV2(spec: PipelineV2Spec, now: Date): Date {
  for (let dayOffset = 0; dayOffset <= 7; dayOffset++) {
    const probe = new Date(now.getTime() + dayOffset * 86400_000);
    if (spec.weekday !== undefined && bjWeekday(probe) !== spec.weekday) continue;
    for (const h of spec.hours) {
      const t = bjAt(probe, h);
      if (t.getTime() > now.getTime()) return t;
    }
  }
  return bjAt(new Date(now.getTime() + 86400_000), spec.hours[0]);
}

const isSuccess = (status: string) => status === 'ok' || status === 'done' || status === 'completed';

/**
 * 补跑与重试判定（只认成功记录）：
 * - slot 之后有成功或正在运行的记录：不再跑；
 * - 没有任何记录：立刻跑；
 * - 全部失败：
 *   - 若最近一次是被进程重启打断的：立刻重跑；
 *   - 若无重试配置（backup）：不再跑；
 *   - 若过了 retryDeadlineHour（例如简报过了 11:00）：不再跑；
 *   - 普通退避：失败次数（不含重启打断）超过 retryBackoffMins.length 时停止；否则等够对应退避分钟数再跑；
 *   - 固定间隔（简报）：距上次失败满 retryBackoffMins[0] 分钟即重跑，直到截止时间。
 */
export function needsRunV2(spec: PipelineV2Spec, now: Date, runs: readonly TaskRun[]): boolean {
  const slot = lastSlotV2(spec, now);
  if (!slot) return false;

  const recent = runs
    .filter((r) => r.kind === spec.kind && r.started_at.getTime() >= slot.getTime())
    .sort((a, b) => a.started_at.getTime() - b.started_at.getTime());

  if (!recent.length) return true;
  if (recent.some((r) => isSuccess(r.status) || r.status === 'running')) return false;

  const last = recent[recent.length - 1];
  if (last.error.startsWith(INTERRUPTED_ERROR)) return true;
  if (!spec.retryBackoffMins.length) return false;
  if (spec.retryDeadlineHour !== undefined && now.getTime() >= bjAt(now, spec.retryDeadlineHour).getTime()) {
    return false;
  }

  const realFails = recent.filter((r) => r.status === 'failed' && !r.error.startsWith(INTERRUPTED_ERROR));
  const elapsedMs = now.getTime() - last.started_at.getTime();
  if (spec.fixedRetryUntilDeadline) {
    return elapsedMs >= spec.retryBackoffMins[0] * 60_000;
  }
  if (realFails.length > spec.retryBackoffMins.length) return false;
  const waitMins = spec.retryBackoffMins[realFails.length - 1];
  return elapsedMs >= waitMins * 60_000;
}

export function duePipelinesV2(now: Date, runs: readonly TaskRun[], busy: (spec: PipelineV2Spec) => boolean): PipelineV2Name[] {
  return PIPELINES_V2.filter((p) => !busy(p) && needsRunV2(p, now, runs)).map((p) => p.name);
}

/** 定时历史复核的唯一次入口：北京时间每天 04:00，避开备份、简报和常规采集时段。 */
export const OUTREACH_HISTORY_HOUR = 4;
export type OutreachHistorySchedule = { enabled: boolean; days: number | null; limit: number | null };
export type OutreachHistoryBatch = { scope: 'history'; days: number; limit: number; order: 'expiry' };

/**
 * 定时历史复核只在显式启用且写明天数、条数时成立，始终临期优先。
 * 每天最多一批：到点后只要已有任何 outreach 运行（手动、增量或本批），当天就不再启动，避免并发争抢和失败后自动重发付费请求。
 */
export function scheduledOutreachHistory(now: Date, cfg: OutreachHistorySchedule, runs: readonly TaskRun[], busy: boolean): OutreachHistoryBatch | null {
  if (!cfg.enabled || busy) return null;
  const slot = bjAt(now, OUTREACH_HISTORY_HOUR);
  if (now.getTime() < slot.getTime()) return null;
  const { days, limit } = cfg;
  if (days === null || limit === null || !Number.isInteger(days) || days < 1 || days > 30 || !Number.isInteger(limit) || limit < 1 || limit > 500) return null;
  if (runs.some((r) => r.kind === 'outreach' && r.started_at.getTime() >= slot.getTime())) return null;
  return { scope: 'history', days, limit, order: 'expiry' };
}

/**
 * 进程内「待续」追踪器（PRD「运行机制与定时」）：
 * 某一步被另一轮占着时记一次待续，占着的那次跑完后如果 pending 为真，立刻再补跑一次，
 * 避免本轮新入库的内容干等到下一轮（默认每个任务种类最多连续补跑 2 次防抖）。
 */
export class PendingFollowupTracker {
  private readonly pending = new Set<string>();
  mark(kind: string): void { this.pending.add(kind); }
  consume(kind: string): boolean {
    if (!this.pending.has(kind)) return false;
    this.pending.delete(kind);
    return true;
  }
  has(kind: string): boolean { return this.pending.has(kind); }
}

/** 格式化北京时间的 HH:MM 或 明天/周X HH:MM，用于前端板块标题旁的时间标记。 */
export function formatBjSlotLabel(slot: Date, now: Date): string {
  const sBj = new Date(slot.getTime() + BJ_OFFSET_MS);
  const nBj = new Date(now.getTime() + BJ_OFFSET_MS);
  const hhmm = `${String(sBj.getUTCHours()).padStart(2, '0')}:${String(sBj.getUTCMinutes()).padStart(2, '0')}`;
  const sDay = sBj.toISOString().slice(0, 10);
  const nDay = nBj.toISOString().slice(0, 10);
  if (sDay === nDay) return hhmm;
  const tomorrow = new Date(nBj.getTime() + 86400_000).toISOString().slice(0, 10);
  if (sDay === tomorrow) return `明天 ${hhmm}`;
  const wk = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][sBj.getUTCDay()];
  return `${wk} ${hhmm}`;
}

export type FreshnessMark = {
  kind: 'snapshot' | 'rolling';
  last_ok_at: string | null;
  next_at: string;
  next_label: string;
  label: string;
};

/** 生成板块级时间标记（前端直接展示，界面上不出现「批」「流」术语）。 */
export function buildFreshnessMarks(now: Date, lastOkByKind: Record<string, string | null>): Record<string, FreshnessMark> {
  const mk = (name: PipelineV2Name, kind: 'snapshot' | 'rolling', prefix: string): FreshnessMark => {
    const spec = pipelineV2Spec(name);
    const next = nextSlotV2(spec, now);
    const nextLabel = formatBjSlotLabel(next, now);
    const lastOk = lastOkByKind[spec.kind] ?? null;
    const lastHHMM = lastOk ? formatBjSlotLabel(new Date(lastOk), now) : '尚未完成';
    const label = kind === 'snapshot'
      ? `${lastHHMM} 生成的快照 · 下次更新：${nextLabel}`
      : `${prefix} ${lastHHMM} 更新 · 下一轮 ${nextLabel}`;
    return { kind, last_ok_at: lastOk, next_at: next.toISOString(), next_label: nextLabel, label };
  };
  return {
    digest: mk('digest', 'snapshot', '简报'),
    weekly: mk('weekly', 'snapshot', '周报'),
    community: mk('community', 'rolling', '社区信源'),
    daily: mk('daily', 'rolling', 'LinkedIn 与官网'),
    review: mk('review', 'snapshot', '周复盘'),
  };
}
