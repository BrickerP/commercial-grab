// API 契约：读接口、成员会话与角色、标签覆盖合并、策略读写、话题、提案、简报、任务。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { ADMIN, apiApp, FakeLlm, FIXTURE_SOURCES, login, memberCookie, seedFixtures } from './helpers';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { StoreService } from '../src/mentions/store.service';
import { AnalyticsService } from '../src/analytics/analytics.service';
import { rangeOf } from '../src/http/public.controller';
import { TasksService } from '../src/tasks/tasks.service';
import { SourceStateService } from '../src/sources/source-state.service';
import { StrategyService, toDate } from '../src/strategy/strategy.service';
import { periodOf } from '../src/digest/digest.service';
import { PROMPT_NAMES, rawClauses } from '@medo-radar/shared';
import { label, mention } from '../src/mentions/types';
import { PROMPT_VERSION } from '../src/labeling/labeling.service';

const DB = 'radar_test_api';
let app: INestApplication;
let cookie = '';
/** 非管理员成员（销售）：看得到页面，看不到花费 */
let viewer = '';
const llm = new FakeLlm((system) => (system.includes('简报') ? { headline: '今天最重要的是域名', markdown: '## 值得跟进的需求与卡点\n- 域名' } : { items: [] }));

beforeAll(async () => {
  app = await apiApp(DB, llm);
  cookie = await login(app);
  viewer = await memberCookie(app, cookie, 'sales@example.com', 'sales');
  await seedFixtures(app.get(StrategyService));   // 第 2 版：固定信源 + 有限预算
  const now = new Date(); now.setUTCDate(now.getUTCDate() - 1); now.setUTCHours(12, 0, 0, 0); // 昨天中午：落在「今日简报」的统计区间里
  const store = app.get(StoreService);
  await store.upsertMentions([
    mention({ platform: 'x', external_id: '10', brand_hint: 'wizstar', source_id: 'x_search-001', author: 'alice', text: 'wizstar.com shipped Thai voices, love it', url: 'https://x.com/a/status/10', published_at: now, metrics: { likes: 12 } }),
    mention({ platform: 'reddit', external_id: 'r1', brand_hint: 'heygen', source_id: 'reddit_subreddit-023', title: 'HeyGen deploy broken', text: 'heygen.dev deploy fails with white screen', community: 'heygen', url: 'https://reddit.com/r/heygen/comments/r1/x/', published_at: now, metrics: { upvotes: 30, comments: 9 } }),
    mention({ platform: 'reddit', external_id: 'r2', brand_hint: '', title: 'My cat', text: 'pictures of my cat', community: 'cats', published_at: now }),
  ]);
  await store.upsertLabels([
    label({ platform: 'x', external_id: '10', relevant: true, useful: false, brand: 'wizstar', sentiment: 'positive', signal_type: '用户正反馈', impact: 4, module: '平台与站点', summary_zh: '用户夸 Wizstar 上线了泰语配音', model: 'm', prompt_version: PROMPT_VERSION }),
    label({ platform: 'reddit', external_id: 'r1', relevant: true, useful: true, why_useful: '具体故障', brand: 'heygen', products: ['heygen'], sentiment: 'negative', signal_type: '用户卡点', topic: '部署后页面白屏', impact: 6, module: '平台与站点', summary_zh: 'HeyGen 部署后白屏', quote: 'deploy fails with white screen', quote_zh: '部署失败白屏', model: 'm', prompt_version: PROMPT_VERSION }),
  ]);
  await store.recordUsage({ provider: 'glasser', source: 'reddit_posts', brand: 'heygen', records: 100, newRecords: 90, runId: 'run', costUsd: 0.15, sourceId: 'reddit_subreddit-023', dataset: 'product_intel' });
});
afterAll(async () => { await app.get(ClickHouseService).command(`DROP DATABASE IF EXISTS ${DB}`); await app.close(); });
const srv = () => app.getHttpServer();
/** 手动任务是后台跑的（立即返回 run_id），等它结束再看输出。 */
async function waitTask(runId: string): Promise<{ status: string; output: Record<string, unknown>; tokens_in: number; run_id: string; kind: string; trigger: string }> {
  for (let i = 0; i < 600; i++) {
    const t = (await request(srv()).get(`/api/admin/tasks/${runId}`).set('Cookie', cookie)).body;
    if (t.status && t.status !== 'running') return { ...t, output: typeof t.output === 'string' ? JSON.parse(t.output) : t.output };
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('任务没结束');
}

test('health, overview (service), mentions', async () => {
  const overview = (days: number, brand = '') => app.get(AnalyticsService).overview(rangeOf(days), brand);
  expect((await request(srv()).get('/api/health')).body.status).toBe('ok');
  const ov = await overview(7);
  expect(ov).toMatchObject({ total: 3, relevant: 2, useful: 1, unlabeled: 1 }); expect(ov.by.brand).toEqual({ wizstar: 1, heygen: 1 }); expect(ov.by.module).toEqual({ 平台与站点: 2 });
  expect(ov.daily[0]).toMatchObject({ total: 2, useful: 1 });
  expect((await overview(7, 'heygen')).relevant).toBe(1);
  expect((await request(srv()).get('/api/overview').set('Cookie', viewer)).status).not.toBe(200); // 公开概览接口已下线
  const items = (await request(srv()).get('/api/mentions?days=7&useful_only=1').set('Cookie', viewer)).body.items;
  expect(items).toHaveLength(1); expect(items[0]).toMatchObject({ external_id: 'r1', topic: '部署后页面白屏', quote_zh: '部署失败白屏', source_id: 'reddit_subreddit-023', topic_id: '' });
  expect((await request(srv()).get('/api/mentions?days=7&relevant_only=0').set('Cookie', viewer)).body.items).toHaveLength(3);
  expect((await request(srv()).get('/api/mentions?days=7&q=white').set('Cookie', viewer)).body.items).toHaveLength(1);
  expect((await request(srv()).get('/api/mentions?days=7&source_id=x_search-001').set('Cookie', viewer)).body.items[0].external_id).toBe('10');
});

test('member session and override merge', async () => {
  const body = { platform: 'x', external_id: '10', field: 'sentiment', value: 'negative' };
  expect((await request(srv()).post('/api/admin/overrides').send(body)).status).toBe(401);
  expect((await request(srv()).post('/api/admin/overrides').set('Cookie', viewer).send(body)).status).toBe(403);   // 销售不能改标签
  expect((await request(srv()).post('/api/admin/login').send({ user: ADMIN, password: 'wrong' })).status).toBe(401);
  const res = await request(srv()).post('/api/admin/login').send({ user: ADMIN.toUpperCase(), password: 'pw' });
  expect(res.body).toEqual({ ok: true, user: ADMIN, role: 'admin' });
  expect(res.headers['set-cookie'][0]).toMatch(/HttpOnly/); expect(res.headers['set-cookie'][0]).toMatch(/SameSite=Lax/); expect(res.headers['set-cookie'][0]).not.toMatch(/Secure/);
  expect((await request(srv()).get('/api/admin/me').set('Cookie', cookie)).body).toEqual({ user: ADMIN, role: 'admin' });
  expect((await request(srv()).get('/api/admin/me').set('Cookie', viewer)).body).toEqual({ user: 'sales@example.com', role: 'sales' });
  expect((await request(srv()).get('/api/admin/me')).status).toBe(401);
  expect((await request(srv()).post('/api/admin/overrides').set('Cookie', cookie).send(body)).body.ok).toBe(true);
  expect((await request(srv()).post('/api/admin/overrides').set('Cookie', cookie).send({ ...body, field: 'bogus' })).status).toBe(400);
  const m = (await request(srv()).get('/api/mentions?days=7&brand=wizstar').set('Cookie', viewer)).body.items[0];
  expect(m.sentiment).toBe('negative'); expect(m.signal_type).toBe('用户正反馈');
  await request(srv()).post('/api/admin/overrides').set('Cookie', cookie).send({ platform: 'x', external_id: '10', field: 'useful', value: '1' });
  expect((await app.get(AnalyticsService).overview(rangeOf(7))).useful).toBe(2);
});

test('only admins see money: strategy, brief, tasks and usage are gated', async () => {
  const pub = (await request(srv()).get('/api/strategy').set('Cookie', viewer)).body;
  expect(pub.budget).toEqual({}); expect(pub.month_spend).toBe(0); expect(pub.source_stats['reddit_subreddit-023'].cost).toBe(0);
  expect(pub.source_stats['reddit_subreddit-023'].records).toBe(100); // 抓取量照常公开
  // 信源状态：非管理员只看健康与质量，报错原文、花费、额度及其说明（带预算信息）都不给
  const db0 = app.get(ClickHouseService);
  await db0.insert('source_stats', [{ source_id: 'x_search-003', health: 'degraded', consecutive_failures: 3, failing_since: '', last_error: 'Glasser 401: token', last_ok_at: '', last_item_at: '', items_per_day: 2, labeled: 30, useful: 3, cost_usd: 1.5, quality: 0.4, quota: 12, cadence_days: 3, slow_since: '2026-10-01', note: '当日预算不够，按比例缩到 12 条', updated_at: new Date() }]);
  await new Promise((r) => setTimeout(r, 0));
  (app.get(SourceStateService) as any).cache = undefined;
  const pub2 = (await request(srv()).get('/api/strategy').set('Cookie', viewer)).body;
  expect(pub2.day_spend).toBe(null);
  expect(pub2.source_states['x_search-003']).toMatchObject({ health: 'degraded', quality: 0.4, cost_usd: 0, last_error: '', quota: -1, cadence_days: 1, slow_since: '', note: '' });
  const adm = (await request(srv()).get('/api/strategy').set('Cookie', cookie)).body;
  expect(adm.source_states['x_search-003']).toMatchObject({ cost_usd: 1.5, last_error: 'Glasser 401: token', quota: 12, note: '当日预算不够，按比例缩到 12 条' });
  expect(adm.day_spend).toEqual({ glasser: expect.any(Number) });
  expect(adm.budget.monthly_cap_usd).toBe(45); expect(adm.source_stats['reddit_subreddit-023'].cost).toBeCloseTo(0.15, 3);
  expect((await request(srv()).get('/api/brief').set('Cookie', viewer)).body.live.counts.cost_usd).toBe(0);
  expect((await request(srv()).get('/api/brief').set('Cookie', viewer)).body.unlabeled).toBe(0); expect((await request(srv()).get('/api/brief').set('Cookie', cookie)).body.unlabeled).toBe(1);
  for (const path of ['/api/admin/usage', '/api/admin/tasks', '/api/admin/tasks/x', '/api/admin/proposals', '/api/admin/feedback', '/api/admin/budget-status', '/api/admin/members', '/api/admin/api-keys']) {
    expect((await request(srv()).get(path)).status).toBe(401);
    expect((await request(srv()).get(path).set('Cookie', viewer)).status).toBe(403);
  }
  for (const path of ['/api/usage', '/api/tasks', '/api/proposals']) expect((await request(srv()).get(path)).status).not.toBe(200);
  const meta = (await request(srv()).get('/api/meta').set('Cookie', viewer)).body;
  expect(meta.products.find((p: any) => p.name === 'wizstar')).toMatchObject({ label: 'Wizstar', is_own: true, tier: 'fixed', track: 'live_avatar' }); expect(meta.budget).toBeUndefined();
});

test('strategy read, put, rollback, source stats', async () => {
  const s = (await request(srv()).get('/api/strategy').set('Cookie', cookie)).body;
  expect(s.products.map((p: any) => p.name)).toEqual(expect.arrayContaining(['wizstar', 'heygen', 'kling']));
  expect(s.prompts.map((p: any) => p.name)).toEqual([...PROMPT_NAMES]); expect(s.prompts[0].customized).toBe(false);
  expect(s.versions.map((v: any) => v.version)).toEqual([2, 1]);
  expect(s.source_stats['reddit_subreddit-023']).toMatchObject({ records: 100, new_records: 90, labeled: 1, relevant: 1, useful: 1 });
  expect((await request(srv()).put('/api/admin/strategy').send({ key: 'budget', value: {} })).status).toBe(401);
  expect((await request(srv()).put('/api/admin/strategy').set('Cookie', cookie).send({ key: 'evil', value: 1 })).status).toBe(400);
  expect((await request(srv()).put('/api/admin/strategy').set('Cookie', cookie).send({ key: 'sources', value: [{ id: 'bad', type: 'feed', name: 'x', params: {} }] })).status).toBe(400);
  const put = await request(srv()).put('/api/admin/strategy').set('Cookie', cookie).send({ key: 'budget', value: { ...s.budget, monthly_cap_usd: 99 }, reason: '试' });
  expect(put.body).toEqual({ ok: true, version: 3 });
  expect((await request(srv()).get('/api/admin/usage').set('Cookie', cookie)).body.budget.monthly_cap_usd).toBe(99);
  expect((await request(srv()).get('/api/strategy/versions/2').set('Cookie', cookie)).body.budget.monthly_cap_usd).toBe(45);
  expect((await request(srv()).get('/api/strategy/versions/2').set('Cookie', viewer)).body.budget).toEqual({});
  expect((await request(srv()).post('/api/admin/strategy/rollback').set('Cookie', cookie).send({ version: 2 })).body.version).toBe(4);
  expect((await request(srv()).get('/api/admin/usage').set('Cookie', cookie)).body.budget.monthly_cap_usd).toBe(45);
  const usage = (await request(srv()).get('/api/admin/usage').set('Cookie', cookie)).body;
  expect(usage.total_cost).toBeCloseTo(0.15, 3); expect(usage.by_source[0].source_id).toBe('reddit_subreddit-023');
  // month 直接拼进 SQL，不合法的形状回落到当月
  const bad = await request(srv()).get('/api/admin/usage?month=202609%20OR%201=1').set('Cookie', cookie);
  expect(bad.status).toBe(200); expect(bad.body.month).toBe(new Date().toISOString().slice(0, 7));
});

test('proposals: create, preview, decide', async () => {
  const s = (await request(srv()).get('/api/strategy').set('Cookie', viewer)).body;
  const src = s.sources.find((x: any) => x.type === 'hn_query');
  const changes = [{ key: 'sources', op: 'update', id: src.id, value: { enabled: false } }, { key: 'products', op: 'add', id: 'softgen2', value: { label: 'Softgen 2', aliases: ['softgen2.ai'] } }];
  const prev = (await request(srv()).post('/api/admin/strategy/preview').set('Cookie', cookie).send({ changes })).body;
  expect(prev.next.sources.find((x: any) => x.id === src.id).enabled).toBe(false); expect(prev.keys.sort()).toEqual(['products', 'sources']);
  const c = await request(srv()).post('/api/admin/proposals').set('Cookie', cookie).send({ title: '停抓一个 HN 词并加产品', reason: 'r', changes });
  expect(c.body.ok).toBe(true);
  const list = (await request(srv()).get('/api/admin/proposals?status=pending').set('Cookie', cookie)).body.items;
  expect(list).toHaveLength(1); expect(list[0].changes).toHaveLength(2);
  expect((await request(srv()).post('/api/admin/proposals/decide').set('Cookie', cookie).send({ proposal_id: 'nope', decision: 'approve' })).status).toBe(400);
  const d = await request(srv()).post('/api/admin/proposals/decide').set('Cookie', cookie).send({ proposal_id: c.body.proposal_id, decision: 'approve', note: '好' });
  expect(d.body).toMatchObject({ ok: true, status: 'approved', version: 5 });
  const s2 = (await request(srv()).get('/api/strategy').set('Cookie', viewer)).body;
  expect(s2.products.some((p: any) => p.name === 'softgen2')).toBe(true); expect(s2.sources.find((x: any) => x.id === src.id).enabled).toBe(false);
  expect((await request(srv()).get('/api/admin/proposals').set('Cookie', cookie)).body.items[0]).toMatchObject({ status: 'approved', decided_by: ADMIN, decision_note: '好', applied_version: 5 });
});

test('字段名写错的改动被挡住，不会静默不生效', async () => {
  const s = (await request(srv()).get('/api/strategy').set('Cookie', viewer)).body;
  const src = s.sources.find((x: any) => x.type === 'x_search');
  // params.query 这种点号路径会被 schema 静默丢掉，必须报错而不是「改成功但没变」
  const bad = await request(srv()).post('/api/admin/strategy/preview').set('Cookie', cookie)
    .send({ changes: [{ key: 'sources', op: 'update', id: src.id, field: 'params.query', value: 'x' }] });
  expect(bad.status).toBe(400);
  expect(String(bad.body.message)).toContain('params.query');
});

test('topics: cluster via task, list, detail, update, merge', async () => {
  llm.handler = (system, user) => {
    if (system.includes('归并')) { const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]); return { items: ids.map((id) => ({ id, topic_id: 'new', title: '部署后页面白屏', description: '' })) }; }
    return { headline: 'h', markdown: 'md' };
  };
  expect((await request(srv()).post('/api/admin/tasks/run').send({ kind: 'cluster' })).status).toBe(401);
  expect((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'bogus' })).status).toBe(400);
  const run = await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'cluster' });
  expect(run.body).toMatchObject({ detached: true }); expect(run.body.run_id).toMatch(/^cluster-/);
  const done = await waitTask(run.body.run_id);
  expect(done.output).toMatchObject({ pending: 1, assigned: 1, created: 1 });
  const tasks = (await request(srv()).get('/api/admin/tasks').set('Cookie', cookie)).body.items;
  expect(tasks[0]).toMatchObject({ kind: 'cluster', status: 'done', trigger: `manual:${ADMIN}`, run_id: run.body.run_id }); expect(tasks[0].tokens_in).toBe(100);
  const list = (await request(srv()).get('/api/topics?kind=用户卡点').set('Cookie', viewer)).body;
  expect(list.items).toHaveLength(1); expect(list.items[0]).toMatchObject({ title: '部署后页面白屏', mention_count: 1, products: ['heygen'], platforms: ['reddit'] });
  const tid = list.items[0].topic_id;
  const det = (await request(srv()).get(`/api/topics/${tid}`).set('Cookie', viewer)).body;
  expect(det.topic.topic_id).toBe(tid); expect(det.mentions[0]).toMatchObject({ external_id: 'r1', topic_id: tid });
  expect((await request(srv()).get('/api/topics/nope').set('Cookie', viewer)).status).toBe(404);
  expect((await request(srv()).post('/api/admin/topics').set('Cookie', cookie).send({ topic_id: tid, status: '已排期', status_reason: '下个版本' })).body.topic).toMatchObject({ status: '已排期' });
  expect((await request(srv()).get('/api/topics?status=已排期').set('Cookie', viewer)).body.items).toHaveLength(1);
  // 合并：先造第二个话题
  await app.get(ClickHouseService).insert('topics', [{ topic_id: 'tmp2', kind: '用户卡点', title: '白屏', title_override: '', description: '', status: '待评估', status_reason: '', merged_into: '', mention_count: 1, author_count: 0, products: [], platforms: [], first_seen: new Date(), last_seen: new Date(), sample_ids: [], daily: '[]', new_7d: 0, prev_7d: 0, updated_by: 't', updated_at: new Date() }]);
  expect((await request(srv()).get('/api/topics?kind=用户卡点').set('Cookie', viewer)).body.items).toHaveLength(2);
  const merged = (await request(srv()).post('/api/admin/topics').set('Cookie', cookie).send({ topic_id: tid, merge_into: 'tmp2' })).body.topic;
  expect(merged.topic_id).toBe('tmp2'); expect(merged.mention_count).toBe(1);
  expect((await request(srv()).get('/api/topics?kind=用户卡点').set('Cookie', viewer)).body.items.map((t: any) => t.topic_id)).toEqual(['tmp2']);
  expect((await request(srv()).get('/api/mentions?days=7&topic_id=tmp2').set('Cookie', viewer)).body.items).toHaveLength(1);
  // 被人工合并掉的话题不能被归并「复活」：模型再新建同名话题时，提及要落到合并目标，旧话题保持 merged
  const store = app.get(StoreService);
  const when = new Date(); when.setUTCHours(when.getUTCHours() - 1);
  await store.upsertMentions([mention({ platform: 'reddit', external_id: 'r3', brand_hint: 'heygen', source_id: 'reddit_subreddit-023', title: 'white screen again', text: 'heygen deploy white screen again', community: 'heygen', url: 'https://reddit.com/r/heygen/comments/r3/x/', published_at: when })]);
  await store.upsertLabels([label({ platform: 'reddit', external_id: 'r3', relevant: true, useful: true, brand: 'heygen', signal_type: '用户卡点', topic: '部署后页面白屏', impact: 5, summary_zh: '又白屏', model: 'm', prompt_version: PROMPT_VERSION })]);
  const again = await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'cluster' })).body.run_id);
  expect(again.output).toMatchObject({ pending: 1, assigned: 1, created: 0 });
  expect((await request(srv()).get('/api/topics?kind=用户卡点').set('Cookie', viewer)).body.items.map((t: any) => [t.topic_id, t.mention_count])).toEqual([['tmp2', 2]]);
  expect((await request(srv()).get(`/api/topics/${tid}`).set('Cookie', viewer)).body.topic.merged_into).toBe('tmp2');
  // 不能并回一个已经并进自己的话题（会成环）
  expect((await request(srv()).post('/api/admin/topics').set('Cookie', cookie).send({ topic_id: 'tmp2', merge_into: tid })).status).toBe(400);
  // 链式合并：tmp2 再并入 tmp3 后，模型又「新建」旧标题时要一路落到 tmp3
  await app.get(ClickHouseService).insert('topics', [{ topic_id: 'tmp3', kind: '用户卡点', title: '部署白屏', title_override: '', description: '', status: '待评估', status_reason: '', merged_into: '', mention_count: 0, author_count: 0, products: [], platforms: [], first_seen: new Date(), last_seen: new Date(), sample_ids: [], daily: '[]', new_7d: 0, prev_7d: 0, updated_by: 't', updated_at: new Date() }]);
  expect((await request(srv()).post('/api/admin/topics').set('Cookie', cookie).send({ topic_id: 'tmp2', merge_into: 'tmp3' })).body.topic).toMatchObject({ topic_id: 'tmp3', mention_count: 2 });
  await store.upsertMentions([mention({ platform: 'reddit', external_id: 'r4', brand_hint: 'heygen', source_id: 'reddit_subreddit-023', title: 'still white screen', text: 'heygen deploy white screen still', community: 'heygen', url: 'https://reddit.com/r/heygen/comments/r4/x/', published_at: when })]);
  await store.upsertLabels([label({ platform: 'reddit', external_id: 'r4', relevant: true, useful: true, brand: 'heygen', signal_type: '用户卡点', topic: '部署后页面白屏', impact: 5, summary_zh: '还白屏', model: 'm', prompt_version: PROMPT_VERSION })]);
  await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'cluster' })).body.run_id);
  expect((await request(srv()).get('/api/topics?kind=用户卡点').set('Cookie', viewer)).body.items.map((t: any) => [t.topic_id, t.mention_count])).toEqual([['tmp3', 3]]);
});

test('首页总览（没有当期报告）：上一期报告的要点不拿来用，按简报页规则从实时数据摘；条数和简报页实时统计一致；信源按健康状态分别计数', async () => {
  const pw = periodOf('weekly');
  const db = app.get(ClickHouseService);
  const old = { headline: '上一期的标题', highlights: [{ text: '上一期的要点', signal: '产品动作', url: 'https://old.example/x' }], counts: { total: 999, relevant: 1, useful: 1, cost_usd: 0, sources: 1 }, topics: [], events: [], learnables: [], wizstar: [] };
  await db.insert('reports', [{ report_type: 'weekly', period_start: pw.prev.start.toISOString().slice(0, 10), period_end: new Date(pw.prev.end.getTime() - 1).toISOString().slice(0, 10), summary_md: 'old', stats: JSON.stringify(old), ku_doc_url: '' }]);
  // 前面的用例已把 x_search-003 记成 degraded：放进 degraded 的位置
  const rest = (await app.get(StrategyService).sources('product_intel')).map((x) => x.id).filter((x) => x !== 'x_search-003');
  const ids = [rest[0], 'x_search-003', ...rest.slice(1)];
  await db.insert('source_stats', [['healthy', ids[0]], ['degraded', ids[1]], ['degraded', ids[2]], ['failed', ids[3]]].map(([health, source_id]) => ({ source_id, health })));
  (app.get(SourceStateService) as unknown as { cache?: unknown }).cache = undefined;   // 状态有 30 秒进程内缓存
  const pi = (await request(srv()).get('/api/datasets').set('Cookie', viewer)).body.items[0];
  const live = (await request(srv()).get('/api/brief?type=weekly').set('Cookie', viewer)).body;
  expect(live.report.period_start).not.toBe(live.period.start);   // 简报接口照样返回它，简报页按期次判断后不用
  expect(pi.headline).toBe('');
  expect(JSON.stringify(pi.highlights)).not.toContain('上一期');
  expect(pi.week).toMatchObject({ label: '近 7 天', start: live.period.start, end: live.period.end, total: live.live.counts.total, useful: live.live.counts.useful });
  expect(pi.week.total).not.toBe(999);
  expect(pi.sources).toEqual({ total: ids.length, healthy: 1, degraded: 2, failed: 1, unknown: ids.length - 4 });
});

test('总览的时间窗与简报一致：近 7 天截至今天 UTC 零点，今天发布的、8 天前发布的都不算', async () => {
  const pw = periodOf('weekly');
  const analytics = app.get(AnalyticsService);
  const [before] = await analytics.volumes([pw.range]);
  const at = (ms: number) => new Date(ms);
  await app.get(StoreService).upsertMentions([
    mention({ platform: 'x', external_id: 'win-today', text: 'today', published_at: at(pw.range.end.getTime() + 60_000) }),
    mention({ platform: 'x', external_id: 'win-old', text: 'eight days ago', published_at: at(pw.range.start.getTime() - 60_000) }),
    mention({ platform: 'x', external_id: 'win-in', text: 'inside', published_at: at(pw.range.end.getTime() - 60_000) }),
  ]);
  const [after, day] = await analytics.volumes([pw.range, periodOf('daily').range]);
  expect(after.total - before.total).toBe(1);   // 只有 win-in
  expect(day.total).toBeGreaterThanOrEqual(1);   // win-in 落在「今日」（昨天那一个 UTC 日）里
});

test('brief and digest', async () => {
  const b0 = (await request(srv()).get('/api/brief').set('Cookie', viewer)).body;
  expect(b0.report).toBeNull(); expect(b0.live.counts).toMatchObject({ relevant: 2, useful: 2 });
  expect(b0.live.topics.map((t: any) => t.title)).toEqual(['部署白屏']); // 上个用例把它一路合并进了 tmp3
  expect(b0.live.wizstar).toHaveLength(1);
  expect(b0.live.landscape).toEqual(expect.arrayContaining([expect.objectContaining({ product: 'heygen', cells: { 用户卡点: 1 } })]));
  expect(b0.live.modules).toEqual({ 平台与站点: 1 }); expect(b0.live.counts.signals).toMatchObject({ 用户卡点: 1 });
  expect(b0.live.topics[0].is_new).toBe(true);
  expect(b0.live.topics[0]).toMatchObject({ count: 1, people: 1 }); // 不同作者数：简报据此区分个例与普遍
  llm.handler = (system) => (system.includes('简报')
    ? { headline: 'h', markdown: 'md', highlights: [{ text: '白屏是最集中的卡点', signal: '用户卡点', topic_id: 'tmp3' }, { text: '编的', signal: '产品动作', url: 'https://made.up/x' }] }
    : { items: [] });
  const run = await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'digest' })).body.run_id);
  expect(run.status).toBe('done'); expect((run.output as any).markdown).toBe('md'); expect((run.output as any).brief.headline).toBe('h');
  // 只有 1 个人在说的卡点进不了要点（今日至少 3 人）；引用了不存在链接的要点只留结论
  expect((run.output as any).brief.highlights).toEqual([{ text: '编的', signal: '产品动作' }]);
  const digestInput = JSON.parse(llm.calls[llm.calls.length - 1].user);
  expect(digestInput.counts.cost_usd).toBeUndefined(); expect(digestInput.landscape).toBeUndefined();
  expect(digestInput.topics[0].people).toBe(1); expect(digestInput.feedback_min_people).toBe(3);
  await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'weekly_digest' })).body.run_id);
  expect(JSON.parse(llm.calls[llm.calls.length - 1].user).feedback_min_people).toBe(5);   // 近 7 天的人数门槛更高
  const b1 = (await request(srv()).get('/api/brief').set('Cookie', viewer)).body;
  expect(b1.report.summary_md).toBe('md'); expect(b1.report.period_start).toBe(b1.period.start); expect(JSON.parse(b1.report.stats).headline).toBe('h');
  expect((await request(srv()).get('/api/reports?report_type=daily').set('Cookie', viewer)).body.items[0].summary_md).toBe('md');
  // 「各家在做什么」每个产品最多 2 条
  const y = new Date(); y.setUTCDate(y.getUTCDate() - 1); y.setUTCHours(10, 0, 0, 0);
  const store = app.get(StoreService);
  await store.upsertMentions([1, 2, 3].map((i) => mention({ platform: 'x', external_id: `akool${i}`, brand_hint: 'akool', text: `akool ships thing ${i}`, url: `https://x.com/b/status/${i}`, published_at: y })));
  await store.upsertLabels([1, 2, 3].map((i) => label({ platform: 'x', external_id: `akool${i}`, relevant: true, useful: true, brand: 'akool', signal_type: '产品动作', topic: `Akool 发布功能 ${i}`, impact: 5, summary_zh: `Akool 发布功能 ${i}`, model: 'm', prompt_version: PROMPT_VERSION })));
  const events = (await request(srv()).get('/api/brief').set('Cookie', viewer)).body.live.events;
  expect(events.filter((e: any) => e.product === 'akool')).toHaveLength(2);
  // 归因与热度门槛：官方来源直接进；个人帖没人看的不进，万粉且有互动的才进；推广帖一律不进
  const role = (id: string, source_role: string, metrics: Record<string, number>, topic: string) => Promise.all([
    store.upsertMentions([mention({ platform: 'x', external_id: id, text: `tavus ${topic}`, url: `https://x.com/u/status/${id}`, metrics, published_at: y })]),
    store.upsertLabels([label({ platform: 'x', external_id: id, relevant: true, useful: true, brand: 'tavus', signal_type: '产品动作', topic, impact: 3, source_role, summary_zh: topic, model: 'm', prompt_version: PROMPT_VERSION })]),
  ]);
  await role('off1', 'official', {}, 'Tavus 官方发布 A');
  await role('usr1', 'user', { followers: 200, likes: 1 }, '有用户说 Tavus 做了 B');
  await role('usr2', 'user', { followers: 50_000, likes: 40 }, '大 V 说 Tavus 做了 C');
  await role('pro1', 'promo', { followers: 90_000, likes: 500 }, '第三方推广 D');
  const titles = (await request(srv()).get('/api/brief').set('Cookie', viewer)).body.live.events.filter((e: any) => e.product === 'tavus').map((e: any) => e.title);
  expect(titles.sort()).toEqual(['Tavus 官方发布 A', '大 V 说 Tavus 做了 C']);
});

test('首页总览（当期报告已生成）：「今日」「近 7 天」与简报页头部是同一个数；要点取当期报告；花费与待打标只给管理员', async () => {
  const visitor = (await request(srv()).get('/api/datasets').set('Cookie', viewer)).body.items;
  expect(visitor.map((d: any) => d.id)).toEqual(['product_intel']);
  expect(visitor[0].useful_label).toBe('有用');
  const pi = visitor[0];
  expect(pi).toMatchObject({ name: 'Wizstar 竞品情报', unlabeled: null, month_spend_usd: null, headline: 'h' });   // 上一个用例生成了当期近 7 天简报
  expect(pi.highlights).toEqual([{ text: '编的', signal: '产品动作' }]);
  for (const [type, card] of [['weekly', pi.week], ['daily', pi.day]] as const) {
    const b = (await request(srv()).get(`/api/brief?type=${type}`).set('Cookie', viewer)).body;
    const counts = JSON.parse(b.report.stats).counts;
    expect(card).toMatchObject({ label: b.period.label, start: b.period.start, end: b.period.end, total: counts.total, useful: counts.useful });
  }
  const admins = (await request(srv()).get('/api/datasets').set('Cookie', cookie)).body.items;
  const admin = admins[0];
  expect(admin.month_spend_usd).toBeGreaterThanOrEqual(0.15); expect(typeof admin.unlabeled).toBe('number');
  // 内容流的数据集选项来自 meta；没有内容流的数据集直接 400
  expect((await request(srv()).get('/api/meta').set('Cookie', viewer)).body.datasets).toEqual([{ id: 'product_intel', name: 'Wizstar 竞品情报', stream: true }]);
  expect((await request(srv()).get('/api/mentions?dataset=leads').set('Cookie', viewer)).status).toBe(400);
  expect((await request(srv()).get('/api/mentions?dataset=product_intel&days=7').set('Cookie', viewer)).status).toBe(200);
});

test('质检：抽查热点标题与原文是否相符，官方来源不送检，疑似条目给出改写建议', async () => {
  const store = app.get(StoreService);
  const now = new Date();
  const put = (id: string, source_role: string, topic: string) => Promise.all([
    store.upsertMentions([mention({ platform: 'x', external_id: id, text: `asked heygen to build a storefront with fetchsandbox ${id}`, url: `https://x.com/u/status/${id}`, published_at: now })]),
    store.upsertLabels([label({ platform: 'x', external_id: id, relevant: true, useful: true, brand: 'heygen', signal_type: '用户正反馈', topic, impact: 3, source_role, summary_zh: topic, model: 'm', prompt_version: PROMPT_VERSION })]),
  ]);
  await put('aud-user', 'user', 'HeyGen 零配置跑通 Stripe 支付');
  await put('aud-official', 'official', 'HeyGen 上线支付模板');
  llm.handler = (system, user) => {
    if (!system.includes('质检员')) return { items: [] };
    const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
    return { items: ids.map((id) => (id === 'x:aud-user' ? { id, ok: false, problem: '归因错', fix: '有用户用 HeyGen 加 fetchsandbox 沙箱跑通支付流程' } : { id, ok: true })) };
  };
  const run = await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'audit' })).body.run_id);
  expect(run.status).toBe('done');
  const sent = llm.calls[llm.calls.length - 1].user;
  expect(sent).toContain('x:aud-user'); expect(sent).not.toContain('x:aud-official'); // 官方来源产品当主语本来就对，不送检
  const last = (await request(srv()).get('/api/admin/proposals').set('Cookie', cookie)).body.last_audit;
  expect(last.suspects).toEqual([expect.objectContaining({ id: 'x:aud-user', problem: '归因错', fix: '有用户用 HeyGen 加 fetchsandbox 沙箱跑通支付流程', topic: 'HeyGen 零配置跑通 Stripe 支付' })]);
  // 采纳改写 = 写一条 topic 的人工修正；之后这条不再送检
  expect((await request(srv()).post('/api/admin/overrides').set('Cookie', cookie).send({ platform: 'x', external_id: 'aud-user', field: 'topic', value: last.suspects[0].fix })).status).toBe(200);
  const again = await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'audit' })).body.run_id);
  expect((again.output as any).suspects.map((x: any) => x.id)).not.toContain('x:aud-user');
});

test('visitor feedback: validate, trap bots, rate limit, admin triage, fed to review', async () => {
  expect((await request(srv()).post('/api/feedback').set('Cookie', viewer).send({ kind: '信息源', text: 'x' })).status).toBe(400);
  expect((await request(srv()).post('/api/feedback').set('Cookie', viewer).send({ kind: '信息源', text: '值得看看这个社区', url: 'javascript:alert(1)' })).status).toBe(400);
  expect((await request(srv()).post('/api/feedback').set('Cookie', viewer).send({ kind: 'bogus', text: '值得看看这个社区' })).status).toBe(400);
  const ok = await request(srv()).post('/api/feedback').set('Cookie', viewer).send({ kind: '信息源', text: 'r/nocode 讨论 AI 建站很多', url: 'https://reddit.com/r/nocode', contact: 'a@b.c' });
  expect(ok.body).toMatchObject({ ok: true }); expect(ok.body.feedback_id).toMatch(/^fb-/);
  const bot = await request(srv()).post('/api/feedback').set('Cookie', viewer).send({ kind: '其他', text: 'buy cheap stuff now', website: 'http://spam' });
  expect(bot.body).toEqual({ ok: true });
  await request(srv()).post('/api/feedback').set('Cookie', viewer).send({ kind: '领域方向', text: '可以看看 AI Agent 平台' });
  const list = (await request(srv()).get('/api/admin/feedback').set('Cookie', cookie)).body;
  expect(list.items).toHaveLength(2); expect(list.pending).toBe(2); expect(list.items.find((f: any) => f.kind === '信息源')).toMatchObject({ contact: 'a@b.c', status: 'pending' });
  expect(list.items[0].ip_hash).toBeUndefined();
  // 同一 IP 一小时 5 条：校验失败的不算，前面已计 3 条（含被拦的机器人），再放行 2 条，第 6 条 429
  expect((await request(srv()).post('/api/feedback').set('Cookie', viewer).send({ kind: '产品', text: '看看 Softgen 这个产品' })).status).toBe(200);
  expect((await request(srv()).post('/api/feedback').set('Cookie', viewer).send({ kind: '产品', text: '也看看 Anything 这个产品' })).status).toBe(200);
  const limited = await request(srv()).post('/api/feedback').set('Cookie', viewer).send({ kind: '产品', text: '再看看 Softgen 这个产品' });
  expect(limited.status).toBe(429); expect(limited.body.message).toContain('太频繁');
  // 复盘 Agent 读到待处理的建议
  llm.handler = () => ({ assessment: 'ok', proposals: [] });
  await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'review' })).body.run_id);
  const reviewInput = JSON.parse(llm.calls[llm.calls.length - 1].user);
  expect(reviewInput.visitor_feedback.map((f: any) => f.kind).sort()).toEqual(['产品', '产品', '信息源', '领域方向'].sort());
  expect(JSON.stringify(reviewInput.visitor_feedback)).not.toContain('a@b.c'); // 联系方式不给模型
  const id = list.items.find((f: any) => f.kind === '信息源').feedback_id;
  expect((await request(srv()).post('/api/admin/feedback/decide').send({ feedback_id: id, status: 'adopted' })).status).toBe(401);
  const d = (await request(srv()).post('/api/admin/feedback/decide').set('Cookie', cookie).send({ feedback_id: id, status: 'adopted', note: '已加为 Reddit 社区源' })).body;
  expect(d.item).toMatchObject({ status: 'adopted', note: '已加为 Reddit 社区源', handled_by: ADMIN, text: 'r/nocode 讨论 AI 建站很多' });
  expect((await request(srv()).get('/api/admin/feedback?status=pending').set('Cookie', cookie)).body.items).toHaveLength(3);
  expect((await request(srv()).post('/api/admin/feedback/decide').set('Cookie', cookie).send({ feedback_id: 'nope', status: 'adopted' })).status).toBe(400);
});

test('复盘只出提案：加产品、收窄查询、加 X 搜索全部留在收件箱，策略不动', async () => {
  const s = (await request(srv()).get('/api/strategy').set('Cookie', viewer)).body;
  const src = s.sources.find((x: any) => FIXTURE_SOURCES.some((f) => f.id === x.id) && x.type === 'x_search' && rawClauses(String(x.params.query)).length > 2 && !x.params.query.includes('@'));
  expect(src).toBeTruthy();
  const narrowed = `(${rawClauses(String(src.params.query)).slice(0, -1).join(' OR ')})`;
  llm.handler = () => ({
    assessment: '本轮有一个子句在白花钱',
    proposals: [
      { title: '收窄一个查询的子句', reason: 'r', evidence: 'e', changes: [{ key: 'sources', op: 'update', id: src.id, value: { params: { query: narrowed } } }] },
      { title: '把某产品加进名单', reason: 'r', evidence: 'e', changes: [{ key: 'products', op: 'add', id: 'autoprod', value: { label: 'Auto Prod' } }] },
      { title: '加一条 X 关键词搜索', reason: 'r', evidence: 'e', changes: [{ key: 'sources', op: 'add', value: { type: 'x_search', name: 'X · autoprod', params: { query: '(autoprod)' }, product: 'autoprod' } }] },
    ],
  });
  const out = await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'review' })).body.run_id);
  expect(JSON.stringify(out.output)).toContain('"proposals_created":3');
  const input = JSON.parse(llm.calls[llm.calls.length - 1].user);
  expect(input.clause_stats).toBeDefined();                       // 分子句 ROI 要进模型输入
  expect(input.auto_cooldown_sources).toBeUndefined();
  const after = (await request(srv()).get('/api/strategy').set('Cookie', viewer)).body;
  expect(after.sources.find((x: any) => x.id === src.id).params.query).toBe(src.params.query);
  expect(after.products.some((p: any) => p.name === 'autoprod')).toBe(false);
  const items = (await request(srv()).get('/api/admin/proposals').set('Cookie', cookie)).body.items;
  for (const t of ['收窄一个查询的子句', '把某产品加进名单', '加一条 X 关键词搜索']) expect(items.find((p: any) => p.title === t)).toMatchObject({ status: 'pending', dataset: 'product_intel' });
  // 管理员批了才落地
  const add = items.find((p: any) => p.title === '把某产品加进名单');
  expect((await request(srv()).post('/api/admin/proposals/decide').set('Cookie', cookie).send({ proposal_id: add.proposal_id, decision: 'approve' })).status).toBe(200);
  expect((await request(srv()).get('/api/strategy')).body.products.some((p: any) => p.name === 'autoprod')).toBe(true);
});

test('写错 op 的提案不落成空改动，进 proposals_invalid 并回喂下一轮', async () => {
  llm.handler = () => ({ assessment: '', proposals: [{ title: '把上限降到 10', reason: 'r', evidence: 'e', changes: [{ key: 'sources', op: 'tweak', id: 'x_search-003', field: 'cap', value: 10 }] }] });
  const before = (await request(srv()).get('/api/admin/proposals').set('Cookie', cookie)).body.items.length;
  const out = await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'review' })).body.run_id);
  expect(JSON.stringify(out.output)).toContain('提案没有改动');   // zod 会把写错 op 的 changes 降级成空数组
  expect(JSON.stringify(out.output)).toContain('"proposals_created":0');
  expect((await request(srv()).get('/api/admin/proposals').set('Cookie', cookie)).body.items).toHaveLength(before);
  // 下一轮把它回喂给模型，否则同一个错每轮重犯
  llm.handler = () => ({ assessment: '', proposals: [] });
  await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'review' })).body.run_id);
  expect(String(JSON.parse(llm.calls[llm.calls.length - 1].user).invalid_last_round)).toContain('提案没有改动');
});

test('ClickHouse 的时间串没有时区后缀，按 UTC 解析', () => {
  expect(toDate('2026-09-28 10:00:00.000').getTime()).toBe(Date.UTC(2026, 8, 28, 10, 0, 0, 0));
  expect(toDate('2026-09-28T10:00:00.000Z').getTime()).toBe(Date.UTC(2026, 8, 28, 10, 0, 0, 0));
});

test('bad query params are 400, not 500', async () => {
  expect((await request(srv()).get('/api/mentions?start=2026-13-99&end=x').set('Cookie', viewer)).status).toBe(400);
  expect((await request(srv()).get('/api/mentions?limit=-5&offset=-1&days=abc').set('Cookie', viewer)).status).toBe(200);
  expect((await request(srv()).get('/api/topics?min_count=999999999&limit=-1').set('Cookie', viewer)).status).toBe(200);
  expect((await request(srv()).post('/api/admin/login').send({ user: 'a|b', password: 'pw' })).status).toBe(400);
});

test('topics: single-mention long tail can be hidden with a count of what was hidden', async () => {
  const all = (await request(srv()).get('/api/topics?kind=用户卡点').set('Cookie', viewer)).body;
  const min2 = (await request(srv()).get('/api/topics?kind=用户卡点&min_count=2').set('Cookie', viewer)).body;
  expect(min2.items.every((t: any) => t.mention_count >= 2)).toBe(true);
  expect(min2.items.length + min2.hidden).toBe(all.items.length); expect(all.hidden).toBe(0);
});

test('source test validation', async () => {
  expect((await request(srv()).post('/api/admin/source-test').set('Cookie', cookie).send({ source: { type: 'nope', params: {} } })).status).toBe(400);
});

test('login: wrong passwords lock the IP for 15 minutes, even the right password is refused meanwhile', async () => {
  for (let i = 0; i < 5; i++) expect((await request(srv()).post('/api/admin/login').send({ user: i % 2 ? ADMIN : 'nobody@example.com', password: 'nope' })).status).toBe(401); // 之前的成功登录已把计数清零
  const locked = await request(srv()).post('/api/admin/login').send({ user: ADMIN, password: 'pw' });
  expect(locked.status).toBe(429); expect(locked.body.message).toContain('分钟后再试');
  // trust proxy 默认关：伪造 X-Forwarded-For、没配客户端地址头时伪造 cf-connecting-ip 都绕不过锁定
  expect((await request(srv()).post('/api/admin/login').set('X-Forwarded-For', '203.0.113.9').send({ user: ADMIN, password: 'pw' })).status).toBe(429);
  expect((await request(srv()).post('/api/admin/login').set('cf-connecting-ip', '203.0.113.9').send({ user: ADMIN, password: 'pw' })).status).toBe(429);
  expect((await request(srv()).get('/api/admin/me').set('Cookie', cookie)).status).toBe(200); // 已有会话不受影响
});

test('digest retries without thinking when the body is truncated, and never overwrites a good report with an empty one', async () => {
  const before = (await request(srv()).get('/api/brief').set('Cookie', viewer)).body.report.summary_md;
  let n = 0;
  llm.handler = (system) => (system.includes('简报') ? (++n === 1 ? { headline: '截断', highlights: [] } : { headline: 'h2', markdown: 'md2', highlights: [] }) : { items: [] });
  const ok = await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'digest' })).body.run_id);
  expect(ok.status).toBe('done'); expect(n).toBe(2);
  expect((await request(srv()).get('/api/brief').set('Cookie', viewer)).body.report.summary_md).toBe('md2');
  llm.handler = (system) => (system.includes('简报') ? { headline: '截断', highlights: [] } : { items: [] });
  const bad = await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'digest' })).body.run_id);
  expect(bad.status).toBe('failed');
  expect((await request(srv()).get('/api/brief').set('Cookie', viewer)).body.report.summary_md).toBe('md2');
  expect(before).not.toBe('');
});

test('source stats surface sources that are failing right now', async () => {
  const db = app.get(ClickHouseService);
  await db.insert('tasks', [{ run_id: 'collecthourly-err', kind: 'collect_hourly', status: 'done', trigger: 'schedule', input: '{}', output: JSON.stringify({ x: { sources: { 'x_search-001': { error: 'Glasser 400: bad query' } } } }),
    error: '', cost_usd: 0, tokens_in: 0, tokens_out: 0, started_at: new Date(), finished_at: new Date(), updated_at: new Date() }]);
  const st = (await app.get(AnalyticsService).sourceStats(7))['x_search-001'];
  expect(st).toMatchObject({ failed_runs: 1, last_error: 'Glasser 400: bad query' });
  expect(st.last_error_at! > st.last_run).toBe(true);
});

test('members see who changed what: strategy versions keep the actor email', async () => {
  await request(srv()).put('/api/admin/strategy').set('Cookie', cookie).send({ key: 'budget', value: { monthly_cap_usd: 301 }, reason: 'mask test' });
  expect((await request(srv()).get('/api/strategy').set('Cookie', viewer)).body.versions[0].created_by).toBe(ADMIN);
});

test('every /api read needs a member session except health', async () => {
  expect((await request(srv()).get('/api/health')).status).toBe(200);
  const reads = ['/api/mentions', '/api/topics', '/api/topics/x', '/api/meta', '/api/datasets', '/api/brief', '/api/reports', '/api/strategy', '/api/strategy/versions/1',
    '/api/weekly', '/api/weekly/w-2026-11-11', '/api/weekly/w-2026-11-11/download', '/api/marketing/items', '/api/opportunities/items'];
  for (const path of reads) expect([path, (await request(srv()).get(path)).status]).toEqual([path, 401]);
  expect((await request(srv()).post('/api/feedback').send({ kind: '信息源', text: '值得看看这个社区' })).status).toBe(401);
  // 伪造签名、过期会话都不算登录
  expect((await request(srv()).get('/api/meta').set('Cookie', `radar_session=${ADMIN}|9999999999|bad`)).status).toBe(401);
});

test('static cache: hashed assets immutable, other files and index revalidate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-dist-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><link rel="icon" href="/assets/favicon-abc.svg">');
  writeFileSync(join(dir, 'assets', 'favicon-abc.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(dir, 'robots.txt'), 'User-agent: *');
  const prev = process.env.MEDO_RADAR_WEB_DIST;
  process.env.MEDO_RADAR_WEB_DIST = dir;
  try {
    expect((await request(srv()).get('/assets/favicon-abc.svg')).headers['cache-control']).toContain('immutable');
    expect((await request(srv()).get('/robots.txt')).headers['cache-control']).toBe('no-cache');
    expect((await request(srv()).get('/brief')).headers['cache-control']).toBe('no-cache');
  } finally {
    if (prev === undefined) delete process.env.MEDO_RADAR_WEB_DIST; else process.env.MEDO_RADAR_WEB_DIST = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tasks cut off by a restart stop showing as running', async () => {
  const db = app.get(ClickHouseService), tasks = app.get(TasksService);
  const old = new Date(Date.now() - 3600_000), boot = new Date(Date.now() - 60_000);
  const row = (run_id: string, started_at: Date) => ({ run_id, kind: 'cluster', status: 'running', trigger: 'schedule', input: '{}', output: '{}', error: '', cost_usd: 0, tokens_in: 0, tokens_out: 0, started_at, finished_at: null, updated_at: started_at });
  await db.insert('tasks', [row('cluster-orphan', old), row('cluster-live', new Date())]);
  expect(await tasks.sweepInterrupted(boot)).toBe(1);
  expect(await tasks.get('cluster-orphan')).toMatchObject({ status: 'failed', error: '进程重启，任务被中断' });
  expect((await tasks.get('cluster-live'))?.status).toBe('running');   // 本进程自己起的任务不能被误杀
  expect(await tasks.sweepInterrupted(boot)).toBe(0);
});

test('quality drift compares the last 7 days with the 7 before, and counts singleton pain topics', async () => {
  const q = (await request(srv()).get('/api/admin/proposals').set('Cookie', cookie)).body.quality;
  expect(q.days).toBe(7);
  expect(q.now.labeled).toBeGreaterThan(0);
  for (const w of [q.now, q.prev]) for (const k of ['relevant_rate', 'useful_rate', 'override_rate']) { expect(w[k]).toBeGreaterThanOrEqual(0); expect(w[k]).toBeLessThanOrEqual(1); }
  expect(q.now.override_rate).toBeGreaterThan(0);   // 前面的用例改过标签
  expect(q.pain_singleton_rate).toBeLessThanOrEqual(1);
});

test('a collect step that failed in the daily run stops alerting once the hourly run collects the same thing', async () => {
  const db = app.get(ClickHouseService), analytics = app.get(AnalyticsService);
  const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000);
  const run = (run_id: string, kind: string, output: unknown, t: Date) => ({ run_id, kind, status: 'done', trigger: 'schedule', input: '{}', output: JSON.stringify(output), error: '', cost_usd: 0, tokens_in: 0, tokens_out: 0, started_at: t, finished_at: t, updated_at: t });
  await db.insert('tasks', [run('collectdaily-neg', 'collect_daily', { probe_step: { error: 'Unsigned type must not contain -' } }, at(30))]);
  expect((await analytics.pipelineErrors(7)).find((e) => e.step === 'probe_step')).toMatchObject({ failed_runs: 1, failing_now: true });
  await db.insert('tasks', [run('collecthourly-ok', 'collect_hourly', { probe_step: { sources: {} } }, at(10))]);
  expect((await analytics.pipelineErrors(7)).find((e) => e.step === 'probe_step')).toMatchObject({ failed_runs: 1, failing_now: false });
});

test('提示词里的产品清单带上档位与全部赛道', async () => {
  const lines = await app.get(StrategyService).productLines();
  expect(lines).toContain('kling：Kling（可灵）（固定竞品；视频生成）');
  expect(lines).toContain('heygen：HeyGen / LiveAvatar（固定竞品；数字人视频、数字人实时互动）');
  expect(lines).toContain('hedra：Hedra（扩展监控；数字人视频、视频生成）');
  expect(lines).toContain('wizstar：Wizstar（Wizstar 自家；数字人直播、数字人实时互动、数字人视频、视频生成）');
});
