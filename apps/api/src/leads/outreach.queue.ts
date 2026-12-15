import type { Scan } from './outreach.rules';

/** 一轮内一个原文键只占一个位置。抽取、复用、调查都不是已判，只有写入决定才结算。 */
export type WorkState = {
  followup: boolean; arrived: boolean; selected: boolean; extracted: boolean; reused: boolean;
  outcome?: 'reviewed' | 'evidence' | 'error';
  checked?: boolean; qualified?: number; deadlineHeld?: boolean;
};

export function queueTotals(items: readonly WorkState[]) {
  const count = () => ({ pending: 0, arrived: 0, selected: 0, unselected: 0, extracted: 0, reused: 0, screened: 0,
    researched: 0, qualified: 0, evidenceOnly: 0, errors: 0, deferred: 0, deadlineHeld: 0, remaining: 0 });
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
      if (item.checked) n.researched++;
      if (item.outcome === 'evidence') n.evidenceOnly++;
      n.qualified += item.qualified ?? 0;
    } else {
      n.remaining++;
      if (item.deadlineHeld) n.deadlineHeld++;
      if (!item.selected) n.unselected++;
      else if (item.outcome === 'error') n.errors++;
      else n.deferred++;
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
