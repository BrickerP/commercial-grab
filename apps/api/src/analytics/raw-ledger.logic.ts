// 原始提及账本的纯分类逻辑：逐条给出唯一归属，并聚合成守恒的平台报表。
import {
  RAW_LEDGER_PLATFORM_LABEL, RAW_LEDGER_PLATFORMS,
  type RawLedgerCategory, type RawLedgerChecks, type RawLedgerCounts, type RawLedgerOutcome, type RawLedgerReport, type RawLedgerRow,
} from '@medo-radar/shared';
import { ACTIVE_DAYS, discoveryPriority, publicUrl } from '../leads/outreach.rules';
import { missingSource, sourceMaterial, type SourceRow } from '../leads/outreach.service';

const DAY_MS = 86400_000;

export type RawLedgerMentionRow = SourceRow & { unavailable?: unknown };

export type RawLedgerVerdict = {
  category: RawLedgerCategory;
  /** 仅 invalidLink 携带：区分空链接与非公网/畸形链接。 */
  detail?: 'missingLink' | 'malformedLink';
};

export type RawLedgerRecord = {
  row: RawLedgerMentionRow;
  /** 由 candidateEvidence().match(material).reason 得出，仅 irrelevant / suppressed 进入账本。 */
  evidenceReason?: string | null;
  /** 最新 buyer_decision_v2 的 status。 */
  decisionStatus?: string | null;
  /** 是否出现在持久化的 outreach 未完成记录 rejected 列表。 */
  rejected?: boolean;
  /** 是否已持久化尚未被终局/wait/evidence 覆盖的 discovery_error。 */
  discoveryError?: boolean;
};

export type RawLedgerContext = Pick<RawLedgerRecord, 'evidenceReason' | 'decisionStatus' | 'rejected' | 'discoveryError'> & { now?: Date | number };

const TERMINAL = new Set(['qualified', 'stop', 'stopped', 'exclude', 'excluded', 'unqualified', 'evidence']);
const WAITING = new Set(['wait', 'waiting']);
const FAILED = new Set(['error', 'failed', 'failure', 'technical_failure', 'rejected']);

/** 决定状态优先于历史失败：已有终局/wait/evidence 时不再计为技术失败。 */
export function rawLedgerOutcome(status?: string | null, rejected = false, discoveryError = false): RawLedgerOutcome {
  const value = String(status ?? '').trim().toLowerCase();
  if (TERMINAL.has(value)) return 'terminal';
  if (WAITING.has(value)) return 'waiting';
  if (FAILED.has(value)) return 'technicalFailure';
  return rejected || discoveryError ? 'technicalFailure' : 'pending';
}

/**
 * 单条 raw 的唯一分类。优先顺序与生产候选筛选一致：
 * 不可用 → 链接无效 → 线索/证据无效 → 缺来源标识 → 抓取时已过期 → 优先级为 0；
 * 其后是有持久化结果的处理状态（终局/等待复查/技术失败），再往后才是排队过期与待处理。
 * 已终局或明确等待复查的记录不会因后来超过 30 天被改写成过期；从未进入队列的 priorityZero 也不会算作排队过期。
 */
export function classifyRawMention(row: RawLedgerMentionRow, ctx: RawLedgerContext = {}): RawLedgerVerdict {
  const material = sourceMaterial(row);
  if (Number(row.unavailable)) return { category: 'unavailable' };
  if (!publicUrl(material.url)) return { category: 'invalidLink', detail: material.url ? 'malformedLink' : 'missingLink' };
  if (ctx.evidenceReason === 'irrelevant' || ctx.evidenceReason === 'suppressed') return { category: 'invalidLead' };
  if (missingSource(material) === 'missingSource') return { category: 'missingSource' };
  const fetchedMs = Date.parse(material.fetchedAt);
  if (missingSource(material, fetchedMs) === 'expired') return { category: 'expiredAtFetch' };
  if (!discoveryPriority(material)) return { category: 'priorityZero' };
  const outcome = rawLedgerOutcome(ctx.decisionStatus, Boolean(ctx.rejected), Boolean(ctx.discoveryError));
  if (outcome !== 'pending') return { category: outcome };
  const nowMs = typeof ctx.now === 'number' ? ctx.now : (ctx.now ?? new Date()).getTime();
  const fetchedExpired = fetchedMs < nowMs - ACTIVE_DAYS * DAY_MS;
  const publishedExpired = missingSource(material, nowMs) === 'expired';
  if (fetchedExpired || publishedExpired) return { category: 'expiredInQueue' };
  return { category: 'pending' };
}

export function emptyRawLedgerCounts(): RawLedgerCounts {
  return {
    raw: 0, invalidUnavailable: 0, invalidLink: 0, expiredAtFetch: 0, expiredInQueue: 0, priorityZero: 0,
    eligible: 0, terminal: 0, waiting: 0, technicalFailure: 0, pending: 0,
    breakdown: { unavailable: 0, invalidLead: 0, missingSource: 0, missingLink: 0, malformedLink: 0 },
  };
}

export function addRawLedgerVerdict(row: RawLedgerRow | RawLedgerCounts, verdict: RawLedgerVerdict): void {
  row.raw++;
  switch (verdict.category) {
    case 'unavailable':
      row.invalidUnavailable++; row.breakdown.unavailable++; break;
    case 'invalidLead':
      row.invalidUnavailable++; row.breakdown.invalidLead++; break;
    case 'missingSource':
      row.invalidUnavailable++; row.breakdown.missingSource++; break;
    case 'invalidLink':
      row.invalidLink++;
      if (verdict.detail === 'malformedLink') row.breakdown.malformedLink++;
      else row.breakdown.missingLink++;
      break;
    case 'expiredAtFetch': row.expiredAtFetch++; break;
    case 'expiredInQueue': row.expiredInQueue++; break;
    case 'priorityZero': row.priorityZero++; break;
    case 'terminal': row.terminal++; row.eligible++; break;
    case 'waiting': row.waiting++; row.eligible++; break;
    case 'technicalFailure': row.technicalFailure++; row.eligible++; break;
    case 'pending': row.pending++; row.eligible++; break;
  }
}

export function rawLedgerRowConserved(row: RawLedgerCounts): boolean {
  return row.raw === row.invalidUnavailable + row.invalidLink + row.expiredAtFetch + row.expiredInQueue + row.priorityZero + row.eligible
    && row.invalidUnavailable === row.breakdown.unavailable + row.breakdown.invalidLead + row.breakdown.missingSource
    && row.invalidLink === row.breakdown.missingLink + row.breakdown.malformedLink
    && row.eligible === row.terminal + row.waiting + row.technicalFailure + row.pending;
}

function sumCounts(rows: readonly RawLedgerCounts[]): RawLedgerCounts {
  const total = emptyRawLedgerCounts();
  for (const row of rows) {
    total.raw += row.raw;
    total.invalidUnavailable += row.invalidUnavailable;
    total.invalidLink += row.invalidLink;
    total.expiredAtFetch += row.expiredAtFetch;
    total.expiredInQueue += row.expiredInQueue;
    total.priorityZero += row.priorityZero;
    total.eligible += row.eligible;
    total.terminal += row.terminal;
    total.waiting += row.waiting;
    total.technicalFailure += row.technicalFailure;
    total.pending += row.pending;
    total.breakdown.unavailable += row.breakdown.unavailable;
    total.breakdown.invalidLead += row.breakdown.invalidLead;
    total.breakdown.missingSource += row.breakdown.missingSource;
    total.breakdown.missingLink += row.breakdown.missingLink;
    total.breakdown.malformedLink += row.breakdown.malformedLink;
  }
  return total;
}

/** 由原始记录构建完整报表；不访问数据库，便于单测零行、平台完整性与守恒。 */
export function buildRawLedger(records: readonly RawLedgerRecord[], now: Date | number = new Date(), platforms: readonly string[] = RAW_LEDGER_PLATFORMS): RawLedgerReport {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const canonical = [...new Set(platforms)];
  const rows = new Map<string, RawLedgerRow>();
  for (const platform of canonical) {
    rows.set(platform, { platform, label: RAW_LEDGER_PLATFORM_LABEL[platform] ?? platform, ...emptyRawLedgerCounts() });
  }
  for (const record of records) {
    const platform = String(record.row.platform ?? '');
    let row = rows.get(platform);
    if (!row) {
      row = { platform, label: RAW_LEDGER_PLATFORM_LABEL[platform] ?? platform, ...emptyRawLedgerCounts() };
      rows.set(platform, row);
    }
    addRawLedgerVerdict(row, classifyRawMention(record.row, { ...record, now: nowMs }));
  }
  const ordered = [...rows.values()].sort((a, b) => {
    const ai = canonical.indexOf(a.platform), bi = canonical.indexOf(b.platform);
    if (ai >= 0 && bi >= 0) return ai - bi;
    if (ai >= 0) return -1;
    if (bi >= 0) return 1;
    return a.platform.localeCompare(b.platform);
  });
  const totals = sumCounts(ordered);
  const missingPlatforms = canonical.filter((platform) => !rows.has(platform));
  const extraPlatforms = ordered.map((row) => row.platform).filter((platform) => !canonical.includes(platform));
  const checks: RawLedgerChecks = {
    expectedPlatforms: canonical.length,
    returnedPlatforms: ordered.length,
    missingPlatforms,
    extraPlatforms,
    rawConserved: missingPlatforms.length === 0 && ordered.every(rawLedgerRowConserved),
    eligibleConserved: ordered.every((row) => row.eligible === row.terminal + row.waiting + row.technicalFailure + row.pending),
    totalsConserved: rawLedgerRowConserved(totals) && totals.raw === ordered.reduce((n, row) => n + row.raw, 0),
  };
  return { asOf: new Date(nowMs).toISOString(), activeDays: ACTIVE_DAYS, rows: ordered, totals, checks };
}
