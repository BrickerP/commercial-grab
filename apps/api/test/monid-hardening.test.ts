import type { TestingModule } from '@nestjs/testing';
import type { Source } from '@medo-radar/shared';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import type { CatalogEntry, MonidApi, MonidRun } from '../src/collectors/monid-client';
import { MonidCollectService } from '../src/collectors/monid.service';
import { PurchaseContractError, purchaseContract } from '../src/collectors/source-payment';
import { fromXPost, type XPost } from '../src/mentions/normalize';
import { repairLoneSurrogates, safeJsonRaw } from '../src/mentions/raw';
import { StoreService } from '../src/mentions/store.service';
import { mention, mentionRow } from '../src/mentions/types';
import { PurseService } from '../src/sources/purse.service';
import { StrategyService } from '../src/strategy/strategy.service';
import { anyapi, coreModule, LIMITED_BUDGET } from './helpers';

const EMOJI = '😀';
const REPLACEMENT = '\uFFFD';

test('repairLoneSurrogates 只替换孤立代理项，保留合法 emoji 与 Markdown 字符', () => {
  const family = '👨‍👩‍👧‍👦';
  expect(repairLoneSurrogates('a' + EMOJI + 'b' + family)).toBe('a' + EMOJI + 'b' + family);
  expect(repairLoneSurrogates('\uD83D')).toBe(REPLACEMENT);
  expect(repairLoneSurrogates('\uDE00')).toBe(REPLACEMENT);
  expect(repairLoneSurrogates('x\uD83Dy\uDE00z')).toBe('x' + REPLACEMENT + 'y' + REPLACEMENT + 'z');
  expect(repairLoneSurrogates('\uD83D\uD83D\uDE00\uDE00')).toBe(REPLACEMENT + EMOJI + REPLACEMENT);
  const markdown = '**bold** _em_ `code` [link](https://example.org/a?b=1&c=2)\n\\path\n' + EMOJI;
  expect(repairLoneSurrogates(markdown)).toBe(markdown);
});

test('safeJsonRaw 在 Markdown、转义和 emoji 的每个截断边界都输出合法 JSON', () => {
  const value = { via: 'glasser', text: '**bold** _em_ `code` [link](https://example.org/a?b=1&c=2)\n\\path\t"q" ' + EMOJI + REPLACEMENT + ' & <tag>' };
  const raw = safeJsonRaw(value, 8000);
  expect(repairLoneSurrogates(raw)).toBe(raw);
  expect(JSON.parse(raw)).toEqual(value);
  const full = JSON.stringify(value).length;
  for (let limit = 2; limit <= full + 2; limit++) {
    const clipped = safeJsonRaw(value, limit);
    expect(clipped.length).toBeLessThanOrEqual(limit);
    expect(repairLoneSurrogates(clipped)).toBe(clipped);
    expect(() => JSON.parse(clipped)).not.toThrow();
  }
});

const xPost = (text: string, id = '1900000000000000001'): XPost => ({
  id, text, url: 'https://x.com/example/status/' + id, lang: 'en', handle: 'example', authorId: 'u1',
  createdAt: new Date('2026-12-16T00:00:00Z'), likes: 2, replies: 1, retweets: 0, quotes: 0, views: 10, followers: 20,
  isReply: false, inReplyToId: '', inReplyToUserId: '', conversationId: '', isRetweet: false, isPinned: false,
});

test('fromXPost 只清洗 raw，保留合法 emoji，不静默改写其他字段', () => {
  const original = '**bold** & <tag> \uD83D ' + EMOJI;
  const m = fromXPost(xPost(original), 'brand', 'keyword');
  expect(m.text).toBe(original);
  expect(m.title).toBe('');
  expect(m.author).toBe('example');
  expect(m.url).toBe('https://x.com/example/status/1900000000000000001');
  expect(m.metrics).toEqual({ likes: 2, replies: 1, reposts: 0, views: 10, followers: 20 });
  expect(repairLoneSurrogates(m.raw)).toBe(m.raw);
  const parsed = JSON.parse(m.raw) as { via: string; text: string };
  expect(parsed.via).toBe('glasser');
  expect(parsed.text).toBe('**bold** & <tag> ' + REPLACEMENT + ' ' + EMOJI);
});

test('超长 X raw 在代理对边界截断后仍为合法 JSON，不再留下半截 emoji', () => {
  const contentStart = JSON.stringify({ via: 'glasser', ...xPost('') }).indexOf('"text":"') + '"text":"'.length;
  const ascii = 7999 - contentStart;
  expect(ascii).toBeGreaterThan(0);
  const text = 'a'.repeat(ascii) + EMOJI + 'z'.repeat(32);
  const post = xPost(text);
  const legacy = JSON.stringify({ via: 'glasser', ...post }).slice(0, 8000);
  expect(legacy.endsWith('\uD83D')).toBe(true);
  const m = fromXPost(post, 'brand', 'keyword');
  expect(m.text).toBe(text);
  expect(m.raw.length).toBeLessThanOrEqual(8000);
  expect(repairLoneSurrogates(m.raw)).toBe(m.raw);
  expect(m.raw.endsWith('\uD83D')).toBe(false);
  const parsed = JSON.parse(m.raw) as { via: string; text: string };
  expect(parsed.via).toBe('glasser');
  // 完整 JSON 还要给末尾引号和根对象右括号留位置，因此比旧切片的 8000 个码元再少一个 ASCII 字符。
  expect(parsed.text).toBe('a'.repeat(ascii - 1));
});

test('mentionRow 只在落库副本修复 X raw，其他字段和输入对象保持原样', () => {
  const dirtyRaw = '{"note":"' + EMOJI + '\uD83D"}';
  const m = mention({ platform: 'x', external_id: 'boundary', title: '**title**', text: '原文 ' + EMOJI, author: 'example', raw: dirtyRaw });
  const row = mentionRow(m);
  expect(row.raw).toBe('{"note":"' + EMOJI + REPLACEMENT + '"}');
  expect(row.text).toBe('原文 ' + EMOJI);
  expect(row.title).toBe('**title**');
  expect(row.author).toBe('example');
  expect(row.metrics).toEqual({});
  expect(m.raw).toBe(dirtyRaw);
});

// 2026-12-17 通过 Monid /v1/inspect 取得的脱敏目录子集：仅保留核对合同所需的身份、计价和请求字段声明。
const SEARCH_KEYWORD_INSPECT: CatalogEntry = {
  provider: 'anyapi', endpoint: '/tiktok.search_keyword', tags: ['no-markup'], metrics: { status: 'healthy' },
  price: { type: 'PER_UNIT_MATRIX', amount: { value: 0.0003, currency: 'USD' } },
  input: { body: { required: ['query'], properties: {
    query: { type: 'string' }, cursor: { type: 'string' },
    datePosted: { type: ['integer', 'string'], minimum: 0, default: 0 },
    sortBy: { type: 'string', enum: ['relevance', 'most-liked', 'date-posted'], default: 'relevance' },
    max_cost_usd: { type: 'number' },
  } } },
};

const AD_LIBRARY_INSPECT: CatalogEntry = {
  provider: 'anyapi', endpoint: '/tiktok.ad_library_search', tags: ['no-markup'], metrics: { status: 'stable' },
  price: { type: 'PER_UNIT_MATRIX', amount: { value: 0.0008, currency: 'USD' } },
  input: { body: { properties: {
    advertiserName: { type: 'string', minLength: 1 }, cursor: { type: 'string' },
    days: { type: 'integer', minimum: 1, maximum: 365 }, max_cost_usd: { type: 'number' },
    query: { type: 'string', minLength: 1 }, region: { type: 'string', minLength: 1 },
  } } },
};

test('真实目录的 PER_UNIT_MATRIX 按条端点用核准单价乘 cap 得到金额上限，保留更低请求上限', () => {
  const searchInput = { query: 'industry update', sortBy: 'date-posted', datePosted: 7 };
  const search = purchaseContract('anyapi', '/tiktok.search_keyword', searchInput, 10, SEARCH_KEYWORD_INSPECT);
  expect(search.input).toEqual({ ...searchInput, max_cost_usd: 0.003 });
  expect(search.input).not.toHaveProperty('limit');
  expect(search.maxUsd).toBeCloseTo(0.003, 10);
  expect(searchInput).not.toHaveProperty('max_cost_usd');
  const adsInput = { query: 'D-ID', days: 30 };
  const ads = purchaseContract('anyapi', '/tiktok.ad_library_search', adsInput, 10, AD_LIBRARY_INSPECT);
  expect(ads.input).toEqual({ ...adsInput, max_cost_usd: 0.008 });
  expect(ads.maxUsd).toBeCloseTo(0.008, 10);
  const lower = purchaseContract('anyapi', '/tiktok.search_keyword', { ...searchInput, max_cost_usd: 0.0012 }, 10, SEARCH_KEYWORD_INSPECT);
  expect(lower.input).toMatchObject({ max_cost_usd: 0.0012 });
  expect(lower.maxUsd).toBeCloseTo(0.0012, 10);
  const raised = purchaseContract('anyapi', '/tiktok.search_keyword', { ...searchInput, max_cost_usd: 9 }, 10, SEARCH_KEYWORD_INSPECT);
  expect(raised.input).toMatchObject({ max_cost_usd: 0.003 });
  expect(raised.maxUsd).toBeCloseTo(0.003, 10);
});

test('无法核实金额上限或计费单位时仍闭锁，诊断脱敏且不包含查询原词', () => {
  const properties = { ...SEARCH_KEYWORD_INSPECT.input!.body!.properties };
  delete properties.max_cost_usd;
  const missingCeiling: CatalogEntry = { ...SEARCH_KEYWORD_INSPECT, input: { body: { required: ['query'], properties } } };
  const secret = 'query-must-not-leak-7f3c';
  let caught: unknown;
  try { purchaseContract('anyapi', '/tiktok.search_keyword', { query: secret, sortBy: 'date-posted' }, 10, missingCeiling); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(PurchaseContractError);
  const error = caught as PurchaseContractError;
  expect(error.message).toContain('按条收费的端点无法验证单页上限');
  expect(error.message).toContain('contract=item_ceiling_unverifiable');
  expect(error.message).toContain('billing=PER_UNIT_MATRIX');
  expect(error.message).toContain('limit=absent');
  expect(error.message).toContain('max_cost_usd=absent');
  expect(error.message).not.toContain(secret);
  expect(error.message.length).toBeLessThanOrEqual(200);
  expect(error.diagnostic).toMatchObject({ code: 'item_ceiling_unverifiable', provider: 'anyapi', endpoint: '/tiktok.search_keyword',
    billing: 'PER_UNIT_MATRIX', currency: 'USD', amount: 0.0003, approvedMax: 0.0003, input: 'body', limit: 'absent',
    maxCostUsd: false, requestedLimit: false });
  expect(() => purchaseContract('anyapi', '/tiktok.search_keyword', { query: 'x' }, 10,
    { ...SEARCH_KEYWORD_INSPECT, price: { type: 'PER_CALL', amount: { value: 0.0003, currency: 'USD' } } })).toThrow('按条收费的端点无法验证单页上限');
  expect(() => purchaseContract('anyapi', '/tiktok.search_keyword', { query: 'x' }, 10,
    { ...SEARCH_KEYWORD_INSPECT, price: { type: 'PER_UNIT_MATRIX', amount: { value: 0.0004, currency: 'USD' } } })).toThrow('单价');
});

describe('写入边界与采集上限（隔离 ClickHouse）', () => {
  const name = 'radar_test_monid_hardening';
  let mod: TestingModule, db: ClickHouseService, store: StoreService, cfg: StrategyService, purse: PurseService, monid: MonidCollectService;
  beforeAll(async () => {
    mod = await coreModule(name);
    db = mod.get(ClickHouseService); store = mod.get(StoreService); cfg = mod.get(StrategyService);
    purse = mod.get(PurseService); monid = mod.get(MonidCollectService);
  });
  afterAll(async () => { await db.command('DROP DATABASE IF EXISTS ' + name); await mod.close(); });

  const source = (id: string, endpoint: string, input: Record<string, unknown>, cap = 10): Source => ({
    id, type: 'monid', name: id, enabled: true, dataset: 'leads', cap, product: '', schedule: 'daily', added_by: 'test', added_at: '', note: '',
    params: { provider: 'anyapi', endpoint, platform: 'tiktok', input: JSON.stringify(input) },
  });

  test('整源可写入：截断 emoji 的 X raw、普通 Markdown/emoji 与边界修复的 raw 同批入库', async () => {
    const contentStart = JSON.stringify({ via: 'glasser', ...xPost('') }).indexOf('"text":"') + '"text":"'.length;
    const ascii = 7999 - contentStart;
    const longText = 'a'.repeat(ascii) + EMOJI + 'tail';
    const markdown = '**bold** `code` [link](https://example.org/a?b=1&c=2)\n\\path ' + EMOJI;
    const dirty = mention({ platform: 'x', external_id: 'x-boundary-raw', title: '**raw only**', text: '正文 ' + EMOJI,
      url: 'https://x.com/example/status/3', author: 'example', raw: '{"note":"' + EMOJI + '\uD83D"}',
      published_at: new Date('2026-12-16T00:00:00Z') });
    const inserted = await store.upsertMentions([fromXPost(xPost(longText), 'brand', 'keyword'),
      fromXPost(xPost(markdown, '1900000000000000002'), 'brand', 'keyword'), dirty]);
    expect(inserted).toEqual([3, 3]);
    const rows = await db.query<{ external_id: string; text: string; raw: string; title: string }>(
      'SELECT external_id,text,raw,title FROM ' + name + ".mentions FINAL WHERE platform='x' AND external_id IN ('1900000000000000001','1900000000000000002','x-boundary-raw')");
    expect(rows).toHaveLength(3);
    const byId = new Map(rows.map((row) => [row.external_id, row]));
    const longRow = byId.get('1900000000000000001')!;
    expect(longRow.text).toBe(longText);
    expect(repairLoneSurrogates(longRow.raw)).toBe(longRow.raw);
    expect(JSON.parse(longRow.raw)).toMatchObject({ via: 'glasser', text: 'a'.repeat(ascii - 1) });
    const mdRow = byId.get('1900000000000000002')!;
    expect(mdRow.text).toBe(markdown);
    expect(JSON.parse(mdRow.raw)).toMatchObject({ via: 'glasser', text: markdown });
    const boundaryRow = byId.get('x-boundary-raw')!;
    expect(boundaryRow.title).toBe('**raw only**');
    expect(boundaryRow.text).toBe('正文 ' + EMOJI);
    expect(boundaryRow.raw).toBe('{"note":"' + EMOJI + REPLACEMENT + '"}');
  });

  test('常规采集按真实 PER_UNIT_MATRIX 目录发送 max_cost_usd，预占不超过核准金额并释放', async () => {
    await cfg.set('budget', { ...await cfg.budget(), ...LIMITED_BUDGET }, 'test');
    const calls: { provider: string; endpoint: string; input: Record<string, unknown> }[] = [];
    const held: number[] = [];
    const api: MonidApi = {
      inspect: async (provider, endpoint) => provider === 'anyapi' && endpoint === '/tiktok.search_keyword' ? SEARCH_KEYWORD_INSPECT : AD_LIBRARY_INSPECT,
      run: async (provider, endpoint, input) => {
        calls.push({ provider, endpoint, input }); held.push(purse.inflight('leads'));
        const unit = endpoint === '/tiktok.search_keyword' ? 0.0003 : 0.0008;
        const rows = Array.from({ length: 10 }, (_, i) => ({ id: endpoint + '-' + i, title: 'Public item ' + i,
          text: 'Public copy ' + i, url: 'https://example.org' + endpoint + '/' + i }));
        return { provider, endpoint, id: 'live-shape-' + calls.length, status: 'COMPLETED', http: 200, output: anyapi({ items: rows }),
          charge: unit * rows.length, billing: 'confirmed', error: '' };
      },
    };
    const search = source('tiktok-search-contract', '/tiktok.search_keyword', { query: 'industry update', sortBy: 'date-posted', datePosted: 7 });
    const ads = source('tiktok-ads-contract', '/tiktok.ad_library_search', { query: 'D-ID', days: 30 });
    const result = await monid.runSources([search, ads], api) as { sources: Record<string, any> };
    expect(calls.map((call) => call.provider + ' ' + call.endpoint)).toEqual(['anyapi /tiktok.search_keyword', 'anyapi /tiktok.ad_library_search']);
    expect(calls[0].input).toEqual({ query: 'industry update', sortBy: 'date-posted', datePosted: 7, max_cost_usd: 0.003 });
    expect(calls[1].input).toEqual({ query: 'D-ID', days: 30, max_cost_usd: 0.008 });
    expect(held[0]).toBeCloseTo(0.003, 8); expect(held[1]).toBeCloseTo(0.008, 8);
    expect(result.sources[search.id]).toMatchObject({ got: 10, kept: 10, new: 10, calls: 1, cost: 0.003 });
    expect(result.sources[ads.id]).toMatchObject({ got: 10, kept: 10, new: 10, calls: 1, cost: 0.008 });
    expect(purse.inflight('leads')).toBeCloseTo(0, 8);
    const usage = await db.query<{ source: string; records: number; cost_usd: number | string }>(
      "SELECT source,records,cost_usd FROM " + name + ".usage FINAL WHERE provider='glasser' AND source LIKE 'monid:anyapi/tiktok.%' ORDER BY source");
    expect(usage.map((row) => [row.source, Number(row.records)])).toEqual([
      ['monid:anyapi/tiktok.ad_library_search', 10], ['monid:anyapi/tiktok.search_keyword', 10]]);
    expect(Number(usage[0].cost_usd)).toBeCloseTo(0.008, 8); expect(Number(usage[1].cost_usd)).toBeCloseTo(0.003, 8);
  });

  test('采集中合同不满足时零派发、零费用，错误摘要保留下脱敏诊断', async () => {
    const properties = { ...SEARCH_KEYWORD_INSPECT.input!.body!.properties };
    delete properties.max_cost_usd;
    const missingCeiling: CatalogEntry = { ...SEARCH_KEYWORD_INSPECT, input: { body: { required: ['query'], properties } } };
    const secret = 'query-must-not-leak-7f3c';
    const blocked = source('tiktok-contract-blocked', '/tiktok.search_keyword', { query: secret, sortBy: 'date-posted', datePosted: 7 });
    const run = jest.fn(async (provider: string, endpoint: string): Promise<MonidRun> => ({
      provider, endpoint, id: 'never', status: 'COMPLETED', http: 200, output: {}, charge: 0, billing: 'confirmed', error: '',
    }));
    const api: MonidApi = { inspect: async (provider, endpoint) => ({ ...missingCeiling, provider, endpoint }), run };
    const result = await monid.runSources([blocked], api) as { sources: Record<string, { error?: string }> };
    const error = String(result.sources[blocked.id]?.error ?? '');
    expect(run).not.toHaveBeenCalled();
    expect(error).toContain('按条收费的端点无法验证单页上限');
    expect(error).toContain('contract=item_ceiling_unverifiable');
    expect(error).toContain('billing=PER_UNIT_MATRIX');
    expect(error).toContain('limit=absent');
    expect(error).toContain('max_cost_usd=absent');
    expect(error).not.toContain(secret);
    expect(error.length).toBeLessThanOrEqual(200);
    expect(purse.inflight('leads')).toBeCloseTo(0, 8);
    expect(await db.query("SELECT count() AS n FROM " + name + ".usage FINAL WHERE source_id='" + blocked.id + "'")).toEqual([{ n: 0 }]);
  });
});
