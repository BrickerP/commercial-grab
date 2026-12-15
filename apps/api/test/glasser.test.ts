import type { TestingModule } from '@nestjs/testing';
import type { Row } from '../src/clickhouse/clickhouse.service';
import { ChainError, FILE_MAX_BYTES, GlasserClient, GlasserError, GlasserService, runChain, unwrap } from '../src/collectors/glasser';
import { readCapped } from '../src/common/safe-fetch';
import { RedditService, postSteps } from '../src/collectors/reddit.service';
import { XService, keepAccountPost, newer, searchSteps } from '../src/collectors/x.service';
import { LabelingService } from '../src/labeling/labeling.service';
import { redditCommentsFrom, xPostsFromScrapeCreators, type XPost } from '../src/mentions/normalize';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { DEFAULT_BUDGET } from '../src/strategy/defaults';
import { StrategyService, knownBudget } from '../src/strategy/strategy.service';
import { PipelineService } from '../src/tasks/pipeline.service';
import { FakeGlasser, LIMITED_BUDGET, anyapi, coreModule, seedFixtures } from './helpers';

const snow = (ms: number, n = 1) => String((BigInt(ms - 1288834974657) << 22n) + BigInt(n));

describe('Glasser 客户端与服务商链', () => {
  test('前一家失败换下一家，失败那次的费用也算进来；全部失败时错误里带总费用', async () => {
    const api = new FakeGlasser((p) => (p === 'anyapi' ? { http: 500, charge: 0.0001 } : { posts: [] }), 0.002);
    const r = await runChain(api, [{ provider: 'anyapi', endpoint: '/a', input: {} }, { provider: 'scrapecreators', endpoint: '/b', input: {} }]);
    expect(r.step.provider).toBe('scrapecreators');
    expect(r.charge).toBeCloseTo(0.0021, 6);
    expect(r.tried[0]).toContain('anyapi/a');
    const bad = new FakeGlasser(() => ({ http: 404, charge: 0.001 }));
    const err = await runChain(bad, [{ provider: 'a', endpoint: '/x', input: {} }, { provider: 'b', endpoint: '/y', input: {} }]).catch((e) => e);
    expect(err).toBeInstanceOf(ChainError);
    expect((err as ChainError).charge).toBeCloseTo(0.002, 6);
    // 超时（可能已经扣了钱）不换下一家，免得同一件事付两次
    const slow = new FakeGlasser((p) => { if (p === 'a') throw new GlasserError('Glasser 150 秒没返回结果', true); return { posts: [] }; });
    await expect(runChain(slow, [{ provider: 'a', endpoint: '/x', input: {} }, { provider: 'b', endpoint: '/y', input: {} }])).rejects.toBeInstanceOf(ChainError);
    expect(slow.calls.map((c) => c.provider)).toEqual(['a']);
  });

  test('X 关键词搜索显式给足 AnyAPI 的单页价格上限，继续传递同一路由的游标', () => {
    expect(searchSteps('wizstar', 'next')).toEqual([{
      provider: 'anyapi', endpoint: '/twitter.search',
      input: { query: 'wizstar', queryType: 'Latest', max_cost_usd: 0.00046, cursor: 'next' },
    }]);
  });

  test('请求带显式 UA 与幂等键；202 时轮询到结束；拒绝时报错且不算费用', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    let polls = 0;
    const fetcher = (async (url: string, init: RequestInit = {}) => {
      seen.push({ url, init });
      if (url.endsWith('/v1/run')) return new Response(JSON.stringify({ runId: 'r1', status: 'RUNNING' }), { status: 202 });
      polls++;
      return new Response(JSON.stringify(polls < 2 ? { runId: 'r1', status: 'RUNNING' } : { runId: 'r1', status: 'COMPLETED', provider: 'p', endpoint: '/e', output: { ok: 1 }, providerResponse: { httpStatus: 200 }, cost: { value: 0.0012, currency: 'USD' } }), { status: 200 });
    }) as unknown as typeof fetch;
    const realTimeout = global.setTimeout;
    (global as any).setTimeout = (fn: () => void) => realTimeout(fn, 0);
    try {
      const run = await new GlasserClient('k', fetcher).run('p', '/e', { a: 1 });
      expect(run).toMatchObject({ id: 'r1', status: 'COMPLETED', http: 200, charge: 0.0012, output: { ok: 1 } });
    } finally { (global as any).setTimeout = realTimeout; }
    expect(seen[1].url).toBe('https://api.monid.ai/v1/runs/r1');
    const h = seen[0].init.headers as Record<string, string>;
    expect(h['User-Agent']).toContain('medo-radar');
    expect(h['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(String(seen[0].init.body))).toEqual({ provider: 'p', endpoint: '/e', input: { a: 1 } });
    const refuse = (async () => new Response(JSON.stringify({ message: 'insufficient balance' }), { status: 402 })) as unknown as typeof fetch;
    await expect(new GlasserClient('k', refuse).run('p', '/e', {})).rejects.toThrow('402');
    expect(() => new GlasserClient('')).toThrow('MEDO_MONID_API_KEY');
  });

  test('ScrapeCreators 的参数走 queryParams（值转成字符串），AnyAPI 的参数直接当 body', async () => {
    const bodies: unknown[] = [];
    const fetcher = (async (_url: string, init: RequestInit = {}) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ runId: 'r', status: 'COMPLETED', output: {}, providerResponse: { httpStatus: 200 }, cost: { value: 0 } }), { status: 200 });
    }) as unknown as typeof fetch;
    const c = new GlasserClient('k', fetcher);
    await c.run('scrapecreators', '/reddit/search', { query: 'medo', trim: true, limit: 5, cursor: undefined });
    await c.run('anyapi', '/reddit.search', { query: 'medo', limit: 5 });
    expect(bodies).toEqual([
      { provider: 'scrapecreators', endpoint: '/reddit/search', input: { queryParams: { query: 'medo', trim: 'true', limit: '5' } } },
      { provider: 'anyapi', endpoint: '/reddit.search', input: { query: 'medo', limit: 5 } },
    ]);
  });

  test('大输出取回：自家域名带 Key、不跟重定向；外部链接只收 https、不带 Key、拒内网；响应体有上限', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const client = (file: string, body: () => Response, resolve: (h: string) => Promise<string[]>) => new GlasserClient('k', (async (url: string, init: RequestInit = {}) => {
      seen.push({ url, init });
      if (url.endsWith('/v1/run')) return new Response(JSON.stringify({ runId: 'r', status: 'COMPLETED', output: null, providerResponse: { httpStatus: 200 }, cost: { value: 0.001 }, responseFile: { url: file } }), { status: 200 });
      return body();
    }) as unknown as typeof fetch, resolve);
    const pub = async () => ['93.184.216.34'], priv = async () => ['10.0.0.5'];
    const last = () => seen[seen.length - 1];
    expect((await client('/v1/runs/r/file', () => new Response('{"a":1}'), pub).run('p', '/e', {})).output).toEqual({ a: 1 });
    expect(last().init.redirect).toBe('error');
    expect((last().init.headers as Record<string, string>).Authorization).toBe('Bearer k');
    expect((await client('https://files.example.com/x.json', () => new Response('{"b":2}'), pub).run('p', '/e', {})).output).toEqual({ b: 2 });
    expect(last().init.redirect).toBe('error');
    expect((last().init.headers as Record<string, string>).Authorization).toBeUndefined();
    const n = seen.length;
    for (const [file, resolve, why] of [['http://files.example.com/x.json', pub, 'https'], ['https://files.internal/x.json', priv, '内网'], ['https://169.254.169.254/latest', pub, '内网'], ['https://127.0.0.1/x', pub, '内网']] as const) {
      const run = await client(file, () => new Response('{"leak":1}'), resolve).run('p', '/e', {});
      expect([run.output, run.error]).toEqual([null, expect.stringContaining(why)]);
    }
    expect(seen.length - n).toBe(4);   // 只有建 Run 的 4 次请求，外部链接一次都没去取
    await expect(readCapped(new Response('x'.repeat(100)), 10)).rejects.toThrow('上限');
    await expect(readCapped(new Response('{}', { headers: { 'content-length': String(FILE_MAX_BYTES + 1) } }), FILE_MAX_BYTES)).rejects.toThrow('上限');
    expect(await readCapped(new Response('{"ok":1}'), 100)).toBe('{"ok":1}');
  });

  test('MrScraper 渲染页的短期文件只向公网匿名下载，失败保留费用并隐藏签名', async () => {
    const html = '<main><h1>Wizstar help</h1></main>';
    const downloads: RequestInit[] = [];
    const read = (link: string, body: () => Response, endpoint = '/scrape/html') => {
      const fetcher = (async (url: string, init: RequestInit = {}) => {
        if (url.endsWith('/v1/run')) return Response.json({
          provider: 'mrscraper', endpoint, status: 'COMPLETED', providerResponse: { httpStatus: 200 },
          output: { data: { download_link: link, content_type: 'application/json' } }, cost: { value: 0.001 },
        });
        downloads.push(init);
        return body();
      }) as unknown as typeof fetch;
      return new GlasserClient('k', fetcher, async () => ['93.184.216.34']).run('mrscraper', endpoint, {});
    };
    const link = 'https://files.example.com/page?signature=example';
    expect((await read(link, () => Response.json({ html }))).output).toEqual({ html });
    expect((await read(link, () => new Response(html))).output).toEqual({ html });
    expect(downloads[0].redirect).toBe('error');
    expect(new Headers(downloads[0].headers).has('authorization')).toBe(false);
    expect(new Headers(downloads[0].headers).has('cookie')).toBe(false);
    for (const url of ['http://files.example.com/x', 'https://127.0.0.1/x', 'https://user:pw@files.example.com/x']) {
      expect(await read(url, () => Response.json({ html }))).toMatchObject({ output: null, charge: 0.001 });
    }
    await read(link, () => Response.json({ html }), '/gpt/web-search');
    expect(downloads).toHaveLength(2);
    const oversize = () => new Response('{}', { headers: { 'content-length': String(FILE_MAX_BYTES + 1) } });
    for (const body of [oversize, () => { throw new Error(link); }]) {
      const failed = await read(link, body);
      expect(failed).toMatchObject({ output: null, charge: 0.001 });
      expect(failed.error).not.toContain('signature');
    }
  });

  test('AnyAPI 的两层包装拆到 data；ScrapeCreators 原样', () => {
    expect(unwrap(anyapi({ posts: [1] }))).toEqual({ posts: [1] });
    expect(unwrap({ posts: [2], success: true })).toEqual({ posts: [2], success: true });
  });
});

describe('规范化', () => {
  test('ScrapeCreators 的时间线：转推认得出，回复对象按用户 id 判', () => {
    const t = (id: string, o: Record<string, unknown> = {}) => ({ rest_id: id, url: `https://x.com/v0/status/${id}`, views: { count: '9' }, legacy: { full_text: `t ${id}`, created_at: 'Tue Nov 24 15:13:53 +0000 2026', user_id_str: 'A', favorite_count: 3, ...o } });
    const ps = xPostsFromScrapeCreators({ tweets: [t('1'), t('2', { retweeted_status_result: {} }), t('3', { in_reply_to_status_id_str: '1', in_reply_to_user_id_str: 'A' }), t('4', { in_reply_to_status_id_str: '9', in_reply_to_user_id_str: 'B' })] }, 'v0');
    expect(ps.map((p) => p.id)).toEqual(['1', '2', '3', '4']);
    expect(ps[0]).toMatchObject({ handle: 'v0', likes: 3, views: 9, isRetweet: false, isReply: false });
    expect(ps[0].createdAt?.toISOString()).toBe('2026-11-24T15:13:53.000Z');
    expect(ps.map((p) => keepAccountPost(p, new Set()))).toEqual([true, false, true, false]);
  });

  test('AnyAPI 时间线没有回复对象：会话根帖是自己发的才算线程续帖', () => {
    const p = (o: Partial<XPost>): XPost => ({ id: '5', text: 'x', url: '', lang: '', handle: 'v0', authorId: 'A', createdAt: null, likes: 0, replies: 0, retweets: 0, quotes: 0, views: 0, followers: 0,
      isReply: false, inReplyToId: '', inReplyToUserId: '', conversationId: '', isRetweet: false, isPinned: false, ...o });
    expect(keepAccountPost(p({ isReply: true, conversationId: '1' }), new Set(['1']))).toBe(true);
    expect(keepAccountPost(p({ isReply: true, conversationId: '1' }), new Set())).toBe(false);
    expect(keepAccountPost(p({ text: 'RT @a: hi', isRetweet: true }), new Set())).toBe(false);
  });

  test('嵌套的评论拍平，删掉的评论不要', () => {
    const cs = redditCommentsFrom({ comments: [{ id: 'c1', body: 'top', score: 2, replies: { items: [{ id: 'c2', body: 'reply', replies: { items: [] } }, { id: 'c3', body: '[deleted]' }] } }] }, 't3_p1');
    expect(cs.map((c) => [c.id, c.postId])).toEqual([['c1', 'p1'], ['c2', 'p1']]);
  });

  test('帖子 id 按数值比新旧', () => {
    expect(newer('2128069367518703886', '2125246535353192897')).toBe(true);
    expect(newer('99', '100')).toBe(false);
    expect(newer('5', undefined)).toBe(true);
  });
});

describe('采集（库）', () => {
  let mod: TestingModule;
  let store: StoreService, strategy: StrategyService;
  beforeAll(async () => { mod = await coreModule('radar_test_glasser'); store = mod.get(StoreService); strategy = mod.get(StrategyService); await seedFixtures(strategy); });
  afterAll(async () => { await mod.close(); });
  const byName = async (name: string) => (await strategy.sources('product_intel', false)).find((s) => s.name === name)!;

  test('X 搜索：从最新一页往回翻，翻到游标就停；费用按实收记；竞品搜索不要回复', async () => {
    const x = mod.get(XService);
    const src = await byName('X · Lovable 提及');
    const now = Date.now();
    const item = (n: number, o: Record<string, unknown> = {}) => ({ id: snow(now - n * 60_000), text: `t${n}`, authorUsername: 'u', createdUtc: Math.floor((now - n * 60_000) / 1000), ...o });
    const pages: Record<string, unknown>[] = [
      anyapi({ items: [item(1), item(2, { isReply: true, inReplyToId: '1' })], nextCursor: 'c2' }),
      anyapi({ items: [item(3), item(4)], nextCursor: 'c3' }),
      anyapi({ items: [item(5)], nextCursor: null }),
    ];
    const api = new FakeGlasser((_p, _e, input) => pages[input.cursor === 'c2' ? 1 : input.cursor === 'c3' ? 2 : 0]);
    const r1 = await x.runSources([src], api, { [src.id]: 60 }) as any;
    expect(r1.sources[src.id]).toMatchObject({ got: 5, new: 4, via: 'anyapi' });   // 3 页（额度 60 条），回复不入库
    expect(api.calls[0].input).toMatchObject({ queryType: 'Latest', query: expect.stringContaining('-is:reply') });
    const usage = await store.db.query<Row>(`SELECT records, cost_usd FROM ${store.d}.usage FINAL WHERE source_id = '${src.id}' AND provider = 'glasser'`);
    expect(Number(usage[0].cost_usd)).toBeCloseTo(0.0015, 6);
    // 第二轮：最新一页里第一条是新的，第二条就是上次的最新帖，翻到这里就停
    api.calls.length = 0;
    pages[0] = anyapi({ items: [item(0), item(1)], nextCursor: 'c2' });
    const r2 = await x.runSources([src], api, { [src.id]: 60 }) as any;
    expect(api.calls).toHaveLength(1);
    expect(r2.sources[src.id]).toMatchObject({ got: 2, new: 1 });
    // 第三轮：第 2 页失败，已拿到的照常入库，但游标不动，下一轮重翻补回中间的帖子
    const before = await store.getState<{ newest_id?: string }>('x_cursor', src.id, {});
    pages[0] = anyapi({ items: [item(-2), item(-1)], nextCursor: 'c2' });
    pages[1] = { http: 500 } as any;
    const r3 = await x.runSources([src], new FakeGlasser((_p, _e, input) => (input.cursor === 'c2' ? { http: 500 } : pages[0])), { [src.id]: 60 }) as any;
    expect(r3.sources[src.id]).toMatchObject({ got: 2, new: 2, partial: expect.any(String) });
    expect(await store.getState('x_cursor', src.id, {})).toEqual(before);
  });

  test('X 官号：AnyAPI 失败时用 ScrapeCreators 拿最新一页；置顶的旧帖不挡翻页判断', async () => {
    const x = mod.get(XService);
    const acct = await byName('X 官号 @v0');
    const now = Date.now();
    const sc = { tweets: [{ rest_id: snow(now - 3600_000), url: '', legacy: { full_text: 'ship it', created_at: new Date(now - 3600_000).toUTCString(), user_id_str: 'V' } }] };
    const api = new FakeGlasser((p) => (p === 'anyapi' ? { http: 502 } : sc));
    const r = await x.runSources([acct], api) as any;
    expect(r.sources[acct.id]).toMatchObject({ got: 1, new: 1, via: 'scrapecreators' });
    const kind = await store.db.query<Row>(`SELECT kind FROM ${store.d}.mentions WHERE source_id = '${acct.id}'`);
    expect(kind).toEqual([{ kind: 'official' }]);
    // 置顶帖很老，但它后面的帖子是新的：继续往下翻
    const pinned = { id: snow(now - 90 * 86400_000), text: 'pinned', isPinned: true, createdUtc: Math.floor((now - 90 * 86400_000) / 1000) };
    const fresh = { id: snow(now - 60_000, 7), text: 'new', createdUtc: Math.floor((now - 60_000) / 1000) };
    const api2 = new FakeGlasser(() => anyapi({ tweets: [pinned, fresh], nextCursor: null }));
    const r2 = await x.runSources([acct], api2) as any;
    expect(r2.sources[acct.id]).toMatchObject({ new: 1 });
  });

  test('Reddit 帖子：近 3 天、库里没有的才入库，id 带 t3_ 前缀；AnyAPI 失败换 ScrapeCreators', async () => {
    const reddit = mod.get(RedditService);
    const sub = await byName('r/lovable'), kw = await byName('Reddit 关键词 medo.dev');
    expect(postSteps(kw)[0].input).toMatchObject({ query: '"medo.dev"', sort: 'new' });
    const now = Date.now();
    const post = (id: string, hoursAgo: number) => ({ id, title: id, selftext: 'body', author: 'a', subreddit: 'lovable', permalink: `/r/lovable/comments/${id}/x/`, url: `https://www.reddit.com/r/lovable/comments/${id}/x/`, createdUtc: Math.floor((now - hoursAgo * 3600_000) / 1000), score: 3, numComments: 5 });
    await store.upsertMentions([mention({ platform: 'reddit', external_id: 't3_old1', title: 'old', published_at: new Date() })]);
    const api = new FakeGlasser((p, e) => (e === '/reddit.search' ? { http: 500 } : p === 'scrapecreators' ? { posts: [{ ...post('kw1', 2), num_comments: 1 }] } : anyapi({ posts: [post('new1', 1), post('old1', 2), post('stale', 24 * 5)] })));
    const res = await reddit.runPosts([sub, kw], api) as any;
    expect(res.sources[sub.id]).toMatchObject({ got: 3, new: 1, via: 'anyapi' });
    expect(res.sources[kw.id]).toMatchObject({ new: 1, via: 'scrapecreators' });
    const ids = (await store.db.query<Row>(`SELECT external_id FROM ${store.d}.mentions WHERE platform = 'reddit' ORDER BY external_id`)).map((r) => r.external_id);
    expect(ids).toEqual(['t3_kw1', 't3_new1', 't3_old1']);
  });

  test('Reddit 评论：挑已判有用或产品社区、评论多的帖子，每帖抓一次，不重复抓', async () => {
    const reddit = mod.get(RedditService);
    const t = new Date(Date.now() - 8 * 3600_000);
    const mk = (id: string, comm: string, comments: number) => mention({ platform: 'reddit', external_id: `t3_${id}`, title: id, community: comm, url: `https://www.reddit.com/r/${comm}/comments/${id}/t/`, published_at: t, metrics: { comments } });
    await store.upsertMentions([mk('rel', 'SaaS', 10), mk('noise', 'cats', 50), mk('brand', 'lovable', 4), mk('few', 'lovable', 1)]);
    await store.upsertLabels([label({ platform: 'reddit', external_id: 't3_rel', relevant: true, useful: true, brand: 'industry', model: 't', prompt_version: 'v' }),
      label({ platform: 'reddit', external_id: 't3_noise', relevant: false, brand: 'other', model: 't', prompt_version: 'v' })]);
    const api = new FakeGlasser((_p, _e, input) => anyapi({ comments: [{ id: `c${String(input.url).split('/')[6]}`, body: 'me too', score: 1 }] }));
    const out = await reddit.runComments(10, api) as any;
    expect(out).toMatchObject({ posts: 2, got: 2, new: 2 });
    expect(api.calls.map((c) => c.input.url)).toEqual(['https://www.reddit.com/r/SaaS/comments/rel/t/', 'https://www.reddit.com/r/lovable/comments/brand/t/']);   // 评论多的在前
    const rows = await store.db.query<Row>(`SELECT external_id, parent_id FROM ${store.d}.mentions WHERE platform = 'reddit_comment' ORDER BY external_id`);
    expect(rows).toEqual([{ external_id: 'cbrand', parent_id: 'brand' }, { external_id: 'crel', parent_id: 'rel' }]);
    expect(await reddit.runComments(10, api)).toEqual({ posts: 0 });
  });

  test('试抓经 Glasser，花费记到 usage 的 sample', async () => {
    const pipeline = mod.get(PipelineService);
    const fake = new FakeGlasser(() => anyapi({ posts: [{ id: 's1', title: 's', subreddit: 'x', createdUtc: Math.floor(Date.now() / 1000) }] }), 0.0004);
    mod.get(GlasserService).override = {
      inspect:async (provider,endpoint) => ({ provider,endpoint,
        price:{type:'PER_CALL',amount:{value:0.0004,currency:'USD'}},
        input:{body:{properties:{subreddit:{},sort:{},limit:{}}}} }),
      run:async (provider,endpoint,input) => ({ ...await fake.run(provider,endpoint,input), billing:'confirmed' }),
    };
    try {
      const { items, costUsd } = await pipeline.sampleSource({ ...(await byName('r/lovable')) }, 5);
      expect(items.map((m) => m.external_id)).toEqual(['t3_s1']);
      expect(costUsd).toBeCloseTo(0.0004,6);
    } finally { mod.get(GlasserService).override = undefined; }
    const rows = await store.db.query<Row>(`SELECT cost_usd FROM ${store.d}.usage FINAL WHERE provider = 'glasser' AND source = 'sample'`);
    expect(Number(rows[0].cost_usd)).toBeCloseTo(0.0004, 6);
  });

  test('别的数据集今天花得再多，也不占产品情报的当日预算', async () => {
    const x = mod.get(XService);
    const src = await byName('X · Lovable 提及');
    await store.recordUsage({ provider: 'glasser', source: 'x_search', brand: '', records: 0, newRecords: 0, runId: 'leads-fill-day', costUsd: LIMITED_BUDGET.glasser_daily_usd + 5, dataset: 'leads' });
    const r = await x.runSources([src], new FakeGlasser(() => anyapi({ items: [] }))) as any;
    expect(r.sources[src.id]).toMatchObject({ got: 0 });
  });

  test('今天竞品的 Glasser 花费到了当日预算：只跑自家产品的源（放在最后，后面的用例不受影响）', async () => {
    const x = mod.get(XService);
    const src = await byName('X · Lovable 提及');
    await store.recordUsage({ provider: 'glasser', source: 'x_search', brand: 'lovable', records: 0, newRecords: 0, runId: 'fill-day', costUsd: LIMITED_BUDGET.glasser_daily_usd + 0.1, sourceId: src.id, dataset: 'product_intel' });
    const own = { ...(await strategy.sources('product_intel')).find((s) => s.type === 'x_search' && s.id !== src.id)!, product: (await strategy.ownProduct())!.name };
    const r3 = await x.runSources([src, own], new FakeGlasser(() => anyapi({ items: [] }))) as any;
    expect(r3.sources[src.id]).toBe('skipped: daily budget');
    expect(r3.sources[own.id]).toMatchObject({ got: 0 });
    const r4 = await mod.get(RedditService).runPosts([await byName('r/lovable')], new FakeGlasser(() => anyapi({ posts: [] }))) as any;
    expect(Object.values(r4.sources)[0]).toBe('skipped: daily budget');
  });

  test('月度闸门按数据集各算各的：别的数据集花再多也不停产品情报；产品情报到 monthly_cap_usd 才停（放在最后：会把本月花费推过上限）', async () => {
    const x = mod.get(XService), labeling = mod.get(LabelingService);
    const src = await byName('X · Lovable 提及');
    const fake = () => new FakeGlasser(() => anyapi({ items: [] }));
    // 前面的用例已经记过花费，闸门按当前花费现设：产品情报离月上限差 1（停抓线放远，只看月上限）
    const piSpent = await store.monthSpend({ dataset: 'product_intel' });
    await strategy.set('budget', { ...(await strategy.budget()), competitor_stop_usd: piSpent + 100, monthly_cap_usd: piSpent + 1 }, 'test');
    const spend = (dataset: 'product_intel' | 'leads', runId: string, costUsd: number) => store.recordUsage({ provider: 'glasser', source: 'x_search', brand: '', records: 0, newRecords: 0, runId, costUsd, dataset });
    // 线索花 50：全平台合计远超产品情报的月上限，产品情报的采集与打标照常
    await spend('leads', 'leads-month-1', 50);
    expect(((await x.runSources([src], fake())) as any).competitors_stopped).toBe(false);
    expect(await labeling.labelPending(0)).not.toHaveProperty('skipped');
    // 产品情报自己花到 monthly_cap_usd：竞品采集与打标停
    await spend('product_intel', 'pi-month-1', 1.5);
    const r = await x.runSources([src], fake()) as any;
    expect(r.competitors_stopped).toBe(true);
    expect(r.sources[src.id]).toBe('skipped: budget');
    expect(await labeling.labelPending(0)).toMatchObject({ skipped: 'budget' });
  });

  test('预算只认现在有的项：旧服务商的键不再出现，也不许写进来', async () => {
    expect(knownBudget({ monthly_cap_usd: 30, x_daily_usd: 1 } as Record<string, number>)).toEqual({ ...DEFAULT_BUDGET, monthly_cap_usd: 30 });
    await expect(strategy.set('budget', { ...(await strategy.budget()), bd_daily_usd: 1 }, 'u')).rejects.toThrow('bd_daily_usd');
  });
});
