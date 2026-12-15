import type { LlmService } from '../src/llm/llm.service';
import type { TestingModule } from '@nestjs/testing';
import { coreModule, FakeLlm } from './helpers';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { extractEntries, extractJsonReleases, extractMarkdownEntries } from '../src/collectors/free-sources.service';
import { periodOf } from '../src/digest/digest.service';
import { sourceErrors, stepErrors } from '../src/analytics/analytics.service';
import { RateLimiter } from '../src/common/rate-limit';
import { stripTags } from '../src/common/util';
import { decodeEntities, type Topic } from '@medo-radar/shared';
import { xQuery } from '../src/collectors/x.service';
import { capImpact, isAdSource, isOfficialSource, LabelBatchSchema, LabelingService, RULE_MODEL, RULE_RELEASE_NOISE_MODEL, rulePrefilter, termIn, toLabel } from '../src/labeling/labeling.service';
import { HOT_MIN_REACH, TRACKS, VALUE_MIN, DEFAULT_TRACK, PRODUCT_TIERS, trackOf, type Track, queryClauses, reachScore, valueScore } from '@medo-radar/shared';
import { AMBIGUOUS_NAMES, DEFAULT_BUDGET, DEFAULT_PRODUCTS, DEFAULT_SOURCES, SEED_BATCHES, WIZSTAR_SOURCES } from '../src/strategy/defaults';
import { SourceSchema, sourceKey, validateSource, withTracks } from '../src/strategy/strategy.service';
import { monidEndpoint } from '../src/collectors/monid';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { StrategyService } from '../src/strategy/strategy.service';
import { TasksService } from '../src/tasks/tasks.service';
import { bigrams, mergeGate, namedProducts, productTerms, recallCandidates, similarity, TopicsService } from '../src/topics/topics.service';

test('归因：官方与官方广告由抓取方式决定，推广帖只有推广叙事算情报，没人看的个人帖影响力封顶', () => {
  expect(isOfficialSource({ platform: 'x', source_id: 'x_account-003' })).toBe(true);
  expect(isOfficialSource({ platform: 'changelog', source_id: '' })).toBe(true);
  expect(isOfficialSource({ platform: 'x', source_id: 'x_search-001' })).toBe(false);
  const item = (over: Record<string, unknown>) => LabelBatchSchema.parse({ items: [{ id: 'x:1', relevant: true, useful: true, brand: 'heygen', signal_type: '用户正反馈', topic: 't', impact: 6, ...over }] }).items[0];
  const aliases = new Map([['heygen', 'heygen']]);
  // 模型说是官方，但抓取方式证明不了：降为 user；800 粉 3 赞的帖子 impact 6 被压到 3
  const u = toLabel(item({ source_role: 'official' }), { platform: 'x', external_id: '1', source_id: 'x_search-001', metrics: { followers: 800, likes: 3 } }, aliases, 'm', 'v');
  expect(u).toMatchObject({ source_role: 'user', impact: 3, useful: true });
  // 官方账号源：不管模型怎么判都是 official，影响力不封顶
  const o = toLabel(item({ source_role: 'user' }), { platform: 'x', external_id: '2', source_id: 'x_account-001', metrics: {} }, aliases, 'm', 'v');
  expect(o).toMatchObject({ source_role: 'official', impact: 6 });
  // 推广帖：不是推广叙事的 useful 强制为 false，也就不会有 topic；讲卖点的推广帖留作推广叙事
  const p = toLabel(item({ source_role: 'promo' }), { platform: 'x', external_id: '3', source_id: 'x_search-001', metrics: { followers: 90000, likes: 900 } }, aliases, 'm', 'v');
  expect(p).toMatchObject({ source_role: 'promo', useful: false, topic: '' });
  expect(toLabel(item({ source_role: 'promo', signal_type: '推广叙事' }), { platform: 'x', external_id: '4', source_id: 'x_search-001', metrics: {} }, aliases, 'm', 'v')).toMatchObject({ source_role: 'promo', useful: true, topic: 't' });
  // 广告库来的是官方广告，模型判什么都不改，影响力不封顶；别处的内容模型判 ad 也照收（只在送检时标出处）
  expect(isAdSource({ source_id: 'ugc_ads-heygen' })).toBe(true); expect(isAdSource({ source_id: 'x_search-001' })).toBe(false);
  const ad = toLabel(item({ source_role: 'user', signal_type: '推广叙事' }), { platform: 'meta_ads', external_id: '5', source_id: 'ugc_ads-heygen', metrics: {} }, aliases, 'm', 'v');
  expect(ad).toMatchObject({ source_role: 'ad', impact: 6, useful: true });
  expect(capImpact(8, 'ad', 0)).toBe(8);
  expect(capImpact(8, 'user', 2)).toBe(5); expect(capImpact(8, 'user', 4)).toBe(8); expect(capImpact(8, 'media', 0)).toBe(8);
});

test('候选召回：换序改写也能找回同一个话题，字面无关的不进候选', () => {
  const topics = [
    { topic_id: 'domain', title: '自定义域名绑定', description: '用户想把自己的域名绑到生成的应用上', products: ['lovable'] },
    { topic_id: 'credits', title: 'AI 工具额度消耗过快', description: '积分烧得太快', products: ['replit'] },
    { topic_id: 'white', title: '部署后页面白屏', description: '', products: ['bolt'] },
  ];
  const grams = new Map(topics.map((t) => [t.topic_id, bigrams(`${t.title} ${t.description}`)]));
  expect(similarity(bigrams('绑定自己的域名'), grams.get('domain')!)).toBeGreaterThan(similarity(bigrams('绑定自己的域名'), grams.get('credits')!));
  expect(recallCandidates({ topic: '能不能绑定自己的域名', summary: '想绑域名', products: ['lovable'] }, topics, grams).map((t) => t.topic_id)[0]).toBe('domain');
  expect(recallCandidates({ topic: '希望支持暗色模式', summary: '夜间主题', products: [] }, topics, grams)).toEqual([]);
});

test('热度分按数量级分档，价值分低于阈值的不进首页', () => {
  expect(reachScore('x', { followers: 800, likes: 3 })).toBe(0);
  expect(reachScore('x', { followers: 50_000, likes: 40 })).toBe(3);
  expect(reachScore('x', { followers: 2_000_000, likes: 5000, reposts: 900 })).toBe(6);
  expect(reachScore('reddit', { upvotes: 60, comments: 20 })).toBe(4);
  expect(reachScore('feed', {})).toBe(0);
  expect(HOT_MIN_REACH).toBe(3);
  // 单人无传播的用户帖刚好在线下；官方发版在线上
  expect(valueScore({ useful: true, impact: 3, reach: 0, source_role: 'user' })).toBeLessThan(VALUE_MIN);
  expect(valueScore({ useful: true, impact: 6, reach: 0, source_role: 'official', module: '定价与套餐' })).toBe(9);
  expect(valueScore({ useful: true, impact: 9, reach: 6, source_role: 'promo' })).toBe(0);
  expect(valueScore({ useful: true, impact: 6, reach: 0, source_role: 'ad' })).toBe(valueScore({ useful: true, impact: 6, reach: 0, source_role: 'media' }));
});

test('赛道：名单内的产品落在它挂的赛道里，名单外的用模型判的，判不出归其他虚拟人；价值分不按赛道加权', () => {
  const byName = new Map<string, readonly Track[]>([['heygen', ['avatar_video', 'realtime_avatar', 'live_avatar']], ['kling', ['video_gen']]]);
  expect(trackOf('heygen', 'realtime_avatar', byName)).toBe('realtime_avatar');   // 多赛道产品：模型判的赛道在它挂的范围内就用
  expect(trackOf('heygen', 'video_gen', byName)).toBe('avatar_video');            // 超出范围回到主赛道
  expect(trackOf('kling', 'live_avatar', byName)).toBe('video_gen');
  expect(trackOf('other', 'other_virtual', byName)).toBe('other_virtual');
  expect(trackOf('industry', 'live_avatar', byName)).toBe('live_avatar');
  expect(trackOf('other', '', byName)).toBe(DEFAULT_TRACK);
  expect(trackOf('other', 'app_builder', byName)).toBe(DEFAULT_TRACK);            // 改版前的旧赛道
  const same = { useful: true, impact: 4, reach: 2, source_role: 'user' };
  expect(valueScore({ ...same, wizstar: true })).toBe(valueScore(same) + 2);      // 只有谈到 Wizstar 自家的加分
});

test('出厂竞品名单：Wizstar 是唯一的自家产品，固定竞品 15 个，主赛道排在赛道第一位，slug 与别名不重复', () => {
  const own = DEFAULT_PRODUCTS.filter((p) => p.is_own);
  expect(own.map((p) => p.name)).toEqual(['wizstar']);
  expect(DEFAULT_PRODUCTS.filter((p) => !p.is_own && p.tier === 'fixed')).toHaveLength(15);
  expect(DEFAULT_PRODUCTS.every((p) => PRODUCT_TIERS.includes(p.tier) && p.tier !== 'newcomer')).toBe(true);
  expect(new Set(DEFAULT_PRODUCTS.map((p) => p.name)).size).toBe(DEFAULT_PRODUCTS.length);
  for (const p of DEFAULT_PRODUCTS) {
    expect(p.tracks[0]).toBe(p.track);
    expect(new Set(p.tracks).size).toBe(p.tracks.length);
    expect(p.website === '' || new URL(p.website).protocol === 'https:').toBe(true);
    expect(p.website || p.note).toBeTruthy();                                      // 官网查不到的要在备注里说明
  }
  // 一个别名只指向一个产品，否则归属会随名单顺序漂移
  const owner = new Map<string, string>();
  for (const p of DEFAULT_PRODUCTS) for (const a of [p.name, ...p.aliases].map((x) => x.toLowerCase())) {
    expect([undefined, p.name]).toContain(owner.get(a));
    owner.set(a, p.name);
  }
  // 前四条重点赛道都有固定竞品
  for (const tr of TRACKS.filter((t) => t !== 'other_virtual')) expect(DEFAULT_PRODUCTS.some((p) => p.tier === 'fixed' && !p.is_own && p.tracks.includes(tr))).toBe(true);
  expect([...AMBIGUOUS_NAMES].every((n) => owner.has(n))).toBe(true);
});

test('出厂信息源（Wizstar）：id 唯一且合规、过校验，页面与订阅源都是公网 https 地址，同一个地址 / 账号 / 端点入参不重复登记', () => {
  expect(DEFAULT_SOURCES.length).toBeGreaterThanOrEqual(WIZSTAR_SOURCES.length);
  expect(SEED_BATCHES.map((b) => b.id)).toEqual(['2026-12-wizstar', '2026-12-wizstar-b2b-demand', '2026-12-wizstar-buyers']);
  expect(new Set(WIZSTAR_SOURCES.map((s) => s.id)).size).toBe(WIZSTAR_SOURCES.length);
  expect(new Set(WIZSTAR_SOURCES.map(sourceKey)).size).toBe(WIZSTAR_SOURCES.length);
  for (const s of WIZSTAR_SOURCES) {
    expect(s.id).toMatch(/^[a-z0-9][a-z0-9_-]{0,60}$/);
    expect(SourceSchema.safeParse(s).success).toBe(true);
    expect([s.id, validateSource(s)]).toEqual([s.id, null]);
    if (s.type === 'feed' || s.type === 'changelog') expect(new URL(s.params.url).protocol === 'https:').toBe(true);
    // 按条计费的 Monid 源都设了 cap
    if (s.type === 'monid' && monidEndpoint(s.params.provider, s.params.endpoint)?.per === 'item') expect(s.cap).toBeGreaterThan(0);
  }
});

test('非直播 B 端招聘与采购源按本地市场成对上线，已有策略只补这个批次', () => {
  const batch = SEED_BATCHES.find((b) => b.id === '2026-12-wizstar-b2b-demand')!;
  expect(batch.products).toBe(false);
  const tracks = ['realtime_avatar', 'avatar_video', 'video_gen'];
  for (const track of tracks) {
    const sources = batch.sources.filter((s) => s.track === track);
    expect(sources).toHaveLength(12);
    expect(sources.every((s) => s.dataset === 'leads' && s.schedule === 'daily')).toBe(true);
    for (const [language, country] of [['id', 'ID'], ['th', 'TH'], ['vi', 'VN'], ['en', 'PH'], ['ms', 'MY'], ['zh-TW', 'TW']]) {
      const pair = sources.filter((s) => s.language === language);
      expect(pair.map((s) => s.params.kind)).toEqual(['招聘', '采购']);
      expect(JSON.parse(pair[0].params.input)).toMatchObject({ country, q: expect.any(String) });
      expect(pair[1].params).toMatchObject({ provider: 'anyapi', endpoint: '/google.search' });
      expect(JSON.parse(pair[1].params.input)).toMatchObject({ gl: country.toLowerCase(), hl: language.slice(0, 2), query: expect.any(String), timeframe: '7d' });
    }
  }
});

test('出厂信源覆盖 PRD「信源」两张表：线索与产品情报分开放，社区类每天 4 轮，官网与政策页带 role', () => {
  const of = (f: (s: (typeof WIZSTAR_SOURCES)[number]) => boolean) => WIZSTAR_SOURCES.filter(f);
  const ep = (provider: string, endpoint: string) => of((s) => s.type === 'monid' && s.params.provider === provider && s.params.endpoint === endpoint);
  expect(new Set(WIZSTAR_SOURCES.map((s) => s.dataset))).toEqual(new Set(['product_intel', 'leads']));
  expect(new Set(WIZSTAR_SOURCES.map((s) => s.schedule))).toEqual(new Set(['daily', 'community']));
  expect(of((s) => s.type.startsWith('reddit_')).every((s) => s.schedule === 'community')).toBe(true);
  expect(ep('anyapi', '/facebook.group_posts').every((s) => s.schedule === 'community' && s.dataset === 'leads')).toBe(true);
  // 竞品与行业
  for (const [p, e] of [['litescrape', '/linkedin/company'], ['litescrape', '/linkedin/company-posts'], ['litescrape', '/youtube/search'], ['anyapi', '/tiktok.search_keyword'], ['anyapi', '/g2.reviews'], ['anyapi', '/capterra.reviews'],
    ['anyapi', '/trustpilot.reviews'], ['litescrape', '/app-store/reviews'], ['litescrape', '/google-play/reviews'], ['anyapi', '/tiktok.ad_library_search'], ['everyinfra', '/tiktok/top_ads'], ['mrscraper', '/gpt/web-search'], ['mrscraper', '/google/ai-mode']])
    expect([p, e, ep(p, e).some((s) => s.dataset === 'product_intel')]).toEqual([p, e, true]);
  expect(of((s) => s.type === 'x_account').length).toBeGreaterThanOrEqual(10);
  expect(of((s) => s.type === 'hn_query').length).toBeGreaterThanOrEqual(5);
  expect(of((s) => s.type === 'producthunt')).toHaveLength(1);
  const news = of((s) => s.type === 'feed' && s.params.url.startsWith('https://news.google.com/'));
  expect(new Set(news.map((s) => s.language))).toEqual(new Set(['en', 'id', 'vi', 'th', 'zh-TW', 'ms', 'zh-CN']));
  expect(of((s) => s.params.role === 'policy').length).toBeGreaterThanOrEqual(7);
  expect(of((s) => s.params.role === 'wizstar_official').every((s) => s.type === 'changelog' && s.product === 'wizstar' && s.params.url.startsWith('https://www.wizstar.com/'))).toBe(true);
  expect(of((s) => s.params.role === 'wizstar_official').some((s) => s.params.url.endsWith('/sitemap.xml'))).toBe(true);
  // 目标用户与线索
  for (const [p, e] of [['scrapecreators', '/linkedin/search-posts'], ['anyapi', '/facebook.group_posts'], ['litescrape', '/facebook/search-pages'], ['crawl4ai', '/linkedin/jobs'], ['litescrape', '/indeed/search'],
    ['serpapi', '/google/jobs'], ['anyapi', '/google.search'], ['clutch', '/search_companies']])
    expect([p, e, ep(p, e).length > 0 && ep(p, e).every((s) => s.dataset === 'leads')]).toEqual([p, e, true]);
  expect(new Set(ep('scrapecreators', '/linkedin/search-posts').map((s) => s.language)).size).toBeGreaterThanOrEqual(5);
  expect(ep('anyapi', '/google.search').some((s) => s.params.input.includes('site:kaskus.co.id')) && ep('anyapi', '/google.search').some((s) => s.params.input.includes('site:pantip.com'))).toBe(true);
  expect(of((s) => s.dataset === 'leads' && s.type === 'reddit_subreddit').map((s) => s.params.subreddit)).toEqual(expect.arrayContaining(['TikTokshop', 'Shopee']));
  expect(of((s) => s.dataset === 'leads' && s.type === 'changelog').some((s) => s.params.url.includes('partner.tiktokshop.com'))).toBe(true);
  // 返回个人联系方式的端点、按线索查的端点不配固定源
  expect(of((s) => s.type === 'monid' && /contactout|apollo|\/linkedin\/profile|datalegion/.test(`${s.params.provider}${s.params.endpoint}`))).toEqual([]);
});

test('存下来的产品：主赛道补进全部赛道并排在第一位，重复的去掉', () => {
  const base = { name: 'heygen', label: 'HeyGen', is_own: false, enabled: true, tier: 'fixed' as const, aliases: [], website: '', note: '' };
  expect(withTracks({ ...base, track: 'avatar_video', tracks: [] }).tracks).toEqual(['avatar_video']);
  expect(withTracks({ ...base, track: 'realtime_avatar', tracks: ['avatar_video', 'realtime_avatar', 'avatar_video'] }).tracks).toEqual(['realtime_avatar', 'avatar_video']);
});

test('label schema is lenient and toLabel maps aliases', () => {
  const parsed = LabelBatchSchema.parse({ items: [
    { id: 'x:1', relevant: true, useful: true, why_useful: '提了具体需求', brand: 'Lovable.dev', products: ['Lovable', 'softgen'], sentiment: 'angry', signal_type: '乱写', topic: '希望支持自定义域名', module: '定价与套餐', impact: '7', summary_zh: 'x'.repeat(200) },
    { id: 'x:2', relevant: false },
  ] });
  const aliases = new Map([['lovable', 'lovable'], ['lovable.dev', 'lovable']]);
  const a = toLabel(parsed.items[0], { platform: 'x', external_id: '1' }, aliases, 'm', 'v');
  expect(a).toMatchObject({ brand: 'lovable', products: ['lovable', 'softgen'], sentiment: 'neutral', signal_type: '其他', useful: true, impact: 2, module: '定价与套餐' });
  expect(a.topic).toBe(''); // 其他 类型不归并
  expect(a.summary_zh).toHaveLength(160);
  const b = toLabel(parsed.items[1], { platform: 'x', external_id: '2' }, aliases, 'm', 'v');
  expect(b).toMatchObject({ relevant: false, useful: false, brand: 'other', signal_type: '', module: '' });
  const c = toLabel(LabelBatchSchema.parse({ items: [{ id: 'r:3', relevant: true, useful: true, brand: 'other', products: [], signal_type: '用户卡点', topic: '部署后白屏', impact: 5 }] }).items[0], { platform: 'r', external_id: '3' }, aliases, 'm', 'v');
  expect(c.topic).toBe('部署后白屏'); expect(c.brand).toBe('other');
});

test('rulePrefilter only drops noisy platforms without terms', () => {
  const rows = [
    { platform: 'reddit', external_id: 'a', title: 'My cat', text: 'cute', community: 'cats' },
    { platform: 'reddit', external_id: 'b', title: 'Which AI app builder?', text: '', community: 'nocode' },
    { platform: 'feed', external_id: 'c', title: 'Cooking', text: '', community: '' },
    { platform: 'x', external_id: 'd', title: '', text: 'random', community: '' },
    { platform: 'changelog', external_id: 'e', title: 'v1.2', text: '', community: '' },
    { platform: 'reddit_comment', external_id: 'f', title: '', text: 'same here, deploy broke', community: 'lovable' },
  ];
  const [keep, rules] = rulePrefilter(rows, ['app builder', 'lovable']);
  expect(keep.map((r) => r.external_id)).toEqual(['b', 'd', 'e', 'f']);
  expect(new Set(rules.map((r) => r.external_id))).toEqual(new Set(['a', 'c'])); expect(rules.every((r) => r.model === RULE_MODEL && !r.relevant)).toBe(true);
});

test('更新页与订阅源里的预发布 / 子包版本直接记规则标签（相关但无用），正式版本照常送模型', () => {
  const rows = [
    { platform: 'changelog', external_id: 'n1', title: 'desktop-nightly-20261016020842', text: '', community: '', brand_hint: 'cline' },
    { platform: 'feed', external_id: 'n2', title: '@ai-sdk/xai@5.0.23', text: '', community: '', brand_hint: '' },
    { platform: 'changelog', external_id: 'ok', title: 'v1.24.3', text: '', community: '', brand_hint: 'zed' },
    { platform: 'x', external_id: 'x1', title: '', text: 'v2.0.0-beta.1 is out', community: '', brand_hint: '' },
  ];
  const [keep, rules] = rulePrefilter(rows, ['agent']);
  expect(keep.map((r) => r.external_id)).toEqual(['ok', 'x1']);
  expect(rules.map((r) => [r.external_id, r.model, r.relevant, r.useful, r.brand])).toEqual([['n1', RULE_RELEASE_NOISE_MODEL, true, false, 'cline'], ['n2', RULE_RELEASE_NOISE_MODEL, true, false, 'other']]);
});

test('xQuery adds retweet / reply filters', () => {
  const s = { id: 's', type: 'x_search', name: '', enabled: true, dataset: 'product_intel', params: { query: '(bolt.new OR @boltdotnew)' }, product: 'bolt', cap: 60, schedule: 'daily', note: '', added_by: '', added_at: '' } as const;
  expect(xQuery(s, false)).toBe('((bolt.new OR @boltdotnew)) -is:retweet -is:reply');
  expect(xQuery(s, true)).toBe('((bolt.new OR @boltdotnew)) -is:retweet');
  expect(xQuery({ ...s, dataset: 'leads' }, false)).toBe('((bolt.new OR @boltdotnew)) -is:retweet');
  // 源查询整体裹括号：不裹的话追加的过滤器只绑最后一个 OR 分支
  expect(xQuery({ ...s, params: { query: 'a OR b' } }, false)).toBe('(a OR b) -is:retweet -is:reply');
  // 官号不过滤 reply：官方公告常是线程，第二条起都算 reply，取回来之后再按 keepAccountPost 筛
  expect(xQuery({ ...s, type: 'x_account', params: { handle: 'v0' } }, false)).toBe('(from:v0 -is:retweet)');
});

test('查询按 OR 子句拆开，过滤器不算子句', () => {
  expect(queryClauses('("ai app builder" OR "no-code ai" OR app generator) -is:reply')).toEqual(['ai app builder', 'no-code ai', 'app generator']);
  expect(queryClauses('claude code')).toEqual(['claude code']);        // 单子句源：拆不出多个，不参与子句 ROI
  expect(queryClauses('from:v0 -is:retweet')).toEqual(['from:v0']);
});

test('extractEntries parses HTML headings, Atom feeds and Markdown changelogs', async () => {
  const html = '<html><body><nav>skip</nav><h2><a href="/changelog/a">Custom domains launched</a></h2><p>Now you can bind domains.</p><p>More.</p><h2>Short</h2><h3>Second entry here</h3><div>details</div></body></html>';
  const es = await extractEntries('https://example.com/changelog', html);
  expect(es.map((e) => e.title)).toEqual(['Custom domains launched', 'Second entry here']);
  expect(es[0].link).toBe('https://example.com/changelog/a'); expect(es[0].summary).toBe('Now you can bind domains. More.');
  const atom = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>e1</id><title>v1.2</title><link href="https://x/1"/><updated>2026-09-01T00:00:00Z</updated><summary>fix</summary></entry></feed>';
  const fs = await extractEntries('https://x/feed', atom);
  expect(fs).toHaveLength(1); expect(fs[0]).toMatchObject({ id: 'e1', title: 'v1.2', summary: 'fix' });
  // blog.google 的 RSS：<author> 带 xmlns 属性，xml2js 给出原型为 null 的对象，之前 String() 直接抛 TypeError 拖垮整轮
  const rss = '<?xml version="1.0"?><rss version="2.0"><channel><title>AI</title><item><title>Making data easier</title><link>https://blog.google/a/</link><description>desc</description><pubDate>Thu, 17 Sep 2026 20:00:00 +0000</pubDate><guid>https://blog.google/a/</guid><author xmlns:author="http://www.w3.org/2005/Atom"><name>Prem R</name><title>Head</title><department/></author></item></channel></rss>';
  const ph = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:ph,2005:Post/1</id><title>Zella</title><link rel="alternate" type="text/html" href="https://www.producthunt.com/products/zella"/><content type="html">&lt;p&gt;Video recorder that edits itself&lt;/p&gt;&lt;p&gt;&lt;a href="x"&gt;Discussion&lt;/a&gt; | &lt;a href="y"&gt;Link&lt;/a&gt;&lt;/p&gt;</content><author><name>NUS</name></author></entry></feed>';
  const ps = await extractEntries('https://www.producthunt.com/feed', ph);
  expect(ps[0]).toMatchObject({ title: 'Zella', link: 'https://www.producthunt.com/products/zella', author: 'NUS' }); expect(ps[0].summary).toBe('Video recorder that edits itself Discussion | Link');
  const rs = await extractEntries('https://blog.google/feed', rss);
  expect(rs).toHaveLength(1); expect(rs[0]).toMatchObject({ id: 'https://blog.google/a/', title: 'Making data easier', summary: 'desc', author: 'Prem R' });
  expect(() => String(rs[0].id)).not.toThrow();
  const md = '# Changelog\n\n## 2.1.0\n\n- Added hooks\n- Fixed crash\n\n## 2.0.9\n\n- Minor\n';
  const ms = extractMarkdownEntries('https://raw.githubusercontent.com/x/CHANGELOG.md', md);
  expect(ms.map((e) => e.title)).toEqual(['2.1.0', '2.0.9']); expect(ms[0].summary).toBe('Added hooks Fixed crash');
  expect((await extractEntries('https://x/CHANGELOG.md', md)).length).toBe(2);
});

describe('db-backed', () => {
  let mod: TestingModule;
  const llm = new FakeLlm(() => ({ items: [] }));
  beforeAll(async () => { mod = await coreModule('radar_test_lab', llm); });
  afterAll(async () => { await mod.get(ClickHouseService).command('DROP DATABASE IF EXISTS radar_test_lab'); await mod.close(); });

  test('strategy defaults, versions, rollback, proposals', async () => {
    const st = mod.get(StrategyService);
    const s = await st.get();
    expect(s.products.find((p) => p.is_own)?.name).toBe('wizstar');
    expect(s.sources.length).toBeGreaterThan(40);
    expect((await st.versions()).map((v) => v.version)).toEqual([1]);
    await expect(st.set('products', [], 'u')).rejects.toThrow('is_own');
    const v2 = await st.set('budget', { ...s.budget, monthly_cap_usd: 200 }, 'u', '涨预算');
    expect(v2).toBe(2); expect((await st.budget()).monthly_cap_usd).toBe(200);
    const pid = await st.createProposal({ title: '停抓 r/aivideo', reason: 'r', evidence: 'e', changes: [{ key: 'sources', op: 'update', id: s.sources.find((x) => x.params.subreddit === 'aivideo')!.id, value: { enabled: false } }] }, 'agent:review');
    await expect(st.createProposal({ title: 'bad', reason: '', evidence: '', changes: [{ key: 'sources', op: 'remove', id: 'nope' }] }, 'agent:review')).rejects.toThrow('没有 nope');
    const d = await st.decide(pid, 'approve', 'u', 'ok');
    expect(d).toEqual({ status: 'approved', version: 3 });
    expect((await st.sources('product_intel')).some((x) => x.params.subreddit === 'aivideo')).toBe(false);
    expect((await st.sources('product_intel', false)).find((x) => x.params.subreddit === 'aivideo')?.enabled).toBe(false);
    await expect(st.decide(pid, 'reject', 'u')).rejects.toThrow('已经是');
    expect(await st.rollback(1, 'u')).toBe(4);
    expect((await st.budget()).monthly_cap_usd).toBe(DEFAULT_BUDGET.monthly_cap_usd); expect((await st.sources('product_intel')).some((x) => x.params.subreddit === 'aivideo')).toBe(true);
    expect((await st.proposals('approved')).map((p) => p.applied_version)).toEqual([3]);
    // 提示词覆盖必须保留占位符
    await expect(st.set('prompts', { enrich: 'no placeholder' }, 'u')).rejects.toThrow('{{PRODUCTS}}');
    expect(await st.prompt('enrich')).toContain('{{PRODUCTS}}');
    // 并发改不同的键：后写的不能用旧快照把先写的覆盖掉
    const cur = await st.get();
    await Promise.all([
      st.set('budget', { ...cur.budget, monthly_cap_usd: 77 }, 'a'),
      st.set('prompts', { ...cur.prompts, review: (await st.prompt('review')) + '\n并发' }, 'b'),
    ]);
    expect((await st.budget()).monthly_cap_usd).toBe(77);
    expect(await st.prompt('review')).toContain('并发');
  });

  test('零个可对应的编号会让整批失败，部分有效时只补缺失项', async () => {
    const svc = mod.get(LabelingService);
    const rows = ['one', 'two', 'three'].map((text) => ({ platform: 'x', external_id: text, text }));
    for (const items of [[], [{ id: 'm4' }]]) {
      llm.handler = () => ({ items });
      await expect(svc.labelBatch(rows)).rejects.toThrow('未返回任何本批编号');
    }
    const requests: string[][] = [];
    llm.handler = (_system, user) => {
      const batch = JSON.parse(user) as { id: string; text: string }[];
      requests.push(batch.map((r) => r.text));
      return { items: batch.filter((r) => r.text !== 'two' || batch.length === 1).map(({ id }) => ({ id, relevant: true })) };
    };
    const [labels, usage] = await svc.judge(rows);
    expect(requests).toEqual([['one', 'two', 'three'], ['two']]);
    expect(usage).toMatchObject({ retried: 1, missed: 0 });
    expect(labels).toHaveLength(3);
  });

  test('长招聘 ID 只在本批映射，乱序、重复和未知编号不会串写原文', async () => {
    const prefix = 'a'.repeat(199);
    const rows = ['1', '2'].map((suffix) => ({ platform: 'jobs', external_id: prefix + suffix, text: `job ${suffix}` }));
    llm.handler = (_system, user) => {
      const [first, second] = JSON.parse(user) as { id: string }[];
      expect(first.id).not.toBe(second.id);
      expect(user).not.toContain(prefix);
      return { items: [
        { id: second.id, relevant: true, summary_zh: '第二条' },
        { id: 'unknown', relevant: true, summary_zh: '未知' },
        { id: second.id, relevant: false, summary_zh: '重复' },
        { id: first.id, relevant: true, summary_zh: '第一条' },
      ] };
    };
    const [labels, usage] = await mod.get(LabelingService).judge(rows);
    expect(usage).toMatchObject({ retried: 0, missed: 0 });
    expect(labels.map((l) => [l.platform, l.external_id, l.summary_zh])).toEqual([
      ['jobs', rows[1].external_id, '第二条'], ['jobs', rows[0].external_id, '第一条'],
    ]);
  });

  test('labelPending writes labels, fills missing, then clusters into topics', async () => {
    // 社区帖子（原评论用例留下的数据，后面几条用例的计数依赖它们）
    {
      const store0 = mod.get(StoreService);
      const t0 = new Date(Date.now() - 5 * 3600_000);
      const mk0 = (i: string, comm: string, comments = 10) => mention({ platform: 'reddit', external_id: i, title: i, community: comm, url: `https://www.reddit.com/r/${comm}/comments/${i}/t/`, published_at: t0, metrics: { comments } });
      await store0.upsertMentions([mk0('rel', 'SaaS'), mk0('noise', 'cats'), mk0('brand', 'heygen'), mk0('few', 'heygen', 1)]);
      await store0.upsertLabels([label({ platform: 'reddit', external_id: 'rel', relevant: true, useful: true, brand: 'industry', model: 't', prompt_version: 'v' }),
        label({ platform: 'reddit', external_id: 'noise', relevant: false, brand: 'other', model: 't', prompt_version: 'v' })]);
    }
    const store = mod.get(StoreService);
    const now = new Date();
    await store.upsertMentions([
      mention({ platform: 'x', external_id: 'l1', text: 'heygen.dev please add custom domains', published_at: now }),
      mention({ platform: 'x', external_id: 'l2', text: 'can I bind my own domain in heygen?', published_at: now }),
      mention({ platform: 'x', external_id: 'l3', text: 'akool.new deploy white screen again', published_at: now }),
    ]);
    llm.handler = (system, user) => {
      if (system.includes('情报分析员')) {
        const items = JSON.parse(user) as { id: string; text: string }[];
        return { items: items.filter((row) => !row.text.includes('akool.new')).map(({ id, text }) => (text.includes('domain')
          ? { id, relevant: true, useful: true, why_useful: '需求求助', brand: 'heygen', products: ['heygen'], sentiment: 'neutral', signal_type: '需求求助', topic: '希望支持自定义域名', module: '平台与站点', impact: 3, summary_zh: '想绑域名' }
          : { id, relevant: false })) };
      }
      if (system.includes('归并')) {
        const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
        return { items: ids.map((id) => ({ id, topic_id: 'new', title: '希望支持自定义域名绑定', description: '用户想把自己的域名绑到生成的应用上' })) };
      }
      return { items: [] };
    };
    const r = await mod.get(LabelingService).labelPending();
    expect(r).toMatchObject({ batches: 1, labeled: 5, relevant: 2, useful: 2, remaining: 0 }); // 送模型 5 条（3 条新的 + 上个用例社区命中的 brand/few；rel/noise 没有领域词被规则筛掉）；x:l3 模型漏掉 → 补空标签
    const topics = mod.get(TopicsService);
    const c = await topics.clusterPending();
    expect(c).toMatchObject({ pending: 2, assigned: 2, created: 1 });
    const list = await topics.list({ kind: '需求求助' });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ title: '希望支持自定义域名绑定', mention_count: 2, products: ['heygen'], new_7d: 2, status: '待评估' });
    // 再跑一次：没有待归并的，不调模型
    const before = llm.calls.length;
    expect((await topics.clusterPending()).pending).toBe(0); expect(llm.calls.length).toBe(before);
    // 人工改标题 / 状态，重算不覆盖
    await topics.update(list[0].topic_id, { title: '自定义域名', status: '已排期' }, 'u');
    await topics.refresh();
    expect((await topics.get(list[0].topic_id))).toMatchObject({ title_override: '自定义域名', status: '已排期', mention_count: 2 });
  });

  test('consolidate merges duplicate topics, leaves human-edited topics out of it, ignores unknown ids', async () => {
    const store = mod.get(StoreService), topics = mod.get(TopicsService);
    const now = new Date();
    const want: Record<string, string> = { l4: '能绑定自己的域名吗', l5: '能绑定自己的域名吗', l6: '想要暗色模式' };
    await store.upsertMentions(Object.keys(want).map((id) => mention({ platform: 'x', external_id: id, text: `heygen ${want[id]}`, published_at: now })));
    await store.upsertLabels(Object.keys(want).map((id) => label({ platform: 'x', external_id: id, relevant: true, useful: true, brand: 'heygen', signal_type: '需求求助', topic: want[id], impact: 3, summary_zh: want[id], model: 'm', prompt_version: 'enrich_v2' })));
    let seenTitles: string[] = [];
    llm.handler = (system, user) => {
      if (system.includes('去重')) {
        const items = JSON.parse(user) as { id: string; title: string }[];
        seenTitles = items.map((t) => t.title);
        const dup = items.find((t) => t.title === '能绑定自己的域名吗')!;
        return { groups: [{ title: '自定义域名绑定', target: dup.id, members: ['not-a-topic'] }, { title: '', target: dup.id, members: [] }] };
      }
      const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
      return { items: ids.map((id) => ({ id, topic_id: 'new', title: want[id.slice(2)], description: '' })) };
    };
    expect(await topics.clusterPending()).toMatchObject({ assigned: 3, created: 2 });
    expect((await topics.list({ kind: '需求求助' })).length).toBe(3);
    const r = await topics.consolidate('agent:consolidate', 250, ['需求求助']);
    // 人动过的话题不送去重：只讲一个产品的人工标题当目标时改不了名，会把泛称话题吸进来（线上实测「Tavus 宕机」吸进了「模型质量下降」）
    expect(seenTitles).not.toContain('自定义域名');
    expect(r).toMatchObject({ groups: 0, merged: 0, skipped_human: 1, errors: [] });
    const left = await topics.list({ kind: '需求求助', order: 'count' });
    expect(new Set(left.map((t) => `${t.title_override || t.title}:${t.mention_count}`))).toEqual(new Set(['自定义域名:2', '能绑定自己的域名吗:2', '想要暗色模式:1']));
    expect(left.find((t) => t.title_override === '自定义域名')!.status).toBe('已排期'); // 人工状态保住
    // 目标不是人工动过的：换成组的共同标题，refresh 之后也不被覆盖；被并掉的不在列表里
    const [a, b] = ['暗色模式开关', '夜间主题'];
    await store.upsertMentions([a, b].map((t, i) => mention({ platform: 'x', external_id: `dk${i}`, text: `heygen ${t}`, published_at: now })));
    await store.upsertLabels([a, b].map((t, i) => label({ platform: 'x', external_id: `dk${i}`, relevant: true, useful: true, brand: 'heygen', signal_type: '需求求助', topic: t, impact: 3, summary_zh: t, model: 'm', prompt_version: 'enrich_v2' })));
    want.dk0 = a; want.dk1 = b;
    llm.handler = (system, user) => {
      if (system.includes('去重')) {
        const items = JSON.parse(user) as { id: string; title: string; count: number }[];
        const g = items.filter((t) => ['想要暗色模式', a, b].includes(t.title));
        return { groups: [{ title: '希望支持暗色模式', target: g[0].id, members: g.slice(1).map((t) => t.id) }] };
      }
      const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
      return { items: ids.map((id) => ({ id, topic_id: 'new', title: want[id.slice(2)], description: '' })) };
    };
    await topics.clusterPending();
    expect((await topics.consolidate('agent:consolidate', 250, ['需求求助'])).merged).toBe(2);
    await topics.refresh();
    const dark = (await topics.list({ kind: '需求求助', order: 'count' })).filter((t) => !t.title_override);
    expect(dark.map((t) => [t.title, t.mention_count])).toEqual([['希望支持暗色模式', 3], ['能绑定自己的域名吗', 2]]);
    // 被并掉的话题再被模型「新建」时，要落回合并目标
    await store.upsertMentions([mention({ platform: 'x', external_id: 'l7', text: `heygen ${a}`, published_at: now })]);
    await store.upsertLabels([label({ platform: 'x', external_id: 'l7', relevant: true, useful: true, brand: 'heygen', signal_type: '需求求助', topic: a, impact: 3, summary_zh: 'x', model: 'm', prompt_version: 'enrich_v2' })]);
    want.l7 = a;
    await topics.clusterPending();
    expect((await topics.list({ kind: '需求求助', order: 'count' }))[0]).toMatchObject({ title: '希望支持暗色模式', mention_count: 4 });
  });

  test('已成形的单产品话题不被并进别的产品或泛称话题，产品相同的才并', async () => {
    const store = mod.get(StoreService), topics = mod.get(TopicsService);
    const now = new Date();
    const seed = async (prefix: string, brand: string, title: string, n: number) => {
      const ids = Array.from({ length: n }, (_, i) => `${prefix}${i}`);
      await store.upsertMentions(ids.map((id) => mention({ platform: 'x', external_id: id, text: `${brand} ${title}`, published_at: now })));
      await store.upsertLabels(ids.map((id) => label({ platform: 'x', external_id: id, relevant: true, useful: true, brand, signal_type: '用户卡点', topic: title, impact: 3, summary_zh: title, model: 'm', prompt_version: 'enrich_v2' })));
      return ids;
    };
    const titleOf = new Map<string, string>();
    for (const [prefix, brand, title, n] of [['qa', 'heygen', 'HeyGen 额度消耗过快', 4], ['qb', 'synthesia', 'Synthesia 额度异常消耗', 3], ['qc', 'heygen', 'HeyGen credits 烧得太快', 3], ['qd', 'akool', 'Akool 额度一下就没了', 1]] as const) {
      for (const id of await seed(prefix, brand, title, n)) titleOf.set(id, title);
    }
    llm.handler = (system, user) => {
      if (system.includes('去重')) {
        const items = JSON.parse(user) as { id: string; title: string; count: number }[];
        const g = items.filter((t) => t.title.includes('额度') || t.title.includes('credits')).sort((x, y) => y.count - x.count);
        return { groups: [{ title: 'AI 工具额度消耗过快', target: g[0].id, members: g.slice(1).map((t) => t.id) }] };
      }
      const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
      return { items: ids.map((id) => ({ id, topic_id: 'new', title: titleOf.get(id.slice(2))!, description: '' })) };
    };
    await topics.clusterPending();
    const r = await topics.consolidate('agent:consolidate', 250, ['用户卡点']);
    // Synthesia 那个有 3 条且产品不同，保持独立；同是 HeyGen 的 3 条与只有 1 条的 Akool 并进来
    expect(r).toMatchObject({ groups: 1, merged: 2, kept_established: 1 });
    const left = await topics.list({ kind: '用户卡点', order: 'count' });
    expect(left.map((t) => [t.title, t.mention_count])).toEqual([['AI 工具额度消耗过快', 8], ['Synthesia 额度异常消耗', 3]]);
  });

  test('两个已成形的跨产品泛称话题：模型看原文复核，说是同一件事且标题不更宽才并', async () => {
    const store = mod.get(StoreService), topics = mod.get(TopicsService);
    const now = new Date();
    const titleOf = new Map<string, string>();
    const seed = async (prefix: string, title: string, brands: string[]) => {
      const ids = brands.map((_, i) => `${prefix}${i}`);
      await store.upsertMentions(ids.map((id, i) => mention({ platform: 'x', external_id: id, text: `${brands[i]} ${title}`, published_at: now })));
      await store.upsertLabels(ids.map((id, i) => label({ platform: 'x', external_id: id, relevant: true, useful: true, brand: brands[i], signal_type: '用户正反馈', topic: title, impact: 3, summary_zh: `${title} 原文 ${i}`, model: 'm', prompt_version: 'enrich_v2' })));
      for (const id of ids) titleOf.set(id, title);
    };
    await seed('sa', '先写规格再让 AI 写码', ['heygen', 'synthesia', 'heygen', 'synthesia']);
    await seed('sb', '先出规划再写代码', ['akool', 'tavus', 'akool']);
    await seed('sc', '给 Agent 设权限边界', ['heygen', 'akool', 'akool']);
    await seed('sd', '用测试验证 Agent 产出', ['synthesia', 'tavus', 'synthesia']);
    // 标题点了产品名的跨产品话题仍是专属话题，代码直接留下
    await seed('se', 'HeyGen 额度烧得快', ['heygen', 'akool', 'heygen']);
    await seed('sf', '额度烧得快', ['synthesia', 'tavus', 'akool']);
    const asked: { a: string; b: string }[] = [];
    llm.handler = (system, user) => {
      if (system.includes('复核一次话题合并')) {
        const q = JSON.parse(user) as { a: { title: string; samples: string[] }; b: { title: string; samples: string[] } };
        asked.push({ a: q.a.title, b: q.b.title });
        expect(q.a.samples.length + q.b.samples.length).toBeGreaterThan(0);   // 复核看得到原文
        return { same: q.b.title.includes('规划'), broader: false, reason: 'r' };
      }
      if (system.includes('去重')) {
        const items = JSON.parse(user) as { id: string; title: string; count: number }[];
        const by = (w: string) => items.find((t) => t.title.includes(w))?.id ?? '';   // 第二轮时被并掉的话题已经不在了
        return { groups: [{ title: '先出规格再让 AI 写码', target: by('规格'), members: [by('规划')] }, { title: 'Agent 治理', target: by('权限'), members: [by('测试')] }, { title: '额度烧得快', target: by('额度烧得快'), members: [by('HeyGen')] }] };
      }
      const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
      return { items: ids.map((id) => ({ id, topic_id: 'new', title: titleOf.get(id.slice(2))!, description: '' })) };
    };
    await topics.clusterPending();
    const r = await topics.consolidate('agent:consolidate', 250, ['用户正反馈']) as { merged: number; kept_established: number; checked: { same: boolean }[] };
    expect(asked).toHaveLength(2);   // 「HeyGen 额度烧得快」标题点了产品，代码直接留下，不问模型
    expect(r).toMatchObject({ merged: 1, kept_established: 2 });
    expect(r.checked.map((c) => c.same).sort()).toEqual([false, true]);
    const left = (await topics.list({ kind: '用户正反馈', order: 'count' })).map((t) => [t.title, t.mention_count]);
    expect(left).toEqual(expect.arrayContaining([['先出规格再让 AI 写码', 7], ['给 Agent 设权限边界', 3], ['用测试验证 Agent 产出', 3]]));
    // 判过「不合」的那一对 7 天内不再问模型
    asked.length = 0;
    const again = await topics.consolidate('agent:consolidate', 250, ['用户正反馈']) as { check_cached: number; checked: unknown[] };
    expect(asked).toHaveLength(0);
    expect(again).toMatchObject({ check_cached: 1, checked: [] });
  });

  test('重新清洗：没被人动过的话题放掉归属重新归并，人动过的原样保留', async () => {
    const topics = mod.get(TopicsService), db = mod.get(ClickHouseService);
    const before = await topics.list({ limit: 500 });
    const human = before.find((t) => t.title_override === '自定义域名')!; // 前面的用例里人工改过标题与状态
    expect(human).toBeTruthy();
    const others = before.filter((t) => t.topic_id !== human.topic_id);
    expect(others.length).toBeGreaterThan(0);
    const r = await topics.recluster();
    expect(r.kept_human_topics).toBeGreaterThanOrEqual(1);
    // Agent 做的合并一并解除，否则同名的新话题会被重定向进旧的合并目标
    expect(r.unmerged).toBeGreaterThanOrEqual(2);
    const stillMerged = await db.queryOne<{ c: string }>(`SELECT count() AS c FROM (SELECT topic_id, argMax(merged_into, updated_at) AS mi FROM ${db.database}.topics GROUP BY topic_id) WHERE mi != ''`);
    expect(Number(stillMerged.c)).toBe(0);
    expect(r.released).toBe(others.reduce((a, t) => a + t.mention_count, 0));
    const after = await topics.list({ limit: 500 });
    expect(after.map((t) => t.topic_id)).toEqual([human.topic_id]); // 放掉之后其余话题提及数归零，不再显示
    expect(after[0]).toMatchObject({ title_override: '自定义域名', mention_count: human.mention_count });
    // 放掉的提及回到待归并
    const pending = await db.queryOne<{ c: string }>(`SELECT count() AS c FROM (SELECT platform, external_id, argMax(topic_id, assigned_at) AS t FROM ${db.database}.topic_assignments GROUP BY platform, external_id) WHERE t = ''`);
    expect(Number(pending.c)).toBe(r.released);
  });

  test('每次 LLM 调用都落一行 llm_calls，档位按环节给（打标、归并都是 max）', async () => {
    const store = mod.get(StoreService), db = mod.get(ClickHouseService);
    const now = new Date();
    await store.upsertMentions([mention({ platform: 'x', external_id: 'call1', text: 'heygen.dev add custom domains please', published_at: now })]);
    llm.handler = (system, user) => {
      if (system.includes('情报分析员')) {
        const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
        return { items: ids.map((id) => ({ id, relevant: true, useful: true, why_useful: '需求求助', brand: 'heygen', products: ['heygen'], sentiment: 'neutral', signal_type: '需求求助', topic: '希望支持自定义域名', module: '平台与站点', impact: 3, summary_zh: '想绑域名' })) };
      }
      if (system.includes('归并')) {
        const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
        return { items: ids.map((id) => ({ id, topic_id: 'new', title: '希望支持自定义域名绑定', description: 'x' })) };
      }
      return { items: [] };
    };
    const tasks = mod.get(TasksService);
    const before = llm.calls.length;
    await tasks.run('label', 'test', {}, () => mod.get(LabelingService).labelPending());
    await tasks.run('cluster', 'test', {}, () => mod.get(TopicsService).clusterPending());
    // 打标用 high，归并沿用 max
    const efforts = llm.calls.slice(before).map((c) => [c.opts.task, c.opts.thinking]);
    expect(efforts).toEqual(expect.arrayContaining([['label', 'high'], ['cluster', 'max']]));
    const rows = await db.query<{ kind: string; task: string; effort: string; outcome: string; seq: string; prompt_sha: string; ms: string }>(
      `SELECT kind, task, effort, outcome, seq, prompt_sha, ms FROM ${db.database}.llm_calls ORDER BY kind, seq`);
    // 前面用例留下的内容会让打标 / 归并多跑几批，这里只看每类调用的档位与结果
    expect([...new Set(rows.map((r) => [r.kind, r.task, r.effort, r.outcome].join('|')))]).toEqual(['cluster|cluster|max|ok', 'label|label|high|ok']);
    expect(rows[0].prompt_sha).toBe('faketest');
    expect(Number(rows[0].seq)).toBe(1);
    // 模型费用按任务种类记到它的数据集：打标、归并都是产品情报
    const usage = await db.query<{ source: string; dataset: string }>(`SELECT DISTINCT source, dataset FROM ${db.database}.usage WHERE provider = 'llm' AND source IN ('label', 'cluster') ORDER BY source`);
    expect(usage).toEqual([{ source: 'cluster', dataset: 'product_intel' }, { source: 'label', dataset: 'product_intel' }]);
  });
});

test('rate limiter: blocks after limit within window, frees after window', () => {
  const r = new RateLimiter(2, 1000);
  r.hit('a', 0); r.hit('a', 100);
  expect(r.blocked('a', 200)).toBe(true); expect(r.blocked('b', 200)).toBe(false);
  expect(r.retryAfter('a', 200)).toBe(1);
  expect(r.blocked('a', 1101)).toBe(false);
});

test('periodOf: daily is yesterday, weekly is the rolling 7 full days ending yesterday', () => {
  const day = new Date('2026-09-18T05:00:00Z'); // 周五
  const d = periodOf('daily', day), w = periodOf('weekly', day);
  expect([d.range.start.toISOString(), d.range.end.toISOString(), d.label]).toEqual(['2026-09-17T00:00:00.000Z', '2026-09-18T00:00:00.000Z', '今日']);
  expect([w.range.start.toISOString(), w.range.end.toISOString(), w.label]).toEqual(['2026-09-11T00:00:00.000Z', '2026-09-18T00:00:00.000Z', '近 7 天']);
  expect([w.prev.start.toISOString(), w.prev.end.toISOString()]).toEqual(['2026-09-04T00:00:00.000Z', '2026-09-11T00:00:00.000Z']);
});

test('decodeEntities / stripTags turn HN html into plain text', () => {
  expect(decodeEntities('I&#x27;ve &quot;tried&quot; &amp; failed &#8212; &lt;b&gt; &bogus;')).toBe('I\'ve "tried" & failed — <b> &bogus;');
  expect(stripTags('<p>It&#x27;s <i>fine</i></p>')).toBe(" It's  fine  ");
});

test('changelog fallbacks: JSON releases and JSON-LD posts inside a Next.js payload; heading pages keep their parser', async () => {
  const json = JSON.stringify({ releases: [{ version: '0.0.109', date: 'Sep 16', items: [{ category: 'new', text: 'Canvas pixel grid' }, { category: 'fixed', text: 'Storyboard recovery' }] }, { version: '0.0.1', date: 'Dec 30', items: [{ text: 'first' }] }] });
  const r = extractJsonReleases('https://t.example/changelog', json, new Date('2026-09-18T00:00:00Z'));
  expect(r.map((e) => [e.title, e.published])).toEqual([['v0.0.109：Canvas pixel grid', '2026-09-16T00:00:00.000Z'], ['v0.0.1：first', '2025-12-30T00:00:00.000Z']]); // 没年份且晚于今天 → 去年
  expect((await extractEntries('https://t.example/changelog', json)).length).toBe(2);
  const rsc = '<html><body><div id="app"></div><script>self.__next_f.push([1,"{\\"@type\\":\\"BlogPosting\\",\\"headline\\":\\"Console Panel \\u0026 DB\\",\\"description\\":\\"Logs stream live\\",\\"url\\":\\"https://s.example/changelog#a\\",\\"datePublished\\":\\"2026-03-10T00:00:00.000Z\\"}"])</script></body></html>';
  expect(await extractEntries('https://s.example/changelog', rsc)).toEqual([expect.objectContaining({ title: 'Console Panel & DB', summary: 'Logs stream live', link: 'https://s.example/changelog#a', published: '2026-03-10T00:00:00.000Z' })]);
  const withHeadings = '<html><body><h2>Custom domains shipped</h2><p>x</p><script>{"@type":"BlogPosting","headline":"Other"}</script></body></html>';
  expect((await extractEntries('https://h.example/changelog', withHeadings)).map((e) => e.title)).toEqual(['Custom domains shipped']);
});

test('sourceErrors finds per-source errors at any depth of a collect task output', () => {
  const out = { collect: { x: { run: 'x1', sources: { 'x_search-001': { error: 'Glasser 400: Invalid language specifier' }, 'x_search-002': { got: 3, new: 1 } } }, pages: { sources: { 'changelog-1': { error: 'HTTP 403' } } }, bd_collect: { collected: 1 } } };
  expect(sourceErrors(out).sort()).toEqual([['changelog-1', 'HTTP 403'], ['x_search-001', 'Glasser 400: Invalid language specifier']]);
  expect(sourceErrors(null)).toEqual([]);
  // 步骤级报错：不属于任何源，也要被看见
  expect(stepErrors(out)).toEqual([]);
  expect(stepErrors({ x: { sources: { a: { error: 'e' } } }, bd_collect: { error: 'Unsigned type must not contain -' }, daily: { reddit_comments: { error: 'boom' } } })).toEqual([['bd_collect', 'Unsigned type must not contain -'], ['daily.reddit_comments', 'boom']]);
});

test('命中词按词首匹配：短词不误伤别的词，复数与词干照常命中', () => {
  for (const [blob, term] of [['please modify the config', 'dify'], ['enrollment is open', 'llm'], ['i decline the offer', 'cline'], ['recodex', 'codex']]) expect(termIn(blob, term)).toBe(false);
  for (const [blob, term] of [['ai agents are here', 'agent'], ['vibecoding all day', 'vibecod'], ['r/ai_agents', 'agent'], ['用 dify 搭的', 'dify'], ['try today.ai now', 'today.ai'], ['大模型发布', '大模型'], ['a no-code tool', 'no-code']]) expect(termIn(blob, term)).toBe(true);
});

test('源本身挂了产品的内容不预筛：产品名是日常词时正文里未必有别的命中词', () => {
  const rows = [
    { platform: 'feed', external_id: 'a', title: 'Poke raises $15M', text: '', community: '', brand_hint: 'poke' },
    { platform: 'feed', external_id: 'b', title: 'Poke raises $15M', text: '', community: '', brand_hint: '' },
  ];
  const [keep, rules] = rulePrefilter(rows, ['agent']);
  expect(keep.map((r) => r.external_id)).toEqual(['a']);
  expect(rules.map((r) => r.external_id)).toEqual(['b']);
});

describe('去重的方向护栏：专属话题不并进泛称，两个泛称交给模型复核', () => {
  const t = (title: string, products: string[], mention_count = 20) => ({ topic_id: title, kind: '用户卡点', title, title_override: '', description: '', status: '待评估', status_reason: '', merged_into: '', mention_count, author_count: mention_count,
    products, platforms: [], first_seen: '', last_seen: '', sample_ids: [], daily: [], new_7d: 0, prev_7d: 0, updated_by: 'agent:cluster', updated_at: '' }) as unknown as Topic;
  const names = [{ name: 'codex', terms: ['codex', 'openai codex'] }, { name: 'claude', terms: ['claude'] }, { name: 'claude-code', terms: ['claude code'] }, { name: 'mcp', terms: ['mcp'] }];
  const named = (x: Topic) => namedProducts(x.title, names);
  const generic = t('额度消耗过快', ['lovable', 'cursor', 'claude', 'codex']);

  test('认标题的词包含产品 name：显示名与别名都带前后缀的产品（OpenAI Codex）也认得出裸名', () => {
    const terms = productTerms([{ name: 'codex', label: 'OpenAI Codex', aliases: ['openai codex', 'codex cli', 'gpt-5-codex'] }, { name: 'kling', label: 'Kling', aliases: ['klingai', 'kling ai'] }]);
    expect([...namedProducts('Codex 额度消耗过快', terms)]).toEqual(['codex']);
    expect([...namedProducts('Codex 安全策略过度拒绝合法请求', terms)]).toEqual(['codex']);
    expect(namedProducts('kling 一声额度就没了', terms).size).toBe(0);   // 日常词当名字的不认
  });

  test('标题点到的产品', () => {
    expect([...namedProducts('Codex 额度消耗过快', names)]).toEqual(['codex']);
    expect([...namedProducts('Claude Code 额度与重置规则', names)].sort()).toEqual(['claude', 'claude-code']);
    expect(namedProducts('AI 工具额度消耗过快', names).size).toBe(0);
    expect(namedProducts('Codexify 不是 Codex 吗', names).has('codex')).toBe(true);
    expect(namedProducts('mcpx 工具', names).size).toBe(0);
  });

  test('小话题与产品相同的直接放行；专属话题保持独立；两个泛称交给复核', () => {
    expect(mergeGate(t('Codex 额度用完', ['codex'], 2), generic, named)).toBe('allow');
    expect(mergeGate(t('额度用得太快', ['lovable', 'cursor', 'claude', 'codex']), generic, named)).toBe('allow');
    expect(mergeGate(t('Lovable 积分烧太快', ['lovable']), generic, named)).toBe('keep');
    // 标题点了产品、但提及里混着别家：仍是专属话题（线上「Codex 额度消耗过快」的 products 有 4 个）
    expect(mergeGate(t('Codex 额度消耗过快', ['codex', 'chatgpt', 'openai', 'industry']), generic, named)).toBe('keep');
    expect(mergeGate(generic, t('Codex 额度消耗过快', ['codex', 'chatgpt', 'openai', 'industry'], 90), named)).toBe('keep');
    expect(mergeGate(t('AI 工具额度消耗过快', ['replit', 'cursor', 'codex']), generic, named)).toBe('check');
  });
});

test('Reddit 的 digital presenter 表述能够进入模型预筛', () => {
  const [kept] = rulePrefilter([{ platform: 'reddit', external_id: 'p', text: 'Digital presenter training clips need a second language.' }]);
  expect(kept).toHaveLength(1);
});

describe('单轮打标不重复消费失败行', () => {
  function pending(fail: number[], budget = { label_batch: 2, label_concurrency: 3, label_gap_ms: 0, llm_fast_concurrency: 4 }) {
    const rows = Array.from({ length: 30 }, (_, i) => ({ platform: 'x', external_id: String(i) }));
    const seen: string[] = [];
    const done = new Set<string>();
    const store = {
      unlabeled: async (n: number) => rows.filter((r) => !done.has(r.external_id)).slice(0, n),
      upsertLabels: async (labels: ReturnType<typeof label>[]) => {
        for (const l of labels) done.add(l.external_id);
        return labels.length;
      },
      unlabeledCount: async () => rows.length - done.size,
    };
    const strategy = { products: async () => [], budget: async () => budget };
    const svc = new LabelingService(store as unknown as StoreService, {} as LlmService, strategy as unknown as StrategyService);
    svc.judge = async (group) => {
      seen.push(...group.map((r) => String(r.external_id)));
      if (group.some((r) => fail.includes(Number(r.external_id)))) throw new Error('fetch failed');
      return [group.map((r) => label({ platform: 'x', external_id: String(r.external_id), model: 'model' })),
        { tokens_in: 1, tokens_out: 1, cost_usd: 0, retried: 0, missed: 0 }];
    };
    return { svc, seen };
  }

  test('连续多轮有少数失败，继续处理后面的行。下次只补失败行', async () => {
    const fail = [0, 6, 12, 18];
    const { svc, seen } = pending(fail);
    expect(await svc.labelPending()).toMatchObject({ attempted: 15, batches: 11, labeled: 22, deferred: 8, remaining: 8 });
    expect(new Set(seen).size).toBe(seen.length);
    fail.length = 0;
    expect(await svc.labelPending()).toMatchObject({ labeled: 8, remaining: 0 });
  });

  test('默认每批 20 条。打标并发给其他快速任务留一个位置，单并发仍可运行', async () => {
    expect(DEFAULT_BUDGET).toMatchObject({ label_batch: 20, label_concurrency: 3, llm_fast_concurrency: 4, label_gap_ms: 300 });
    for (const [limit, expected] of [[4, 3], [3, 2], [1, 1]]) {
      const { svc } = pending([0, 2, 4, 6], { label_batch: 2, label_concurrency: 4, label_gap_ms: 0, llm_fast_concurrency: limit });
      expect(await svc.labelPending()).toMatchObject({ attempted: expected, deferred: expected * 2 });
    }
  });

  test('单批鉴权错误会停止下一轮，已成功的并发批次照常保留', async () => {
    const { svc } = pending([]);
    const judge = svc.judge;
    svc.judge = async (rows) => {
      if (rows[0].external_id === '0') throw Object.assign(new Error('unauthorized'), { statusCode: 401 });
      return judge(rows);
    };
    expect(await svc.labelPending()).toMatchObject({ attempted: 3, labeled: 4, deferred: 2, remaining: 26 });
    svc.judge = judge;
    expect(await svc.labelPending()).toMatchObject({ labeled: 26, remaining: 0 });
  });

  test('整轮失败立即停，失败批次也占用批次预算', async () => {
    expect(await pending([0, 2, 4]).svc.labelPending()).toMatchObject({ attempted: 3, labeled: 0, remaining: 30 });
    expect(await pending([0]).svc.labelPending(4)).toMatchObject({ attempted: 4, labeled: 6, remaining: 24 });
  });
});
