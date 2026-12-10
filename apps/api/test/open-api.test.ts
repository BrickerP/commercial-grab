// 对外 API（/v1）：鉴权（Key / 办公网匿名 / 公网拒绝）、权限范围、限流头、调用日志、各读接口口径、SQL、OpenAPI 描述与路由一致。
import type { INestApplication } from '@nestjs/common';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import request from 'supertest';
import { apiApp } from './helpers';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { StoreService } from '../src/mentions/store.service';
import { StrategyService } from '../src/strategy/strategy.service';
import { label, mention } from '../src/mentions/types';
import { PROMPT_VERSION } from '../src/labeling/labeling.service';
import { ApiKeysService, newSecret, sha256 } from '../src/open-api/keys.service';
import { RequestLogService } from '../src/open-api/request-log.service';
import { checkSql, explain } from '../src/open-api/sql.service';
import { specRoutes } from '../src/open-api/spec';
import { V1OpportunitiesController } from '../src/opportunities/opp.controller';
import { V1MarketingController } from '../src/marketing/marketing.controller';
import { V1Controller } from '../src/open-api/v1.controller';
import { V1Service, decodeCursor, encodeCursor, isOffsetCursor } from '../src/open-api/v1.service';

const DB = 'radar_test_open_api';
const OFFICE = 'radar.office.test';
let app: INestApplication;
let cookie = '';
let readKey = '';
let sqlKey = '';
const srv = () => app.getHttpServer();
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  process.env.MEDO_RADAR_OFFICE_HOSTS = `${OFFICE}, other.office.test`;
  process.env.MEDO_RADAR_READER_USER = process.env.MEDO_CH_USER || 'xm';
  process.env.MEDO_RADAR_READER_PASS = process.env.MEDO_CH_PASS || 'xmpass';
  app = await apiApp(DB);
  app.get(V1Service).settleSeconds = 0;
  const store = app.get(StoreService);
  await store.upsertMentions([
    mention({ platform: 'reddit', external_id: 't3_a1', brand_hint: 'heygen', source_id: 'reddit_subreddit-001', author: 'u1', title: 'Credits burn fast', text: 'heygen credits run out after two prompts', url: 'https://reddit.com/r/heygen/a1', published_at: hoursAgo(5) }),
    mention({ platform: 'reddit', external_id: 't3_a2', brand_hint: 'heygen', source_id: 'reddit_subreddit-001', author: 'u2', title: 'Pricing', text: 'the quota is too small', url: 'https://reddit.com/r/heygen/a2', published_at: hoursAgo(30) }),
    mention({ platform: 'x', external_id: '900', brand_hint: 'akool', source_id: 'x_search-001', author: 'u3', text: 'akool vs heygen credits', url: 'https://x.com/u3/status/900', published_at: hoursAgo(10) }),
    mention({ platform: 'x', external_id: '901', brand_hint: 'heygen', source_id: 'x_account-001', author: 'lovable_dev', text: 'Shipped: more credits on Pro', url: 'https://x.com/lovable_dev/status/901', published_at: hoursAgo(3) }),
    mention({ platform: 'x', external_id: '902', brand_hint: '', author: 'u4', text: 'my lunch', published_at: hoursAgo(2) }),
    mention({ platform: 'reddit', external_id: 't3_old', brand_hint: 'heygen', author: 'u5', text: 'credits old complaint', published_at: hoursAgo(24 * 10) }),
  ]);
  const base = { relevant: true, useful: true, model: 'm', prompt_version: PROMPT_VERSION, impact: 5, module: '计费' };
  await store.upsertLabels([
    label({ ...base, platform: 'reddit', external_id: 't3_a1', brand: 'heygen', products: ['heygen'], sentiment: 'negative', signal_type: '用户卡点', source_role: 'user', summary_zh: '额度两次提示就用完', topic: '额度消耗快' }),
    label({ ...base, platform: 'reddit', external_id: 't3_a2', brand: 'heygen', products: ['heygen'], sentiment: 'negative', signal_type: '用户卡点', source_role: 'user', summary_zh: '套餐额度太少', topic: '额度少' }),
    label({ ...base, platform: 'x', external_id: '900', brand: 'akool', products: ['akool', 'heygen'], sentiment: 'neutral', signal_type: '用户正反馈', source_role: 'user', summary_zh: '对比 Akool 和 HeyGen 的额度' }),
    label({ ...base, platform: 'x', external_id: '901', brand: 'heygen', products: ['heygen'], sentiment: 'positive', signal_type: '产品动作', source_role: 'official', summary_zh: 'HeyGen Pro 增加额度' }),
    label({ ...base, platform: 'x', external_id: '902', useful: false, relevant: false, brand: '', products: [], sentiment: 'neutral', signal_type: '其他', source_role: 'user', summary_zh: '' }),
    label({ ...base, platform: 'reddit', external_id: 't3_old', brand: 'heygen', products: ['heygen'], sentiment: 'negative', signal_type: '用户卡点', source_role: 'user', summary_zh: '旧的额度抱怨' }),
  ]);
  const db = app.get(ClickHouseService);
  const now = new Date();
  await db.insert('topics', [{ topic_id: 'aaaabbbbccccdddd', kind: '用户卡点', title: '额度消耗太快', title_override: '', description: '用户抱怨额度不够用', status: '待评估', status_reason: '', merged_into: '', mention_count: 9, author_count: 7,
    products: ['heygen'], platforms: ['reddit'], first_seen: hoursAgo(24 * 10), last_seen: now, sample_ids: ['reddit:t3_a2', 'reddit:t3_a1'], daily: '[]', new_7d: 0, prev_7d: 0, updated_by: 't', updated_at: now }]);
  await db.insert('topic_assignments', [
    { platform: 'reddit', external_id: 't3_a1', topic_id: 'aaaabbbbccccdddd', kind: '用户卡点', assigned_at: now, assigned_by: 't' },
    { platform: 'reddit', external_id: 't3_a2', topic_id: 'aaaabbbbccccdddd', kind: '用户卡点', assigned_at: now, assigned_by: 't' },
    { platform: 'reddit', external_id: 't3_old', topic_id: 'aaaabbbbccccdddd', kind: '用户卡点', assigned_at: now, assigned_by: 't' },
  ]);
  const login = await request(srv()).post('/api/admin/login').send({ user: 'admin@example.com', password: 'pw' });
  cookie = login.headers['set-cookie'][0].split(';')[0];
});
afterAll(async () => { await app.get(ClickHouseService).command(`DROP DATABASE IF EXISTS ${DB}`); await app.close(); });

test('key format and hashing', () => {
  const k = newSecret();
  expect(k).toMatch(/^rdr_[0-9A-Za-z]{40}$/);
  expect(newSecret()).not.toBe(k);
  expect(sha256('x')).toHaveLength(64);
});

test('admin issues, lists and revokes keys; plaintext only shown once', async () => {
  expect((await request(srv()).post('/api/admin/api-keys').send({ name: 'x', owner: 'y' })).status).toBe(401);
  expect((await request(srv()).post('/api/admin/api-keys').set('Cookie', cookie).send({ name: 'Bad Name', owner: 'y' })).status).toBe(400);
  expect((await request(srv()).post('/api/admin/api-keys').set('Cookie', cookie).send({ name: 'typo', owner: 'y', datasets: ['marketing'] })).status).toBe(400);   // 没有这个数据集
  const r = await request(srv()).post('/api/admin/api-keys').set('Cookie', cookie).send({ name: 'growth-console', owner: '营销平台', note: '服务端调用' });
  expect(r.status).toBe(201);
  readKey = r.body.key;
  expect(readKey).toMatch(/^rdr_/);
  expect(r.body.data).toMatchObject({ name: 'growth-console', scopes: ['read'], datasets: ['*'], rate_per_min: 1200, sql_per_min: 60, revoked_at: '', expires_at: '', created_by: 'admin@example.com' });
  expect(r.body.data.prefix).toBe(readKey.slice(0, 12));
  const s = await request(srv()).post('/api/admin/api-keys').set('Cookie', cookie).send({ name: 'analyst', owner: 'me', scopes: ['sql'], expires_days: 30 });
  sqlKey = s.body.key;
  expect(s.body.data.scopes.sort()).toEqual(['read', 'sql']);
  expect(s.body.data.expires_at).not.toBe('');
  const list = (await request(srv()).get('/api/admin/api-keys').set('Cookie', cookie)).body.data;
  expect(list).toHaveLength(2);
  expect(JSON.stringify(list)).not.toContain(readKey);
  expect(JSON.stringify(list)).not.toContain(sha256(readKey));
  expect(list[0]).not.toHaveProperty('secret_hash');
});

test('auth: office anonymous reads, public needs key, sql always needs sql key', async () => {
  // 公网主机（supertest 默认 127.0.0.1）不带 Key → 401
  const pub = await request(srv()).get('/v1/items');
  expect(pub.status).toBe(401);
  expect(pub.headers['content-type']).toContain('application/problem+json');
  expect(pub.body).toMatchObject({ status: 401, code: 'key_required' });
  // 伪造的 Key → 401
  expect((await request(srv()).get('/v1/items').set('Authorization', 'Bearer rdr_' + 'x'.repeat(40))).body.code).toBe('invalid_key');
  // 办公网主机匿名可读，带限流头
  const anon = await request(srv()).get('/v1/me').set('Host', OFFICE);
  expect(anon.status).toBe(200);
  expect(anon.body).toEqual({ anonymous: true, scopes: ['read'] });
  expect(anon.headers['ratelimit-limit']).toBe('1200');
  expect(Number(anon.headers['ratelimit-remaining'])).toBeLessThan(1200);
  expect((await request(srv()).get('/v1/me').set('Host', 'other.office.test')).status).toBe(200);
  expect((await request(srv()).get('/v1/me').set('Host', `${OFFICE}:443`)).status).toBe(200);
  // 公网主机带伪造的 X-Forwarded-Host 不能变成匿名可读
  expect((await request(srv()).get('/v1/me').set('X-Forwarded-Host', OFFICE)).status).toBe(401);
  // 办公网匿名也不能用 SQL
  expect((await request(srv()).post('/v1/sql').set('Host', OFFICE).send({ query: 'SELECT 1' })).status).toBe(401);
  // Key：Bearer 或 X-API-Key 都行
  const me = await request(srv()).get('/v1/me').set('Authorization', `Bearer ${readKey}`);
  expect(me.body).toMatchObject({ anonymous: false, name: 'growth-console', scopes: ['read'] });
  expect((await request(srv()).get('/v1/me').set('X-API-Key', readKey)).status).toBe(200);
  // read Key 调 SQL → 403
  const forbidden = await request(srv()).post('/v1/sql').set('Authorization', `Bearer ${readKey}`).send({ query: 'SELECT 1' });
  expect(forbidden.status).toBe(403);
  expect(forbidden.body.code).toBe('insufficient_scope');
  // 文档与描述不需要鉴权
  expect((await request(srv()).get('/v1/openapi.json')).body.openapi).toBe('3.1.0');
  const docs = await request(srv()).get('/v1/docs');
  expect(docs.status).toBe(200);
  expect(docs.headers['content-type']).toContain('text/html');
  expect(docs.text).not.toMatch(/<script/i);
  // 未知 /v1 路径不回退成网页
  const unknown = await request(srv()).get('/v1/nope').set('Host', OFFICE);
  expect(unknown.status).toBe(404);
  expect(unknown.headers['content-type']).toContain('application/problem+json');
});

test('revoked and expired keys stop working', async () => {
  const keys = app.get(ApiKeysService);
  const { key, view } = await keys.create({ name: 'temp', owner: 'o', scopes: ['read'], datasets: ['*'], rate_per_min: 5, sql_per_min: 0, expires_days: 0, note: '' }, 't');
  expect((await request(srv()).get('/v1/me').set('X-API-Key', key)).status).toBe(200);
  const rv = await request(srv()).post(`/api/admin/api-keys/${view.key_id}/revoke`).set('Cookie', cookie);
  expect(rv.body.data.revoked_at).not.toBe('');
  expect((await request(srv()).get('/v1/me').set('X-API-Key', key)).status).toBe(401);
  expect((await request(srv()).post('/api/admin/api-keys/k-000000000000/revoke').set('Cookie', cookie)).status).toBe(404);
  const exp = await keys.create({ name: 'exp', owner: 'o', scopes: ['read'], datasets: ['*'], rate_per_min: 5, sql_per_min: 0, expires_days: 1, note: '' }, 't');
  expect(await keys.verify(exp.key, new Date(Date.now() + 2 * 86400_000))).toBeNull();
  const ds = await keys.create({ name: 'other-ds', owner: 'o', scopes: ['read'], datasets: ['opportunities'], rate_per_min: 5, sql_per_min: 0, expires_days: 0, note: '' }, 't');
  expect((await request(srv()).get('/v1/items').set('X-API-Key', ds.key)).body.code).toBe('dataset_forbidden');
  // 不读数据的接口不按数据集拦：只有别的数据集权限的 Key 也能看自己是谁、有哪些数据集
  expect((await request(srv()).get('/v1/me').set('X-API-Key', ds.key)).body).toMatchObject({ name: 'other-ds', datasets: ['opportunities'] });
  expect((await request(srv()).get('/v1/datasets').set('X-API-Key', ds.key)).status).toBe(200);
  // 营销数据集：只授权产品情报的 Key 读不了，* 的 Key 自动能读；办公网匿名可读（数据集已开放）
  const pi = await keys.create({ name: 'pi-only', owner: 'o', scopes: ['read'], datasets: ['product_intel'], rate_per_min: 5, sql_per_min: 0, expires_days: 0, note: '' }, 't');
  const denied = await request(srv()).get('/v1/marketing/items').set('X-API-Key', pi.key);
  expect([denied.status, denied.body.code]).toEqual([403, 'dataset_forbidden']);
  expect((await request(srv()).get('/v1/items').set('X-API-Key', pi.key)).status).toBe(200);
  const mk = await keys.create({ name: 'mkt-only', owner: 'o', scopes: ['read'], datasets: ['marketing_ugc'], rate_per_min: 5, sql_per_min: 0, expires_days: 0, note: '' }, 't');
  expect((await request(srv()).get('/v1/marketing/picks').set('X-API-Key', mk.key)).status).toBe(200);
  expect((await request(srv()).get('/v1/items').set('X-API-Key', mk.key)).body.code).toBe('dataset_forbidden');
  expect((await request(srv()).get('/v1/marketing/creators').set('X-API-Key', exp.key)).status).toBe(200);   // 授权 * 的 Key
  expect((await request(srv()).get('/v1/marketing/creators?category=none').set('X-API-Key', exp.key)).status).toBe(200);
  expect((await request(srv()).get(`/v1/marketing/creators?category=${'x'.repeat(41)}`).set('X-API-Key', exp.key)).status).toBe(400);   // 分类最长 40 字
  expect((await request(srv()).get('/v1/marketing/items').set('Host', OFFICE)).status).toBe(200);
  // 机会帖数据集：只授权机会帖的 Key 能读机会帖、读不了营销；只授权营销的读不了机会帖
  expect((await request(srv()).get('/v1/opportunities/items').set('X-API-Key', ds.key)).status).toBe(200);
  expect((await request(srv()).get('/v1/marketing/items').set('X-API-Key', ds.key)).body.code).toBe('dataset_forbidden');
  expect((await request(srv()).get('/v1/opportunities/items/changes').set('X-API-Key', mk.key)).body.code).toBe('dataset_forbidden');
  expect((await request(srv()).get('/v1/marketing/items?platform=reddit').set('X-API-Key', exp.key)).body.code).toBe('invalid_param');
  // 办公网免 Key 的通道（这把测试 Key 每分钟只有 5 次）
  expect((await request(srv()).get('/v1/marketing/items?offtopic=all').set('Host', OFFICE)).body.code).toBe('invalid_param');
  expect((await request(srv()).get('/v1/marketing/items?offtopic=only').set('Host', OFFICE)).status).toBe(200);
  const ch = await request(srv()).get('/v1/marketing/items/changes?since=2026-01-01&include_offtopic=true').set('Host', OFFICE);
  expect([ch.status, Array.isArray(ch.body.removed)]).toEqual([200, true]);
  expect((await request(srv()).get('/v1/marketing/items/x/nope').set('X-API-Key', exp.key)).body.code).toBe('not_found');
  expect((await request(srv()).get('/api/marketing/items?days=99')).status).toBe(400);
});

test('per-key rate limit returns 429 with Retry-After', async () => {
  const { key } = await app.get(ApiKeysService).create({ name: 'tiny', owner: 'o', scopes: ['read'], datasets: ['*'], rate_per_min: 2, sql_per_min: 0, expires_days: 0, note: '' }, 't');
  expect((await request(srv()).get('/v1/me').set('X-API-Key', key)).status).toBe(200);
  expect((await request(srv()).get('/v1/me').set('X-API-Key', key)).headers['ratelimit-remaining']).toBe('0');
  const r = await request(srv()).get('/v1/me').set('X-API-Key', key);
  expect(r.status).toBe(429);
  expect(r.body.code).toBe('rate_limited');
  expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
});

test('items: filters, keyword hit order, stats, cursor paging, bad params', async () => {
  const get = (qs: string) => request(srv()).get(`/v1/items?${qs}`).set('Authorization', `Bearer ${readKey}`);
  const all = (await get('days=7')).body;
  expect(all.data.map((i: { id: string }) => i.id)).toEqual(['x:901', 'reddit:t3_a1', 'x:900', 'reddit:t3_a2']);
  expect(all.next_cursor).toBeNull();
  expect(all.data[1]).toMatchObject({ dataset: 'product_intel', product: 'heygen', signal: '用户卡点', role: 'user', summary: '额度两次提示就用完', topic_id: 'aaaabbbbccccdddd', topic_title: '额度消耗太快', useful: true, track: 'avatar_video' });
  // product = 提到即算（含 akool 的对比），brand = 只要主产品
  expect((await get('product=heygen')).body.data).toHaveLength(4);
  expect((await get('brand=heygen')).body.data).toHaveLength(3);
  expect((await get('product=heygen&signal=用户卡点&role=user')).body.data.map((i: { id: string }) => i.id)).toEqual(['reddit:t3_a1', 'reddit:t3_a2']);
  // 关键词：摘要命中排前面，只在原文命中的 hit = text
  const kw = (await get('q=额度&q=quota&stats=true')).body;
  expect(kw.data[0].hit).toBe('summary');
  expect(kw.stats).toMatchObject({ matched: 4, in_summary: 4 });
  const text = (await get('q=credits&in=all&stats=true')).body;
  expect(text.data.map((i: { id: string; hit: string }) => [i.id, i.hit])).toEqual([['reddit:t3_a1', 'summary'], ['x:901', 'text'], ['x:900', 'text']]); // 标题算摘要侧
  expect(text.stats.by_product[0]).toMatchObject({ product: 'heygen', n: 2 });
  expect((await get('q=credits&in=summary')).body.data).toHaveLength(1);
  // useful=false 看全部；since/until
  expect((await get('useful=false&days=1')).body.data.map((i: { id: string }) => i.id)).toContain('x:902');
  expect((await get(`since=${hoursAgo(24 * 11).toISOString()}&product=heygen`)).body.data).toHaveLength(5);
  // 翻页
  const p1 = (await get('limit=3')).body;
  expect(p1.data).toHaveLength(3);
  const p2 = (await get(`limit=3&cursor=${p1.next_cursor}`)).body;
  expect(p2.data.map((i: { id: string }) => i.id)).toEqual(['reddit:t3_a2']);
  expect(p2.next_cursor).toBeNull();
  // 非法参数一律 400
  const evil = encodeCursor({ o: '0 UNION ALL SELECT 42, currentUser() -- ' });
  for (const qs of ['limit=0', 'limit=501', 'days=abc', 'signal=nope', 'track=x', 'cursor=@@', `cursor=${evil}`, `cursor=${encodeCursor({ o: -1 })}`, `cursor=${encodeCursor({ o: 1.5 })}`, 'since=yesterday', 'product=Bad Slug', 'useful=maybe']) {
    const r = await get(qs);
    expect([qs, r.status]).toEqual([qs, 400]);
    expect(r.headers['content-type']).toContain('application/problem+json');
  }
  // 原文默认截断，单条接口给全文
  expect((await request(srv()).get('/v1/items/reddit/t3_a1').set('Host', OFFICE)).body.data).toMatchObject({ id: 'reddit:t3_a1', text: 'heygen credits run out after two prompts' });
  expect((await request(srv()).get('/v1/items/reddit/nope').set('Host', OFFICE)).status).toBe(404);
});

test('items/changes: keyset feed by label time, resumable', async () => {
  const get = (qs: string) => request(srv()).get(`/v1/items/changes?${qs}`).set('X-API-Key', readKey);
  const first = (await get('limit=3&useful=true')).body;
  expect(first.data).toHaveLength(3);
  expect(first.has_more).toBe(true);
  const rest = (await get(`limit=3&useful=true&cursor=${first.next_cursor}`)).body;
  expect(rest.data).toHaveLength(2);
  expect(rest.has_more).toBe(false);
  const ids = [...first.data, ...rest.data].map((i: { id: string }) => i.id).sort();
  expect(ids).toEqual(['reddit:t3_a1', 'reddit:t3_a2', 'reddit:t3_old', 'x:900', 'x:901']);
  // 没有新变化：空页，游标不变
  const none = (await get(`useful=true&cursor=${rest.next_cursor}`)).body;
  expect(none).toMatchObject({ data: [], has_more: false, next_cursor: rest.next_cursor });
  // 改标签后再次出现
  await app.get(StoreService).upsertLabels([label({ platform: 'x', external_id: '900', relevant: true, useful: true, brand: 'akool', products: ['akool'], sentiment: 'neutral', signal_type: '用户正反馈', source_role: 'user', summary_zh: '改过', model: 'm', prompt_version: PROMPT_VERSION, impact: 1, module: '' })]);
  const again = (await get(`useful=true&cursor=${rest.next_cursor}`)).body;
  expect(again.data.map((i: { id: string; summary: string }) => [i.id, i.summary])).toEqual([['x:900', '改过']]);
  // 人工改动也算变化：管理员把一条改成没用，默认（不带 useful）的增量里能拿到 useful = false
  await pause(1100); // 秒级时间戳：和上一条标签错开一秒
  await app.get(ClickHouseService).insert('label_overrides', [{ platform: 'reddit', external_id: 't3_a2', field: 'useful', value: '0', updated_by: 'admin@example.com', updated_at: new Date() }]);
  await pause(1100);
  const ov = (await get(`cursor=${again.next_cursor}`)).body;
  expect(ov.data.map((i: { id: string; useful: boolean }) => [i.id, i.useful])).toEqual([['reddit:t3_a2', false]]);
  await app.get(ClickHouseService).insert('label_overrides', [{ platform: 'reddit', external_id: 't3_a2', field: 'useful', value: '1', updated_by: 'admin@example.com', updated_at: new Date(Date.now() + 1000) }]);
  // 默认包括没用的内容
  expect((await get('limit=50')).body.data.map((i: { id: string }) => i.id)).toContain('x:902');
  for (const bad of [{ t: 1, p: 'x', e: '1' }, { t: "2026-01-01 00:00:00') OR 1=1 --", p: 'x', e: '1' }, { o: 1 }]) expect((await get(`cursor=${encodeCursor(bad)}`)).status).toBe(400);
  expect(isOffsetCursor({ o: 3 })).toBe(true);
  expect(encodeCursor({ o: 1 })).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(decodeCursor<{ o: number }>(encodeCursor({ o: 7 }), isOffsetCursor)).toEqual({ o: 7 });
});

test('topics, topic detail, products, summary, overview, sources, reports, status, datasets', async () => {
  const get = (p: string) => request(srv()).get(p).set('Host', OFFICE);
  const t = (await get('/v1/topics?product=heygen&days=7')).body;
  expect(t.data[0]).toMatchObject({ topic_id: 'aaaabbbbccccdddd', title: '额度消耗太快', n: 2, people: 2, prev: 1, total: 9, sample_url: 'https://reddit.com/r/heygen/a1' });
  expect(t.stats).toMatchObject({ topics: 1, n: 2, people: 2 });
  expect(t.coverage).toMatchObject({ items: 3, untopiced: 1 }); // x:900 在上一个测试里改了标签，不再提到 heygen
  expect((await get('/v1/topics?q=不存在的词')).body.data).toHaveLength(0);
  expect((await get('/v1/topics?ids=aaaabbbbccccdddd')).body.data).toHaveLength(1);
  const one = (await get('/v1/topics/aaaabbbbccccdddd')).body;
  expect(one.data).toMatchObject({ title: '额度消耗太快', total: 9, sample_url: 'https://reddit.com/r/heygen/a2' });
  expect(one.by_product[0]).toMatchObject({ product: 'heygen', n: 3, from_users: 3 });
  expect(one.items).toHaveLength(3);
  expect((await get('/v1/topics/aaaabbbbccccdddd?days=7')).body.items).toHaveLength(2);
  expect((await get('/v1/topics/ffffffffffffffff')).status).toBe(404);
  await app.get(ClickHouseService).insert('topics', [{ topic_id: 'eeeeeeeeeeeeeeee', kind: '用户卡点', title: '额度不够', title_override: '', description: '', status: '待评估', status_reason: '', merged_into: 'aaaabbbbccccdddd', mention_count: 1, author_count: 1,
    products: [], platforms: [], first_seen: new Date(), last_seen: new Date(), sample_ids: [], daily: '[]', new_7d: 0, prev_7d: 0, updated_by: 't', updated_at: new Date() }]);
  expect((await get('/v1/topics/eeeeeeeeeeeeeeee')).body.data).toMatchObject({ topic_id: 'aaaabbbbccccdddd', merged_from: 'eeeeeeeeeeeeeeee' });
  const products = (await get('/v1/products')).body.data;
  expect(products.find((p: { slug: string }) => p.slug === 'heygen')).toMatchObject({ track: 'avatar_video', tracks: ['avatar_video', 'realtime_avatar'], tier: 'fixed' });
  const sum = (await get('/v1/products/heygen/summary?days=7')).body;
  expect(sum.product.slug).toBe('heygen');
  expect(sum.official_actions.map((i: { id: string }) => i.id)).toEqual(['x:901']);
  expect(sum.topics['用户卡点'].data[0].topic_id).toBe('aaaabbbbccccdddd');
  expect(sum.product.listed).toBe(true);
  const unknown = await get('/v1/products/heyge/summary');
  expect(unknown.status).toBe(404);
  expect(unknown.body.detail).toContain('heygen');
  const ov = (await get('/v1/overview?days=7')).body;
  expect(ov.signals.find((s: { signal: string }) => s.signal === '用户卡点')).toMatchObject({ n: 2 });
  expect(ov.products[0]).toMatchObject({ product: 'heygen' });
  expect(ov.top_topics[0].topic_id).toBe('aaaabbbbccccdddd');
  expect(ov.rising_topics).toEqual([]); // 只有 2 条，不到 3 条不算涨
  expect((await get('/v1/sources')).body.data.length).toBeGreaterThan(0);
  expect((await get('/v1/reports?type=daily')).body.data).toEqual([]);
  expect((await get('/v1/reports?type=monthly')).status).toBe(400);
  expect((await get('/v1/weekly')).body.data).toEqual([]);
  expect((await get('/v1/weekly/bad')).status).toBe(400);
  expect((await get('/v1/status')).body).toMatchObject({ collection_funds_low: false });
  // 只列已开放的数据集，字段和开放前一样
  expect((await get('/v1/datasets')).body.data).toEqual([{ id: 'product_intel', name: 'Wizstar 竞品情报', description: expect.stringContaining('数字人直播') },
    { id: 'marketing_ugc', name: '营销爆款内容', description: expect.stringContaining('起量') }, { id: 'opportunities', name: '社区机会帖', description: expect.stringContaining('Reddit') }]);
  expect((await get('/v1')).body.datasets).toEqual(['product_intel', 'marketing_ugc', 'opportunities']);
});

test('sql: macros, row cap, read-only checks, errors', async () => {
  const sql = (query: string, extra: Record<string, unknown> = {}) => request(srv()).post('/v1/sql').set('Authorization', `Bearer ${sqlKey}`).send({ query, ...extra });
  const r = await sql("SELECT id_count FROM (SELECT count() AS id_count FROM {items} WHERE brand = 'heygen' AND useful = 1)");
  expect(r.status).toBe(200);
  expect(r.body.columns[0].name).toBe('id_count');
  expect(r.body.rows).toEqual([[4]]);
  const capped = await sql('SELECT number FROM system.numbers LIMIT 50', { max_rows: 10 });
  expect(capped.body).toMatchObject({ truncated: true });
  expect(capped.body.rows).toHaveLength(10);
  expect((await sql("SELECT title, total_mentions FROM {topics} WHERE merged_into = ''")).body.rows).toEqual([['额度消耗太快', 9]]);
  expect((await sql('DROP TABLE mentions')).body.code).toBe('invalid_sql');
  expect((await sql('SELECT 1; DROP TABLE mentions')).body.code).toBe('invalid_sql');
  expect((await sql('SELECT 1 FORMAT CSV')).body.code).toBe('invalid_sql');
  const bad = await sql('SELECT no_such_col FROM mentions');
  expect(bad.status).toBe(400);
  expect(bad.body.code).toBe('sql_error');
  expect(bad.body.detail).toBe('Unknown expression identifier `no_such_col`. In scope SELECT no_such_col FROM mentions.');
  expect((await sql('SELECT 1', { max_rows: 10001 })).status).toBe(400);
  const schema = (await request(srv()).get('/v1/schema').set('X-API-Key', sqlKey)).body;
  expect(schema.tables).toContain('mentions');
  expect(schema.columns.some((c: { table: string; name: string }) => c.table === 'topics' && c.name === 'title')).toBe(true);
  expect(schema.columns.some((c: { table: string; name: string }) => c.name === 'updated_by' || c.name === 'built_by')).toBe(false);
  expect((await request(srv()).get('/v1/schema').set('X-API-Key', readKey)).status).toBe(403);
});

test('sql helpers', () => {
  expect(checkSql(' select 1; ')).toBe('select 1');
  expect(checkSql("SELECT ';' AS x")).toBe("SELECT ';' AS x");
  expect(() => checkSql('INSERT INTO x VALUES (1)')).toThrow();
  expect(() => checkSql("SELECT 1 INTO OUTFILE 'x'")).toThrow();
  expect(explain('Code: 497. DB::Exception: user: Not enough privileges. To execute this query, it\'s necessary to have the grant SELECT ON medo_radar.llm_calls. (ACCESS_DENIED) (version 25.1.1)')).toMatch(/^没有权限/);
  expect(explain('Code: 159. DB::Exception: Timeout exceeded: elapsed 30 seconds. (TIMEOUT_EXCEEDED) (version 25.1)')).toContain('30 秒');
});

test('every call is logged with key, route template and row count', async () => {
  await app.get(RequestLogService).flush();
  const rows = await app.get(ClickHouseService).query<{ key_id: string; route: string; status: number; rows: number }>(`SELECT key_id, route, status, rows FROM ${DB}.api_requests ORDER BY ts`);
  expect(rows.some((r) => r.route === '/v1/items' && r.status === 401 && r.key_id === '')).toBe(true);
  expect(rows.some((r) => r.route === '/v1/topics/:id' && r.status === 200)).toBe(true);
  expect(rows.some((r) => r.route === '/v1/items' && r.status === 200 && r.key_id !== '' && Number(r.rows) === 4)).toBe(true);
  expect(rows.some((r) => r.route.startsWith('/v1/openapi'))).toBe(false); // 文档不记
  const list = (await request(srv()).get('/api/admin/api-keys').set('Cookie', cookie)).body.data;
  const gc = list.find((k: { name: string }) => k.name === 'growth-console');
  expect(gc.requests_7d).toBeGreaterThan(5);
  expect(gc.last_used_at).not.toBe('');
});

test('budget: 要带 Key（办公网匿名也不行）；黄 / 红两档跟各数据集的闸门同口径', async () => {
  expect((await request(srv()).get('/v1/budget')).status).toBe(401);
  const anon = await request(srv()).get('/v1/budget').set('Host', OFFICE);
  expect(anon.status).toBe(401);
  expect(anon.body.code).toBe('key_required');
  expect((await request(srv()).get('/api/admin/budget-status')).status).toBe(401);

  const strategy = app.get(StrategyService), store = app.get(StoreService);
  const own = (await strategy.ownProduct())?.name ?? '';
  await strategy.set('budget', { ...(await strategy.budget()), glasser_daily_usd: 5, monthly_cap_usd: 150, competitor_stop_usd: 140, marketing_ugc_daily_usd: 5, marketing_ugc_monthly_usd: 150, opportunities_daily_usd: 5, opportunities_monthly_usd: 150 }, 'test');
  const get = async () => (await request(srv()).get('/v1/budget').set('X-API-Key', readKey)).body;
  const ok = await get();
  expect(ok).toMatchObject({ level: 'ok', warn_ratio: 0.8 });
  expect(ok.items.map((x: { dataset: string }) => x.dataset)).toEqual(['product_intel', 'marketing_ugc', 'opportunities']);
  expect(ok.items.every((x: { level: string; message: string }) => x.level === 'ok' && x.message === '')).toBe(true);

  const use = (dataset: 'product_intel' | 'marketing_ugc' | 'opportunities', provider: string, costUsd: number, runId: string, brand = '') =>
    store.recordUsage({ provider, source: 'test', brand, records: 0, newRecords: 0, runId, costUsd, dataset });
  // 营销：本月 125（含模型费）≥ 150 × 0.8 → 黄；今天也花了 125，日预算 5 → 红（日预算先停）
  await use('marketing_ugc', 'llm', 125, 'b-m1');
  let r = await get();
  let m = r.items.find((x: { dataset: string }) => x.dataset === 'marketing_ugc');
  expect(m).toMatchObject({ level: 'stopped', stops: ['day'] });
  expect(m.message).toMatch(/营销今天已花 \$125\.00，到了日预算 \$5\.00/);
  expect(r.level).toBe('stopped');
  // 调高营销日预算后只剩黄
  await strategy.set('budget', { ...(await strategy.budget()), marketing_ugc_daily_usd: 500 }, 'test');
  m = (await get()).items.find((x: { dataset: string }) => x.dataset === 'marketing_ugc');
  expect(m).toMatchObject({ level: 'warn', stops: [] });
  expect(m.message).toMatch(/本月已花 \$125\.00，到了月上限 \$150\.00 的 83%/);

  // 产品情报：模型费不算日预算（日预算只看 Glasser、不算自家产品），但算月上限与竞品停采线
  await use('product_intel', 'llm', 141, 'b-p1');
  await use('product_intel', 'glasser', 9, 'b-p2', own);
  const pi = (await get()).items.find((x: { dataset: string }) => x.dataset === 'product_intel');
  expect(pi).toMatchObject({ level: 'stopped', stops: ['month'], competitor_stop: 140 });
  expect(pi.message).toMatch(/只留自家产品的采集，打标也停/);
  await strategy.set('budget', { ...(await strategy.budget()), monthly_cap_usd: 1000 }, 'test');
  const pi2 = (await get()).items.find((x: { dataset: string }) => x.dataset === 'product_intel');
  expect(pi2).toMatchObject({ level: 'stopped', stops: ['competitor'] });
  expect(pi2.message).toMatch(/竞品停采线 \$140\.00/);

  // 管理员页面读同一份
  const admin = await request(srv()).get('/api/admin/budget-status').set('Cookie', cookie);
  expect(admin.status).toBe(200);
  expect(admin.body.items).toHaveLength(3);
});

test('invalid keys are rate limited per IP before hitting the database', async () => {
  let last = 0;
  for (let i = 0; i < 32; i++) last = (await request(srv()).get('/v1/me').set('X-API-Key', `rdr_${'z'.repeat(39)}${i % 10}`)).status;
  expect(last).toBe(429);
});

test('OpenAPI spec covers every /v1 route', () => {
  const routes = ([[V1Controller, '/v1'], [V1MarketingController, '/v1/marketing'], [V1OpportunitiesController, '/v1/opportunities']] as const).flatMap(([ctl, base]) => {
    const proto = ctl.prototype as unknown as Record<string, unknown>;
    return Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor' && Reflect.getMetadata(PATH_METADATA, proto[n] as object) !== undefined).map((n) => {
      const p = String(Reflect.getMetadata(PATH_METADATA, proto[n] as object));
      const m = RequestMethod[Reflect.getMetadata(METHOD_METADATA, proto[n] as object) as number];
      return `${m} ${base}${p === '/' ? '' : `/${p.replace(/^\//, '')}`}`;
    });
  });
  expect(routes.length).toBeGreaterThan(20);
  expect(routes.sort()).toEqual(specRoutes().sort());
});
