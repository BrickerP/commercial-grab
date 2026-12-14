import type { TestingModule } from '@nestjs/testing';
import type { Source } from '@medo-radar/shared';
import type { Row } from '../src/clickhouse/clickhouse.service';
import { newsWindow } from '../src/collectors/free-sources.service';
import { MONID_ENDPOINTS, monidEndpoint, monidInput, monidMention, monidNext, monidRecords, parseCount, parseWhen, scrubPii, validateMonidSource, type MonidMentionCtx } from '../src/collectors/monid';
import { MonidCollectService } from '../src/collectors/monid.service';
import { StoreService } from '../src/mentions/store.service';
import { sourceKey } from '../src/strategy/strategy.service';
import { FakeGlasser, coreModule } from './helpers';

const NOW = new Date('2026-12-10T08:00:00Z');
const src = (id: string, provider: string, endpoint: string, input: Record<string, unknown>, o: Partial<Source> = {}, extra: Record<string, string> = {}): Source => ({
  id, type: 'monid', name: id, enabled: true, dataset: 'leads', params: { provider, endpoint, input: JSON.stringify(input), platform: 'linkedin', kind: '帖子', ...extra }, product: '', cap: 0, schedule: 'daily', track: 'live_avatar', language: 'en',
  note: '', added_by: '', added_at: '', ...o,
});
const ctx: MonidMentionCtx = { platform: 'linkedin', kind: '帖子', brand: '', keyword: 'livestream host', community: '', lang: 'en', sourceId: 's1', run: 'r1', fallbackUrl: '' };

// 2026-12-10 真实调用拿到的形状（字段取子集，内容改写）
const linkedinPosts = (n: number, from = 0) => ({
  posts: Array.from({ length: n }, (_, i) => ({
    activityUrn: `urn:li:activity:${from + i}`, url: `https://www.linkedin.com/posts/acme_${from + i}`, datePublished: '2026-12-08T10:00:00.000Z',
    description: `We are hiring a livestream host for Shopee. Send CV to hr${i}@acme.co or WhatsApp +62 812-3456-7890`, author: { name: 'Acme Live', url: 'https://www.linkedin.com/company/acme', followers: 1200 },
    likeCount: 5, commentCount: 2, comments: [{ text: 'interested' }], email: 'boss@acme.co', phone_number: '+62 812 0000 0000',
  })), cursor: null,
});
const youtube = { video_results: [{ video_id: 'abc123', title: 'AI live host demo', link: 'https://www.youtube.com/watch?v=abc123', channel: { name: 'Seller Tips', channel_id: 'UC1' }, published_date: '11d ago', views: '41 views' }],
  shorts_results: [{ video_id: 'sh1', title: 'short', link: 'https://www.youtube.com/shorts/sh1', views: '1.2K views' }], pagination: { next_page_token: 'tok2' } };

test('已有策略的 Facebook 与 Indeed 入参在发请求前对齐 Monid 契约，信源身份保持一致', () => {
  const facebook = { query: 'live selling agency', country: 'PH', limit: 20 };
  const fixed = { ...facebook, limit: 15 };
  expect(monidInput(monidEndpoint('litescrape', '/facebook/search-pages')!, facebook)).toEqual({ queryParams: fixed });
  expect(sourceKey(src('old', 'litescrape', '/facebook/search-pages', facebook)))
    .toBe(sourceKey(src('new', 'litescrape', '/facebook/search-pages', fixed)));
  expect(monidInput(monidEndpoint('litescrape', '/indeed/search')!, { q: 'video producer', country: 'tw' }))
    .toEqual({ queryParams: { q: 'video producer', country: 'TW' } });
});

describe('Monid 端点：白名单与禁用', () => {
  test('白名单里的端点都有单价与计费方式；ContactOut、Apollo、联系方式反查类一律拒绝', () => {
    expect(MONID_ENDPOINTS.every((e) => e.price > 0 && (e.per === 'call' || e.per === 'item'))).toBe(true);
    expect(monidEndpoint('scrapecreators', '/linkedin/search-posts')).toMatchObject({ price: 0.00188, per: 'call' });
    const base = { cap: 10, params: { input: '{}', platform: 'linkedin' } };
    expect(validateMonidSource({ ...base, params: { ...base.params, provider: 'contactout', endpoint: '/linkedin/profile' } })).toContain('个人联系方式');
    expect(validateMonidSource({ ...base, params: { ...base.params, provider: 'apollo', endpoint: '/people/match' } })).toContain('个人联系方式');
    expect(validateMonidSource({ ...base, params: { ...base.params, provider: 'litescrape', endpoint: '/linkedin/email-finder' } })).toContain('个人联系方式');
    expect(validateMonidSource({ ...base, params: { ...base.params, provider: 'litescrape', endpoint: '/instagram/profile' } })).toContain('白名单');
    expect(validateMonidSource({ ...base, params: { ...base.params, provider: 'litescrape', endpoint: '/youtube/search', input: 'not json' } })).not.toBe(null);
    expect(validateMonidSource({ ...base, params: { ...base.params, provider: 'litescrape', endpoint: '/youtube/search', platform: 'YouTube!' } })).not.toBe(null);
    expect(validateMonidSource({ ...base, params: { ...base.params, provider: 'litescrape', endpoint: '/youtube/search' } })).toBe(null);
  });

  test('按条计费的端点必须设 cap；LinkedIn 个人资料 cap 不能超过每天 300', () => {
    const p = (provider: string, endpoint: string) => ({ provider, endpoint, input: '{"query":"x"}', platform: 'tiktok' });
    expect(validateMonidSource({ cap: 0, params: p('anyapi', '/tiktok.search_keyword') })).toContain('cap');
    expect(validateMonidSource({ cap: 20, params: p('anyapi', '/tiktok.search_keyword') })).toBe(null);
    expect(validateMonidSource({ cap: 0, params: p('scrapecreators', '/linkedin/profile') })).not.toBe(null);
    expect(validateMonidSource({ cap: 301, params: p('scrapecreators', '/linkedin/profile') })).not.toBe(null);
    expect(validateMonidSource({ cap: 300, params: p('scrapecreators', '/linkedin/profile') })).toBe(null);
  });
});

describe('Monid 端点：入参、翻页与规整', () => {
  test('查询参数类端点包成 queryParams（ScrapeCreators 由客户端包）；条数参数夹在端点允许的范围里；回灌按天数改写时间窗', () => {
    const yt = monidEndpoint('litescrape', '/youtube/search')!;
    expect(monidInput(yt, { q: 'ai live' })).toEqual({ queryParams: { q: 'ai live' } });
    expect(monidInput(yt, { q: 'ai live' }, { cursor: 'tok2' })).toEqual({ queryParams: { page_token: 'tok2' } });   // 下一页只带游标
    expect(monidInput(yt, { q: 'ai live', upload_date: 'this_week' }, { windowDays: 30 })).toMatchObject({ queryParams: { upload_date: 'this_month' } });
    const sc = monidEndpoint('scrapecreators', '/linkedin/search-posts')!;
    expect(monidInput(sc, { query: 'x', date_posted: 'last-day' }, { cursor: 'c2', windowDays: 30 })).toEqual({ query: 'x', date_posted: 'last-month', cursor: 'c2' });
    expect(monidInput(monidEndpoint('anyapi', '/g2.reviews')!, { product: 'heygen' }, { limit: 5 })).toMatchObject({ product: 'heygen', limit: 50 });   // G2 最少 50 条
    expect(monidInput(monidEndpoint('litescrape', '/linkedin/company-posts')!, { company: 'heygen' }, { limit: 99 })).toEqual({ queryParams: { company: 'heygen', limit: 20 } });
    expect(monidInput(monidEndpoint('anyapi', '/trustpilot.reviews')!, { company: 'heygen.com' }, { windowDays: 30 })).toMatchObject({ sortBy: 'recent', startDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  });

  test('下一页游标：返回体里的 next_page_token / cursor；页码类按页加一', () => {
    expect(monidNext(monidEndpoint('litescrape', '/youtube/search')!, youtube, undefined)).toBe('tok2');
    expect(monidNext(monidEndpoint('scrapecreators', '/linkedin/search-posts')!, linkedinPosts(1), undefined)).toBeUndefined();
    const google = monidEndpoint('anyapi', '/google.search')!;
    const full = { data: { results: Array.from({ length: 10 }, () => ({ title: 'video' })), nextCursor: 'page2' } };
    expect(monidNext(google, full, undefined)).toBe(2);
    expect(monidNext(google, full, 2)).toBe(3);
    expect(monidNext(google, { data: { results: [{ title: 'one' }], nextCursor: 'page2' } }, 1)).toBeUndefined();
    expect(monidNext(google, { data: { results: full.data.results } }, 1)).toBeUndefined();
  });

  test('只收公开网页与招聘正文，保留查询成本上限和真实时间窗', () => {
    const jobs = monidEndpoint('crawl4ai', '/linkedin/jobs')!;
    const search = monidEndpoint('anyapi', '/google.search')!;
    expect(monidInput(jobs, { query: 'video editor' }, { windowDays: 10, limit: 12 })).toEqual({ query: 'video editor', posted: 'month', limit: 12 });
    expect(monidInput(search, { query: 'video' }, { windowDays: 7 })).toEqual({ query: 'video', timeframe: '7d', limit: 10, requireDirectLinks: true, max_cost_usd: 0.0009 });
    const row = { title: 'Video Editor', job_id: 'abc', company: 'Shop', posted_on: '2026-12-14', url: 'https://example.org/jobs/abc' };
    expect(monidMention({ title: 'redirect', link: 'https://www.google.com/goto?url=unverified' },
      { platform: 'web', kind: '采购', brand: '', keyword: 'video', community: '', lang: 'en', sourceId: 's', run: 'r', fallbackUrl: '' })).toBeNull();
    expect(monidRecords({ rows: [row], data: { meta: { warnings: ['hint'] }, recipe: 'jobs' } })).toEqual([row]);
    expect(monidRecords({ data: { results: [row], relatedSearches: [{ title: 'other' }] } })).toEqual([row]);
  });

  test('找结果数组：LinkedIn 帖子在 posts，YouTube 视频与短视频合并；AnyAPI 包在 output.data 里', () => {
    expect(monidRecords(linkedinPosts(3))).toHaveLength(3);
    expect(monidRecords(youtube).map((r) => r.video_id)).toEqual(['abc123', 'sh1']);
    expect(monidRecords({ output: { data: { items: [{ id: 'a' }, { id: 'b' }] } } })).toHaveLength(2);
    expect(monidRecords({ deep: { list: [{ id: 1, title: 'x' }, { id: 2, title: 'y' }] } })).toHaveLength(2);
  });

  test('规整成 Mention：链接、id、作者、时间、互动数都取到；邮箱与电话字段删掉，正文里的也打码', () => {
    const [li] = monidRecords(linkedinPosts(1));
    const m = monidMention(li, ctx, NOW)!;
    expect(m).toMatchObject({ platform: 'linkedin', external_id: 'urn:li:activity:0', url: 'https://www.linkedin.com/posts/acme_0', author: 'Acme Live', kind: '帖子', lang: 'en' });
    expect(m.metrics).toMatchObject({ likes: 5, comments: 2, followers: 1200 });
    expect(m.published_at.toISOString()).toBe('2026-12-08T10:00:00.000Z');
    for (const s of [m.text, m.raw]) { expect(s).not.toMatch(/@acme\.co/); expect(s).not.toMatch(/812/); }
    expect(JSON.parse(m.raw)).not.toHaveProperty('email');
    expect(JSON.parse(m.raw)).not.toHaveProperty('phone_number');
    const y = monidMention(monidRecords(youtube)[0], { ...ctx, platform: 'youtube' }, NOW)!;
    expect(y).toMatchObject({ external_id: 'abc123', url: 'https://www.youtube.com/watch?v=abc123', author: 'Seller Tips', author_id: 'UC1', metrics: { views: 41 } });
    expect(y.published_at.toISOString().slice(0, 10)).toBe('2026-11-29');
    expect(monidMention({}, ctx, NOW)).toBe(null);
  });

  test('相对时间与计数：未来时间与过老的年份不认', () => {
    expect(parseWhen('5d ago', NOW)!.toISOString().slice(0, 10)).toBe('2026-12-05');
    expect(parseWhen('1mo ago', NOW)!.getTime()).toBeLessThan(NOW.getTime());
    expect(parseWhen('2030-01-01', NOW)).toBe(null);
    expect(parseWhen('1990-01-01', NOW)).toBe(null);
    expect([parseCount('1.2K views'), parseCount('41 views'), parseCount(7)]).toEqual([1200, 41, 7]);
    expect(scrubPii({ a: { contact_info: 'x', mobile: '1', note: 'mail me a@b.co' } })).toEqual({ a: { note: 'mail me [邮箱已隐去]' } });
  });

  test('Google News 订阅的时间窗按回灌天数改写，别的地址不动', () => {
    const u = `https://news.google.com/rss/search?q=${encodeURIComponent('"AI live streaming" when:7d')}&hl=en-US&gl=US&ceid=US:en`;
    expect(new URL(newsWindow(u, 30)).searchParams.get('q')).toBe('"AI live streaming" when:30d');
    expect(new URL(newsWindow('https://news.google.com/rss/search?q=heygen&hl=en-US', 30)).searchParams.get('q')).toBe('heygen when:30d');
    expect(newsWindow('https://www.tavus.io/blog', 30)).toBe('https://www.tavus.io/blog');
  });
});

describe('Monid 采集（库）', () => {
  let mod: TestingModule;
  let store: StoreService, monid: MonidCollectService;
  beforeAll(async () => { mod = await coreModule('radar_test_monid'); store = mod.get(StoreService); monid = mod.get(MonidCollectService); });
  afterAll(async () => { await mod.close(); });

  test('按 cap 截断、按 id 去重入库，费用按每次 Run 实收记到 usage；不合规的源直接报错不调用', async () => {
    const api = new FakeGlasser((_p, _e, input) => (input.cursor === 'c2' ? { ...linkedinPosts(5, 5), cursor: null } : { ...linkedinPosts(5), cursor: 'c2' }), 0.00188);
    const s = src('mon-li', 'scrapecreators', '/linkedin/search-posts', { query: 'livestream host', date_posted: 'last-day' }, { cap: 7 });
    const bad = src('mon-bad', 'apollo', '/people/search', {}, { cap: 5 });
    const r = await monid.runSources([s, bad], api) as any;
    expect(r.sources[s.id]).toMatchObject({ got: 10, kept: 7, new: 7, calls: 2 });
    expect(r.sources[bad.id].error).toContain('个人联系方式');
    expect(api.calls.every((c) => c.provider === 'scrapecreators')).toBe(true);
    const rows = await store.db.query<Row>(`SELECT external_id, text, kind, platform FROM ${store.d}.mentions FINAL WHERE source_id = '${s.id}' ORDER BY external_id`);
    expect(rows).toHaveLength(7);
    expect(rows.every((x) => x.kind === '帖子' && x.platform === 'linkedin' && !String(x.text).includes('@acme.co'))).toBe(true);
    const usage = await store.db.query<Row>(`SELECT source, records, cost_usd, dataset FROM ${store.d}.usage FINAL WHERE source_id = '${s.id}'`);
    expect(usage.map((u) => [u.source, Number(u.records), u.dataset])).toEqual([['monid:scrapecreators/linkedin/search-posts', 7, 'leads']]);
    expect(Number(usage[0].cost_usd)).toBeCloseTo(0.00376, 6);
    // 再跑一轮：都入过库，新增 0
    const r2 = await monid.runSources([s], new FakeGlasser(() => linkedinPosts(5))) as any;
    expect(r2.sources[s.id]).toMatchObject({ kept: 5, new: 0 });
  });

  test('官方公司帖子记成 official；回灌放大条数上限、带上时间窗；第一页就失败的记错误', async () => {
    const off = src('mon-co', 'litescrape', '/linkedin/company-posts', { company: 'heygen', limit: 20 }, { cap: 20, dataset: 'product_intel', product: 'heygen' }, { official: '1' });
    await monid.runSources([off], new FakeGlasser(() => linkedinPosts(2, 100)));
    expect(await store.db.query<Row>(`SELECT DISTINCT kind FROM ${store.d}.mentions FINAL WHERE source_id = '${off.id}'`)).toEqual([{ kind: 'official' }]);
    expect(MonidCollectService.limitOf(off, 5, false)).toBe(5);
    expect(MonidCollectService.limitOf(off, undefined, true)).toBe(200);
    const yt = src('mon-yt', 'litescrape', '/youtube/search', { q: 'ai live host', upload_date: 'this_week' }, {}, { platform: 'youtube' });
    const api = new FakeGlasser(() => youtube);
    await monid.runSources([yt], api, { backfillDays: 30 });
    expect(api.calls[0].input).toMatchObject({ queryParams: { q: 'ai live host', upload_date: 'this_month' } });
    const fail = await monid.runSources([{ ...yt, id: 'mon-yt-fail' }], new FakeGlasser(() => ({ http: 500 }))) as any;
    expect(fail.sources['mon-yt-fail'].error).toContain('/youtube/search');
  });
});
