import type { TestingModule } from '@nestjs/testing';
import { coreModule, FakeLlm } from './helpers';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { BrightDataService, redditTriggerArgs, type BdApi } from '../src/collectors/brightdata.service';
import { extractEntries, extractJsonReleases, extractMarkdownEntries } from '../src/collectors/free-sources.service';
import { cleanHighlights, periodOf } from '../src/digest/digest.service';
import { sourceErrors, stepErrors } from '../src/analytics/analytics.service';
import { RateLimiter } from '../src/common/rate-limit';
import { stripTags } from '../src/common/util';
import { decodeEntities, type Topic } from '@medo-radar/shared';
import { SessionService } from '../src/http/session.service';
import { FIRST_RUN_HOURS, SEARCH_WINDOW_HOURS, XClient, XService, isOwnThread, staleSinceId, xQuery, type XApi } from '../src/collectors/x.service';
import { capImpact, isOfficialSource, LabelBatchSchema, LabelingService, RULE_MODEL, RULE_RELEASE_NOISE_MODEL, rulePrefilter, termIn, toLabel } from '../src/labeling/labeling.service';
import { isPublicHttpsUrl, AUTO_ADD_MAX_SPEND_RATIO, AUTO_APPLY_MAX, AUTO_DISABLE_MIN_LABELED, AUTO_NARROW_MIN_LABELED, HOT_MIN_REACH, TRACKS, TRACK_SLOTS, VALUE_MIN, trackOf, type Track, autoApplyRule, narrowsQuery, queryClauses, queryFilters, rawClauses, reachScore, valueScore, type AutoApplyCtx } from '@medo-radar/shared';
import { spread } from '../src/digest/digest.service';
import { DEFAULT_PRODUCTS, DEFAULT_SOURCES, TRACK_SEED, V4_SOURCES } from '../src/strategy/defaults';
import { validateSource, withTrackDefaults } from '../src/strategy/strategy.service';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { StrategyService } from '../src/strategy/strategy.service';
import { TasksService } from '../src/tasks/tasks.service';
import { bigrams, mergeGate, namedProducts, productTerms, recallCandidates, similarity, TopicsService } from '../src/topics/topics.service';

test('归因：官方来源由抓取方式决定，推广帖不算情报，没人看的个人帖影响力封顶', () => {
  expect(isOfficialSource({ platform: 'x', source_id: 'x_account-003' })).toBe(true);
  expect(isOfficialSource({ platform: 'changelog', source_id: '' })).toBe(true);
  expect(isOfficialSource({ platform: 'x', source_id: 'x_search-001' })).toBe(false);
  const item = (over: Record<string, unknown>) => LabelBatchSchema.parse({ items: [{ id: 'x:1', relevant: true, useful: true, brand: 'lovable', signal_type: '可学做法', topic: 't', impact: 6, ...over }] }).items[0];
  const aliases = new Map([['lovable', 'lovable']]);
  // 模型说是官方，但抓取方式证明不了：降为 user；800 粉 3 赞的帖子 impact 6 被压到 3
  const u = toLabel(item({ source_role: 'official' }), { platform: 'x', external_id: '1', source_id: 'x_search-001', metrics: { followers: 800, likes: 3 } }, aliases, 'm', 'v');
  expect(u).toMatchObject({ source_role: 'user', impact: 3, useful: true });
  // 官方账号源：不管模型怎么判都是 official，影响力不封顶
  const o = toLabel(item({ source_role: 'user' }), { platform: 'x', external_id: '2', source_id: 'x_account-001', metrics: {} }, aliases, 'm', 'v');
  expect(o).toMatchObject({ source_role: 'official', impact: 6 });
  // 推广帖：useful 强制为 false，也就不会有 topic
  const p = toLabel(item({ source_role: 'promo' }), { platform: 'x', external_id: '3', source_id: 'x_search-001', metrics: { followers: 90000, likes: 900 } }, aliases, 'm', 'v');
  expect(p).toMatchObject({ source_role: 'promo', useful: false, topic: '' });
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
  expect(valueScore({ useful: true, impact: 6, reach: 0, source_role: 'official', module: '计费与额度' })).toBe(9);
  expect(valueScore({ useful: true, impact: 9, reach: 6, source_role: 'promo' })).toBe(0);
});

test('赛道：名单内的产品跟产品走，名单外的用模型判的，旧标签归应用生成；价值分不按赛道加权', () => {
  expect(TRACK_SEED.lovable).toBe('app_builder');
  expect(TRACK_SEED.manus).toBe('general_agent');
  expect(TRACK_SEED['manus-cue']).toBe('personal_agent');   // 同一家公司的常驻型产品单独归类
  expect(TRACK_SEED['claude-code']).toBe('coding_agent');
  expect(TRACK_SEED.claude).toBe('general_agent');
  const byName = new Map<string, Track>([['lovable', 'app_builder'], ['manus-cue', 'personal_agent']]);
  expect(trackOf('manus-cue', 'general_agent', byName)).toBe('personal_agent');   // 模型判错也以名单为准
  expect(trackOf('other', 'infra', byName)).toBe('infra');
  expect(trackOf('industry', 'coding_agent', byName)).toBe('coding_agent');
  expect(trackOf('other', '', byName)).toBe('app_builder');                       // 改版前的旧标签
  expect(trackOf('other', '乱写的', byName)).toBe('app_builder');
  const same = { useful: true, impact: 4, reach: 2, source_role: 'user' };
  expect(valueScore({ ...same, own: true })).toBe(valueScore(same) + 2);          // 只有谈到我们自己的加分
  // 出厂名单里每个产品都有赛道，slug 不重复
  expect(DEFAULT_PRODUCTS.every((p) => TRACK_SEED[p.name] === p.track)).toBe(true);
  expect(new Set(DEFAULT_PRODUCTS.map((p) => p.name)).size).toBe(DEFAULT_PRODUCTS.length);
  for (const tr of TRACKS) expect(DEFAULT_PRODUCTS.filter((p) => p.track === tr).length).toBeGreaterThanOrEqual(10);
});

test('出厂信息源：id 唯一且合规，归属的产品都在名单里，页面与订阅源都是公网 https 地址', () => {
  expect(new Set(DEFAULT_SOURCES.map((s) => s.id)).size).toBe(DEFAULT_SOURCES.length);
  const names = new Set(DEFAULT_PRODUCTS.map((p) => p.name));
  for (const s of DEFAULT_SOURCES) {
    expect(s.id).toMatch(/^[a-z0-9][a-z0-9_-]{0,60}$/);
    expect(s.product === '' || names.has(s.product)).toBe(true);
    expect(validateSource(s)).toBe(null);
    if (s.type === 'feed' || s.type === 'changelog') expect(isPublicHttpsUrl(s.params.url)).toBe(true);
  }
  // 同一个地址 / 账号 / 社区不重复登记
  const key = (s: (typeof DEFAULT_SOURCES)[number]) => `${s.type}|${Object.values(s.params).join('|').toLowerCase().replace(/\/+$/, '')}`;
  expect(new Set(DEFAULT_SOURCES.map(key)).size).toBe(DEFAULT_SOURCES.length);
  expect(V4_SOURCES.filter((s) => s.type === 'x_account').length).toBeGreaterThanOrEqual(35);
  expect(V4_SOURCES.every((s) => s.type !== 'x_search')).toBe(true);   // 新赛道不加按条计费的关键词搜索
});

test('在赛道之间摊开：有内容的赛道先保底，单条赛道不超过上限，保持原排序', () => {
  const row = (i: number, t: Track) => ({ i, t });
  const rows = [row(1, 'coding_agent'), row(2, 'coding_agent'), row(3, 'coding_agent'), row(4, 'coding_agent'), row(5, 'app_builder'), row(6, 'coding_agent'), row(7, 'personal_agent'), row(8, 'infra')];
  const of = (x: { t: Track }) => x.t;
  // 6 个名额：编码工具最多 3 条，排在后面的三条赛道各保底 1 条
  expect(spread(rows, of, { min: 1, max: 3 }, 6).map((x) => x.i)).toEqual([1, 2, 3, 5, 7, 8]);
  // 名额很少时保底优先：每条有内容的赛道 1 条
  expect(spread(rows, of, { min: 1, max: 3 }, 4).map((x) => x.i)).toEqual([1, 5, 7, 8]);
  // 只有一条赛道有内容：上限仍然生效，不为了凑满而放开
  expect(spread(rows.filter((x) => x.t === 'coding_agent'), of, { min: 1, max: 3 }, 6).map((x) => x.i)).toEqual([1, 2, 3]);
  expect(spread([], of, { min: 1, max: 3 }, 5)).toEqual([]);
  expect(TRACK_SLOTS.events.max).toBeGreaterThan(TRACK_SLOTS.events.min);
});

test('赛道上线前存下来的策略：读出来时按出厂值补赛道，已有的不动，旧的 tier 字段去掉', () => {
  const legacy = [{ name: 'lovable', tier: 'competitor' }, { name: 'cursor', tier: 'reference' }, { name: 'manus', tier: 'competitor' }, { name: '某个参考类新产品', tier: 'reference' }, { name: '某个没见过的' }, { name: 'bolt', track: 'infra' }]
    .map((p) => ({ label: p.name, is_own: false, enabled: true, aliases: [], website: '', note: '', ...p })) as unknown as Parameters<typeof withTrackDefaults>[0];
  const out = withTrackDefaults(legacy);
  expect(out.map((p) => [p.name, p.track])).toEqual([
    ['lovable', 'app_builder'], ['cursor', 'coding_agent'], ['manus', 'general_agent'], ['某个参考类新产品', 'coding_agent'], ['某个没见过的', 'app_builder'],
    ['bolt', 'infra'],   // 人工改过的赛道不会被出厂值盖掉
  ]);
  expect(out.every((p) => !('tier' in p) || p.name === 'bolt')).toBe(true);
});

test('label schema is lenient and toLabel maps aliases', () => {
  const parsed = LabelBatchSchema.parse({ items: [
    { id: 'x:1', relevant: true, useful: true, why_useful: '提了具体需求', brand: 'Lovable.dev', products: ['Lovable', 'softgen'], sentiment: 'angry', signal_type: '乱写', topic: '希望支持自定义域名', module: '计费与额度', impact: '7', summary_zh: 'x'.repeat(200) },
    { id: 'x:2', relevant: false },
  ] });
  const aliases = new Map([['lovable', 'lovable'], ['lovable.dev', 'lovable']]);
  const a = toLabel(parsed.items[0], { platform: 'x', external_id: '1' }, aliases, 'm', 'v');
  expect(a).toMatchObject({ brand: 'lovable', products: ['lovable', 'softgen'], sentiment: 'neutral', signal_type: '其他', useful: true, impact: 2, module: '计费与额度' });
  expect(a.topic).toBe(''); // 其他 类型不归并
  expect(a.summary_zh).toHaveLength(160);
  const b = toLabel(parsed.items[1], { platform: 'x', external_id: '2' }, aliases, 'm', 'v');
  expect(b).toMatchObject({ relevant: false, useful: false, brand: 'other', signal_type: '', module: '' });
  const c = toLabel(LabelBatchSchema.parse({ items: [{ id: 'r:3', relevant: true, useful: true, brand: 'other', products: [], signal_type: '卡点', topic: '部署后白屏', impact: 5 }] }).items[0], { platform: 'r', external_id: '3' }, aliases, 'm', 'v');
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
  const s = { id: 's', type: 'x_search', name: '', enabled: true, params: { query: '(bolt.new OR @boltdotnew)' }, product: 'bolt', cap: 60, schedule: 'daily', note: '', added_by: '', added_at: '' } as const;
  expect(xQuery(s, false)).toBe('((bolt.new OR @boltdotnew)) -is:retweet -is:reply');
  expect(xQuery(s, true)).toBe('((bolt.new OR @boltdotnew)) -is:retweet');
  // 源查询整体裹括号：不裹的话追加的过滤器只绑最后一个 OR 分支
  expect(xQuery({ ...s, params: { query: 'a OR b' } }, false)).toBe('(a OR b) -is:retweet -is:reply');
  // 官号不过滤 reply：官方公告常是线程，第二条起都算 reply，取回来之后再按 isOwnThread 筛
  expect(xQuery({ ...s, type: 'x_account', params: { handle: 'v0' } }, false)).toBe('(from:v0 -is:retweet)');
});

test('官号只留原创帖与自己的线程续帖，回复别人的不算官方动态', () => {
  expect(isOwnThread({ author_id: 'A' })).toBe(true);                                                                              // 原创
  expect(isOwnThread({ author_id: 'A', in_reply_to_user_id: 'A', referenced_tweets: [{ type: 'replied_to', id: 'x' }] })).toBe(true);   // 自己的线程续帖
  expect(isOwnThread({ author_id: 'A', in_reply_to_user_id: 'B', referenced_tweets: [{ type: 'replied_to', id: 'x' }] })).toBe(false);  // 回复别人
  expect(isOwnThread({ author_id: 'A', referenced_tweets: [{ type: 'replied_to', id: 'x' }] })).toBe(false);                            // 缺字段按回复别人处理
  expect(isOwnThread({ author_id: 'A', referenced_tweets: [{ type: 'quoted', id: 'x' }] })).toBe(true);                                 // 引用别人的帖子仍是官方动态
});

test('搜索请求带上 in_reply_to_user_id，否则判不出线程续帖', async () => {
  const seen: string[] = [];
  const real = globalThis.fetch;
  (globalThis as any).fetch = async (u: URL) => { seen.push(String(u)); return { ok: true, status: 200, json: async () => ({ data: [] }) } as any; };
  try {
    await new XClient('token').search('from:v0 -is:retweet', 10);
  } finally {
    (globalThis as any).fetch = real;
  }
  expect((new URL(seen[0]).searchParams.get('tweet.fields') ?? '').split(',')).toContain('in_reply_to_user_id');
});

test('查询按 OR 子句拆开，过滤器不算子句', () => {
  expect(queryClauses('("ai app builder" OR "no-code ai" OR app generator) -is:reply')).toEqual(['ai app builder', 'no-code ai', 'app generator']);
  expect(queryFilters('("a" OR "b") -is:reply -lang:pt')).toEqual(['-is:reply', '-lang:pt']);
  expect(queryClauses('claude code')).toEqual(['claude code']);        // 单子句源：拆不出多个，不参与子句 ROI
  expect(queryClauses('from:v0 -is:retweet')).toEqual(['from:v0']);
});

test('只删子句才算收窄：加词、改过滤器、去引号、删光都不算', () => {
  const q = '("a" OR "b" OR "c") -is:reply';
  expect(narrowsQuery(q, '("a" OR "b") -is:reply')).toBe(true);
  expect(narrowsQuery(q, '("a") -is:reply')).toBe(true);
  expect(narrowsQuery(q, '("a" OR "b" OR "d") -is:reply')).toBe(false);   // 换了个新词
  expect(narrowsQuery(q, '("a" OR "b")')).toBe(false);                    // 偷偷去掉了过滤器
  expect(narrowsQuery(q, '("a" OR "b") -is:reply -lang:pt')).toBe(false); // 偷偷加了过滤器
  expect(narrowsQuery(q, q)).toBe(false);                                 // 没变
  expect(narrowsQuery(q, '() -is:reply')).toBe(false);                    // 删光
  // 去掉引号是放宽而不是收窄："a b" 是精确短语，a b 是两个词的 AND，召回面大得多
  expect(narrowsQuery('("ai app builder" OR "no-code ai") -is:reply', '(ai app builder) -is:reply')).toBe(false);
  expect(narrowsQuery('("a" OR "b" OR "c") -is:reply', '(a OR b) -is:reply')).toBe(false);
  // 原查询就没写括号时判不了：追加的过滤器只绑最后一个分支，删词的净效果不一定是收窄
  expect(narrowsQuery('a OR b OR c -is:reply', 'a OR b -is:reply')).toBe(false);
  expect(narrowsQuery('a OR b OR c -is:reply', 'a OR b')).toBe(false);
  // 塞一个 - 分支进括号是极大放宽：(x OR -is:reply) 匹配所有非回复推文
  expect(narrowsQuery('(v0.dev OR v0.app OR "v0 by vercel")', '(v0.dev OR -is:reply)')).toBe(false);
  expect(narrowsQuery('("a" OR "b" OR -spam)', '("a")')).toBe(true);   // 删掉 - 分支本身是收窄
  // 引号里的 OR 不是分隔符
  expect(rawClauses('("a OR b" OR "c")')).toEqual(['"a OR b"', '"c"']);
  expect(narrowsQuery('("a OR b" OR "c")', '("a OR b")')).toBe(true);
  expect(narrowsQuery('("a OR b" OR "c")', '(b" OR "c")')).toBe(false);
  // 括号外还有 OR 的查询判不了包含关系，一律不认
  expect(narrowsQuery('(x OR y) a OR b', '(x) b OR a')).toBe(false);
  // 丢掉括号是放宽：追加的 -is:retweet / -is:reply 只绑最后一个 OR 分支
  expect(narrowsQuery('("a" OR "b" OR "c") -is:reply', '"a" OR "b" -is:reply')).toBe(false);
  expect(narrowsQuery('("a" OR "b" OR "c") -is:reply', '"a" -is:reply')).toBe(true);   // 只剩一个子句时可以不写括号
  // 小写 or 在 X 里是普通词，不是运算符
  expect(narrowsQuery('(a or b)', '(a)')).toBe(false);
  expect(narrowsQuery('("a" OR "b" OR "c")', '("a" or "b")')).toBe(false);
  expect(rawClauses('(a or b)')).toEqual(['a or b']);
  // -(a OR b) 是排除组，删里面的词等于少排除，是放宽
  expect(narrowsQuery('x -(b OR c)', 'x -(b)')).toBe(false);
});

describe('低风险提案自动落地的判据', () => {
  const ctx: AutoApplyCtx = {
    sources: {
      's1': { type: 'x_search', cap: 40, enabled: true, product: 'lovable', params: { query: '("a" OR "b") -is:reply' } },
      's2': { type: 'reddit_subreddit', cap: 0, enabled: true, product: '', params: { subreddit: 'test' } },
      's3': { type: 'x_account', cap: 20, enabled: false, product: 'cursor', params: { handle: 'x' } },
      'own': { type: 'x_search', cap: 0, enabled: true, product: 'medo', params: { query: '("a" OR "b") -is:reply' } },
      'multi': { type: 'x_search', cap: 30, enabled: true, product: 'bolt', params: { query: '("a" OR "b") -is:reply', lang: 'en' } },
      'hn': { type: 'hn_query', cap: 30, enabled: true, product: '', params: { query: '("a" OR "b") -is:reply' } },
      'good': { type: 'reddit_subreddit', cap: 25, enabled: true, product: 'lovable', params: { subreddit: 'lovable' } },
      'fresh': { type: 'reddit_subreddit', cap: 25, enabled: true, product: '', params: { subreddit: 'new' } },
      'cool': { type: 'reddit_subreddit', cap: 25, enabled: true, product: '', params: { subreddit: 'cool' } },
      'added': { type: 'reddit_subreddit', cap: 10, enabled: true, product: '', params: { subreddit: 'added' } },
      'small': { type: 'reddit_subreddit', cap: 8, enabled: true, product: '', params: { subreddit: 'small' } },
      'frac': { type: 'reddit_subreddit', cap: 40, enabled: true, product: '', params: { subreddit: 'frac' } },
      'near': { type: 'reddit_subreddit', cap: 50, enabled: true, product: '', params: { subreddit: 'near' } },
      'unl': { type: 'reddit_subreddit', cap: 0, enabled: true, product: '', params: { subreddit: 'unl' } },
      'unlf': { type: 'reddit_subreddit', cap: 0, enabled: true, product: '', params: { subreddit: 'unlf' } },
    },
    ownProducts: ['medo'],
    cooldownSources: ['cool'],
    budget: { monthSpendUsd: 20, monthlyCapUsd: 120 },
    stats: { s1: { labeled: 90, useful: 11 }, s2: { labeled: AUTO_DISABLE_MIN_LABELED, useful: 0 }, s3: { labeled: 0, useful: 0 },
      good: { labeled: 100, useful: 60 }, fresh: { labeled: AUTO_DISABLE_MIN_LABELED - 1, useful: 0 },
      cool: { labeled: 100, useful: 2 }, added: { labeled: 100, useful: 60 }, small: { labeled: 100, useful: 2 }, near: { labeled: 100, useful: 60 }, unl: { labeled: 100, useful: 2 }, unlf: { labeled: 100, useful: 2 }, frac: { labeled: 51, useful: 10 } },
    clauseStats: {
      s1: { a: { labeled: 60, useful: 9 }, b: { labeled: AUTO_NARROW_MIN_LABELED, useful: 1 } },
      hn: { a: { labeled: 60, useful: 9 }, b: { labeled: AUTO_NARROW_MIN_LABELED, useful: 0 } },
      multi: { a: { labeled: 60, useful: 9 }, b: { labeled: AUTO_NARROW_MIN_LABELED, useful: 0 } },
      own: { a: { labeled: 60, useful: 9 }, b: { labeled: AUTO_NARROW_MIN_LABELED, useful: 0 } },
    },
  };
  const rule = (changes: Parameters<typeof autoApplyRule>[0]) => autoApplyRule(changes, ctx)?.rule ?? null;

  test('停抓零产出源、收窄查询认下来', () => {
    expect(rule([{ key: 'sources', op: 'update', id: 's2', value: { enabled: false } }])).toBe('停抓零产出源');
    expect(rule([{ key: 'sources', op: 'update', id: 's1', value: { params: { query: '("a") -is:reply' } } }])).toBe('收窄查询子句');
    expect(autoApplyRule([{ key: 'sources', op: 'update', id: 's1', value: { params: { query: '("a") -is:reply' } } }], ctx)?.why).toContain('b');
  });

  test('调上限不再自动落地：付费源抓多少条由预算分配器每天算', () => {
    for (const v of [20, 80, 0, 5]) expect(rule([{ key: 'sources', op: 'update', id: 's1', field: 'cap', value: v }])).toBe(null);
    expect(rule([{ key: 'sources', op: 'update', id: 'good', value: { cap: 50 } }])).toBe(null);
  });

  test('加产品、加免费源、加 X 官号能自动落地；加 X 搜索与自家产品的源留给人', () => {
    expect(rule([{ key: 'products', op: 'add', id: 'newco', value: { name: 'newco', label: 'NewCo', aliases: ['newco.ai'] } }])).toBe('加产品');
    expect(rule([{ key: 'products', op: 'add', id: 'evil', value: { name: 'evil', label: 'Evil', is_own: true } }])).toBe(null);   // 不许自动换掉「我们自己」
    expect(rule([{ key: 'products', op: 'add', value: { label: '没有 slug' } }])).toBe(null);
    expect(rule([{ key: 'sources', op: 'add', value: { type: 'feed', name: 'Some blog', params: { url: 'https://example.com/feed' } } }])).toBe('加免费源');
    expect(rule([{ key: 'sources', op: 'add', value: { type: 'hn_query', name: 'x', params: { query: 'a' } } }])).toBe('加免费源');
    expect(rule([{ key: 'sources', op: 'add', value: { type: 'reddit_subreddit', name: 'r/x', params: { subreddit: 'x' } } }])).toBe('加免费源');
    expect(rule([{ key: 'sources', op: 'add', value: { type: 'x_account', name: '@newco', params: { handle: 'newco' }, product: 'newco' } }])).toBe('加 X 官号');
    expect(rule([{ key: 'sources', op: 'add', value: { type: 'x_search', name: 'x', params: { query: '(a)' } } }])).toBe(null);          // 关键词搜索按条计费最贵
    expect(rule([{ key: 'sources', op: 'add', value: { type: 'feed', name: 'own', params: { url: 'https://example.com/feed' }, product: 'medo' } }])).toBe(null);
    expect(rule([{ key: 'sources', op: 'add', value: { type: 'feed', name: 'off', params: { url: 'https://example.com/feed' }, enabled: false } }])).toBe(null);
    expect(rule([{ key: 'sources', op: 'add', value: { type: '不存在的类型', name: 'x', params: {} } }])).toBe(null);
    expect(rule([{ key: 'sources', op: 'add', value: null }])).toBe(null);
    // 自动加的源不许自带上限和频率；页面与订阅源只认公网 https 域名（线索可能来自匿名访客建议）
    const feedAdd = (v: Record<string, unknown>) => rule([{ key: 'sources', op: 'add', value: { type: 'feed', name: 'f', params: { url: 'https://example.com/feed' }, ...v } }]);
    expect(feedAdd({ cap: 0, schedule: 'daily' })).toBe('加免费源');
    expect(feedAdd({ cap: 1000 })).toBe(null);
    expect(feedAdd({ schedule: 'hourly' })).toBe(null);
    for (const url of ['http://example.com/feed', 'https://10.0.0.5/feed', 'https://localhost/feed', 'https://metabase/feed', 'https://svc.cluster.local/feed', 'https://foo.internal/x', 'https://user:pw@example.com/feed', 'https://example.com:8443/feed', 'not a url', ''])
      expect(feedAdd({ params: { url } })).toBe(null);
    expect(rule([{ key: 'sources', op: 'add', value: { type: 'changelog', name: 'c', params: { url: 'http://169.254.169.254/latest' } } }])).toBe(null);
    expect(isPublicHttpsUrl('https://blog.example.co.uk/a?b=1')).toBe(true);
    // 加付费源要看月预算余量；免费源不看
    const tight = { ...ctx, budget: { monthSpendUsd: 120 * AUTO_ADD_MAX_SPEND_RATIO, monthlyCapUsd: 120 } };
    const acct = [{ key: 'sources' as const, op: 'add' as const, value: { type: 'x_account', name: '@newco', params: { handle: 'newco' } } }];
    expect(autoApplyRule(acct, tight)).toBe(null);
    expect(autoApplyRule(acct, { ...ctx, budget: undefined })).toBe(null);
    expect(autoApplyRule(acct, { ...ctx, budget: { monthSpendUsd: Number.NaN, monthlyCapUsd: 120 } })).toBe(null);
    expect(autoApplyRule([{ key: 'sources', op: 'add', value: { type: 'feed', name: 'b', params: { url: 'https://example.com/feed' } } }], tight)?.rule).toBe('加免费源');
  });

  test('冷却期内不再自动动同一个源', () => {
    const dead = { ...ctx, stats: { ...ctx.stats, cool: { labeled: 100, useful: 0 } } };
    expect(autoApplyRule([{ key: 'sources', op: 'update', id: 'cool', value: { enabled: false } }], dead)).toBe(null);
    expect(autoApplyRule([{ key: 'sources', op: 'update', id: 'cool', value: { enabled: false } }], { ...dead, cooldownSources: [] })?.rule).toBe('停抓零产出源');
  });

  test('放宽、改名单、动预算与提示词都不认', () => {
    expect(rule([{ key: 'sources', op: 'update', id: 's1', field: 'cap', value: 80 }])).toBe(null);        // 提高上限
    expect(rule([{ key: 'sources', op: 'update', id: 's1', field: 'cap', value: 0 }])).toBe(null);         // 改成不限
    expect(rule([{ key: 'sources', op: 'update', id: 's1', value: { enabled: false } }])).toBe(null);      // 有产出的源不自动停
    expect(rule([{ key: 'sources', op: 'update', id: 's3', value: { enabled: true } }])).toBe(null);       // 重新启用
    expect(rule([{ key: 'sources', op: 'remove', id: 's1' }])).toBe(null);
    expect(rule([{ key: 'products', op: 'remove', id: 'lovable' }])).toBe(null);
    expect(rule([{ key: 'products', op: 'update', id: 'lovable', field: 'track', value: 'infra' }])).toBe(null);
    expect(rule([{ key: 'budget', op: 'update', field: 'x_price_per_post', value: 0.001 }])).toBe(null);
    expect(rule([{ key: 'prompts', op: 'set', field: 'enrich', value: 'x' }])).toBe(null);
    expect(rule([{ key: 'sources', op: 'update', id: 's1', field: 'schedule', value: 'hourly' }])).toBe(null);
    expect(rule([{ key: 'sources', op: 'update', id: '不存在', field: 'cap', value: 1 }])).toBe(null);
    expect(rule([])).toBe(null);
    expect(rule([{ key: 'sources', op: 'update', id: 'own', field: 'cap', value: 10 }])).toBe(null);                          // 自家产品的源不限流
    expect(rule([{ key: 'sources', op: 'update', id: 'own', value: { params: { query: '("a") -is:reply' } } }])).toBe(null);  // 自家产品的源也不收窄
  });

  test('收窄里夹带别的改动、或改了别的参数键就不认', () => {
    expect(rule([{ key: 'sources', op: 'update', id: 's1', value: { params: { query: '("a") -is:reply' }, cap: 80 } }])).toBe(null);
    expect(rule([{ key: 'sources', op: 'update', id: 's2', value: { params: { subreddit: '别的社区' } } }])).toBe(null);
    expect(rule([{ key: 'sources', op: 'update', id: 's1', value: { params: {} } }])).toBe(null);
    // params 有多个键时，query 收窄了但另一个键被改掉，也不认
    expect(autoApplyRule([{ key: 'sources', op: 'update', id: 'multi', value: { params: { query: '("a") -is:reply', lang: 'ja' } } }], ctx)).toBe(null);
    expect(autoApplyRule([{ key: 'sources', op: 'update', id: 'multi', value: { params: { query: '("a") -is:reply', lang: 'en' } } }], ctx)?.rule).toBe('收窄查询子句');
  });

  test('删子句要有数据支撑：有产出的、以及统计里查不到的都不许自动删', () => {
    const drop = (q: string, c = ctx) => autoApplyRule([{ key: 'sources', op: 'update', id: 's1', value: { params: { query: q } } }], c)?.rule ?? null;
    expect(drop('("a") -is:reply')).toBe('收窄查询子句');   // 删 b：抓够样本且只有 1 条有用
    expect(drop('("b") -is:reply')).toBe(null);             // 删 a：60 抓 9 有用
    // 分子句统计靠正文文本匹配，靠链接命中的子句在统计里是 0 条，不能当「死子句」放行
    expect(drop('("a") -is:reply', { ...ctx, clauseStats: { s1: { a: { labeled: 60, useful: 9 } } } })).toBe(null);
    expect(drop('("a") -is:reply', { ...ctx, clauseStats: undefined })).toBe(null);
    expect(drop('("a") -is:reply', { ...ctx, clauseStats: { s1: { a: { labeled: 60, useful: 9 }, b: { labeled: AUTO_NARROW_MIN_LABELED - 1, useful: 0 } } } })).toBe(null);
    // HN 走全文检索，括号与 OR 都不是运算符，删词是放宽，不走这条规则
    expect(autoApplyRule([{ key: 'sources', op: 'update', id: 'hn', value: { params: { query: '("a") -is:reply' } } }], ctx)).toBe(null);
  });

  test('一条提案只做一件事', () => {
    expect(rule([{ key: 'sources', op: 'update', id: 's2', value: { enabled: false } }, { key: 'sources', op: 'add', value: { type: 'feed', name: 'b', params: { url: 'https://example.com/feed' } } }])).toBe(null);
    expect(rule([{ key: 'sources', op: 'update', id: 's2', value: { cap: 15, enabled: false } }])).toBe(null);
    expect(AUTO_APPLY_MAX).toBe(3);
  });
});

test('掉出 7 天检索窗口的 since_id 当过期处理', () => {
  const at = (ms: number) => String((BigInt(Math.round(ms - 1288834974657)) << 22n) | 1n);
  const now = Date.UTC(2026, 8, 28, 12, 0, 0);
  expect(staleSinceId(at(now - 3600_000), now)).toBe(false);                                   // 1 小时前
  expect(staleSinceId(at(now - (SEARCH_WINDOW_HOURS - 3) * 3600_000), now)).toBe(false);        // 窗口内，还留着余量
  expect(staleSinceId(at(now - (SEARCH_WINDOW_HOURS - 1) * 3600_000), now)).toBe(true);         // 只剩 1 小时，按过期处理
  expect(staleSinceId(at(now - 30 * 24 * 3600_000), now)).toBe(true);                           // 30 天前
  expect(staleSinceId('not-a-number', now)).toBe(true);
  expect(staleSinceId('', now)).toBe(true);
});

test('游标过期时不再把它发给 X，接口报 400 也会去掉游标重试', async () => {
  const seen: string[] = [];
  const real = globalThis.fetch;
  let n = 0;
  (globalThis as any).fetch = async (u: URL) => {
    seen.push(String(u));
    n += 1;
    // 第一次带着游标，模拟 X 的 400；去掉游标后成功
    if (n === 1) return { ok: false, status: 400, text: async () => '{"errors":[{"message":"\'since_id\' must be a tweet id created after ..."}]}' } as any;
    return { ok: true, status: 200, json: async () => ({ data: [] }) } as any;
  };
  try {
    await new XClient('token').search('from:v0 -is:retweet', 10, '1234567890');
  } finally {
    (globalThis as any).fetch = real;
  }
  expect(new URL(seen[0]).searchParams.get('since_id')).toBe('1234567890');
  expect(new URL(seen[1]).searchParams.get('since_id')).toBe(null);   // 重试时去掉了游标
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

test('redditTriggerArgs', () => {
  const [i, p] = redditTriggerArgs({ id: 'a', type: 'reddit_subreddit', name: '', enabled: true, params: { subreddit: 'lovable' }, product: 'lovable', cap: 25, schedule: 'daily', note: '', added_by: '', added_at: '' });
  expect(i[0]).toEqual({ url: 'https://www.reddit.com/r/lovable/', sort_by: 'New', sort_by_time: 'Today' }); expect(p).toMatchObject({ discover_by: 'subreddit_url', limit_per_input: 25 });
  const [i2, p2] = redditTriggerArgs({ id: 'b', type: 'reddit_keyword', name: '', enabled: true, params: { keyword: 'medo.dev' }, product: 'medo', cap: 0, schedule: 'daily', note: '', added_by: '', added_at: '' });
  expect(i2[0]).toEqual({ keyword: 'medo.dev', date: 'Today', sort_by: 'New' }); expect(p2.limit_per_input).toBe(10);
});

describe('db-backed', () => {
  let mod: TestingModule;
  const llm = new FakeLlm(() => ({ items: [] }));
  beforeAll(async () => { mod = await coreModule('radar_test_lab', llm); });
  afterAll(async () => { await mod.get(ClickHouseService).command('DROP DATABASE IF EXISTS radar_test_lab'); await mod.close(); });

  test('strategy defaults, versions, rollback, proposals', async () => {
    const st = mod.get(StrategyService);
    const s = await st.get();
    expect(s.products.find((p) => p.is_own)?.name).toBe('medo');
    expect(s.sources.length).toBeGreaterThan(40);
    expect((await st.versions()).map((v) => v.version)).toEqual([1]);
    await expect(st.set('products', [], 'u')).rejects.toThrow('is_own');
    const v2 = await st.set('budget', { ...s.budget, monthly_cap_usd: 200 }, 'u', '涨预算');
    expect(v2).toBe(2); expect((await st.budget()).monthly_cap_usd).toBe(200);
    const pid = await st.createProposal({ title: '停抓 r/SaaS', reason: 'r', evidence: 'e', changes: [{ key: 'sources', op: 'update', id: s.sources.find((x) => x.params.subreddit === 'SaaS')!.id, value: { enabled: false } }] }, 'agent:review');
    await expect(st.createProposal({ title: 'bad', reason: '', evidence: '', changes: [{ key: 'sources', op: 'remove', id: 'nope' }] }, 'agent:review')).rejects.toThrow('没有 nope');
    const d = await st.decide(pid, 'approve', 'u', 'ok');
    expect(d).toEqual({ status: 'approved', version: 3 });
    expect((await st.sources()).some((x) => x.params.subreddit === 'SaaS')).toBe(false);
    expect((await st.sources(false)).find((x) => x.params.subreddit === 'SaaS')?.enabled).toBe(false);
    await expect(st.decide(pid, 'reject', 'u')).rejects.toThrow('已经是');
    expect(await st.rollback(1, 'u')).toBe(4);
    expect((await st.budget()).monthly_cap_usd).toBe(45); expect((await st.sources()).some((x) => x.params.subreddit === 'SaaS')).toBe(true);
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

  test('uncapped own X source: first run only looks back 24h, later runs use since_id', async () => {
    const calls: { since?: string; start?: string }[] = [];
    // 游标要用真实形状的 snowflake id：小数字解码出来是 2010 年，会被当成掉出检索窗口而丢掉
    const fresh = String((BigInt(Date.now() - 1288834974657) << 22n) | 1n);
    const fake: XApi = {
      search: async (_q, _n, sinceId, _t, startTime) => { calls.push({ since: sinceId, start: startTime }); return { data: [], meta: { newest_id: fresh } }; },
      count: async () => 0,
    };
    const st = mod.get(StrategyService);
    const own = (await st.ownProduct())!.name;
    const src = (await st.sources()).find((s) => s.type === 'x_search' && s.product === own)!;
    const other = (await st.sources()).find((s) => s.type === 'x_search' && s.product !== own)!;
    const x = mod.get(XService);
    await x.runSources([src, other], fake);
    const ageH = (Date.now() - new Date(calls[0].start!).getTime()) / 3600_000;
    expect(ageH).toBeGreaterThan(FIRST_RUN_HOURS - 0.1);
    expect(ageH).toBeLessThan(FIRST_RUN_HOURS + 0.1);
    expect(calls[1].start).toBeUndefined(); // 有上限的源首跑不限时间窗，靠 cap 控量
    calls.length = 0;
    await x.runSources([src], fake);
    expect(calls[0]).toEqual({ since: fresh, start: undefined });
    // 游标老过检索窗口时按首跑处理，不再把它发给 X
    await mod.get(StoreService).setState('x_cursor', src.id, { since_id: '900' });
    calls.length = 0;
    await x.runSources([src], fake);
    expect(calls[0].since).toBeUndefined();
    expect(calls[0].start).toBeDefined();
  });

  test('reddit trigger from sources', async () => {
    const calls: [Record<string, unknown>, Record<string, unknown>][] = [];
    const fake: BdApi = { trigger: async (_ds, inputs, params = {}) => { calls.push([inputs[0], params]); return `sd${calls.length}`; }, progress: async () => 'ready', download: async () => [] };
    const sources = (await mod.get(StrategyService).sources()).filter((s) => ['r/lovable', 'r/vibecoding', 'Reddit 关键词 medo.dev'].includes(s.name));
    const out = await mod.get(BrightDataService).triggerRedditPosts(sources, fake);
    expect(out.jobs).toBe(3);
    expect(calls.filter((c) => c[1].discover_by === 'subreddit_url').map((c) => c[0].url)).toEqual(['https://www.reddit.com/r/lovable/', 'https://www.reddit.com/r/vibecoding/']);
    expect(calls.filter((c) => c[1].discover_by === 'keyword').map((c) => c[0].keyword)).toEqual(['medo.dev']);
  });

  test('reddit comments only for useful or product-subreddit posts', async () => {
    const store = mod.get(StoreService);
    const t = new Date(Date.now() - 5 * 3600_000);
    const mk = (i: string, comm: string) => mention({ platform: 'reddit', external_id: i, title: i, community: comm, url: `https://www.reddit.com/r/${comm}/comments/${i}/t/`, published_at: t, metrics: { comments: 10 } });
    await store.upsertMentions([mk('rel', 'SaaS'), mk('noise', 'cats'), mk('brand', 'lovable')]);
    await store.upsertMentions([{ ...mk('few', 'lovable'), metrics: { comments: 1 } }]);
    await store.upsertLabels([label({ platform: 'reddit', external_id: 'rel', relevant: true, useful: true, brand: 'industry', model: 't', prompt_version: 'v' }),
                              label({ platform: 'reddit', external_id: 'noise', relevant: false, brand: 'other', model: 't', prompt_version: 'v' })]);
    const calls: Record<string, unknown>[][] = [];
    const fake: BdApi = { trigger: async (_ds, inputs) => { calls.push(inputs); return 'sd_c'; }, progress: async () => 'ready', download: async () => [] };
    const bd = mod.get(BrightDataService);
    const out = await bd.triggerRedditComments(fake, 10);
    expect(out.posts).toBe(2);
    expect(calls[0].map((i) => i.url).sort()).toEqual(['https://www.reddit.com/r/SaaS/comments/rel/t/', 'https://www.reddit.com/r/lovable/comments/brand/t/']);
    expect(await bd.triggerRedditComments(fake, 10)).toEqual({ jobs: 0 });
  });

  test('labelPending writes labels, fills missing, then clusters into topics', async () => {
    const store = mod.get(StoreService);
    const now = new Date();
    await store.upsertMentions([
      mention({ platform: 'x', external_id: 'l1', text: 'lovable.dev please add custom domains', published_at: now }),
      mention({ platform: 'x', external_id: 'l2', text: 'can I bind my own domain in lovable?', published_at: now }),
      mention({ platform: 'x', external_id: 'l3', text: 'bolt.new deploy white screen again', published_at: now }),
    ]);
    llm.handler = (system, user) => {
      if (system.includes('情报分析员')) {
        const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
        return { items: ids.filter((id) => id !== 'x:l3').map((id) => (id === 'x:l1' || id === 'x:l2'
          ? { id, relevant: true, useful: true, why_useful: '需求', brand: 'lovable', products: ['lovable'], sentiment: 'neutral', signal_type: '需求', topic: '希望支持自定义域名', module: '部署与域名', impact: 3, summary_zh: '想绑域名' }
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
    const list = await topics.list({ kind: '需求' });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ title: '希望支持自定义域名绑定', mention_count: 2, products: ['lovable'], new_7d: 2, status: '待评估' });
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
    await store.upsertMentions(Object.keys(want).map((id) => mention({ platform: 'x', external_id: id, text: `lovable ${want[id]}`, published_at: now })));
    await store.upsertLabels(Object.keys(want).map((id) => label({ platform: 'x', external_id: id, relevant: true, useful: true, brand: 'lovable', signal_type: '需求', topic: want[id], impact: 3, summary_zh: want[id], model: 'm', prompt_version: 'enrich_v2' })));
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
    expect((await topics.list({ kind: '需求' })).length).toBe(3);
    const r = await topics.consolidate('agent:consolidate', 250, ['需求']);
    // 人动过的话题不送去重：只讲一个产品的人工标题当目标时改不了名，会把泛称话题吸进来（线上实测「Replit 宕机」吸进了「模型质量下降」）
    expect(seenTitles).not.toContain('自定义域名');
    expect(r).toMatchObject({ groups: 0, merged: 0, skipped_human: 1, errors: [] });
    const left = await topics.list({ kind: '需求', order: 'count' });
    expect(new Set(left.map((t) => `${t.title_override || t.title}:${t.mention_count}`))).toEqual(new Set(['自定义域名:2', '能绑定自己的域名吗:2', '想要暗色模式:1']));
    expect(left.find((t) => t.title_override === '自定义域名')!.status).toBe('已排期'); // 人工状态保住
    // 目标不是人工动过的：换成组的共同标题，refresh 之后也不被覆盖；被并掉的不在列表里
    const [a, b] = ['暗色模式开关', '夜间主题'];
    await store.upsertMentions([a, b].map((t, i) => mention({ platform: 'x', external_id: `dk${i}`, text: `lovable ${t}`, published_at: now })));
    await store.upsertLabels([a, b].map((t, i) => label({ platform: 'x', external_id: `dk${i}`, relevant: true, useful: true, brand: 'lovable', signal_type: '需求', topic: t, impact: 3, summary_zh: t, model: 'm', prompt_version: 'enrich_v2' })));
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
    expect((await topics.consolidate('agent:consolidate', 250, ['需求'])).merged).toBe(2);
    await topics.refresh();
    const dark = (await topics.list({ kind: '需求', order: 'count' })).filter((t) => !t.title_override);
    expect(dark.map((t) => [t.title, t.mention_count])).toEqual([['希望支持暗色模式', 3], ['能绑定自己的域名吗', 2]]);
    // 被并掉的话题再被模型「新建」时，要落回合并目标
    await store.upsertMentions([mention({ platform: 'x', external_id: 'l7', text: `lovable ${a}`, published_at: now })]);
    await store.upsertLabels([label({ platform: 'x', external_id: 'l7', relevant: true, useful: true, brand: 'lovable', signal_type: '需求', topic: a, impact: 3, summary_zh: 'x', model: 'm', prompt_version: 'enrich_v2' })]);
    want.l7 = a;
    await topics.clusterPending();
    expect((await topics.list({ kind: '需求', order: 'count' }))[0]).toMatchObject({ title: '希望支持暗色模式', mention_count: 4 });
  });

  test('已成形的单产品话题不被并进别的产品或泛称话题，产品相同的才并', async () => {
    const store = mod.get(StoreService), topics = mod.get(TopicsService);
    const now = new Date();
    const seed = async (prefix: string, brand: string, title: string, n: number) => {
      const ids = Array.from({ length: n }, (_, i) => `${prefix}${i}`);
      await store.upsertMentions(ids.map((id) => mention({ platform: 'x', external_id: id, text: `${brand} ${title}`, published_at: now })));
      await store.upsertLabels(ids.map((id) => label({ platform: 'x', external_id: id, relevant: true, useful: true, brand, signal_type: '卡点', topic: title, impact: 3, summary_zh: title, model: 'm', prompt_version: 'enrich_v2' })));
      return ids;
    };
    const titleOf = new Map<string, string>();
    for (const [prefix, brand, title, n] of [['qa', 'lovable', 'Lovable 额度消耗过快', 4], ['qb', 'cursor', 'Cursor 额度异常消耗', 3], ['qc', 'lovable', 'Lovable credits 烧得太快', 3], ['qd', 'bolt', 'Bolt 额度一下就没了', 1]] as const) {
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
    const r = await topics.consolidate('agent:consolidate', 250, ['卡点']);
    // Cursor 那个有 3 条且产品不同，保持独立；同是 Lovable 的 3 条与只有 1 条的 Bolt 并进来
    expect(r).toMatchObject({ groups: 1, merged: 2, kept_established: 1 });
    const left = await topics.list({ kind: '卡点', order: 'count' });
    expect(left.map((t) => [t.title, t.mention_count])).toEqual([['AI 工具额度消耗过快', 8], ['Cursor 额度异常消耗', 3]]);
  });

  test('两个已成形的跨产品泛称话题：模型看原文复核，说是同一件事且标题不更宽才并', async () => {
    const store = mod.get(StoreService), topics = mod.get(TopicsService);
    const now = new Date();
    const titleOf = new Map<string, string>();
    const seed = async (prefix: string, title: string, brands: string[]) => {
      const ids = brands.map((_, i) => `${prefix}${i}`);
      await store.upsertMentions(ids.map((id, i) => mention({ platform: 'x', external_id: id, text: `${brands[i]} ${title}`, published_at: now })));
      await store.upsertLabels(ids.map((id, i) => label({ platform: 'x', external_id: id, relevant: true, useful: true, brand: brands[i], signal_type: '可学做法', topic: title, impact: 3, summary_zh: `${title} 原文 ${i}`, model: 'm', prompt_version: 'enrich_v2' })));
      for (const id of ids) titleOf.set(id, title);
    };
    await seed('sa', '先写规格再让 AI 写码', ['lovable', 'cursor', 'lovable', 'cursor']);
    await seed('sb', '先出规划再写代码', ['bolt', 'replit', 'bolt']);
    await seed('sc', '给 Agent 设权限边界', ['lovable', 'bolt', 'bolt']);
    await seed('sd', '用测试验证 Agent 产出', ['cursor', 'replit', 'cursor']);
    // 标题点了产品名的跨产品话题仍是专属话题，代码直接留下
    await seed('se', 'Lovable 额度烧得快', ['lovable', 'bolt', 'lovable']);
    await seed('sf', '额度烧得快', ['cursor', 'replit', 'bolt']);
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
        return { groups: [{ title: '先出规格再让 AI 写码', target: by('规格'), members: [by('规划')] }, { title: 'Agent 治理', target: by('权限'), members: [by('测试')] }, { title: '额度烧得快', target: by('额度烧得快'), members: [by('Lovable')] }] };
      }
      const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
      return { items: ids.map((id) => ({ id, topic_id: 'new', title: titleOf.get(id.slice(2))!, description: '' })) };
    };
    await topics.clusterPending();
    const r = await topics.consolidate('agent:consolidate', 250, ['可学做法']) as { merged: number; kept_established: number; checked: { same: boolean }[] };
    expect(asked).toHaveLength(2);   // 「Lovable 额度烧得快」标题点了产品，代码直接留下，不问模型
    expect(r).toMatchObject({ merged: 1, kept_established: 2 });
    expect(r.checked.map((c) => c.same).sort()).toEqual([false, true]);
    const left = (await topics.list({ kind: '可学做法', order: 'count' })).map((t) => [t.title, t.mention_count]);
    expect(left).toEqual(expect.arrayContaining([['先出规格再让 AI 写码', 7], ['给 Agent 设权限边界', 3], ['用测试验证 Agent 产出', 3]]));
    // 判过「不合」的那一对 7 天内不再问模型
    asked.length = 0;
    const again = await topics.consolidate('agent:consolidate', 250, ['可学做法']) as { check_cached: number; checked: unknown[] };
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

  test('每次 LLM 调用都落一行 llm_calls，档位按环节给（打标不思考、归并 high）', async () => {
    const store = mod.get(StoreService), db = mod.get(ClickHouseService);
    const now = new Date();
    await store.upsertMentions([mention({ platform: 'x', external_id: 'call1', text: 'lovable.dev add custom domains please', published_at: now })]);
    llm.handler = (system, user) => {
      if (system.includes('情报分析员')) {
        const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
        return { items: ids.map((id) => ({ id, relevant: true, useful: true, why_useful: '需求', brand: 'lovable', products: ['lovable'], sentiment: 'neutral', signal_type: '需求', topic: '希望支持自定义域名', module: '部署与域名', impact: 3, summary_zh: '想绑域名' })) };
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
    // 档位：打标不开思考，归并开 high
    const efforts = llm.calls.slice(before).map((c) => [c.opts.task, c.opts.thinking]);
    expect(efforts).toEqual(expect.arrayContaining([['label', 'off'], ['cluster', 'high']]));
    const rows = await db.query<{ kind: string; task: string; effort: string; outcome: string; seq: string; prompt_sha: string; ms: string }>(
      `SELECT kind, task, effort, outcome, seq, prompt_sha, ms FROM ${db.database}.llm_calls ORDER BY kind, seq`);
    // 前面用例留下的内容会让打标 / 归并多跑几批，这里只看每类调用的档位与结果
    expect([...new Set(rows.map((r) => [r.kind, r.task, r.effort, r.outcome].join('|')))]).toEqual(['cluster|cluster|high|ok', 'label|label|off|ok']);
    expect(rows[0].prompt_sha).toBe('faketest');
    expect(Number(rows[0].seq)).toBe(1);
  });
});

test('session: admin account is fixed when configured, password compare never throws on multibyte input', () => {
  const s = new SessionService({ MEDO_RADAR_ADMIN_USER: 'Admin@Example.com', MEDO_RADAR_ADMIN_PASSWORD: 'pw', MEDO_RADAR_SESSION_SECRET: 's' } as never);
  expect(s.checkLogin('admin@example.com', 'pw')).toBe('Admin@Example.com');
  expect(s.checkLogin('someone@example.com', 'pw')).toBeNull();
  expect(s.checkLogin('admin@example.com', '密码')).toBeNull();
  expect(s.verify(s.issue('Admin@Example.com'))).toBe('Admin@Example.com');
  const open = new SessionService({ MEDO_RADAR_ADMIN_USER: '', MEDO_RADAR_ADMIN_PASSWORD: 'pw', MEDO_RADAR_SESSION_SECRET: 's' } as never);
  expect(open.checkLogin(' u ', 'pw')).toBe('u');
  expect(s.verify(open.issue('someone-else'))).toBeNull(); // 配了固定账号后，别的名字签发的旧会话作废
  expect(new SessionService({ MEDO_RADAR_ADMIN_USER: '', MEDO_RADAR_ADMIN_PASSWORD: '', MEDO_RADAR_SESSION_SECRET: 's' } as never).checkLogin('u', '')).toBeNull();
});

test('rate limiter: blocks after limit within window, frees after window', () => {
  const r = new RateLimiter(2, 1000);
  r.hit('a', 0); r.hit('a', 100);
  expect(r.blocked('a', 200)).toBe(true); expect(r.blocked('b', 200)).toBe(false);
  expect(r.retryAfter('a', 200)).toBe(1);
  expect(r.blocked('a', 1101)).toBe(false);
});

test('cleanHighlights keeps only references that exist in the brief', () => {
  const brief = { headline: '', counts: { total: 0, relevant: 0, useful: 0, cost_usd: 0, sources: 0 }, topics: [{ topic_id: 't1', kind: '卡点', title: 'x', count: 1, delta: 1, products: [], why: '' }],
    events: [{ title: 'e', product: 'bolt', dt: '2026-09-17', url: 'https://e.example/1', summary: '' }], learnables: [], medo: [] };
  const out = cleanHighlights([
    { text: '  卡点结论 ', signal: '卡点', topic_id: 't1' },
    { text: '编造的链接', signal: '产品动作', url: 'https://evil.example' },
    { text: '真实链接', signal: '奇怪', url: 'https://e.example/1' },
    { text: '', signal: '需求' },
  ], brief as never);
  expect(out).toEqual([{ text: '卡点结论', signal: '卡点', topic_id: 't1' }, { text: '编造的链接', signal: '产品动作' }, { text: '真实链接', signal: '其他', url: 'https://e.example/1' }]);
});

test('要点的选材：用户反馈最多 1 条且要够多人在说，提到自家的不占名额，不够数时用排在前面的动态补', () => {
  const topic = (id: string, people: number) => ({ topic_id: id, kind: '卡点', title: id, count: people, people, delta: people, products: [], why: '' });
  const brief = { headline: '', counts: { total: 0, relevant: 0, useful: 0, cost_usd: 0, sources: 0 }, topics: [topic('few', 2), topic('many', 6), topic('many2', 9)],
    events: [{ title: 'Base44 上线 Slides', product: 'base44', dt: '2026-10-08', url: 'https://e.example/1', summary: '', signal: '产品动作' }, { title: 'Manus 融资', product: 'manus', dt: '2026-10-08', url: 'https://e.example/2', summary: '', signal: '领域事件' },
      { title: 'Cursor 上线 /visualize', product: 'cursor', dt: '2026-10-08', url: 'https://e.example/3', summary: '' }],
    learnables: [], medo: [{ summary: '有人夸 MeDo', url: 'https://m.example/1', sentiment: 'positive' }] };
  const out = cleanHighlights([
    { text: '2 人反映的卡点', signal: '卡点', topic_id: 'few' },                       // 人数不够
    { text: '6 人反映的卡点', signal: '卡点', topic_id: 'many' },                      // 留下
    { text: '9 人反映的卡点', signal: '卡点', topic_id: 'many2' },                     // 第二条用户反馈：超出名额
    { text: '没有话题的抱怨', signal: '需求', url: 'https://e.example/1' },            // 用户反馈必须指向话题
    { text: '有人夸 MeDo', signal: '口碑', url: 'https://m.example/1' },               // 提到自家的不占名额
  ], brief as never, 5);
  expect(out).toEqual([{ text: '6 人反映的卡点', signal: '卡点', topic_id: 'many' }, { text: '有人夸 MeDo', signal: '口碑', url: 'https://m.example/1' },
    { text: 'Base44 上线 Slides', signal: '产品动作', url: 'https://e.example/1' }]);    // 只剩 2 条，用第一条动态补到 3 条
  // 模型给的全是用户反馈、又都不够人数：要点全部来自动态，信号类型跟着动态走
  const none = cleanHighlights([{ text: 'x', signal: '卡点', topic_id: 'few' }], brief as never, 5);
  expect(none.map((h) => [h.text, h.signal])).toEqual([['Base44 上线 Slides', '产品动作'], ['Manus 融资', '领域事件'], ['Cursor 上线 /visualize', '产品动作']]);
  // 补位不重复已经引用过的动态：模型引用了第一条，补进来的是第二条
  expect(cleanHighlights([{ text: 'a', signal: '产品动作', url: 'https://e.example/1' }, { text: 'c', signal: '可学做法' }], brief as never, 5).map((h) => h.url)).toEqual(['https://e.example/1', undefined, 'https://e.example/2']);
  // 动态、做法类的要点不受这条规则影响
  expect(cleanHighlights([{ text: 'a', signal: '产品动作', url: 'https://e.example/2' }, { text: 'b', signal: '领域事件', url: 'https://e.example/3' }, { text: 'c', signal: '可学做法' }], brief as never, 5)).toHaveLength(3);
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
  const out = { collect: { x: { run: 'x1', sources: { 'x_search-001': { error: 'X API 400: Invalid language specifier' }, 'x_search-002': { got: 3, new: 1 } } }, pages: { sources: { 'changelog-1': { error: 'HTTP 403' } } }, bd_collect: { collected: 1 } } };
  expect(sourceErrors(out).sort()).toEqual([['changelog-1', 'HTTP 403'], ['x_search-001', 'X API 400: Invalid language specifier']]);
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
  const t = (title: string, products: string[], mention_count = 20) => ({ topic_id: title, kind: '卡点', title, title_override: '', description: '', status: '待评估', status_reason: '', merged_into: '', mention_count, author_count: mention_count,
    products, platforms: [], first_seen: '', last_seen: '', sample_ids: [], daily: [], new_7d: 0, prev_7d: 0, updated_by: 'agent:cluster', updated_at: '' }) as unknown as Topic;
  const names = [{ name: 'codex', terms: ['codex', 'openai codex'] }, { name: 'claude', terms: ['claude'] }, { name: 'claude-code', terms: ['claude code'] }, { name: 'mcp', terms: ['mcp'] }];
  const named = (x: Topic) => namedProducts(x.title, names);
  const generic = t('额度消耗过快', ['lovable', 'cursor', 'claude', 'codex']);

  test('认标题的词包含产品 name：显示名与别名都带前后缀的产品（OpenAI Codex）也认得出裸名', () => {
    const terms = productTerms([{ name: 'codex', label: 'OpenAI Codex', aliases: ['openai codex', 'codex cli', 'gpt-5-codex'] }, { name: 'amp', label: 'Amp', aliases: ['ampcode'] }]);
    expect([...namedProducts('Codex 额度消耗过快', terms)]).toEqual(['codex']);
    expect([...namedProducts('Codex 安全策略过度拒绝合法请求', terms)]).toEqual(['codex']);
    expect(namedProducts('amp 一下额度', terms).size).toBe(0);   // 日常词当名字的不认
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
