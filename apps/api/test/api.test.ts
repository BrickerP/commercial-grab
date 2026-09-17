// API 契约：读接口、内部 token、管理员会话、标签覆盖合并、原始输出解析写回。
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { setTestEnv } from './helpers';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { StoreService } from '../src/mentions/store.service';
import { mention } from '../src/mentions/types';

const DB = 'radar_test_api';
let app: INestApplication;
let cookie = '';
const H = { 'X-Internal-Token': 't-internal' };

beforeAll(async () => {
  setTestEnv(DB);
  const { createApp } = await import('../src/main');
  app = await createApp();
  await app.init();
  const db = app.get(ClickHouseService);
  await db.command(`DROP DATABASE IF EXISTS ${DB}`);
  await db.applyDdl();
  const now = new Date();
  await app.get(StoreService).upsertMentions([
    mention({ platform: 'x', external_id: '10', brand_hint: 'medo', author: 'alice', text: 'medo.dev shipped custom domains, love it', url: 'https://x.com/a/status/10', published_at: now, metrics: { likes: 12 } }),
    mention({ platform: 'reddit', external_id: 'r1', brand_hint: 'lovable', title: 'Lovable deploy broken', text: 'lovable.dev deploy fails with white screen', community: 'lovable', published_at: now, metrics: { upvotes: 30, comments: 9 } }),
    mention({ platform: 'reddit', external_id: 'r2', brand_hint: '', title: 'My cat', text: 'pictures of my cat', community: 'cats', published_at: now }),
  ]);
});
afterAll(async () => { await app.get(ClickHouseService).command(`DROP DATABASE IF EXISTS ${DB}`); await app.close(); });
const srv = () => app.getHttpServer();

test('health and empty overview', async () => {
  expect((await request(srv()).get('/api/health')).body.status).toBe('ok');
  const ov = (await request(srv()).get('/api/overview?days=7')).body;
  expect(ov.total).toBe(0); expect(ov.unlabeled).toBe(3);
});

test('internal requires token and prefilters', async () => {
  expect((await request(srv()).get('/api/internal/unlabeled')).status).toBe(401);
  const r = await request(srv()).get('/api/internal/unlabeled?limit=10').set(H);
  expect(r.status).toBe(200);
  expect(new Set(r.body.items.map((i: any) => i.id))).toEqual(new Set(['x:10', 'reddit:r1'])); // reddit:r2 没有任何品牌词，被规则直接判无关
  expect(r.body.prompt_version).toBe('enrich_v1');
  expect((await request(srv()).get('/api/internal/prompt').set(H)).body.system).toContain('MeDo');
  expect((await request(srv()).get('/api/internal/prompt?version=../../etc/passwd').set(H)).status).toBe(400);
});

test('labels raw roundtrip and overview', async () => {
  const raw = JSON.stringify([
    { id: 'x:10', relevant: true, confidence: 0.9, brand: 'medo', sentiment: 'positive', signal_type: '口碑评价', direction: 'bull', impact: 4, module: '部署与域名', summary_zh: '用户夸 MeDo 上线了自定义域名', pain_point: '', has_comparison: false },
    { id: 'reddit:r1', relevant: true, confidence: 0.8, brand: 'lovable', sentiment: 'negative', signal_type: '使用受阻', direction: 'bull', impact: 6, module: '部署与域名', summary_zh: 'Lovable 部署后白屏', pain_point: '部署后页面白屏', has_comparison: false },
    { id: 'nope:1', relevant: true },
  ]);
  const w = await request(srv()).post('/api/internal/labels').set(H).send({ model: 'm', raw, ids: ['x:10', 'reddit:r1'] });
  expect(w.body.written).toBe(2);
  const ov = (await request(srv()).get('/api/overview?days=7')).body;
  expect(ov.total).toBe(2); expect(ov.by.brand).toEqual({ medo: 1, lovable: 1 }); expect(ov.by.module).toEqual({ 部署与域名: 2 });
  expect((await request(srv()).get('/api/overview?days=7&brand=lovable')).body.total).toBe(1);
  const items = (await request(srv()).get('/api/mentions?days=7&brand=lovable')).body.items;
  expect(items).toHaveLength(1); expect(items[0].pain_point).toBe('部署后页面白屏');
  const push = (await request(srv()).get('/api/internal/push-candidates?hours=1').set(H)).body.items;
  expect(push.map((p: any) => p.external_id)).toEqual(['10']);
});

test('admin session and override merge', async () => {
  const body = { platform: 'x', external_id: '10', field: 'sentiment', value: 'negative' };
  expect((await request(srv()).post('/api/admin/overrides').send(body)).status).toBe(401);
  expect((await request(srv()).post('/api/admin/login').send({ user: 'u', password: 'wrong' })).status).toBe(401);
  const login = await request(srv()).post('/api/admin/login').send({ user: 'u', password: 'pw' });
  expect(login.body.ok).toBe(true);
  cookie = login.headers['set-cookie'][0].split(';')[0];
  expect((await request(srv()).get('/api/admin/me').set('Cookie', cookie)).body.user).toBe('u');
  expect((await request(srv()).post('/api/admin/overrides').set('Cookie', cookie).send(body)).body.ok).toBe(true);
  expect((await request(srv()).post('/api/admin/overrides').set('Cookie', cookie).send({ ...body, field: 'bogus' })).status).toBe(400);
  const m = (await request(srv()).get('/api/mentions?days=7&brand=medo')).body.items[0];
  expect(m.sentiment).toBe('negative'); expect(m.signal_type).toBe('口碑评价'); // 覆盖只改 sentiment
});

test('demands rebuild and update', async () => {
  expect((await request(srv()).post('/api/admin/demands/rebuild').set('Cookie', cookie)).body.clusters).toBe(1);
  const d = (await request(srv()).get('/api/demands')).body.items[0];
  expect(d.title).toBe('部署后页面白屏'); expect(d.brands).toEqual(['lovable']); expect(d.status).toBe('待评估');
  expect((await request(srv()).post('/api/admin/demands').set('Cookie', cookie).send({ demand_id: d.demand_id, status: '已确认', icafe_card: 'MEDO-1' })).body.ok).toBe(true);
  const d2 = (await request(srv()).get('/api/demands?status=已确认')).body.items[0];
  expect(d2.icafe_card).toBe('MEDO-1'); expect(d2.mention_count).toBe(1);
  expect((await request(srv()).post('/api/admin/demands').set('Cookie', cookie).send({ demand_id: 'nope' })).status).toBe(404);
});

test('reports and config', async () => {
  const inp = (await request(srv()).get('/api/internal/report-input?report_type=daily').set(H)).body;
  for (const k of ['report_type', 'period_start', 'period_end', 'overview', 'top_by_signal', 'top_demands']) expect(inp).toHaveProperty(k);
  expect((await request(srv()).post('/api/internal/reports').set(H).send({ report_type: 'daily', period_start: inp.period_start, period_end: inp.period_end, summary_md: '## 今日三句话\n- ok', stats: { total: 2 } })).body.ok).toBe(true);
  const reps = (await request(srv()).get('/api/reports?report_type=daily')).body.items;
  expect(reps[0].summary_md.startsWith('## 今日三句话')).toBe(true);
  const cfg = (await request(srv()).get('/api/config')).body;
  expect(cfg.brands.map((b: any) => b.name)).toEqual(expect.arrayContaining(['medo', 'lovable'])); expect(cfg.industry_subreddits).toEqual(['vibecoding', 'nocode']);
  expect((await request(srv()).put('/api/admin/config').set('Cookie', cookie).send({ key: 'industry_subreddits', value: ['vibecoding'] })).body.ok).toBe(true);
  expect((await request(srv()).get('/api/config')).body.industry_subreddits).toEqual(['vibecoding']);
  expect((await request(srv()).put('/api/admin/config').set('Cookie', cookie).send({ key: 'evil', value: 1 })).status).toBe(400);
  const usage = (await request(srv()).get('/api/usage')).body;
  expect(usage.competitors_stopped).toBe(false); expect(usage.budget.monthly_cap_usd).toBe(60);
});
