// 社区机会帖数据集（opportunities）：纯规则与解析（夹具按 2026-12-07 实测返回的结构手写，内容是虚构的）、
// 采集（回补、去重、粗筛、抹联系方式）与花费闸门、判定、对外接口（白名单、默认隐藏疑似托帖、筛选、增量）、出厂名单与源校验。
import type { INestApplication } from '@nestjs/common';
import { OPP_SCENARIOS, oppAnchorScenarios, oppMustHit, oppOpen, oppQueries } from '@medo-radar/shared';
import request from 'supertest';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { periodOf } from '../src/digest/digest.service';
import { StoreService } from '../src/mentions/store.service';
import { ApiKeysService } from '../src/open-api/keys.service';
import { OPP_JUDGE_RESERVE_USD, OppService } from '../src/opportunities/opp.service';
import { OppStore } from '../src/opportunities/opp.store';
import { oppPrefilter, parseOppPosts, scrubContacts } from '../src/opportunities/parse';
import { PurseService } from '../src/sources/purse.service';
import { DEFAULT_BUDGET, OPP_SEED_BATCH, OPP_SOURCES, SEED_BATCHES } from '../src/strategy/defaults';
import { StrategyService, proposalDataset, sourceKey, validateSource } from '../src/strategy/strategy.service';
import { describeSchedules, type Schedule } from '../src/tasks/scheduler.service';
import { TaskContext } from '../src/tasks/task-context';
import { TasksService } from '../src/tasks/tasks.service';
import { FakeGlasser, FakeLlm, anyapi, apiApp } from './helpers';

const H = 3600_000;
const unix = (d: Date) => Math.floor(d.getTime() / 1000);
/** 一条帖子，字段照 /reddit.subreddit_search 的实测返回 */
const rp = (id: string, sub: string, title: string, text: string, hoursAgo: number, extra: Record<string, unknown> = {}) => ({
  id, url: `https://www.reddit.com/r/${sub}/comments/${id}/x/`, nsfw: false, score: 1, title, author: `u_${id}`, authorId: `a${id}`, isLocked: false, selftext: text,
  permalink: `/r/${sub}/comments/${id}/x/`, subreddit: sub, createdUtc: unix(new Date(Date.now() - hoursAgo * H)), isArchived: false, numComments: 4, ...extra,
});

describe('纯规则与解析', () => {
  test('锚点粗筛：只碰巧含有搜索词的丢掉；squarespace 还要含嵌入或迁移类的词', () => {
    expect(oppAnchorScenarios('Need a booking page', '')).toEqual(['booking']);
    expect(oppAnchorScenarios('How do I keep track of customer enquiries?', 'Excel is a mess, should I get a CRM')).toEqual(expect.arrayContaining(['booking', 'portal']));
    expect(oppAnchorScenarios('Which website builder for my bakery', '')).toEqual(['other_site']);
    expect(oppAnchorScenarios('How do I price my services?', 'business is slow this page of my life')).toEqual([]);
    expect(oppPrefilter({ title: 'Pricing help', text: 'no anchors here' })).toBe('no_anchor');
    expect(oppPrefilter({ title: 'My squarespace website', text: 'looks dated' }, 'embed|migrat')).toBe('no_must');
    expect(oppPrefilter({ title: 'Embed a booking widget', text: '' }, 'embed|migrat')).toBeNull();
    expect(oppMustHit('a', 'b', '')).toBe(true);
    expect(oppQueries(' CRM | booking page|CRM||')).toEqual(['CRM', 'booking page']);
  });
  test('还能回复：没锁、没归档、7 天内', () => {
    const now = Date.parse('2026-12-07T00:00:00Z');
    expect(oppOpen({ locked: false, archived: false, published_at: '2026-12-01T00:00:00Z' }, now)).toBe(true);
    expect(oppOpen({ locked: false, archived: false, published_at: '2026-11-29T00:00:00Z' }, now)).toBe(false);
    expect(oppOpen({ locked: true, archived: false, published_at: '2026-12-06T00:00:00Z' }, now)).toBe(false);
    expect(oppOpen({ locked: false, archived: true, published_at: '2026-12-06T00:00:00Z' }, now)).toBe(false);
  });
  test('解析：串版块的、没有 id 的丢掉；链接只留 /r/<版块>/comments/<id>/', () => {
    const out = anyapi({ posts: [rp('abc123', 'nocode', 't', 'x', 1), rp('zzz999', 'other', 't', 'x', 1), { title: 'no id' }, rp('def456', 'nocode', 't', 'x', 1, { url: 'https://i.redd.it/img.png' })] });
    const posts = parseOppPosts(out, 'r/nocode');
    expect(posts.map((p) => p.external_id)).toEqual(['abc123', 'def456']);
    expect(posts.map((p) => p.url)).toEqual(['https://www.reddit.com/r/nocode/comments/abc123/', 'https://www.reddit.com/r/nocode/comments/def456/']);
    expect(posts[0]).toMatchObject({ community: 'nocode', comments: 4, locked: false, archived: false, author: 'u_abc123' });
    expect(parseOppPosts({ output: { data: { posts: 'nope' } } }, 'nocode')).toEqual([]);
  });
  test('抹掉邮箱和电话，年份区间与价格不动', () => {
    const s = scrubContacts('mail me: jo.doe+x@shop.co.uk or call +1 (555) 123-4567 / 0412 345 678. Open 2024-2025, $1,200 per month, 65 clients');
    expect(s).not.toMatch(/jo\.doe|555|0412/);
    expect(s).toContain('[邮箱已隐去]');
    expect(s.match(/\[电话已隐去\]/g)).toHaveLength(2);
    // 像电话但不是的：日期与时刻、IP、金额与数量区间、订单号、发票号、带货币符号的金额
    for (const keep of ['Posted 2026-12-07 10:30:15 UTC', 'on 12/07/2026 14:00', 'server at 192.168.100.254', 'budget 10000-20000 a year', 'between 150000 - 250000 visitors',
      'order #123456789', 'Order 1234567890 never arrived', 'invoice: 2026000123', 'paid $1500000000 total']) expect(scrubContacts(keep)).toBe(keep);
    expect(scrubContacts('text me 0412-345678 or 5551234567')).toBe('text me [电话已隐去] or [电话已隐去]');
    expect(s).toContain('2024-2025');
    expect(s).toContain('$1,200');
  });
  test('日志里的时刻表由 schedules 生成，同名合并', () => {
    const run = async () => undefined;
    const list: Schedule[] = [{ name: 'hourly', hour: '*', minute: 7, run }, { name: 'opp', hour: 7, minute: 20, run }, { name: 'opp', hour: 14, minute: 20, run }];
    expect(describeSchedules(list)).toBe('hourly 每小时 :07 / opp 07:20 14:20');
  });
});

describe('出厂名单与源校验', () => {
  test('机会帖出厂名单：7 个版块、都能通过校验；竞品社区不在里面；非美国版块默认只读', () => {
    const b = SEED_BATCHES.find((x) => x.id === OPP_SEED_BATCH)!;
    expect(b.sources).toBe(OPP_SOURCES);
    expect(OPP_SOURCES.map((s) => s.params.subreddit)).toEqual(['nocode', 'vibecoding', 'smallbusiness', 'squarespace', 'smallbusinessuk', 'AusSmallBusiness', 'smallbusinesscanada']);
    for (const s of OPP_SOURCES) expect([s.id, validateSource(s)]).toEqual([s.id, null]);
    expect(OPP_SOURCES.some((s) => /lovable|replit|bolt/i.test(s.params.subreddit))).toBe(false);
    expect(OPP_SOURCES.filter((s) => s.params.trial).every((s) => s.params.reply_policy === 'no_reply')).toBe(true);
    expect(OPP_SOURCES.find((s) => s.params.subreddit === 'smallbusiness')!.params.reply_policy).toBe('advice_only');
    expect(OPP_SOURCES.find((s) => s.params.subreddit === 'squarespace')!.params.must).toMatch(/embed/);
    expect(new Set(OPP_SOURCES.map(sourceKey)).size).toBe(OPP_SOURCES.length);
    expect(DEFAULT_BUDGET).toMatchObject({ opportunities_daily_usd: 0.1, opportunities_monthly_usd: 3 });
  });
  test('opp_search 只能放在机会帖数据集，版块、短语、版规口径都要写', () => {
    const base = OPP_SOURCES[0];
    expect(validateSource({ ...base, dataset: 'marketing_ugc' })).toMatch(/opportunities/);
    expect(validateSource({ ...base, params: { ...base.params, reply_policy: 'yes' } })).toMatch(/reply_policy/);
    expect(validateSource({ ...base, params: { ...base.params, queries: ' | ' } })).toMatch(/queries/);
    expect(validateSource({ ...base, params: { ...base.params, subreddit: 'bad sub!' } })).toMatch(/subreddit/);
    // 同一个版块换了短语还是同一个源
    expect(sourceKey({ ...base, params: { ...base.params, queries: 'CRM' } })).toBe(sourceKey(base));
  });
  test('提案按改到的源归数据集', () => {
    const src = [OPP_SOURCES[0], { ...OPP_SOURCES[0], id: 'x_search-1', type: 'x_search' as const, dataset: 'product_intel' as const }];
    expect(proposalDataset([{ key: 'sources', op: 'update', id: OPP_SOURCES[0].id, field: 'enabled', value: false }], 'agent:review', src)).toBe('opportunities');
    expect(proposalDataset([{ key: 'sources', op: 'update', id: 'x_search-1', field: 'enabled', value: false }], 'agent:review', src)).toBe('product_intel');
    expect(proposalDataset([{ key: 'sources', op: 'add', value: { type: 'ugc_search' } }], 'admin', src)).toBe('marketing_ugc');
    expect(proposalDataset([], 'agent:ugc-review', src)).toBe('marketing_ugc');
  });
});

describe('采集、判定与对外接口', () => {
  const DB = 'radar_test_opps';
  let app: INestApplication;
  let strategy: StrategyService, store: StoreService, opp: OppService, purse: PurseService, db: ClickHouseService, key = '';
  // 假模型：标题里带 Built 的是卖方、带 (planted) 的是托帖、带 portal / CRM 的是门户；卖方也报 qualified=true，入库时要被改成不合格
  const llm = new FakeLlm((system, user) => {
    if (!system.includes('社区线索分析员')) return { items: [] };
    const items = JSON.parse(user) as { id: string; title: string; reply_policy: string }[];
    return { items: items.map((it) => ({
      id: it.id, qualified: true, scenario: /portal|crm/i.test(it.title) ? 'portal' : /website/i.test(it.title) ? 'other' : 'booking', requester_type: /Built/.test(it.title) ? 'vendor' : 'owner',
      industry: 'dog grooming', region_hint: '', asks_for_tool: true, suspected_planted: it.title.includes('(planted)'), reply_angle_zh: `切入点 ${it.reply_policy}`, summary_zh: '要个预约页',
    })) };
  });
  const calls: { sub: string; query: string; timeframe: string }[] = [];
  const handler = (_p: string, ep: string, input: Record<string, unknown>) => {
    if (ep !== '/reddit.subreddit_search') throw new Error(`unexpected ${ep}`);
    calls.push({ sub: String(input.subreddit), query: String(input.query), timeframe: String(input.timeframe) });
    if (input.subreddit === 'nocode') return anyapi({ posts: [
      rp('on1', 'nocode', 'Need a booking page for my dog grooming business', 'email me at owner@groom.co or call +1 (555) 123-4567', 5),
      rp('on2', 'nocode', 'Built a CRM for agencies, feedback?', 'my product', 6),
      rp('on3', 'nocode', 'Lovable CRM permissions, any AI builder with roles? (planted)', 'asking for a friend', 7),
      rp('on4', 'nocode', 'How do I price my services?', 'pricing question', 8),
      rp('on5', 'nocode', 'Client portal for my bakery', 'customers should see orders', 2, { isLocked: true }),
      rp('on6', 'nocode', 'website for my business', 'old post', 24 * 10),
      rp('ox1', 'other', 'Booking page somewhere else', 'cross-posted', 3),
    ] });
    return anyapi({ posts: [rp('os1', 'squarespace', 'Embed a booking page into Squarespace', 'which widget', 4), rp('os2', 'squarespace', 'My Squarespace website looks dated', 'thoughts', 4)] });
  };
  const api = () => new FakeGlasser(handler, 0.0004);
  const get = (path: string) => request(app.getHttpServer()).get(path).set('X-API-Key', key);
  const ids = (body: { data: { external_id: string }[] }) => body.data.map((x) => x.external_id);

  beforeAll(async () => {
    app = await apiApp(DB, llm);
    strategy = app.get(StrategyService); store = app.get(StoreService); opp = app.get(OppService); purse = app.get(PurseService); db = app.get(ClickHouseService);
    opp.sleep = async () => {};
    const nocode = { ...OPP_SOURCES[0], params: { ...OPP_SOURCES[0].params, queries: 'booking page|CRM' } };
    const sq = { ...OPP_SOURCES[3], params: { ...OPP_SOURCES[3].params, queries: 'booking page' } };
    await strategy.seedDefaults('test', [nocode, sq], false);
    await strategy.set('budget', { ...(await strategy.budget()), opportunities_daily_usd: 1, opportunities_monthly_usd: 100 }, 'test');
    key = (await app.get(ApiKeysService).create({ name: 'opps', owner: 'o', scopes: ['read'], datasets: ['opportunities'], rate_per_min: 1000, sql_per_min: 0, expires_days: 0, note: '' }, 't')).key;
  });
  afterAll(async () => { await app?.close(); });

  test('第一次运行回看 30 天（timeframe=month）并记成已回补；按 id 去重、粗筛、抹联系方式；之后看近一周', async () => {
    const r = await opp.collect({ api: api() }) as any;
    expect(r.backfilled).toEqual(['opp_search-nocode', 'opp_search-squarespace']);
    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.timeframe === 'month')).toBe(true);
    expect(r.sources['opp_search-nocode']).toMatchObject({ got: 12, kept: 5, new: 5, no_anchor: 1, dup: 6 });   // 两个短语各搜回同样 6 条：第二次全是重复
    expect(r.sources['opp_search-squarespace']).toMatchObject({ kept: 1, no_must: 1 });
    const rows = await db.query<{ external_id: string; text: string; reply_policy: string }>(`SELECT external_id, text, reply_policy FROM ${DB}.opp_items FINAL ORDER BY external_id`);
    expect(rows.map((x) => x.external_id)).toEqual(['on1', 'on2', 'on3', 'on5', 'on6', 'os1']);
    const on1 = rows.find((x) => x.external_id === 'on1')!;
    expect(on1.text).not.toMatch(/owner@groom|555/);
    expect(on1.text).toContain('[邮箱已隐去]');
    expect(on1.reply_policy).toBe('can_mention_tool');
    const usage = await db.query<{ n: number; c: number }>(`SELECT count() AS n, sum(cost_usd) AS c FROM ${DB}.usage WHERE dataset = 'opportunities' AND source = 'opp_search' AND source_id != ''`);
    expect([Number(usage[0].n), Number(usage[0].c)]).toEqual([3, expect.closeTo(0.0012, 6)]);
    calls.length = 0;
    const r2 = await opp.collect({ api: api() }) as any;
    expect(r2.backfilled).toBeUndefined();
    expect((await store.getState<{ done?: string[] }>('opp', 'backfill', {})).done).toEqual(['opp_search-nocode', 'opp_search-squarespace']);
    expect(calls.every((c) => c.timeframe === 'week')).toBe(true);
    expect(r2.sources['opp_search-nocode']).toMatchObject({ new: 0, kept: 5 });
  });

  test('判定：卖方一律不合格，托帖照样入库；判过的不重判', async () => {
    const r = await opp.judge();
    expect(r).toMatchObject({ todo: 6, judged: 6, qualified: 5, missed: 0 });
    expect(await opp.judge()).toMatchObject({ todo: 0, judged: 0 });
    const labels = await db.query<{ external_id: string; qualified: number; suspected_planted: number; scenario: string }>(`SELECT external_id, qualified, suspected_planted, scenario FROM ${DB}.opp_labels FINAL ORDER BY external_id`);
    expect(labels.find((x) => x.external_id === 'on2')).toMatchObject({ qualified: 0 });
    expect(labels.find((x) => x.external_id === 'on3')).toMatchObject({ qualified: 1, suspected_planted: 1 });
    expect(labels.find((x) => x.external_id === 'on6')).toMatchObject({ scenario: 'other_site' });   // 模型写的 other 归成 other_site
  });

  test('列表：默认只给合格、不是托帖的；include_planted、open、qualified、days、scenario、community、reply_policy 都按口径筛', async () => {
    expect(ids((await get('/v1/opportunities/items')).body)).toEqual(['on5', 'os1', 'on1']);   // 新发的在前；on6 超过 7 天、on2 不合格、on3 托帖
    expect(ids((await get('/v1/opportunities/items?include_planted=true')).body)).toEqual(['on5', 'os1', 'on1', 'on3']);
    expect(ids((await get('/v1/opportunities/items?open=true')).body)).toEqual(['os1', 'on1']);   // on5 锁帖
    expect(ids((await get('/v1/opportunities/items?days=30')).body)).toEqual(['on5', 'os1', 'on1', 'on6']);
    expect(ids((await get('/v1/opportunities/items?days=30&open=true')).body)).toEqual(['os1', 'on1']);
    expect(ids((await get('/v1/opportunities/items?qualified=false')).body)).toEqual(['on2']);
    expect(ids((await get('/v1/opportunities/items?scenario=portal')).body)).toEqual(['on5']);
    expect(ids((await get('/v1/opportunities/items?community=r/squarespace')).body)).toEqual(['os1']);
    expect(ids((await get('/v1/opportunities/items?reply_policy=advice_only')).body)).toEqual([]);
    const p1 = (await get('/v1/opportunities/items?limit=2')).body;
    expect(ids(p1)).toEqual(['on5', 'os1']);
    expect(ids((await get(`/v1/opportunities/items?limit=2&cursor=${p1.next_cursor}`)).body)).toEqual(['on1']);
    for (const bad of ['scenario=other', 'reply_policy=x', 'days=31', 'community=a%20b', 'include_planted=maybe']) expect([bad, (await get(`/v1/opportunities/items?${bad}`)).status]).toEqual([bad, 400]);
  });

  test('字段白名单：只给列出的字段，带上版规口径、采样时间、帖子年龄与判定', async () => {
    const it = (await get('/v1/opportunities/items?open=true')).body.data.find((x: { external_id: string }) => x.external_id === 'on1');
    expect(Object.keys(it).sort()).toEqual(['age_hours', 'archived', 'author', 'comments', 'community', 'dataset', 'external_id', 'first_seen_at', 'id', 'judgment', 'locked', 'open', 'platform',
      'published_at', 'query', 'reply_policy', 'sampled_at', 'source_id', 'text', 'title', 'url'].sort());
    expect(Object.keys(it.judgment).sort()).toEqual(['asks_for_tool', 'industry', 'judged_at', 'prompt_version', 'qualified', 'reply_angle_zh', 'region_hint', 'requester_type', 'scenario', 'summary_zh', 'suspected_planted'].sort());
    expect(it).toMatchObject({ id: 'reddit:on1', dataset: 'opportunities', community: 'nocode', reply_policy: 'can_mention_tool', open: true, locked: false, comments: 4, query: 'booking page' });
    expect(it.age_hours).toBeGreaterThanOrEqual(4);
    expect(it.judgment).toMatchObject({ qualified: true, scenario: 'booking', region_hint: 'unknown', reply_angle_zh: '切入点 can_mention_tool', prompt_version: 'opp_judge_v2' });
    expect(JSON.stringify(it)).not.toMatch(/owner@groom|555|source_run|raw/);
  });

  test('单条：疑似托帖默认 404，带 include_planted 才给；id 格式不对 400', async () => {
    expect((await get('/v1/opportunities/items/reddit/on1')).body.data.id).toBe('reddit:on1');
    expect((await get('/v1/opportunities/items/reddit/on3')).status).toBe(404);
    expect((await get('/v1/opportunities/items/reddit/on3?include_planted=true')).body.data.judgment.suspected_planted).toBe(true);
    expect((await get('/v1/opportunities/items/reddit/no%20pe')).status).toBe(400);
  });

  test('增量：按判定时间翻页不漏不重，托帖默认不给正文、只在 removed 里给 id', async () => {
    await new Promise((r) => setTimeout(r, 5200));   // 增量只给 5 秒前写入的，等判定落定
    const pull = async (planted: boolean) => {
      const got: string[] = [], removed: string[] = [];
      let cursor = '';
      for (let i = 0; i < 10; i++) {
        const b = (await get(`/v1/opportunities/items/changes?limit=2${planted ? '&include_planted=true' : ''}${cursor ? `&cursor=${cursor}` : ''}`)).body;
        got.push(...ids(b));
        removed.push(...b.removed.map((x: { external_id: string; reason: string }) => `${x.external_id}:${x.reason}`));
        cursor = b.next_cursor;
        if (!b.has_more) break;
      }
      return { got: got.sort(), removed };
    };
    expect(await pull(false)).toEqual({ got: ['on1', 'on2', 'on5', 'on6', 'os1'], removed: ['on3:suspected_planted'] });
    expect(await pull(true)).toEqual({ got: ['on1', 'on2', 'on3', 'on5', 'on6', 'os1'], removed: [] });
  }, 20_000);

  test('网页接口与总览卡同口径', async () => {
    const web = (await request(app.getHttpServer()).get('/api/opportunities/items?open=true')).body;
    expect(ids(web)).toEqual(['os1', 'on1']);
    expect((await request(app.getHttpServer()).get('/api/opportunities/communities')).body.data.map((c: { community: string }) => c.community).sort()).toEqual(['nocode', 'squarespace']);
    const cards = (await request(app.getHttpServer()).get('/api/datasets')).body.items;
    const card = cards.find((c: { id: string }) => c.id === 'opportunities');
    expect(card).toMatchObject({ name: '社区机会帖', useful_label: '合格' });
    // 合格且不是托帖的是 on1、on5、os1（on6 十天前、on2 不合格、on3 托帖不算）；近 7 天截至昨天，按发布时间落在窗口里的算
    const w = periodOf('weekly').range, inWeek = (h: number) => { const t = Date.now() - h * H; return t >= w.start.getTime() && t < w.end.getTime(); };
    expect(card.week.useful).toBe([5, 2, 4].filter(inWeek).length);
    expect(card.highlights.map((h: { url: string }) => h.url)).toEqual([expect.stringContaining('os1'), expect.stringContaining('on1')]);
    expect(OPP_SCENARIOS).toContain('other_site');
  });

  test('打标占位等模型费记进 usage 之后才放；不在任务里时马上放', async () => {
    const ctx = app.get(TaskContext);
    let freed = false;
    ctx.releaseAfterUsage(() => { freed = true; });
    expect(freed).toBe(true);
    await app.get(OppStore).saveItems([{ external_id: 'on7', community: 'nocode', url: 'https://www.reddit.com/r/nocode/comments/on7/x/', title: 'Booking app for my salon', text: 'help', author: 'a', published_at: new Date(), comments: 0, locked: false, archived: false }],
      { source_id: 'opp_search-nocode', reply_policy: 'can_mention_tool', query: 'booking app', run: 't' });
    const seen: number[] = [];
    const orig = store.recordUsage.bind(store);
    store.recordUsage = async (u) => { if (u.provider === 'llm') seen.push(purse.inflight('opportunities')); return orig(u); };
    try {
      await app.get(TasksService).run('opp_judge', 'test', {}, () => opp.judge());
    } finally { store.recordUsage = orig; }
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThan(0);   // 记模型费那一刻占位还在
    expect(purse.inflight('opportunities')).toBe(0);
  });

  test('判定时间按每批写入时刻：判到一半拉一次增量，后面的批次（id 更小）也不漏', async () => {
    const t0 = Date.now();
    // 11 条：新发的 10 条 id 大（第一批），最老的 1 条 id 小（第二批）
    const mk = (id: string, hoursAgo: number) => ({ external_id: id, community: 'nocode', url: `https://www.reddit.com/r/nocode/comments/${id}/`, title: 'Booking app for my studio', text: 'help',
      author: 'a', published_at: new Date(t0 - hoursAgo * H), comments: 0, locked: false, archived: false });
    await app.get(OppStore).saveItems([...Array.from({ length: 10 }, (_, i) => mk(`zb${i}0`, i + 1)), mk('aa01', 24 * 5)], { source_id: 'opp_search-nocode', reply_policy: 'can_mention_tool', query: 'booking app', run: 't' });
    let cursor = '';
    const pull = async () => {
      const got: string[] = [];
      for (let i = 0; i < 50; i++) {
        const b = (await get(`/v1/opportunities/items/changes?limit=200${cursor ? `&cursor=${cursor}` : ''}`)).body;
        got.push(...ids(b));
        cursor = b.next_cursor ?? cursor;
        if (!b.has_more) break;
      }
      return got;
    };
    const settle = () => new Promise((r) => setTimeout(r, 5200));   // 增量只给 5 秒前写入的
    let mid: string[] = [];
    // 两批之间（第一批已写入）拉一次增量，游标停在第一批末尾
    opp.sleep = async () => { await settle(); mid = await pull(); };
    try {
      expect(await opp.judge()).toMatchObject({ judged: 11, batches: 2 });
    } finally { opp.sleep = async () => {}; }
    expect(mid).toEqual(expect.arrayContaining(Array.from({ length: 10 }, (_, i) => `zb${i}0`)));
    expect(mid).not.toContain('aa01');
    await settle();
    expect(await pull()).toEqual(['aa01']);
  }, 30_000);

  test('订阅制模型（模型费 0）每批判完马上放占位：日预算只够一批的占位，也能一轮判完多批', async () => {
    const mk = (i: number) => ({ external_id: `fz${i}`, community: 'nocode', url: `https://www.reddit.com/r/nocode/comments/fz${i}/x/`, title: 'Booking app for my studio', text: 'help',
      author: 'a', published_at: new Date(), comments: 0, locked: false, archived: false });
    await app.get(OppStore).saveItems(Array.from({ length: 15 }, (_, i) => mk(i)), { source_id: 'opp_search-nocode', reply_policy: 'can_mention_tool', query: 'booking app', run: 't' });
    // 额度只剩半份占位：第一批照常放行（放行看的是占这一份之前），占位不放的话第二批就会被拦
    const budget = await strategy.budget();
    await strategy.set('budget', { ...budget, opportunities_daily_usd: (await store.daySpend('', 'opportunities')) + OPP_JUDGE_RESERVE_USD * 0.5 }, 'test');
    llm.callCost = 0;
    try {
      const r = (await app.get(TasksService).run('opp_judge', 'test', {}, () => opp.judge())).output as any;
      expect(r.stopped).toBeUndefined();
      expect(r.batches).toBeGreaterThanOrEqual(2);
      expect(purse.inflight('opportunities')).toBe(0);
    } finally {
      llm.callCost = 0.00005;
      await strategy.set('budget', budget, 'test');
    }
  });

  test('模型把同一条返回两次：只记一次，判了几条、漏了几条照实算', async () => {
    await app.get(OppStore).saveItems([0, 1].map((i) => ({ external_id: `dd${i}`, community: 'nocode', url: `https://www.reddit.com/r/nocode/comments/dd${i}/x/`, title: 'Booking app for my studio', text: 'help',
      author: 'a', published_at: new Date(), comments: 0, locked: false, archived: false })), { source_id: 'opp_search-nocode', reply_policy: 'can_mention_tool', query: 'booking app', run: 't' });
    const orig = llm.handler;
    llm.handler = (system, user) => { const r = orig(system, user) as { items: unknown[] }; return { items: [...r.items, ...r.items.slice(0, 1)] }; };
    try {
      const r = await opp.judge() as any;
      expect(r.judged).toBe(r.todo);
      expect(r.missed).toBe(0);
    } finally { llm.handler = orig; }
  });

  test('花费闸门：回补被拦下不记成已回补；当天与当月各自封顶；判定也停；只看机会帖自己的花费（放在最后）', async () => {
    await store.setState('opp', 'backfill', {});
    const spent = await store.daySpend('', 'opportunities');
    // 今天已经花到日预算：一次都不调（还没到时放行一次，记账后下一次就会被拦）
    expect(spent).toBeGreaterThan(0);
    await strategy.set('budget', { ...(await strategy.budget()), opportunities_daily_usd: spent }, 'test');
    calls.length = 0;
    const r = await opp.collect({ api: api() }) as any;
    expect(calls).toHaveLength(0);
    expect(r.stopped).toMatch(/机会帖今天已花/);
    expect(r.backfilled).toBeUndefined();
    expect((await store.getState<{ done?: string[] }>('opp', 'backfill', {})).done).toBeUndefined();
    // 营销花多少都不影响机会帖；机会帖到了月上限就停
    await store.recordUsage({ provider: 'glasser', source: 'x', brand: '', records: 0, newRecords: 0, runId: 'mkt-big', costUsd: 500, dataset: 'marketing_ugc' });
    await strategy.set('budget', { ...(await strategy.budget()), opportunities_daily_usd: 100, opportunities_monthly_usd: (await store.monthSpend({ dataset: 'opportunities' })) + 1 }, 'test');
    expect(await purse.reason('opportunities')).toBe('');
    const r2 = await opp.collect({ api: api() }) as any;
    expect(r2.backfilled).toEqual(['opp_search-nocode', 'opp_search-squarespace']);
    await strategy.set('budget', { ...(await strategy.budget()), opportunities_monthly_usd: await store.monthSpend({ dataset: 'opportunities' }) }, 'test');
    calls.length = 0;
    expect((await opp.collect({ api: api() }) as any).stopped).toMatch(/机会帖本月已花/);
    expect(calls).toHaveLength(0);
    // 判定也过同一个闸门
    await strategy.set('budget', { ...(await strategy.budget()), opportunities_daily_usd: 0 }, 'test');
    await app.get(OppStore).saveItems([{ external_id: 'on8', community: 'nocode', url: 'https://www.reddit.com/r/nocode/comments/on8/x/', title: 'CRM for my gym', text: 'help', author: 'a', published_at: new Date(), comments: 0, locked: false, archived: false }],
      { source_id: 'opp_search-nocode', reply_policy: 'can_mention_tool', query: 'CRM', run: 't' });
    const before = llm.calls.length;
    expect(await opp.judge()).toMatchObject({ judged: 0, stopped: '机会帖日预算为 0' });
    expect(llm.calls.length).toBe(before);
  });
});
