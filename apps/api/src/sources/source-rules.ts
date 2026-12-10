// 信息源运行状态的纯规则：健康、质量分、付费额度分配。不碰库，方便单测。
import type { SourceHealth } from '@medo-radar/shared';

const DAY = 86400_000;
/** 连续失败几轮算不稳定 */
export const DEGRADED_AFTER_FAILURES = 3;
/** 连续失败多少天算失效：失效的源平时不抓，每周一试一次，恢复了自动回来 */
export const FAILED_AFTER_DAYS = 14;
/** 多久没有新内容算停更（只看发布型的源：订阅源、更新页、官号；搜索型的源没结果是正常的） */
export const STALE_AFTER_DAYS = 30;

export type HealthIn = { lastOkAt?: Date; consecutiveFailures: number; failingSince?: Date; lastItemAt?: Date; publisher: boolean };
export function healthOf(x: HealthIn, now = new Date()): SourceHealth {
  if (x.consecutiveFailures > 0 && x.failingSince && now.getTime() - x.failingSince.getTime() >= FAILED_AFTER_DAYS * DAY) return 'failed';
  if (!x.lastOkAt && !x.consecutiveFailures) return 'unknown';
  if (x.consecutiveFailures >= DEGRADED_AFTER_FAILURES) return 'degraded';
  if (!x.lastOkAt) return 'degraded';
  if (x.publisher && x.lastItemAt && now.getTime() - x.lastItemAt.getTime() > STALE_AFTER_DAYS * DAY) return 'degraded';
  return 'healthy';
}

/** 有用率的先验：样本不够时不让一个新源因为前几条不走运就垫底 */
export const USEFUL_PRIOR = 0.3;
export const USEFUL_MIN_SAMPLE = 10;
/** 质量分 0～1：健康 0.25 + 新鲜度 0.15 + 活跃度 0.1 + 有用率 0.5。 */
export function qualityOf(x: { health: SourceHealth; lastItemAt?: Date; itemsPerDay: number; labeled: number; useful: number }, now = new Date()): number {
  const health = x.health === 'healthy' ? 1 : x.health === 'failed' ? 0 : 0.5;
  const ageDays = x.lastItemAt ? (now.getTime() - x.lastItemAt.getTime()) / DAY : 60;
  const fresh = ageDays <= 2 ? 1 : Math.max(0, 1 - (ageDays - 2) / 58);
  const activity = Math.min(1, Math.log(1 + Math.max(0, x.itemsPerDay)) / Math.log(11));
  const useful = x.labeled >= USEFUL_MIN_SAMPLE ? x.useful / x.labeled : USEFUL_PRIOR;
  return Math.round((0.25 * health + 0.15 * fresh + 0.1 * activity + 0.5 * useful) * 100) / 100;
}

// ---------- 付费额度 ----------
/** 预算项取这个值表示不限（2026-12-10 用户决定采集不设花费上限） */
export const UNLIMITED = -1;
export const isUnlimited = (v: unknown): boolean => Number(v) < 0;
/** 新源或数据不足时先给这么多条试试 */
export const EXPLORE_QUOTA = 10;
/** 单条成本要有这么多打标样本才可信 */
export const COST_MIN_LABELED = 20;
/** 单条成本高于同类中位数这么多倍算「过高」：先降到每 3 天抓一次 */
export const SLOW_FACTOR = 3;
export const SLOW_CADENCE_DAYS = 3;
/** 被判过高之后多少天还没改善就停抓 */
export const SLOW_STOP_DAYS = 14;
/** 预算不够时最多把一个源拉长到每几天抓一次；再长就等于不抓了，直接给 0 并写明原因 */
export const MAX_CADENCE_DAYS = 6;

export type PaidSource = {
  id: string;
  /** 预算池：同一个池的源分同一份日预算。每个数据集一个池，各数据集的付费采集互不挤占 */
  pool: string;
  own: boolean; unitPrice: number;
  /** 一次请求最少要付几条的钱：Glasser 按页计费，额度不能比一页小 —— 小了就是付一页的钱只留几条。 */
  minBatch: number;
  /**
   * 按实际返回的条数计费：额度只是上限，估算当日花费时按「近 7 天日均 × 1.3 + 2」算，不按额度算。
   * 现在的服务商都按页计费，这个开关留给以后按条计费的数据源。
   */
  perItemBilling?: boolean;
  /** 近 7 天日均新入库条数；undefined = 还没跑过 */
  itemsPerDay?: number;
  labeled: number; useful: number; cost: number;
  /** 人手工设的硬上限，0 = 不设 */
  manualCap: number; failed: boolean; slowSince?: string;
  /** 人挑定的源（行业博主）：成本高于同类也不降频、不停抓，只在预算里按真实发帖量给额度 */
  pinned?: boolean;
};
export type Allocation = { quota: number; cadence_days: number; slow_since: string; note: string };

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0; };

/**
 * 每天给付费源分当日额度。额度跟着真实新增量走（近 7 天日均 × 1.3 + 2），所以能涨也能落，不会像「调上限」那样只降不升。
 * 预算不够时所有源按同一比例缩：缩完不足一次最小请求量的，改成隔几天抓一次（每次抓最小量），而不是让成本最低的源把预算拿光 ——
 * 拿不到额度的源就没有新样本，排名永远翻不了身。成本长期高于同类 3 倍的源先降频、再停抓。
 * 自家产品的源不限量、不占预算名额（预算只约束竞品与领域）。
 * dailyBudget 按预算池给（池 → 当日美元），池里没配预算等于 0；-1 是不限：各源按需要量给足（设了 cap 的按 cap 拿满），不按成本降频。
 */
export function allocate(sources: PaidSource[], dailyBudget: Record<string, number>, today: string): Record<string, Allocation> {
  const out: Record<string, Allocation> = {};
  const pools = [...new Set(sources.map((s) => s.pool))];
  for (const pool of pools) {
    const list = sources.filter((s) => s.pool === pool);
    const cpu = (s: PaidSource): number | undefined => (s.labeled >= COST_MIN_LABELED ? (s.useful > 0 ? s.cost / s.useful : Infinity) : undefined);
    const known = list.filter((s) => !s.own && !s.pinned).map(cpu).filter((x): x is number => x !== undefined && Number.isFinite(x));
    const mid = median(known);
    const unlimited = isUnlimited(dailyBudget[pool]);
    const budget = Math.max(0, Number(dailyBudget[pool] ?? 0));
    const rest: { s: PaidSource; a: Allocation; want: number }[] = [];
    for (const s of list) {
      if (s.own) { out[s.id] = { quota: -1, cadence_days: 1, slow_since: '', note: '自家产品不限量' }; continue; }
      if (s.failed) { out[s.id] = { quota: 0, cadence_days: 1, slow_since: '', note: '源已失效，每周一试抓' }; continue; }
      if (unlimited) {
        const want = s.manualCap > 0 ? s.manualCap : Math.max(EXPLORE_QUOTA, Math.ceil((s.itemsPerDay ?? 0) * 1.3) + 2);
        out[s.id] = { quota: Math.max(want, s.minBatch, 1), cadence_days: 1, slow_since: '', note: s.manualCap > 0 ? '预算不限，按 cap 拿满' : '预算不限，按近 7 天真实新增量' };
        continue;
      }
      const c = cpu(s);
      const slow = !s.pinned && c !== undefined && mid > 0 && c > SLOW_FACTOR * mid;
      const slowSince = slow ? (s.slowSince || today) : '';
      if (slow && daysBetween(slowSince, today) >= SLOW_STOP_DAYS) { out[s.id] = { quota: 0, cadence_days: 1, slow_since: slowSince, note: `每条有用内容的成本连续 ${SLOW_STOP_DAYS} 天高于同类 ${SLOW_FACTOR} 倍，已停抓` }; continue; }
      const min = Math.max(1, s.minBatch);
      let want = s.itemsPerDay === undefined || s.labeled < COST_MIN_LABELED ? Math.max(EXPLORE_QUOTA, Math.ceil((s.itemsPerDay ?? 0) * 1.3) + 2) : Math.ceil(s.itemsPerDay * 1.3) + 2;
      if (s.manualCap > 0) want = Math.min(want, s.manualCap);
      want = Math.max(want, min);
      rest.push({ s, want, a: { quota: want, cadence_days: slow ? SLOW_CADENCE_DAYS : 1, slow_since: slowSince, note: slow ? `每条有用内容的成本高于同类 ${SLOW_FACTOR} 倍，改为每 ${SLOW_CADENCE_DAYS} 天抓一次` : s.labeled < COST_MIN_LABELED ? '样本不足，先按探索额度抓' : '按近 7 天真实新增量' } });
    }
    const expected = (x: { s: PaidSource; want: number }) => (x.s.perItemBilling && x.s.itemsPerDay !== undefined ? Math.min(x.want, Math.ceil(x.s.itemsPerDay * 1.3) + 2) : x.want);
    const total = rest.reduce((sum, x) => sum + (expected(x) * x.s.unitPrice) / x.a.cadence_days, 0);
    const ratio = total > 0 ? Math.min(1, budget / total) : 1;
    for (const { s, want, a } of rest) {
      if (ratio >= 1) { out[s.id] = a; continue; }
      const min = Math.max(1, s.minBatch);
      const scaled = Math.floor(want * ratio);
      if (scaled >= min) { out[s.id] = { ...a, quota: scaled, note: `${a.note}；当日预算不够，按比例缩到 ${scaled} 条` }; continue; }
      // 缩完不够一次最小请求：每次仍抓最小量，把间隔拉长到花费相当
      const cadence = ratio > 0 ? Math.ceil((a.cadence_days * min) / (want * ratio)) : Infinity;
      if (cadence <= MAX_CADENCE_DAYS) out[s.id] = { ...a, quota: min, cadence_days: Math.max(a.cadence_days, cadence), note: `${a.note}；当日预算不够，改为每 ${Math.max(a.cadence_days, cadence)} 天抓 ${min} 条` };
      else out[s.id] = { ...a, quota: 0, note: '当日预算不够分给它：调高每日预算，或停掉几个付费源' };
    }
  }
  return out;
}

export function daysBetween(a: string, b: string): number {
  const x = Date.parse(a.slice(0, 10) + 'T00:00:00Z'), y = Date.parse(b.slice(0, 10) + 'T00:00:00Z');
  return Number.isFinite(x) && Number.isFinite(y) ? Math.round((y - x) / DAY) : 0;
}

/** 降频的源今天轮不轮得到：按 id 把源错开，不让它们挤在同一天。 */
export function dueToday(id: string, cadenceDays: number, now = new Date()): boolean {
  if (cadenceDays <= 1) return true;
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return (Math.floor(now.getTime() / DAY) + h) % cadenceDays === 0;
}
