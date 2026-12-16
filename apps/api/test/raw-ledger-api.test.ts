// 原始账本接口：管理员鉴权、空库零行、真实 mentions GROUP BY 与状态合并、平台完整性和守恒。
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { RAW_LEDGER_PLATFORMS, type RawLedgerReport } from '@medo-radar/shared';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { SCOPE } from '../src/leads/outreach.service';
import { mention, mentionRow } from '../src/mentions/types';
import { apiApp, login, memberCookie } from './helpers';

const DB = 'radar_test_raw_ledger_api';
const DAY = 86400_000;
const TEXT = 'We are looking for a video localization partner for our paid campaign. What is your pricing?';
let app: INestApplication;
let admin = '';
let viewer = '';
let db: ClickHouseService;
let now = Date.now();

type Seed = { platform: string; id: string; text?: string; url?: string; author?: string; sourceRun?: string; fetchedAt?: number; publishedAt?: number };
function seedRow(item: Seed) {
  const fetched = item.fetchedAt ?? now - DAY;
  const published = item.publishedAt ?? now - 2 * DAY;
  return {
    ...mentionRow(mention({
      platform: item.platform, external_id: item.id, source_id: item.sourceRun === '' ? 'src' : 'src-1', source_run: item.sourceRun ?? 'run-1',
      title: '', text: item.text ?? TEXT, url: item.url ?? `https://example.org/${item.platform}/${item.id}`,
      author: item.author ?? 'alice', published_at: new Date(published),
    })),
    fetched_at: new Date(fetched),
  };
}

beforeAll(async () => {
  app = await apiApp(DB);
  admin = await login(app);
  viewer = await memberCookie(app, admin, 'raw-ledger-reader@example.com', 'product');
  db = app.get(ClickHouseService);
  now = Date.now();
});
afterAll(async () => { await db.command(`DROP DATABASE IF EXISTS ${DB}`); await app.close(); });
const get = (cookie?: string) => {
  const req = request(app.getHttpServer()).get('/api/admin/raw-ledger');
  return cookie ? req.set('Cookie', cookie) : req;
};

test('管理员接口仅管理员可读；空库返回 18 个零值平台但不冒充有 raw', async () => {
  expect((await get()).status).toBe(401);
  expect((await get(viewer)).status).toBe(403);
  const res = await get(admin);
  expect(res.status).toBe(200);
  const report = res.body as RawLedgerReport;
  expect(report.rows.map((row) => row.platform)).toEqual([...RAW_LEDGER_PLATFORMS]);
  expect(report.rows).toHaveLength(18);
  expect(report.rows.every((row) => row.raw === 0 && row.eligible === 0 && row.label.length > 0)).toBe(true);
  expect(report.totals.raw).toBe(0);
  expect(report.checks).toMatchObject({ missingPlatforms: [], extraPlatforms: [], rawConserved: true, eligibleConserved: true, totalsConserved: true });
});

test('按 mentions.platform 实际分组，包含未命中标签的 raw、后加平台与零值平台，合计守恒', async () => {
  const rows = [
    seedRow({ platform: 'reddit', id: 't1' }),
    seedRow({ platform: 'reddit', id: 't2' }),
    seedRow({ platform: 'reddit', id: 't3' }),
    seedRow({ platform: 'reddit', id: 't4' }),
    seedRow({ platform: 'reddit', id: 't5', author: '[deleted]' }),
    seedRow({ platform: 'reddit', id: 't6', url: '' }),
    seedRow({ platform: 'feed', id: 'f1', fetchedAt: now - 5 * DAY, publishedAt: now - 45 * DAY }),
    seedRow({ platform: 'feed', id: 'f2' }),
    seedRow({ platform: 'g2', id: 'g1', text: 'xyz' }),
    seedRow({ platform: 'hn', id: 'h1' }),
    seedRow({ platform: 'x', id: 'x1' }),
    seedRow({ platform: 'linkedin', id: 'li1', fetchedAt: now - 31 * DAY, publishedAt: now - 31 * DAY }),
    seedRow({ platform: 'jobs', id: 'j1', url: 'https://localhost/p/1' }),
    seedRow({ platform: 'web', id: 'w1', sourceRun: '' }),
    seedRow({ platform: 'meta_ad', id: 'm1' }),
  ];
  await db.insert('mentions', rows);
  const at = new Date();
  await db.insert('state', [
    { scope: SCOPE, key: 'reddit:t1', value: JSON.stringify({ status: 'qualified' }), updated_at: at },
    { scope: SCOPE, key: 'reddit:t2', value: JSON.stringify({ status: 'wait' }), updated_at: at },
    { scope: SCOPE, key: 'hn:h1', value: JSON.stringify({ status: 'unqualified' }), updated_at: at },
    { scope: SCOPE, key: 'x:x1', value: JSON.stringify({ status: 'stop' }), updated_at: at },
    { scope: 'discovery_incomplete', key: 'run-rejected', value: JSON.stringify({ step: 'outreach', rejected: ['reddit:t3'] }), updated_at: at },
  ]);
  const res = await get(admin);
  expect(res.status).toBe(200);
  const report = res.body as RawLedgerReport;
  expect(report.checks.expectedPlatforms).toBe(18);
  expect(report.rows).toHaveLength(19);
  expect(report.checks.extraPlatforms).toEqual(['meta_ad']);
  expect(report.checks.missingPlatforms).toEqual([]);
  expect(report.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  const byPlatform = Object.fromEntries(report.rows.map((row) => [row.platform, row]));
  expect(byPlatform.reddit).toMatchObject({ raw: 6, invalidUnavailable: 1, invalidLink: 1, expiredAtFetch: 0, expiredInQueue: 0,
    priorityZero: 0, eligible: 4, terminal: 1, waiting: 1, technicalFailure: 1, pending: 1 });
  expect(byPlatform.feed).toMatchObject({ raw: 2, expiredAtFetch: 1, eligible: 1, pending: 1 });
  expect(byPlatform.g2).toMatchObject({ raw: 1, priorityZero: 1, eligible: 0 });
  expect(byPlatform.hn).toMatchObject({ raw: 1, terminal: 1, eligible: 1 });
  expect(byPlatform.x).toMatchObject({ raw: 1, terminal: 1, eligible: 1 });
  expect(byPlatform.linkedin).toMatchObject({ raw: 1, expiredInQueue: 1, eligible: 0 });
  expect(byPlatform.jobs).toMatchObject({ raw: 1, invalidLink: 1, eligible: 0, breakdown: { malformedLink: 1 } });
  expect(byPlatform.web).toMatchObject({ raw: 1, invalidUnavailable: 1, eligible: 0, breakdown: { missingSource: 1 } });
  expect(byPlatform.meta_ad).toMatchObject({ raw: 1, pending: 1, eligible: 1 });
  expect(byPlatform.trustpilot).toMatchObject({ raw: 0, invalidUnavailable: 0, invalidLink: 0, expiredAtFetch: 0, expiredInQueue: 0,
    priorityZero: 0, eligible: 0, terminal: 0, waiting: 0, technicalFailure: 0, pending: 0 });
  expect(report.totals).toMatchObject({ raw: 15, invalidUnavailable: 2, invalidLink: 2, expiredAtFetch: 1, expiredInQueue: 1,
    priorityZero: 1, eligible: 8, terminal: 3, waiting: 1, technicalFailure: 1, pending: 3,
    breakdown: { unavailable: 1, invalidLead: 0, missingSource: 1, missingLink: 1, malformedLink: 1 } });
  expect(report.checks).toMatchObject({ rawConserved: true, eligibleConserved: true, totalsConserved: true });
  expect(report.rows.every((row) => row.raw === row.invalidUnavailable + row.invalidLink + row.expiredAtFetch
    + row.expiredInQueue + row.priorityZero + row.eligible)).toBe(true);
  expect(report.rows.reduce((sum, row) => sum + row.raw, 0)).toBe(15);
  expect(report.rows.reduce((sum, row) => sum + row.eligible, 0)).toBe(8);
});
