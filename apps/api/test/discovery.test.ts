import { DiscoveryPolicy, SearchSpec, type SearchPath } from '@medo-radar/shared';
import { GlasserClient } from '../src/collectors/glasser';
import { advance, allowed, checkCatalog, CONTRACTS, parsePage, parsePath, pathKey, searchInput } from '../src/discovery/paths';
import { directLink, discoveryPriority, jobOnly, type Material } from '../src/leads/outreach.rules';
import { displayOrder, type StoredOpportunity } from '../src/leads/outreach.store';
import { expiredBackups } from '../src/tasks/backup.service';

const now = new Date('2026-12-14T08:00:00Z');
const spec = SearchSpec.parse({ channel: 'reddit', term: 'product demonstrations', language: 'en', market: 'GB',
  sort: 'relevance', days: 30, pages: 1, question: '反复制片的环节', stop: '只能实拍就停止' });

test('常规搜索不强制短语，原生参数分开，执行日期和理由不产生第二条路径', () => {
  expect(searchInput(spec, now)).toMatchObject({ query: spec.term, timeframe: 'month' });
  expect(searchInput({ ...spec, exact: true }, now)).toMatchObject({ query: '"' + spec.term + '"' });
  expect(searchInput({ ...spec, channel: 'x' }, now).query).toContain('since:');
  expect(searchInput({ ...spec, channel: 'sft_x' }, now).query).toContain('after:');
  expect(searchInput({ ...spec, channel: 'forums' }, now)).toMatchObject({ start_date: '20261114', gl: 'gb' });
  expect(parsePath({ ...spec, target: 'https://internal.invalid' })).toBeUndefined();
  expect(parsePath({ ...spec, term: 'site:another.net video' })).toBeUndefined();
  expect(pathKey(spec)).toBe(pathKey({ ...spec, question: '另一个核对理由', pages: 3 }));
  expect(pathKey(spec)).not.toBe(pathKey({ ...spec, exact: true }));
});

test('零授权与涨价均不能执行，按日降频和再探测不会抹掉历史', () => {
  expect(allowed(spec, DiscoveryPolicy.parse({}))).toBe(false);
  const policy = DiscoveryPolicy.parse({ channels: ['reddit'], dailyUsd: 0.1, dailyCalls: 10, exploratoryCalls: 2 });
  expect(allowed(spec, { ...policy, disabled: [pathKey(spec)] })).toBe(false);
  const entry = { provider: 'sft', endpoint: '/free/reddit/search', tags: ['free'],
    price: { type: 'PER_CALL', amount: { value: 0, currency: 'USD' } }, input: { body: { properties: { query: {} } } } };
  expect(checkCatalog(entry, CONTRACTS.sft_reddit, { query: 'editing' })).toBe(true);
  entry.price.amount.value = 0.001;
  expect(checkCatalog(entry, CONTRACTS.sft_reddit, { query: 'editing' })).toBe(false);
  const original: SearchPath = { ...spec, id: pathKey(spec), successes: 0, misses: 1, status: 'trial', next: '', reason: '' };
  const result = { issued: 1, hits: 4, fresh: 0, subjects: 0, failed: false, reason: '重复' };
  const timed = advance(original, result, '2026-12-14', policy);
  expect(timed).toMatchObject({ status: 'cooldown', next: '2026-12-21' });
  expect(original.status).toBe('trial');
  expect(advance({ ...timed, status: 'probe' }, { ...result, fresh: 1, subjects: 1 }, timed.next, policy).status).toBe('trial');
});

test('目录不冒充商机，未知时间与真实发布时间可区分', () => {
  const data = { posts: [{ id: 'abc', url: 'https://www.reddit.com/r/shop/comments/abc/', title: 'How to shoot?', subreddit: 'shop' }] };
  const page = parsePage({ ...spec, channel: 'sft_reddit' }, data, 'r', 's', '', now);
  expect(page.items[0].post.published_at.getTime()).toBe(0);
  const groups = parsePage({ ...spec, channel: 'x_groups' }, { results: [{ id: '1234567', name: 'Store',
    url: 'https://x.com/i/communities/1234567' }] }, 'r', 's', '', now);
  expect(groups.items).toEqual([]);
  expect(groups.hints[0].id).toBe('1234567');
});

test('缺失费用按原编号 GET，实际为零与未取得金额不同', async () => {
  const calls: string[] = [];
  const api = new GlasserClient('fixture', async (input, init) => {
    calls.push(init?.method ?? 'GET');
    const reply = { runId: 'abc', provider: 'sft', endpoint: '/free/reddit/search',
      providerResponse: { httpStatus: 200 }, status: 'COMPLETED', output: { posts: [] } };
    return Response.json(String(input).endsWith('abc') ? { ...reply, cost: { value: 0 } } : reply);
  });
  expect(await api.run('sft','/free/reddit/search',{ query: 'product' })).toMatchObject({ billing: 'confirmed', charge: 0 });
  expect(calls).toEqual(['POST','GET']);
});

test('否定性招聘表达保留原帖入口，没有领域词的岗位仍可调查', () => {
  const m = { kind: 'longform', platform: 'reddit', url: 'https://www.reddit.com/r/shop/comments/abc/',
    title: 'Making catalog clips instead of hiring a camera crew', text: 'How can we keep the pattern accurate?' } as Material;
  expect(jobOnly(m)).toBe(false);
  expect(directLink(m)).toBe('reply');
  expect(discoveryPriority({ ...m, title: 'Coordinador de catálogo', text: 'Actualiza fichas y revisa devoluciones', platform: 'jobs' })).toBeGreaterThan(0);
});

test('非空展示集可切换偏好，个人与企业适用同一种事实加分，输入与资格不变', () => {
  const card = (id: string, quote: string) => ({ id, data: { expiresAt: '2026-12-30', proposal: { facts: [{ quote, role: 'operation' }] } } } as StoredOpportunity);
  const list = [card('a','Choosing a tool'), card('b','I edit videos weekly for my shop'), card('c','A partner integration with our SDK')];
  const copy = JSON.stringify(list);
  for (const weight of [0, 1, -1]) {
    const ordered = displayOrder(list, { production: weight, recurring: weight, pressure: weight, integration: weight });
    expect(ordered.map((x) => x.id).sort()).toEqual(['a','b','c']);
    expect(JSON.stringify(list)).toEqual(copy);
  }
  expect(displayOrder(list)[0].id).toBe('b');
});

test('备份轮转只匹配每日归档，不匹配切换前永久恢复点', () => {
  const old = '2026-10-30-' + 'a'.repeat(32) + '.zip';
  expect(expiredBackups([old, 'wizstar-before-20260101.zip'], now)).toEqual([old]);
});


test('三次独立业务日从公开信号生成下一版、实际请求且同日重启不重扣', async () => {
  const { coreModule, FakeGlasser, FakeLlm } = await import('./helpers');
  const { DiscoveryService } = await import('../src/discovery/discovery.service');
  const { GlasserService } = await import('../src/collectors/glasser');
  const { StoreService } = await import('../src/mentions/store.service');
  const { StrategyService } = await import('../src/strategy/strategy.service');
  const { ClickHouseService } = await import('../src/clickhouse/clickhouse.service');
  const fake = new FakeLlm(() => ({ paths: [spec] }));
  const mod = await coreModule('radar_test_discovery_cycle', fake);
  const db = mod.get(ClickHouseService);
  try {
    const svc = mod.get(DiscoveryService), cfg = mod.get(StrategyService), store = mod.get(StoreService);
    const mock = new FakeGlasser(() => ({ data: { posts: [{ id: 'ab12', subreddit: 'PublicStudio', title: 'Editing for our clients',
      selftext: 'Can a small team revise every version before the monthly delivery?', createdUtc: Math.floor(now.getTime()/1000) }] } }), 0.0003);
    mod.get(GlasserService).override = Object.assign(mock, {
      discover: async () => [],
      inspect: async (provider: string, endpoint: string) => ({ provider, endpoint, price: { type: 'PER_UNIT_MATRIX', amount: { value: 0.0003, currency: 'USD' } },
        input: { body: { properties: { subreddit: {}, query: {}, timeframe: {}, sort: {}, max_cost_usd: {} } } } }),
    });
    await cfg.set('discovery', { channels: ['reddit','subreddit'], dailyCalls: 8, dailyUsd: 0.1, exploratoryCalls: 5 }, 'admin');
    const day = (i: number) => new Date(now.getTime()+i*86400000);
    await svc.search('s1',day(0));
    expect(mock.calls).toHaveLength(0);
    await svc.review('r1',day(0));
    expect((await cfg.get()).paths).toHaveLength(1);
    await svc.search('s2',day(1));
    expect(mock.calls).toHaveLength(1);
    await store.setState('discovery_fact','reddit:t3_ab12',{ venue: 'PublicStudio', source: pathKey(spec), operation: 'monthly client revisions' });
    await svc.review('r2',day(1));
    const first = (await cfg.get()).paths!;
    expect(first.find((v) => v.channel === 'subreddit')).toMatchObject({ target: 'PublicStudio', parent: pathKey(spec) });
    await svc.search('s3',day(2));
    const before = mock.calls.length;
    expect(mock.calls.some((v) => v.endpoint === '/reddit.subreddit_search' && v.input.subreddit === 'PublicStudio')).toBe(true);
    await svc.review('r3',day(2));
    await svc.search('s3-retry',day(2));
    expect((await svc.review('r3-retry',day(2)))).toMatchObject({ replay: true });
    expect(mock.calls).toHaveLength(before);
    expect((await svc.audit('2026-12-16')).requests).toHaveLength(2);
    expect((await db.query('SELECT count() AS n FROM ' + store.d + '.mentions FINAL'))[0].n).toEqual(1);
    expect((await db.query("SELECT count() AS n FROM " + store.d + ".state FINAL WHERE scope='source_hit'"))[0].n).toBeGreaterThan(1);
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_discovery_cycle');
    await mod.close();
  }
});
