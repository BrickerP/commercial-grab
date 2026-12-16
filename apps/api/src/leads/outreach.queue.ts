import { COLLECT_DATASETS } from '@medo-radar/shared';
import { ACTIVE_DAYS, type Scan } from './outreach.rules';

export type IntakeScope = 'incremental' | 'history' | 'origin' | 'backfill';
export type Intake = {
  scope: IntakeScope; days: number; limit?: number; origin?: string; sources?: Set<string>; dataset?: typeof COLLECT_DATASETS[number];
  /** 仅历史人工复核可改为先处理最早到期的原文。 */
  order?: 'priority' | 'expiry';
};

/** 只有显式历史复核或回采任务才能选择存量，普通手动核验传了天数、条数也仍是增量。 */
export function intake(params: Record<string, unknown>, backfill?: readonly string[]): Intake {
  const origin = params.origin;
  if (origin !== undefined && (typeof origin !== 'string' || !/^[a-z0-9_]+:.{1,200}$/i.test(origin))) {
    throw new Error('单条复核需填写完整的 platform:external_id');
  }
  if (params.scope !== undefined && params.scope !== 'incremental' && params.scope !== 'history') throw new Error('未知核查范围');
  if (params.scope === 'incremental' && origin) throw new Error('单条复核不能同时指定增量范围');
  const scope = backfill ? 'backfill' : origin ? 'origin' : params.scope === 'history' ? 'history' : 'incremental';
  const dataset = COLLECT_DATASETS.find((id) => id === params.dataset);
  if (params.dataset !== undefined && !dataset) throw new Error('请选择已有采集授权的数据集');
  if (params.order !== undefined && params.order !== 'priority' && params.order !== 'expiry') throw new Error('未知排序方式');
  if (params.order !== undefined && scope !== 'history') throw new Error('只有历史复核可以指定排序方式');
  if (params.source !== undefined || scope === 'history' && Object.keys(params).some((key) =>
    !['scope','days','limit','origin','source_id','source_ids','dataset','order'].includes(key))) {
    throw new Error('未知核查条件，指定来源请使用 source_id 或 source_ids');
  }
  if (scope === 'history' && (params.days === undefined || params.limit === undefined)) throw new Error('历史复核必须明确天数和条数');
  const days = params.days === undefined ? ACTIVE_DAYS : params.days;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > ACTIVE_DAYS) {
    throw new Error(`核查天数须为 1 至 ${ACTIVE_DAYS} 的整数`);
  }
  const limit = params.limit === undefined && backfill ? 500 : params.limit;
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 500)) {
    throw new Error('核查条数须为 1 至 500 的整数');
  }
  if (params.source_ids !== undefined && params.source_id !== undefined) throw new Error('只能指定一种来源范围');
  const ids = backfill ?? (params.source_id !== undefined ? [params.source_id] : params.source_ids);
  if (ids !== undefined && (!Array.isArray(ids) || !backfill && !ids.length || !ids.every((id) => typeof id === 'string' && id.trim()))) {
    throw new Error('请明确核查来源');
  }
  return { scope, days, origin, dataset, limit: origin ? 1 : limit, sources: Array.isArray(ids) ? new Set<string>(ids) : undefined,
    order: params.order as Intake['order'] | undefined };
}

/** 历史与运行队列分别结算。过了时效的原文留在原库，不计为已经判过。 */
export function historyCounts(activatedAt: string, days: number) {
  return { activatedAt, days, unjudged: 0, previouslyJudged: 0, delivered: 0, reactivated: 0,
    pending: 0, selected: 0, screened: 0, remaining: 0, windowPending: 0, windowRemaining: 0 };
}

/** 当轮信号先读，持续有新增时仍给已开启的核查保留位置。 */
export function newestFirst<T>(incoming: T[], previous: T[]) {
  if (!incoming.length || !previous.length) return incoming.length ? incoming : previous;
  const result: T[] = [];
  let newer = 0, older = 0;
  while (newer < incoming.length || older < previous.length) {
    for (let n = 0; n < 4 && newer < incoming.length; n++) result.push(incoming[newer++]);
    if (older < previous.length) result.push(previous[older++]);
  }
  return result;
}

/** 到期风险优先于历史分数；同到期时沿用高信号优先。 */
export function expiringFirst<T>(rows: readonly T[], expires: (row:T) => number, score: (row:T) => number) {
  return [...rows].sort((a,b) => expires(a) - expires(b) || score(b) - score(a));
}

/** 为已完成取证而被中断的项目保留一次首发，随后每五项轮到一次。其余名额沿用原来顺序。 */
export function resumeReviews<T>(queue: T[], waiting: (row: T) => boolean) {
  const ready: T[] = [], other: T[] = [];
  for (const row of queue) (waiting(row) ? ready : other).push(row);
  if (!ready.length) return queue;
  return [ready[0],...newestFirst(other,ready.slice(1))];
}

/** 一轮内一个原文键只占一个位置。抽取、复用、调查都不是已判，只有写入决定才结算。 */
export type WorkState = {
  followup: boolean; arrived: boolean; selected: boolean; extracted: boolean; reused: boolean;
  /** reviewed 只表示已有终局判断；等待复查不是完成。 */
  outcome?: 'reviewed' | 'evidence' | 'waiting' | 'error';
  terminal?: 'excluded' | 'stopped' | 'unqualified' | 'qualified';
  checked?: boolean; qualified?: number; atReview?:boolean; deadlineHeld?: boolean; rejected?: boolean; rejectionHeld?: boolean;
  /** 终审认为商业上值得跟进，但因入口或许可尚未交付。 */
  commercialQualified?: number;
};

export function queueTotals(items: readonly WorkState[]) {
  const count = () => ({ pending: 0, arrived: 0, selected: 0, unselected: 0, extracted: 0, reused: 0, screened: 0,
    researched: 0, qualified: 0, commercialQualified: 0, excluded: 0, stopped: 0, unqualified: 0, waiting: 0, evidenceOnly: 0,
    errors: 0, rejected: 0, rejectionHeld: 0, deferred: 0, deadlineHeld: 0, awaitingReview: 0, remaining: 0 });
  const primary = count(), supplemental = count();
  for (const item of items) {
    const n = item.followup ? supplemental : primary;
    n.pending++;
    if (item.arrived) n.arrived++;
    if (item.selected) n.selected++;
    if (item.extracted) n.extracted++;
    if (item.reused) n.reused++;
    if (item.outcome === 'reviewed' || item.outcome === 'evidence') {
      n.screened++;
      if (item.checked && item.outcome === 'reviewed') n.researched++;
      if (item.outcome === 'evidence') n.evidenceOnly++;
      n.qualified += item.qualified ?? 0;
      n.commercialQualified += item.commercialQualified ?? 0;
      if (item.terminal === 'excluded') n.excluded++;
      else if (item.terminal === 'stopped') n.stopped++;
      else if (item.terminal === 'unqualified') n.unqualified++;
    } else {
      n.remaining++;
      if (item.outcome === 'waiting') n.waiting++;
      n.commercialQualified += item.commercialQualified ?? 0;
      if (item.atReview) n.awaitingReview++;
      if (item.deadlineHeld) n.deadlineHeld++;
      if (item.rejectionHeld) n.rejectionHeld++;
      if (!item.selected) n.unselected++;
      else if (item.outcome === 'error') {
        n.errors++;
        if (item.rejected) n.rejected++;
      }
      else if (!item.outcome) n.deferred++;
    }
  }
  const totals = count();
  for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] = primary[k] + supplemental[k];
  return { ...totals, queue: { primary, supplemental } };
}

/** 同一原文有独立检索命中时始终按原始候选核验。缺判断、存在独立触发或业务约束时也继续查。 */
export function supportingContext(followup: boolean, scan: Scan) {
  return followup && scan.kind === 'watch' && scan.evidenceOnly === true && Boolean(scan.reason.trim()) &&
    !scan.trigger && !scan.constraint && !scan.scale;
}

/** 稳定地先让不同路径、不同发布者各取得一次机会，组内沿用阅读顺序。 */
export function rotateBy<T>(rows: readonly T[], key: (row: T) => string | undefined) {
  const counts = new Map<string, number>();
  const levels: T[][] = [];
  for (const row of rows) {
    const group = key(row);
    const seen = group ? counts.get(group) ?? 0 : 0;
    if (group) counts.set(group, seen + 1);
    (levels[seen] ??= []).push(row);
  }
  return levels.flat();
}
