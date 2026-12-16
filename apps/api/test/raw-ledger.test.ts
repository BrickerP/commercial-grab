// 原始提及账本纯逻辑：平台完整性、零行平台、互斥优先顺序、守恒与 447 条式分桶。
import { RAW_LEDGER_PLATFORMS } from '@medo-radar/shared';
import { classifyRawMention, buildRawLedger, rawLedgerOutcome, rawLedgerRowConserved, type RawLedgerMentionRow, type RawLedgerRecord } from '../src/analytics/raw-ledger.logic';

const DAY = 86400_000;
const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const TEXT = 'We are looking for a video localization partner for our paid campaign. What is your pricing?';

function rawRow(id: string, overrides: Partial<RawLedgerMentionRow> = {}): RawLedgerMentionRow {
  return {
    platform: 'reddit', external_id: id, source_id: 'src', source_run: 'run', keyword: '', community: '', kind: 'mention',
    title: '', text: TEXT, url: `https://example.org/p/${id}`, author: 'alice', lang: 'en',
    published_at: iso(NOW - 2 * DAY), fetched_at: iso(NOW - DAY),
    ...overrides,
  };
}

function record(row: RawLedgerMentionRow, ctx: Partial<Omit<RawLedgerRecord, 'row'>> = {}): RawLedgerRecord {
  return { row, ...ctx };
}

function one(row: RawLedgerMentionRow, ctx: Partial<Omit<RawLedgerRecord, 'row'>> = {}) {
  return buildRawLedger([record(row, ctx)], NOW);
}

test('空库也返回全部 18 个平台和零值行，合计与各项检查均为零', () => {
  const report = buildRawLedger([], NOW);
  expect(RAW_LEDGER_PLATFORMS).toHaveLength(18);
  expect(report.rows.map((row) => row.platform)).toEqual([...RAW_LEDGER_PLATFORMS]);
  expect(report.rows.every((row) => row.raw === 0 && row.invalidUnavailable === 0 && row.invalidLink === 0
    && row.expiredAtFetch === 0 && row.expiredInQueue === 0 && row.priorityZero === 0 && row.eligible === 0
    && row.terminal === 0 && row.waiting === 0 && row.technicalFailure === 0 && row.pending === 0)).toBe(true);
  expect(report.totals.raw).toBe(0);
  expect(report.totals.eligible).toBe(0);
  expect(report.checks).toMatchObject({ expectedPlatforms: 18, returnedPlatforms: 18, missingPlatforms: [], extraPlatforms: [],
    rawConserved: true, eligibleConserved: true, totalsConserved: true });
  expect(report.rows.some((row) => row.platform === 'feed') && report.rows.some((row) => row.platform === 'g2')
    && report.rows.some((row) => row.platform === 'trustpilot') && report.rows.some((row) => row.platform === 'capterra')
    && report.rows.some((row) => row.platform === 'producthunt') && report.rows.some((row) => row.platform === 'hn')
    && report.rows.some((row) => row.platform === 'changelog')).toBe(true);
  expect(report.asOf).toBe('2026-12-16T12:00:00.000Z');
  expect(report.activeDays).toBe(30);
});

test('未知或后加平台不会被吞掉，按实际 mentions.platform 追加且总和仍等于 raw', () => {
  const report = buildRawLedger([record(rawRow('a', { platform: 'meta_ad' })), record(rawRow('b', { platform: 'reddit' }))], NOW);
  expect(report.rows).toHaveLength(19);
  expect(report.rows.at(-1)).toMatchObject({ platform: 'meta_ad', raw: 1, pending: 1, eligible: 1 });
  expect(report.checks.extraPlatforms).toEqual(['meta_ad']);
  expect(report.totals.raw).toBe(2);
  expect(report.checks.rawConserved && report.checks.totalsConserved).toBe(true);
});

test('静态排除各自互斥：不可用、无效线索、缺来源、空链接/畸形链接先于过期与优先级', () => {
  const stale = { fetched_at: iso(NOW - 5 * DAY), published_at: iso(NOW - 45 * DAY) };
  const cases: [RawLedgerMentionRow, Partial<Omit<RawLedgerRecord, 'row'>>, string, string?][] = [
    [rawRow('unavailable', { unavailable: 1, url: '', ...stale }), { evidenceReason: 'suppressed' }, 'unavailable'],
    [rawRow('missingLink', { url: '', ...stale }), { evidenceReason: 'irrelevant' }, 'invalidLink', 'missingLink'],
    [rawRow('malformed', { url: 'https://localhost/p/1', ...stale }), { decisionStatus: 'qualified' }, 'invalidLink', 'malformedLink'],
    [rawRow('suppressed', { ...stale }), { evidenceReason: 'suppressed' }, 'invalidLead'],
    [rawRow('irrelevant'), { evidenceReason: 'irrelevant' }, 'invalidLead'],
    [rawRow('noSource', { source_run: '', ...stale }), {}, 'missingSource'],
  ];
  for (const [row, ctx, category, detail] of cases) {
    expect(classifyRawMention(row, { ...ctx, now: NOW })).toEqual({ category, ...(detail ? { detail } : {}) });
    const report = one(row, ctx);
    const counted = report.rows.find((item) => item.platform === row.platform)!;
    expect(counted.raw).toBe(1);
    expect(rawLedgerRowConserved(counted)).toBe(true);
    expect(report.totals.raw).toBe(1);
  }
  const report = buildRawLedger(cases.map(([row, ctx]) => record(row, ctx)), NOW);
  expect(report.totals).toMatchObject({ raw: 6, invalidUnavailable: 4, invalidLink: 2, expiredAtFetch: 0, expiredInQueue: 0,
    priorityZero: 0, eligible: 0, terminal: 0, pending: 0 });
  expect(report.totals.breakdown).toEqual({ unavailable: 1, invalidLead: 2, missingSource: 1, missingLink: 1, malformedLink: 1 });
  expect(report.checks.rawConserved && report.checks.totalsConserved).toBe(true);
});

test('抓取时已过窗口与入库后排队过期分开；未带日期按 published_at≈fetched_at 视为未核，不入过期桶', () => {
  const fetchedAt = NOW - 5 * DAY;
  expect(classifyRawMention(rawRow('atFetch', { fetched_at: iso(fetchedAt), published_at: iso(fetchedAt - 40 * DAY) }), { now: NOW }))
    .toEqual({ category: 'expiredAtFetch' });
  expect(classifyRawMention(rawRow('queuedPublished', { fetched_at: iso(NOW - 10 * DAY), published_at: iso(NOW - 39 * DAY) }), { now: NOW }))
    .toEqual({ category: 'expiredInQueue' });
  expect(classifyRawMention(rawRow('queuedFetch', { fetched_at: iso(NOW - 31 * DAY), published_at: iso(NOW - 31 * DAY) }), { now: NOW }))
    .toEqual({ category: 'expiredInQueue' });
  expect(classifyRawMention(rawRow('undatedPending', { fetched_at: iso(NOW - DAY), published_at: iso(NOW - DAY) }), { now: NOW }))
    .toEqual({ category: 'pending' });
  const report = buildRawLedger([
    record(rawRow('atFetch', { fetched_at: iso(fetchedAt), published_at: iso(fetchedAt - 40 * DAY) })),
    record(rawRow('queuedPublished', { fetched_at: iso(NOW - 10 * DAY), published_at: iso(NOW - 39 * DAY) })),
    record(rawRow('queuedFetch', { fetched_at: iso(NOW - 31 * DAY), published_at: iso(NOW - 31 * DAY) })),
    record(rawRow('undatedPending', { fetched_at: iso(NOW - DAY), published_at: iso(NOW - DAY) })),
  ], NOW);
  expect(report.totals).toMatchObject({ raw: 4, expiredAtFetch: 1, expiredInQueue: 2, eligible: 1, pending: 1 });
  expect(report.rows.find((row) => row.platform === 'reddit')).toMatchObject({ raw: 4, expiredAtFetch: 1, expiredInQueue: 2, pending: 1 });
});

test('priorityZero 复用现有预筛且不冒充过期；重合时终态/等待/技术失败优先于排队过期', () => {
  const oldUndated = { fetched_at: iso(NOW - 31 * DAY), published_at: iso(NOW - 31 * DAY) };
  expect(classifyRawMention(rawRow('low', { ...oldUndated, text: 'xyz' }), { now: NOW })).toEqual({ category: 'priorityZero' });
  expect(classifyRawMention(rawRow('noContact', { text: 'do not contact me for this project' }), { now: NOW })).toEqual({ category: 'priorityZero' });
  const aged = { fetched_at: iso(NOW - 10 * DAY), published_at: iso(NOW - 39 * DAY) };
  for (const status of ['qualified', 'stop', 'stopped', 'exclude', 'excluded', 'unqualified', 'evidence']) {
    expect(classifyRawMention(rawRow('t-' + status, aged), { now: NOW, decisionStatus: status })).toEqual({ category: 'terminal' });
  }
  expect(classifyRawMention(rawRow('wait', aged), { now: NOW, decisionStatus: 'wait' })).toEqual({ category: 'waiting' });
  expect(classifyRawMention(rawRow('waitRejected', aged), { now: NOW, decisionStatus: 'wait', rejected: true })).toEqual({ category: 'waiting' });
  expect(classifyRawMention(rawRow('errorStatus', aged), { now: NOW, decisionStatus: 'error' })).toEqual({ category: 'technicalFailure' });
  const report = buildRawLedger([
    record(rawRow('low', { ...oldUndated, text: 'xyz' })),
    record(rawRow('t', aged), { decisionStatus: 'qualified' }),
    record(rawRow('w', aged), { decisionStatus: 'wait' }),
    record(rawRow('f', aged), { rejected: true }),
    record(rawRow('p', aged)),
  ], NOW);
  expect(report.totals).toMatchObject({ raw: 5, priorityZero: 1, expiredInQueue: 1, eligible: 3, terminal: 1, waiting: 1,
    technicalFailure: 1, pending: 0, expiredAtFetch: 0 });
  expect(report.checks.rawConserved && report.checks.eligibleConserved && report.checks.totalsConserved).toBe(true);
});

test('447 条 raw 形成 444 条终态加 3 条静态排除，平台合计与总量都守恒', () => {
  const records: RawLedgerRecord[] = [];
  for (let i = 0; i < 444; i++) {
    const platform = RAW_LEDGER_PLATFORMS[i % 6];
    records.push(record(rawRow('t' + i, { platform }), { decisionStatus: i % 2 ? 'qualified' : 'stop' }));
  }
  records.push(record(rawRow('badLink', { platform: 'feed', url: '' })));
  records.push(record(rawRow('stale', { platform: 'g2', fetched_at: iso(NOW - 5 * DAY), published_at: iso(NOW - 45 * DAY) })));
  records.push(record(rawRow('low', { platform: 'capterra', text: 'xyz' })));
  const report = buildRawLedger(records, NOW);
  expect(report.totals).toMatchObject({ raw: 447, invalidUnavailable: 0, invalidLink: 1, expiredAtFetch: 1, expiredInQueue: 0,
    priorityZero: 1, eligible: 444, terminal: 444, waiting: 0, technicalFailure: 0, pending: 0 });
  expect(report.rows).toHaveLength(18);
  expect(report.rows.every((row) => row.raw === row.invalidUnavailable + row.invalidLink + row.expiredAtFetch
    + row.expiredInQueue + row.priorityZero + row.eligible)).toBe(true);
  expect(report.rows.find((row) => row.platform === 'reddit')).toMatchObject({ raw: 74, terminal: 74, invalidLink: 0 });
  expect(report.rows.find((row) => row.platform === 'hn')).toMatchObject({ raw: 74, terminal: 74 });
  expect(report.rows.find((row) => row.platform === 'trustpilot')).toMatchObject({ raw: 0, terminal: 0, eligible: 0 });
  expect(report.rows.find((row) => row.platform === 'feed')).toMatchObject({ raw: 1, invalidLink: 1, breakdown: { missingLink: 1 } });
  expect(report.checks).toMatchObject({ rawConserved: true, eligibleConserved: true, totalsConserved: true });
  expect(report.rows.reduce((sum, row) => sum + row.raw, 0)).toBe(447);
  expect(report.rows.reduce((sum, row) => sum + row.terminal, 0)).toBe(444);
});

test('未结 discovery_error 计入技术失败，终局/wait/evidence 优先于历史失败且恢复后守恒', () => {
  expect(rawLedgerOutcome(null, false, true)).toBe('technicalFailure');
  expect(rawLedgerOutcome('wait', false, true)).toBe('waiting');
  expect(rawLedgerOutcome('evidence', false, true)).toBe('terminal');
  expect(rawLedgerOutcome('qualified', true, true)).toBe('terminal');
  const report = buildRawLedger([
    record(rawRow('still-failed'), { discoveryError: true }),
    record(rawRow('recovered-wait'), { discoveryError: true, decisionStatus: 'wait' }),
    record(rawRow('recovered-qualified'), { discoveryError: true, decisionStatus: 'qualified' }),
    record(rawRow('recovered-evidence'), { discoveryError: true, decisionStatus: 'evidence' }),
    record(rawRow('recovered-stop'), { discoveryError: true, decisionStatus: 'stop' }),
    record(rawRow('never-failed')),
  ], NOW);
  expect(report.totals).toMatchObject({ raw: 6, eligible: 6, technicalFailure: 1, waiting: 1, terminal: 3, pending: 1 });
  expect(report.rows.find((row) => row.platform === 'reddit')).toMatchObject({ raw: 6, technicalFailure: 1, waiting: 1, terminal: 3, pending: 1 });
  expect(report.checks).toMatchObject({ rawConserved: true, eligibleConserved: true, totalsConserved: true });
});
