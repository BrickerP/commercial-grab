// 营销爆款数据集（marketing_ugc）：纯规则、返回解析（夹具按 2026-12-07 实测返回的结构手写，内容是虚构的）、
// 采集与费用闸门、打标与爆款、对标账号升降级与提案、每日精选、出厂名单与源校验。
import type { TestingModule } from '@nestjs/testing';
import {
  CREATOR_STATUS, PROMPT_FILES, effectiveEngagement, engagementOf, isCandidate, medianOf, nextCreatorStatus, selectHits, topShareCut, ugcAnchor, ugcScore, velocityOf,
} from '@medo-radar/shared';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { GlasserClient, GlasserService, type GlasserApi } from '../src/collectors/glasser';
import { MarketingController } from '../src/marketing/marketing.controller';
import { cleanTikTokUrl, creatorSteps, mediaUrlsOf, parseAds, parseList, parseSingle, pickOriginal, repostSnippet, retweetOf, searchSteps, xPhrase } from '../src/marketing/normalize';
import { ADS_STALE_DAYS, BudgetStop, CREATOR_PROFILE_DAYS, REPOST_MAX, REPOST_MIN_LIKES, UgcCollectService, keepFresh, snapshotDue, burstTerm } from '../src/marketing/ugc-collect.service';
import { dueToday } from '../src/sources/source-rules';
import { UgcCurateService, UgcLabelSchema, hitAuthors, usableLabel } from '../src/marketing/ugc-curate.service';
import { UgcQueryService, adActive, offtopicWhere, trendOf } from '../src/marketing/ugc-query.service';
import { ReviewService, isProductIntelProposal } from '../src/review/review.service';
import { UgcStore } from '../src/marketing/ugc.store';
import { StoreService } from '../src/mentions/store.service';
import { SourceStateService } from '../src/sources/source-state.service';
import { DatasetOverviewService } from '../src/analytics/dataset-overview.service';
import { periodOf } from '../src/digest/digest.service';
import { DEFAULT_BUDGET, SEED_BATCHES, UGC_AD_SOURCES, UGC_SEED_BATCH, UGC_THEME_SOURCES } from '../src/strategy/defaults';
import { StrategyService, validateSource } from '../src/strategy/strategy.service';
import { creatorBatches } from '../src/strategy/ugc-creators';
import { TasksService } from '../src/tasks/tasks.service';
import { PipelineService } from '../src/tasks/pipeline.service';
import { FakeGlasser, FakeLlm, anyapi, coreModule } from './helpers';
import { label, mention } from '../src/mentions/types';

const H = 3600_000;
const ago = (h: number, now = Date.now()) => new Date(now - h * H);
const unix = (d: Date) => Math.floor(d.getTime() / 1000);

// ---------- 夹具：字段结构照实测返回 ----------
const xTweet = (id: string, user: string, likes: number, at: Date, extra: Record<string, unknown> = {}) => ({
  id, url: `https://x.com/${user}/status/${id}`, lang: 'en', text: `post ${id} by ${user}`, media: [], isReply: false, inReplyToId: null, authorId: `u-${user}`, authorUsername: user, authorName: user.toUpperCase(),
  authorFollowers: 5000, likeCount: likes, viewCount: likes * 20, replyCount: 3, retweetCount: Math.round(likes / 10), quoteCount: 1, bookmarkCount: 2, createdUtc: unix(at), ...extra,
});
const ttFlat = (id: string, user: string, likes: number, at: Date) => ({ id, url: `https://www.tiktok.com/@${user}/video/${id}?_r=1`, author: user, authorName: user, authorFollowers: 900, caption: `video ${id}`, createdUtc: unix(at), views: likes * 15, likes, comments: 5, shares: 7, saves: 9 });
const ttSc = (id: string, user: string, likes: number, at: Date) => ({ aweme_id: id, desc: `sc video ${id}`, desc_language: 'en', create_time: unix(at), url: `https://www.tiktok.com/@${user}/video/${id}`,
  author: { uid: `uid-${user}`, unique_id: user, nickname: user, follower_count: 1200 }, statistics: { aweme_id: id, digg_count: likes, play_count: likes * 10, share_count: 4, collect_count: 6, comment_count: 2 } });

describe('纯规则', () => {
  test('互动量：转发 / 引用 / 分享算两倍；只有播放数时按 1% 估', () => {
    expect(engagementOf({ likes: 10, comments: 2, reposts: 3, quotes: 1, shares: 1, saves: 4, bookmarks: 1, views: 9999 })).toBe(10 + 2 + 4 + 1 + 2 * 5);
    expect(effectiveEngagement({ views: 12345 })).toBe(123);
    expect(effectiveEngagement({ likes: 1, views: 1e6 })).toBe(1);
    expect(engagementOf(null)).toBe(0);
  });
  test('爆款：平台内前 30%，或达到作者平时 3 倍；样本太少全要；零互动不算', () => {
    expect(topShareCut([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toBe(8);
    const items = Array.from({ length: 10 }, (_, i) => ({ key: `x:${i}`, platform: 'x', engagement: (i + 1) * 100 }));
    items.push({ key: 'x:small', platform: 'x', engagement: 150, baseline: 40 } as never);   // 小号出圈：只有 150，但是平时的 3.75 倍
    items.push({ key: 'x:big-normal', platform: 'x', engagement: 600, baseline: 500 } as never);
    const hits = selectHits(items);
    // 12 条里前 30% = 前 4 条（门槛 700）；big-normal 600 既不在前 4，也不到它平时的 3 倍
    expect([...hits].sort()).toEqual(['x:6', 'x:7', 'x:8', 'x:9', 'x:small'].sort());
    expect(selectHits([{ key: 't:1', platform: 'tiktok', engagement: 3 }, { key: 't:2', platform: 'tiktok', engagement: 0 }])).toEqual(new Set(['t:1']));
  });
  test('UGC 分：量级、互动率、相对基线倍数、增速都往上加，且有上限', () => {
    const base = ugcScore({ metrics: { likes: 1000, views: 100000 } });
    expect(ugcScore({ metrics: { likes: 1000, views: 100000 }, baseline: 100 })).toBeGreaterThan(base);
    expect(ugcScore({ metrics: { likes: 1000, views: 100000 }, velocity: 500 })).toBeGreaterThan(base);
    expect(ugcScore({ metrics: { likes: 1000, views: 20000 } })).toBeGreaterThan(base);
    // 互动率、倍数、增速三项各有上限（2 + 4 + 3），只有量级随互动量对数增长
    expect(ugcScore({ metrics: { likes: 1e9, views: 1 }, baseline: 1, velocity: 1e12 }) - Math.log10(1 + 1e9)).toBeCloseTo(9, 1);
    expect(velocityOf([{ at: '2026-12-07T00:00:00Z', metrics: { likes: 100 } }, { at: '2026-12-07T10:00:00Z', metrics: { likes: 600 } }])).toBe(50);
    expect(velocityOf([{ at: '2026-12-07T00:00:00Z', metrics: { likes: 100 } }])).toBe(0);
    expect(medianOf([5, 1, 3, 2])).toBe(2.5);
  });
  test('对标账号：两次命中进候选；跟踪 30 天无爆款降频，再 30 天移除，降频后出爆款恢复', () => {
    expect(isCandidate({ hits30d: 2, bestEngagement: 1 })).toBe(true);
    expect(isCandidate({ hits30d: 1, bestEngagement: 900, baseline: 300 })).toBe(true);
    expect(isCandidate({ hits30d: 1, bestEngagement: 800, baseline: 300 })).toBe(false);
    const now = new Date('2026-12-31T00:00:00Z');
    expect(nextCreatorStatus({ status: 'tracked', since: '2026-11-01T00:00:00Z', lastHitAt: '2026-12-20T00:00:00Z' }, now)).toBe('tracked');
    expect(nextCreatorStatus({ status: 'tracked', since: '2026-11-01T00:00:00Z', lastHitAt: '2026-11-20T00:00:00Z' }, now)).toBe('slowed');
    expect(nextCreatorStatus({ status: 'tracked', since: '2026-12-10T00:00:00Z' }, now)).toBe('tracked');   // 从没命中过：从开始跟踪那天算
    expect(nextCreatorStatus({ status: 'tracked', since: '2026-11-25T00:00:00Z' }, now)).toBe('slowed');
    // 人刚批准（或重新启用）的账号，上次爆款早于 30 天：从开始跟踪那天算，不会当天就降频
    expect(nextCreatorStatus({ status: 'tracked', since: '2026-12-30T00:00:00Z', lastHitAt: '2026-10-01T00:00:00Z' }, now)).toBe('tracked');
    expect(nextCreatorStatus({ status: 'slowed', since: '2026-10-01T00:00:00Z', slowedAt: '2026-11-20T00:00:00Z', lastHitAt: '2026-10-01T00:00:00Z' }, now)).toBe('removed');
    expect(nextCreatorStatus({ status: 'slowed', since: '2026-10-01T00:00:00Z', slowedAt: '2026-12-10T00:00:00Z', lastHitAt: '2026-12-20T00:00:00Z' }, now)).toBe('tracked');
    expect(nextCreatorStatus({ status: 'candidate', since: '2026-01-01T00:00:00Z' }, now)).toBe('candidate');   // 扩张不自动
    expect(CREATOR_STATUS).toContain('removed');
  });
  test('快照时点：到点后 12 小时内补一次，有了就不再补', () => {
    const now = new Date('2026-12-07T12:00:00Z');
    expect(snapshotDue('x', '2026-12-07T05:00:00Z', [0.5], now)).toBe(6);
    expect(snapshotDue('x', '2026-12-07T05:00:00Z', [0.5, 6.2], now)).toBeNull();
    expect(snapshotDue('x', '2026-12-06T06:00:00Z', [7], now)).toBe(24);            // 30 小时：在 24h 窗口（24～36）内，7h 的快照不算 24h 的
    expect(snapshotDue('x', '2026-12-06T06:00:00Z', [7, 25], now)).toBeNull();
    expect(snapshotDue('x', '2026-12-05T12:00:00Z', [7], now)).toBeNull();          // 48 小时：错过窗口不补
    expect(snapshotDue('tiktok', '2026-12-07T05:00:00Z', [], now)).toBeNull();      // 视频平台第一次是 24h
    expect(snapshotDue('threads', '2026-12-06T10:00:00Z', [], now)).toBeNull();     // 没有单条回抓端点
    const fresh = keepFresh([{ published_at: ago(24 * 8) }, { published_at: ago(1) }, {}] as never, new Date());
    expect(fresh).toHaveLength(2);
  });
  test('对标账号命中聚合只算爆款（打过标且判为相关的）', () => {
    const rows = [
      { platform: 'x', author: 'a', author_id: '1', author_name: 'A', author_followers: 10, published_at: '2026-12-01', discovery: 'theme_search', engagement: 50, hit: true },
      { platform: 'x', author: 'a', author_id: '1', author_name: 'A', author_followers: 20, published_at: '2026-12-03', discovery: 'quote_chain', engagement: 90, hit: true },
      { platform: 'x', author: 'a', author_id: '1', author_name: 'A', author_followers: 20, published_at: '2026-12-04', discovery: 'theme_search', engagement: 999, hit: false },
    ];
    expect(hitAuthors(rows)).toEqual([{ platform: 'x', author: 'a', author_id: '1', author_name: 'A', followers: 20, hits: 2, best: 90, last_hit: '2026-12-03', via_quote: 1 }]);
  });
});

describe('返回解析', () => {
  const now = new Date();
  test('X：AnyAPI 两层包装；media 是附件数组，不能当成套层（曾经整页解析成 0 条）；apify 是数组', () => {
    const out = anyapi({ items: [xTweet('101', 'Alice', 500, ago(2)), xTweet('102', 'bob', 300, ago(3), { isReply: true, media: [{ type: 'photo' }] })], nextCursor: 'c' });
    const posts = parseList('x', out);
    expect(posts.map((p) => p.external_id)).toEqual(['101', '102']);
    expect(posts[0]).toMatchObject({ author: 'alice', author_name: 'ALICE', followers: 5000, metrics: { likes: 500, views: 10000, reposts: 50, comments: 3, quotes: 1, bookmarks: 2 } });
    expect(posts[1].isReply).toBe(true);
    const apify = parseList('x', [{ id: '201', url: 'https://x.com/C/status/201', text: 't', likeCount: 9, retweetCount: 1, createdAt: 'Sun Dec 06 17:57:39 +0000 2026', author: { userName: 'Carol', name: 'Carol', followers: 77, id: '9' } }]);
    expect(apify[0]).toMatchObject({ external_id: '201', author: 'carol', followers: 77, metrics: { likes: 9, reposts: 1 } });
  });
  test('TikTok：AnyAPI 扁平字段；ScrapeCreators 作者是对象、互动在 statistics', () => {
    const a = parseList('tiktok', anyapi({ videos: [ttFlat('7001', 'maker', 1000, ago(5))] }));
    expect(a[0]).toMatchObject({ external_id: '7001', author: 'maker', followers: 900, metrics: { likes: 1000, views: 15000, shares: 7, saves: 9, comments: 5 } });
    const sc = parseList('tiktok', { success: true, cursor: '1', search_item_list: [{ aweme_info: ttSc('7002', 'Coder', 80, ago(5)) }] });
    expect(sc[0]).toMatchObject({ external_id: '7002', author: 'coder', author_name: 'Coder', followers: 1200, lang: 'en', metrics: { likes: 80, views: 800, shares: 4, saves: 6, comments: 2 } });
    expect(sc[0].url).toBe('https://www.tiktok.com/@Coder/video/7002');
    // 分享追踪参数（u_code、sharer_language 等）入库前去掉，只留视频路径
    expect(a[0].url).toBe('https://www.tiktok.com/@maker/video/7001');
    expect(cleanTikTokUrl('https://www.tiktok.com/@a/video/1?_r=1&u_code=abc&sharer_language=en&share_item_id=1#x')).toBe('https://www.tiktok.com/@a/video/1');
    expect(cleanTikTokUrl('https://vm.tiktok.com/ZMabc/?u_code=1')).toBe('https://vm.tiktok.com/ZMabc/');
    expect(cleanTikTokUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(cleanTikTokUrl('not a url')).toBe('not a url');
  });
  test('Instagram / Threads：ScrapeCreators 的「媒体 id_作者 id」统一成媒体 id；AnyAPI 作者在 username', () => {
    const ig = parseList('instagram', { reels: [{ media: { id: '3001_555', code: 'AbC', owner: { username: 'Designer', id: '555', follower_count: 3000 }, caption: { text: 'reel' }, play_count: 9000, like_count: 400, comment_count: 7, taken_at: unix(ago(10)) } }] });
    expect(ig[0]).toMatchObject({ external_id: '3001', author: 'designer', followers: 3000, metrics: { views: 9000, likes: 400, comments: 7 }, url: 'https://www.instagram.com/reel/AbC/' });
    const ig2 = parseList('instagram', anyapi({ items: [{ id: '3002', shortcode: 'XyZ', username: 'soo', caption: 'c', likes: 50, comments: 2, reshares: 3, views: 800, createdUtc: unix(ago(3)) }] }));
    expect(ig2[0]).toMatchObject({ external_id: '3002', author: 'soo', metrics: { likes: 50, shares: 3, views: 800 } });
    const th = parseList('threads', { posts: [{ id: '4001_777', code: 'Q1', user: { username: 'Poster' }, caption: { text: 'hi' }, like_count: 120, taken_at: unix(ago(4)) }] });
    expect(th[0]).toMatchObject({ external_id: '4001', author: 'poster', metrics: { likes: 120 }, url: 'https://www.threads.com/@poster/post/Q1' });
  });
  test('LinkedIn：ScrapeCreators 给 urn；AnyAPI 只给地址，从地址取 id 与作者', () => {
    const sc = parseList('linkedin', { posts: [{ activityUrn: 'urn:li:activity:7534731035943645185', url: 'https://www.linkedin.com/posts/x', author: { name: 'Lab', url: 'https://www.linkedin.com/company/some-lab/' }, text: 't', likeCount: 12 }] });
    expect(sc[0]).toMatchObject({ external_id: '7534731035943645185', author: 'some-lab', metrics: { likes: 12 } });
    const any = parseList('linkedin', anyapi({ items: [{ url: 'https://www.linkedin.com/posts/fullstack-labs_vibe-coding-activity-7534731035943645185-YmXY', text: 't', likeCount: 3 }] }));
    expect(any[0]).toMatchObject({ external_id: '7534731035943645185', author: 'fullstack-labs' });
  });
  test('YouTube 只有播放数；单条回抓补互动与发布时间', () => {
    const yt = parseList('youtube', anyapi({ items: [{ id: 'abc123', title: 'Demo', channel: 'Some Channel', views: 50000, createdUtc: unix(ago(20)) }] }));
    expect(yt[0]).toMatchObject({ external_id: 'abc123', url: 'https://www.youtube.com/watch?v=abc123', metrics: { views: 50000 } });
    expect(effectiveEngagement(yt[0].metrics)).toBe(500);
    const one = parseSingle('x', anyapi(xTweet('101', 'alice', 900, ago(7))));
    expect(one).toMatchObject({ metrics: { likes: 900 } });
    expect(parseSingle('x', anyapi({}))).toBeNull();
  });
  test('广告：Meta 带文案与落地页；Google 透明度中心没有文案，末次展示 7 天内才算在投', () => {
    const meta = parseAds('meta', anyapi({ ads: [{ id: 'm1', pageId: '544022015466938', title: 'Try it', text: 'Describe what you want', ctaText: 'Sign up', linkUrl: 'https://example.dev/', media: [{ url: 'https://cdn/1.jpg' }], startDate: '2026-11-01T00:00:00Z', active: true }] }));
    expect(meta[0]).toMatchObject({ ad_id: 'm1', page_id: '544022015466938', title: 'Try it', cta: 'Sign up', landing_url: 'https://example.dev/', media_url: 'https://cdn/1.jpg', active: true });
    const g = parseAds('google', anyapi({ ads: [
      { creativeId: 'CR1', domain: 'example.dev', format: 'text', adUrl: 'https://adstransparency.google.com/x', imageUrl: 'https://img/1', firstShown: '2026-09-10T16:00:41.000Z', lastShown: ago(24, now.getTime()).toISOString() },
      { creativeId: 'CR2', domain: 'example.dev', format: 'image', adUrl: 'https://adstransparency.google.com/y', imageUrl: 'https://img/2', firstShown: '2026-05-01T00:00:00.000Z', lastShown: '2026-06-01T00:00:00.000Z' },
    ] }), now);
    expect(g.map((a) => [a.ad_id, a.title, a.active])).toEqual([['CR1', '', true], ['CR2', '', false]]);
  });
  test('请求：X 用 Latest + min_faves 去回复去转推；TikTok 按点赞排 7 天内；对标账号只在能抓时间线的平台', () => {
    const x = searchSteps('x', 'vibe coding', { minFaves: 500 });
    expect(x).toHaveLength(1);   // X 搜索只有 AnyAPI：Monid 上没有原来的 Apify 备用端点
    expect(x[0]).toMatchObject({ provider: 'anyapi', endpoint: '/twitter.search', input: { query: '("vibe coding") min_faves:500 -filter:replies -filter:retweets', queryType: 'Latest' } });
    expect(searchSteps('tiktok', 'ai game', { minFaves: 0 })[0].input).toMatchObject({ sortBy: 'most-liked', datePosted: 7 });
    expect(creatorSteps('instagram', 'someone')).toEqual([]);
    expect(creatorSteps('x', 'someone').length).toBeGreaterThan(0);
  });
  test('X 主题词按整句搜（拆开搜会命中「side」「project」都出现的政治新闻）；已带引号、OR、运算符的原样用', () => {
    expect(xPhrase('side project')).toBe('"side project"');
    expect(xPhrase(' made this with AI ')).toBe('"made this with AI"');
    expect(xPhrase('vibecoding')).toBe('vibecoding');
    expect(xPhrase('"new model demo"')).toBe('"new model demo"');
    expect(xPhrase('lovable OR bolt')).toBe('lovable OR bolt');
    expect(xPhrase('from:levelsio game')).toBe('from:levelsio game');
    expect(xPhrase('(a b) c')).toBe('(a b) c');
  });
  test('转推按正文「RT @原作者: 原文」认；找原帖用原文开头，挑作者对得上、不是转推、开头对得上的那条', () => {
    expect(retweetOf({ platform: 'x', text: 'RT @NickSortor: 🚨 JUST NOW: big\nnews' })).toEqual({ handle: 'nicksortor', text: '🚨 JUST NOW: big\nnews' });
    expect(retweetOf({ platform: 'x', text: 'not a RT @a: x' })).toBeNull();
    expect(retweetOf({ platform: 'tiktok', text: 'RT @a: x' })).toBeNull();
    const long = 'Astra 6.2 made a "cozy" village builder where you can farm, fish, hunt, cook and manage https://t.co/abc resources';
    const snip = repostSnippet(long);
    expect(snip.length).toBeLessThanOrEqual(60);
    expect(snip).not.toMatch(/["“”]/);
    expect(long.replace(/"/g, ' ').replace(/\s+/g, ' ').startsWith(snip)).toBe(true);
    expect(long.replace(/"/g, ' ').replace(/\s+/g, ' ')[snip.length]).toBe(' ');   // 英文不截断单词
    expect(repostSnippet('在反对亚裔歧视这件事上'.repeat(8))).toHaveLength(60);         // 中文没有空格，按字数截
    expect(repostSnippet('https://t.co/abc')).toBe('');                                  // 纯图片 / 视频：不找
    expect(repostSnippet('gm 🌞')).toBe('');
    expect(repostSnippet('Shipping a tiny browser game today about cats and dog…')).toBe('Shipping a tiny browser game today about cats and');   // 截断的半个词不要
    expect(pickOriginal(parseList('x', anyapi({ items: [xTweet('9', 'artist', 10, ago(1), { text: 'anything' })] })), { handle: 'artist', text: 'https://t.co/x' })).toBeNull();
    const rt = { handle: 'mengto', text: long };
    const posts = parseList('x', anyapi({ items: [
      xTweet('1', 'Fan', 10, ago(1), { text: `RT @MengTo: ${long}` }),       // 另一个人的转推
      xTweet('2', 'Copycat', 10, ago(1), { text: long }),                  // 作者对不上
      xTweet('3', 'MengTo', 10, ago(1), { text: 'Something else entirely' }),
      xTweet('4', 'MengTo', 900, ago(30), { text: long }),
    ] }));
    expect(pickOriginal(posts, rt)?.external_id).toBe('4');
    expect(pickOriginal(posts.slice(0, 3), rt)).toBeNull();
  });
});

describe('Monid 大输出', () => {
  test('output 为空时按 responseFile 取回；Key 只发给 Monid 自己的域名', async () => {
    const seen: { url: string; auth?: string }[] = [];
    const mk = (file: string) => (async (url: string, init: RequestInit = {}) => {
      seen.push({ url, auth: (init.headers as Record<string, string> | undefined)?.Authorization });
      if (url.endsWith('/v1/run')) return new Response(JSON.stringify({ runId: 'r1', status: 'COMPLETED', output: null, responseFile: { url: file }, providerResponse: { httpStatus: 200 }, cost: { value: 0.01, currency: 'USD' } }), { status: 200 });
      return new Response(JSON.stringify([{ id: '1' }]), { status: 200 });
    }) as unknown as typeof fetch;
    const run = await new GlasserClient('k', mk('https://storage.example.com/out.json?sig=abc'), async () => ['93.184.216.34']).run('anyapi', '/a', {});   // 外部链接先解析域名：测试里固定成公网地址
    expect(run.output).toEqual([{ id: '1' }]);
    expect(seen[1]).toEqual({ url: 'https://storage.example.com/out.json?sig=abc', auth: undefined });
    seen.length = 0;
    await new GlasserClient('k', mk('/v1/runs/r1/output')).run('anyapi', '/a', {});
    expect(seen[1]).toEqual({ url: 'https://api.monid.ai/v1/runs/r1/output', auth: 'Bearer k' });
  });
});

describe('出厂名单与源校验', () => {
  test('营销出厂源都能过校验、id 不重复；对标账号起步名单只在自己的批次里、也能过校验', () => {
    const batch = SEED_BATCHES.find((b) => b.id === UGC_SEED_BATCH)!;
    expect(batch.sources.length).toBe(UGC_THEME_SOURCES.length + UGC_AD_SOURCES.length);
    for (const s of batch.sources) expect([s.id, validateSource(s)]).toEqual([s.id, null]);
    expect(new Set(batch.sources.map((s) => s.id)).size).toBe(batch.sources.length);
    expect(batch.sources.every((s) => s.dataset === 'marketing_ugc' && s.id.length <= 61 && /^[a-z0-9][a-z0-9_-]*$/.test(s.id))).toBe(true);
    const creators = SEED_BATCHES.filter((b) => b.sources.some((s) => s.type === 'ugc_creator'));
    expect(creators.map((b) => b.id)).toEqual(['2026-12-creators-1']);
    const cs = creators[0].sources;
    expect(cs.length).toBeGreaterThan(100);
    for (const s of cs) expect([s.id, validateSource(s)]).toEqual([s.id, null]);
    expect(new Set(cs.map((s) => s.id)).size).toBe(cs.length);
    expect(cs.every((s) => s.type === 'ugc_creator' && s.dataset === 'marketing_ugc' && s.enabled && s.params.platform === 'x' && s.params.origin === 'seed')).toBe(true);
    // 月上限按数据集各算各的：monthly_cap_usd 是产品情报的（线上已存的 45 不用改），营销另有自己的月上限
    expect(DEFAULT_BUDGET).toMatchObject({ marketing_ugc_daily_usd: 1, marketing_ugc_monthly_usd: 30, monthly_cap_usd: 45 });
  });
  test('对标账号批次：写了 batch 才补，同一账号只留一条，写错直接报错', () => {
    expect(creatorBatches({ batch: '', creators: [{ platform: 'x', handle: 'a' }] })).toEqual([]);
    const [b] = creatorBatches({ batch: '2026-12-creators-1', creators: [{ platform: 'x', handle: '@Maker' }, { platform: 'x', handle: 'maker' }, { platform: 'tiktok', handle: 'maker', category: '游戏' }] });
    expect(b.id).toBe('2026-12-creators-1');
    expect(b.sources.map((s) => [s.id, s.params.handle, s.params.origin])).toEqual([['ugc_creator-x-maker', 'maker', 'seed'], ['ugc_creator-tiktok-maker', 'maker', 'seed']]);
    for (const s of b.sources) expect(validateSource(s)).toBeNull();
    expect(() => creatorBatches({ batch: 'x', creators: [{ platform: 'instagram', handle: 'a' }] })).toThrow();
  });
  test('营销源与数据集必须对上，参数按类型校验', () => {
    const base = { id: 'a', name: 'a', enabled: true, product: '', cap: 0, schedule: 'daily' as const, note: '', added_by: '', added_at: '' };
    expect(validateSource({ ...base, type: 'ugc_search', dataset: 'product_intel', params: { platform: 'x', query: 'q' } })).toMatch(/只能放在 marketing_ugc/);
    expect(validateSource({ ...base, type: 'ugc_search', dataset: 'marketing_ugc', params: { platform: 'reddit', query: 'q' } })).toMatch(/platform/);
    expect(validateSource({ ...base, type: 'ugc_creator', dataset: 'marketing_ugc', params: { platform: 'linkedin', handle: 'h' } })).toMatch(/对标账号/);
    expect(validateSource({ ...base, type: 'ugc_ads', dataset: 'marketing_ugc', params: { network: 'meta', advertiser: 'Lovable' } })).toMatch(/page_id/);
    expect(validateSource({ ...base, type: 'ugc_ads', dataset: 'marketing_ugc', params: { network: 'google', domain: 'lovable.dev' } })).toBeNull();
  });
});

describe('采集、打标、对标账号与精选', () => {
  const DB = 'radar_test_marketing';
  let mod: TestingModule;
  let strategy: StrategyService, store: StoreService, ugc: UgcStore, collect: UgcCollectService, curate: UgcCurateService, query: UgcQueryService, db: ClickHouseService;
  // ok：正常打标；bad-ids：一条都对不上；partial：夹着坏元素（不是对象、缺 id）
  let llmMode: 'ok' | 'bad-ids' | 'partial' = 'ok';
  const llm = new FakeLlm((system, user) => {
    if (!system.includes('选题分析员')) return { items: [] };
    const items = JSON.parse(user) as { id: string }[];
    if (llmMode === 'bad-ids') return { items: items.map((it) => ({ id: `${it.id}-x`, format: '小游戏' })) };
    if (llmMode === 'partial') return { items: ['oops', { format: '小游戏' }, ...items.map((it) => ({ id: it.id, relevant: true, format: '小游戏', hook_zh: '钩子', replicable: true }))] };
    return { items: items.map((it) => ({ id: it.id, relevant: true, format: '小游戏', hook: 'hook', hook_zh: '钩子', theme: 'Physics Toy', replicable: true, replicate_how: '做成可玩的网页', risk: 'none', fit_platforms: ['tiktok', 'bogus'], summary_zh: '摘要' })) };
  });

  beforeAll(async () => {
    mod = await coreModule(DB, llm);
    strategy = mod.get(StrategyService); store = mod.get(StoreService); ugc = mod.get(UgcStore); collect = mod.get(UgcCollectService); curate = mod.get(UgcCurateService); query = mod.get(UgcQueryService);
    db = mod.get(ClickHouseService);
    curate.sleep = async () => {};
    // 只留两个主题源与一个广告源，免得假服务商要应付几十个请求
    const keep = UGC_THEME_SOURCES.filter((s) => s.id === 'ugc_search-x-vibe-coding' || s.id === 'ugc_search-tiktok-vibe-coding');
    expect(keep).toHaveLength(2);
    await strategy.seedDefaults('test', [...keep, UGC_AD_SOURCES[0]], false);
    await strategy.set('budget', { ...(await strategy.budget()), marketing_ugc_daily_usd: 1, marketing_ugc_monthly_usd: 1000 }, 'test');
  });
  afterAll(async () => { await mod?.close(); });

  const now = new Date();
  const x = (q: string) => anyapi({ items: q.includes('quoted_tweet_id') ? []
    : Array.from({ length: 10 }, (_, i) => xTweet(String(100 + i), i < 2 ? 'repeat' : `user${i}`, (i + 1) * 300, ago(2 + i))).concat([xTweet('199', 'old', 99999, ago(24 * 9))]) });
  const handler = (p: string, ep: string, input: Record<string, unknown>) => {
    if (ep === '/twitter.search') return x(String(input.query));
    if (ep === '/tiktok.search_keyword') return anyapi({ videos: [ttFlat('7001', 'maker', 20000, ago(5)), ttFlat('7002', 'maker2', 50, ago(5))] });
    if (ep === '/facebook.company_ads') return anyapi({ ads: [{ id: 'm1', pageId: String(input.pageId), title: 'T', text: 'ad', active: true, startDate: '2026-11-01T00:00:00Z' }] });
    if (ep === '/twitter.user_posts') return anyapi({ items: Array.from({ length: 6 }, (_, i) => xTweet(String(300 + i), String(input.handle), 100 + i * 10, ago(30 + i))) });
    if (ep === '/twitter.tweet') { const id = String(input.url).split('/').pop()!; return anyapi(xTweet(id, `user${Number(id) - 100}`, 5000, ago(2 + Number(id) - 100))); }
    return { http: 404 };
  };

  test('一轮采集：主题搜索按平台入库、旧帖丢掉、用量按营销数据集和源记账，竞品广告入库', async () => {
    const api = new FakeGlasser(handler, 0.001);
    const r = await collect.collect({ api, now });
    const themes = (r.themes as { sources: Record<string, { got: number; kept: number; new: number }> }).sources;
    expect(themes['ugc_search-x-vibe-coding']).toMatchObject({ got: 10, new: 10 });
    expect(themes['ugc_search-tiktok-vibe-coding']).toMatchObject({ got: 2, kept: 2 });
    const xs = api.calls.filter((c) => c.endpoint === '/twitter.search');
    expect(String(xs[0].input.query)).toContain('min_faves:200');
    // 引用溯源：近 24 小时抓到、点赞过 2000 的 X 帖子查一次谁引用了它
    expect(xs.filter((c) => String(c.input.query).startsWith('quoted_tweet_id:')).map((c) => c.input.query).sort()).toEqual(['106', '107', '108', '109'].map((i) => `quoted_tweet_id:${i}`));
    const rows = await db.query<{ platform: string; n: number; d: string }>(`SELECT platform, count() AS n, any(discovery) AS d FROM ${DB}.ugc_items FINAL GROUP BY platform ORDER BY platform`);
    expect(rows.map((x) => [x.platform, Number(x.n), x.d])).toEqual([['tiktok', 2, 'theme_search'], ['x', 10, 'theme_search']]);
    const usage = await db.query<{ dataset: string; source_id: string; records: number; new_records: number }>(`SELECT dataset, source_id, records, new_records FROM ${DB}.usage WHERE provider = 'glasser' ORDER BY ran_at`);
    expect(usage.every((u) => u.dataset === 'marketing_ugc')).toBe(true);
    expect(usage.find((u) => u.source_id === 'ugc_search-x-vibe-coding')).toMatchObject({ records: 10, new_records: 10 });
    expect(await store.daySpend('glasser', 'marketing_ugc')).toBeGreaterThan(0);
    expect(await store.daySpend('glasser', 'product_intel')).toBe(0);
    const ads = await query.ads({ activeOnly: true, days: 30 }, 10);
    expect(ads[0]).toMatchObject({ network: 'meta', ad_id: 'm1', advertiser: 'Lovable' });
    // 同一批再抓一次：不重复入库，但互动快照会多一份
    const again = await collect.collect({ api: new FakeGlasser(handler, 0.001), now: new Date(now.getTime() + 60_000), platforms: ['x'] });
    expect((again.themes as { sources: Record<string, { new: number }> }).sources['ugc_search-x-vibe-coding'].new).toBe(0);
    expect(again.ads).toBeUndefined();   // 只跑 X 的那一轮不查广告
  });

  test('竞品广告：任务输出与用量如实记抓到几条、新入库几条，再查一次新增为 0', async () => {
    const id = UGC_AD_SOURCES[0].id;
    const ads = async (at: Date) => {
      const api = new FakeGlasser(handler, 0.001);
      const r = await collect.ads(collect.newCtx(api), (await strategy.sources('marketing_ugc', false)).filter((s) => s.id === id), at, true);
      return r.sources[id];
    };
    // 用量按累计差值看：两次调用可能落在同一秒，按时间排序分不出先后
    const used = async () => { const r = await db.queryOne<{ r: number; n: number }>(`SELECT sum(records) AS r, sum(new_records) AS n FROM ${DB}.usage WHERE source_id = '${id}'`); return [Number(r?.r ?? 0), Number(r?.n ?? 0)]; };
    await db.command(`TRUNCATE TABLE ${DB}.ugc_ads`);
    const u0 = await used();
    expect(await ads(new Date(now.getTime() + 2 * H))).toMatchObject({ got: 1, new: 1 });
    const u1 = await used();
    expect([u1[0] - u0[0], u1[1] - u0[1]]).toEqual([1, 1]);
    // 同一条再抓：抓到 1、新增 0
    expect(await ads(new Date(now.getTime() + 3 * H))).toMatchObject({ got: 1, new: 0 });
    const u2 = await used();
    expect([u2[0] - u1[0], u2[1] - u1[1]]).toEqual([1, 0]);
  });

  test('新品突击：changelog 里的版本流水不触发，官方博客 / 媒体发的发布事件照样触发', async () => {
    const st = mod.get(StoreService);
    const at = ago(5);
    const mk = (platform: string, id: string, source_id: string) => mention({ platform, external_id: id, source_id, kind: platform === 'changelog' ? 'changelog' : 'longform', title: id, text: id, url: `https://example.com/${id}`, published_at: at });
    const lb = (platform: string, id: string, brand: string, source_role: string, signal_type: string) => label({ platform, external_id: id, relevant: true, useful: true, brand, signal_type, source_role, track: 'video_gen', summary_zh: id, model: 'm', prompt_version: 'v' });
    // cua、supabase：只有 changelog 里一串版本号；newmodel：官方博客发布 + 媒体报道
    await st.upsertMentions([
      ...[1, 2, 3, 4, 5].map((i) => mk('changelog', `cua-${i}`, 'changelog-gh-trycua-cua')),
      ...[1, 2, 3].map((i) => mk('changelog', `sb-${i}`, 'changelog-supabase')),
      mk('feed', 'nm-blog', 'feed-newmodel-blog'), mk('feed', 'nm-news', 'feed-tech-news'),
    ]);
    await st.upsertLabels([
      ...[1, 2, 3, 4, 5].map((i) => lb('changelog', `cua-${i}`, 'cua', 'official', '产品动作')),
      ...[1, 2, 3].map((i) => lb('changelog', `sb-${i}`, 'supabase', 'official', '产品动作')),
      lb('feed', 'nm-blog', 'newmodel', 'official', '产品动作'), lb('feed', 'nm-news', 'newmodel', 'media', '新品发布'),
    ]);
    expect((await collect.eventProducts(new Date())).map((p) => p.name)).toEqual(['newmodel']);
  });

  test('突击搜索词：短名或日常词换成别名（Cua 在越南语里会命中「của」），找不到合适的别名就不突击', () => {
    expect(burstTerm({ label: 'Cua', aliases: ['trycua', 'cua.ai'] })).toBe('trycua');
    expect(burstTerm({ label: 'Amp', aliases: ['ampcode', 'amp code'] })).toBe('ampcode');
    expect(burstTerm({ label: 'pi', aliases: ['pi-mono', 'pi coding agent'] })).toBe('pi-mono');
    expect(burstTerm({ label: 'Gemini 4 Neon', aliases: ['gemini 4 neon'] })).toBe('Gemini 4 Neon');
    expect(burstTerm({ label: 'Supabase', aliases: [] })).toBe('Supabase');
    expect(burstTerm({ label: 'Poke', aliases: ['poke'] })).toBe('');
  });

  test('花费闸门：营销日预算花完就停，后面的源记成跳过，不影响产品情报', async () => {
    await strategy.set('budget', { ...(await strategy.budget()), marketing_ugc_daily_usd: (await store.daySpend('', 'marketing_ugc')) + 0.0005 }, 'test');
    const api = new FakeGlasser(handler, 0.001);
    const r = await collect.collect({ api, now: new Date(now.getTime() + 120_000), force: true });
    const srcs = (r.themes as { sources: Record<string, unknown> }).sources;
    expect(Object.values(srcs).filter((v) => typeof v === 'string' && v.startsWith('skipped:')).length).toBeGreaterThanOrEqual(1);
    expect(r.stopped).toMatch(/营销日预算/);
    expect(api.calls).toHaveLength(1);
    await strategy.set('budget', { ...(await strategy.budget()), marketing_ugc_daily_usd: 5 }, 'test');
  });

  test('打标只打爆款：同平台前 30% 进标签，再跑一次不重复打；标签字段清洗', async () => {
    const r = await curate.label();
    expect(r).toMatchObject({ missed: 0 });
    const labeled = await db.query<{ k: string; theme: string; fit: string[] }>(`SELECT concat(platform, ':', external_id) AS k, theme, fit_platforms AS fit FROM ${DB}.ugc_labels FINAL ORDER BY k`);
    // X 10 条里前 30% = 互动最高的 3 条（107、108、109）；TikTok 只有 2 条（样本不足，都算，零互动除外）
    expect(labeled.map((l) => l.k)).toEqual(['tiktok:7001', 'tiktok:7002', 'x:107', 'x:108', 'x:109']);
    expect(labeled[0]).toMatchObject({ theme: 'physics toy', fit: ['tiktok'] });
    const calls = llm.calls.length;
    expect(await curate.label()).toMatchObject({ labeled: 0 });
    expect(llm.calls.length).toBe(calls);
  });

  test('接口读：列表默认只给爆款，带标签、UGC 分与完整原文；单条带快照；增量按标签时间', async () => {
    const list = await query.list({ days: 7, hitsOnly: true }, 'score', 50);
    expect(list.data.map((v) => v.id).sort()).toEqual(['tiktok:7001', 'tiktok:7002', 'x:107', 'x:108', 'x:109']);
    expect(list.data[0].label).toMatchObject({ format: '小游戏', replicable: true });
    expect(list.data[0].score).toBeGreaterThan(0);
    const all = await query.list({ days: 7, hitsOnly: false, platform: 'x' }, 'engagement', 3);
    expect(all.data.map((v) => v.id)).toEqual(['x:109', 'x:108', 'x:107']);
    expect(all.next_cursor).not.toBeNull();
    const next = await query.list({ days: 7, hitsOnly: false, platform: 'x' }, 'engagement', 3, all.next_cursor!);
    expect(next.data[0].id).toBe('x:106');
    expect(next.data[0].label).toBeNull();
    // 按作者筛（不分大小写、可带 @），网页「对标账号」点「看 TA 的爆款」用
    const byAuthor = await query.list({ days: 7, hitsOnly: false, author: '@USER9' }, 'published', 10);
    expect(byAuthor.data.map((v) => v.id)).toEqual(['x:109']);
    // 按 UGC 分 / 增速排序时带最近两次快照的互动量；按互动量排序不带
    const withTrend = list.data.find((v) => v.id === 'x:109')!;
    expect(withTrend.trend).not.toBeNull();
    expect(Date.parse(withTrend.trend!.to.at)).toBeGreaterThan(Date.parse(withTrend.trend!.from.at));
    expect(all.data[0].trend).toBeUndefined();
    const one = await query.item('x', '109');
    expect(one!.snapshots.length).toBeGreaterThanOrEqual(2);
    expect(withTrend.trend!.to.engagement).toBe(effectiveEngagement(one!.snapshots[one!.snapshots.length - 1].metrics));
    expect(one!.text).toBe('post 109 by user9');
    expect(await query.item('x', 'nope')).toBeNull();
    await new Promise((r) => setTimeout(r, 5200));
    const ch = await query.changes(undefined, undefined, 3);
    expect(ch.data).toHaveLength(3);
    expect(ch.has_more).toBe(true);
    const ch2 = await query.changes(ch.next_cursor!, undefined, 10);
    expect(ch2.data).toHaveLength(2);
    expect(new Set([...ch.data, ...ch2.data].map((v) => v.id)).size).toBe(5);
  }, 20_000);

  test('快照：打过标的 X 爆款到 24 小时补一次（发现时已过 6 小时，那一份就算 6h 的），补完不再补', async () => {
    const at = new Date(now.getTime() + 16 * H);   // x:107～109 发布于 9～11 小时前，16 小时后都在 24h 窗口里
    const api = new FakeGlasser(handler, 0.001);
    const r = await collect.snapshots({ api, now: at });
    expect(r).toMatchObject({ due: 3, ok: 3, failed: 0 });
    expect(api.calls.every((c) => c.endpoint === '/twitter.tweet')).toBe(true);
    const r2 = await collect.snapshots({ api: new FakeGlasser(handler, 0.001), now: at });
    expect(r2).toMatchObject({ due: 0 });
  });

  test('起步名单带审过的资料：第一次建档就有显示名和粉丝；按分类筛与各分类人数', async () => {
    const [batch] = creatorBatches({ batch: '2026-12-creators-t', creators: [
      { platform: 'x', handle: 'seedmaker', category: '中文 AI 博主', display_name: '种子作者', followers: 12345 },
      { platform: 'x', handle: 'seedbare', category: '中文 AI 博主' },
    ] });
    expect(batch.sources[0].params).toMatchObject({ display: '种子作者', followers: '12345' });
    expect(batch.sources[0].params).not.toHaveProperty('baseline');
    expect(() => creatorBatches({ batch: 'b', creators: [{ platform: 'x', handle: 'n', category: 'none' }] })).toThrow();   // none 是保留值
    await strategy.applyChanges(batch.sources.map((s) => ({ key: 'sources' as const, op: 'add' as const, id: s.id, value: s })), 'test', '起步名单');
    mod.get(GlasserService).override = new FakeGlasser(handler, 0.001);
    await curate.creators(now);
    const rows = await ugc.creators();
    expect(rows.find((c) => c.handle === 'seedmaker')).toMatchObject({ status: 'tracked', display_name: '种子作者', followers: 12345, baseline: 0, category: '中文 AI 博主' });
    expect(rows.find((c) => c.handle === 'seedbare')).toMatchObject({ status: 'tracked', followers: 0, baseline: 0 });
    // 分类筛选：原文匹配；none 是没有分类的；不传不筛
    await ugc.saveCreator({ platform: 'x', handle: 'nocat_t', status: 'tracked', origin: 'discovered', first_seen: now.toISOString(), tracked_at: now.toISOString() });
    const zh = await query.creators({ status: 'tracked', category: '中文 AI 博主' }, 100);
    expect(zh.map((c) => c.handle).sort()).toEqual(['seedbare', 'seedmaker']);
    expect(zh[0].handle).toBe('seedmaker');   // 粉丝多的在前
    const none = await query.creators({ category: 'none' }, 500);
    expect(none.map((c) => c.handle)).toContain('nocat_t');
    expect(none.every((c) => c.category === '')).toBe(true);
    expect(await query.creators({ category: '不存在的分类' }, 500)).toEqual([]);
    const cats = await query.creatorCategories({ status: 'tracked' });
    expect(cats['中文 AI 博主']).toBe(2);
    expect(cats.none).toBeGreaterThanOrEqual(1);
    expect(Object.values(cats).reduce((a, b) => a + b, 0)).toBe((await query.creators({ status: 'tracked' }, 500)).length);
    // 收尾：停掉这两个源并同步，后面的状态机用例不受影响
    await ugc.saveCreator({ platform: 'x', handle: 'nocat_t', status: 'removed' }, await ugc.creator('x', 'nocat_t'));
    await strategy.applyChanges(batch.sources.map((s) => ({ key: 'sources' as const, op: 'update' as const, id: s.id, field: 'enabled', value: false })), 'test', '清理');
    await curate.creators(now);
    expect((await ugc.creators()).filter((c) => c.handle.startsWith('seed')).map((c) => c.status)).toEqual(['removed', 'removed']);
    mod.get(GlasserService).override = undefined;
  });

  test('对标账号：两次进爆款的作者进候选，算基线后提「开始跟踪」提案；批准后转跟踪，长期无爆款自动降频', async () => {
    // repeat 账号的两条（100、101）互动不高，手动打标模拟它们进了爆款
    await ugc.upsertLabels(['100', '101'].map((id) => ({ platform: 'x', external_id: id, format: '梗与段子', theme: 'meme', replicable: 0, risk: 'none', fit_platforms: ['x'], model: 'fake', prompt_version: PROMPT_FILES.ugc_label })));
    mod.get(GlasserService).override = new FakeGlasser(handler, 0.001);
    const r = await curate.creators(now);
    expect(r).toMatchObject({ new_candidates: expect.any(Number), baselines: expect.any(Number), proposals: expect.any(Number) });
    const repeat = (await ugc.creators()).find((c) => c.handle === 'repeat')!;
    expect(repeat).toMatchObject({ status: 'candidate', hits_30d: 2 });
    expect(repeat.baseline).toBeGreaterThan(0);
    const props = (await strategy.proposals('pending')).filter((p) => p.title.includes('@repeat'));
    expect(props).toHaveLength(1);
    expect(props[0].changes[0]).toMatchObject({ key: 'sources', op: 'add', value: { type: 'ugc_creator', dataset: 'marketing_ugc', params: { platform: 'x', handle: 'repeat' } } });
    // 同一个候选 14 天内不重复提
    await curate.creators(now);
    expect((await strategy.proposals('pending')).filter((p) => p.title.includes('@repeat'))).toHaveLength(1);
    // 人批准（这里直接套用改动）后同步成跟踪；60 天后没有新爆款：先降频
    await strategy.applyChanges(props[0].changes, 'admin', 'approve');
    await curate.creators(now);
    expect((await ugc.creators()).find((c) => c.handle === 'repeat')!.status).toBe('tracked');
    const later = new Date(now.getTime() + 45 * 24 * H);
    await curate.creators(later);
    expect((await ugc.creators()).find((c) => c.handle === 'repeat')!.status).toBe('slowed');
    mod.get(GlasserService).override = undefined;
  });

  test('每日精选：按北京时间存档，同作者不超过 2 条，读接口按日取', async () => {
    const r = await curate.picks(now);
    expect(r).toMatchObject({ picks: expect.any(Number) });
    const p = await query.picks();
    expect(p.day).toBe(new Date(now.getTime() + 8 * H).toISOString().slice(0, 10));
    expect(p.data.length).toBe(Number(r.picks));
    expect(p.data.map((x) => x.rank)).toEqual(p.data.map((_, i) => i + 1));
    const perAuthor = new Map<string, number>();
    for (const x of p.data) perAuthor.set(`${x.item.platform}:${x.item.author}`, (perAuthor.get(`${x.item.platform}:${x.item.author}`) ?? 0) + 1);
    expect(Math.max(...perAuthor.values())).toBeLessThanOrEqual(2);
    expect(p.data[0].reason).toMatch(/互动/);
    await expect(query.picks('2026/12/01')).rejects.toThrow();
    // 01:50 的补跑：当天（北京日期）出过了就不动，没出过才出
    expect(await curate.picksBuilt(now)).toBe(p.day);
    expect(await curate.picksBuilt(new Date(now.getTime() + 2 * 24 * H))).toBeNull();
    const pipeline = mod.get(PipelineService);
    expect(await pipeline.ugcPicks('test', true, now)).toEqual({ skipped: `${p.day} 的精选已生成` });
    const tasks = mod.get(TasksService), realRunning = tasks.isRunning.bind(tasks);
    try {
      tasks.isRunning = (k: string) => k === 'ugc_label';   // 23:50 那一轮的打标拖过了 01:50
      expect(await pipeline.ugcPicks('test', true, new Date(now.getTime() + 2 * 24 * H))).toEqual({ skipped: '23:50 那一轮还在跑' });
    } finally { tasks.isRunning = realRunning; }
  });

  test('05:50 的对标账号进化先等采集与打标跑完：连续两次看到空闲才开始，最多等到上限', async () => {
    const pipeline = mod.get(PipelineService), tasks = mod.get(TasksService);
    const sleeps: number[] = [];
    const realSleep = pipeline.sleep, realRunning = tasks.isRunning.bind(tasks);
    try {
      pipeline.sleep = async (ms) => { sleeps.push(ms); };
      let busyChecks = 3;   // 前 3 次看都在跑，每次没空闲就等一步（60 秒）
      tasks.isRunning = (k: string) => (k === 'ugc_collect' || k === 'ugc_label') && busyChecks-- > 0;
      expect(await pipeline.waitIdle(['ugc_collect', 'ugc_label'], 10 * 60_000, 60_000)).toBe(3 * 60_000);
      // 看到一次空闲后隔 5 秒再看，又在跑（采集刚结束、打标刚开始）就接着等
      const seq = [false, true, false, false];
      tasks.isRunning = () => Boolean(seq.shift());
      expect(await pipeline.waitIdle(['ugc_collect'], 10 * 60_000, 60_000)).toBe(60_000);
      tasks.isRunning = () => true;
      expect(await pipeline.waitIdle(['ugc_collect'], 3 * 60_000, 60_000)).toBe(3 * 60_000);
      tasks.isRunning = () => false;
      expect(await pipeline.waitIdle(['ugc_collect'])).toBe(0);
      expect(sleeps).toContain(5_000);
    } finally { pipeline.sleep = realSleep; tasks.isRunning = realRunning; }
  });

  test('主题词：满 14 天零爆款的自动停用；爆款里反复出现、又没覆盖的主题短语提案等人批，14 天内不重复提', async () => {
    // 加一个老的、零产出的主题源；再给爆款打上三次同一个新主题
    await strategy.applyChanges([{ key: 'sources', op: 'add', id: 'ugc_search-x-dead-theme', value: { type: 'ugc_search', dataset: 'marketing_ugc', name: '营销 · X · dead theme', params: { platform: 'x', query: 'dead theme' }, added_at: '2026-11-01' } }], 'test', 'old theme');
    await ugc.upsertLabels(['107', '108', '109'].map((id) => ({ platform: 'x', external_id: id, format: '互动网页', theme: 'pixel pet', replicable: 1, risk: 'none', fit_platforms: ['x'], model: 'fake', prompt_version: PROMPT_FILES.ugc_label })));
    // 「跑满 14 天」按第一次采集算：刚加上、还没跑过的源不停
    expect((await curate.themes(new Date(now.getTime() + 20 * 24 * H))).idle_disabled).toEqual([]);
    await store.recordUsage({ provider: 'glasser', source: 'search_x', brand: '', records: 0, newRecords: 0, runId: 'theme-test', costUsd: 0, dataset: 'marketing_ugc', sourceId: 'ugc_search-x-dead-theme' });
    expect((await curate.themes(new Date(now.getTime() + 5 * 24 * H))).idle_disabled).toEqual([]);
    const at = new Date(now.getTime() + 15 * 24 * H);
    const r = await curate.themes(at);
    expect(r.idle_disabled).toEqual(['ugc_search-x-dead-theme']);
    expect((await strategy.get()).sources.find((x) => x.id === 'ugc_search-x-dead-theme')!.enabled).toBe(false);
    expect((await strategy.get()).sources.find((x) => x.id === 'ugc_search-x-vibe-coding')!.enabled).toBe(true);   // 有爆款的不动
    const props = (await strategy.proposals('pending')).filter((p) => p.title.includes('pixel pet'));
    expect(props).toHaveLength(1);
    expect(props[0].changes[0]).toMatchObject({ op: 'add', value: { type: 'ugc_search', dataset: 'marketing_ugc', params: { platform: 'x', query: '"pixel pet"' } } });
    // 人重新启用：30 天内不再自动停；提案 14 天内不重复提
    await strategy.applyChanges([{ key: 'sources', op: 'update', id: 'ugc_search-x-dead-theme', field: 'enabled', value: true }], 'admin', 'keep it');
    expect((await curate.themes(new Date(at.getTime() + 24 * H))).idle_disabled).toEqual([]);
    expect((await strategy.proposals('pending')).filter((p) => p.title.includes('pixel pet'))).toHaveLength(1);
  });

  test('首页总览的营销卡：条数按发布时间、爆款是打了标的，亮点取当天每日精选前 5 条并带原文链接', async () => {
    const [card] = (await mod.get(DatasetOverviewService).cards(true)).filter((c) => c.id === 'marketing_ugc');
    const pw = periodOf('weekly');
    const [expected] = await ugc.periodCounts([pw.range]);
    expect(card.week).toMatchObject({ total: expected.total, useful: expected.useful });
    expect(card.useful_label).toBe('爆款');
    expect(card.highlights.length).toBe(Math.min(5, (await query.picks()).data.length));
    expect(card.highlights.length).toBeGreaterThan(0);
    expect(card.highlights[0].url).toMatch(/^https:\/\//);
    // 点进去是网页「每日精选」里定位到那一条
    const first = (await query.picks()).data[0];
    expect(card.highlights[0].to).toBe(`/marketing?day=${first.day}#${ugcAnchor(first.item.platform, first.item.external_id)}`);
    expect(card.highlights[0].text).toMatch(/^(X|TikTok) · /);
    expect(card.headline).toMatch(/^每日精选 · /);
    expect(card.month_spend_usd).toBeGreaterThan(0);
  });

  test('信源状态：营销源按 ugc_items 算最近内容与爆款数，进入营销预算池', async () => {
    const st = await mod.get(SourceStateService).refresh(now);
    expect(st.sources).toBeGreaterThan(0);
    const all = await mod.get(SourceStateService).states();
    const x = all['ugc_search-x-vibe-coding'];
    expect(x.last_item_at).not.toBe('');
    expect(x.labeled).toBeGreaterThanOrEqual(10);
    expect(x.useful).toBeGreaterThanOrEqual(3);
    expect(x.quota).not.toBe(-1);   // 付费源：分到了营销池的额度
  });

  test('先采集后整理：track 只更新基线与资料不改状态；人刚启用的旧账号由整理同步成跟踪、记下转为跟踪的时间，当天不被降频', async () => {
    // 一个早就移除了的账号（上次命中在 80 天前、没有 tracked_at），人在策略中心重新启用它
    await ugc.saveCreator({ platform: 'x', handle: 'oldie', status: 'removed', origin: 'discovered', first_seen: ago(90 * 24, now.getTime()).toISOString(), last_hit_at: ago(80 * 24, now.getTime()).toISOString() });
    await strategy.applyChanges([{ key: 'sources', op: 'add', id: 'ugc_creator-x-oldie', value: { type: 'ugc_creator', dataset: 'marketing_ugc', name: '营销 · X · @oldie', params: { platform: 'x', handle: 'oldie' } } }], 'admin', '重新启用');
    const src = (await strategy.sources('marketing_ugc')).find((s) => s.id === 'ugc_creator-x-oldie')!;
    // 当天早上的采集先跑：只更新基线和资料，状态保持
    const t = await collect.track(collect.newCtx(new FakeGlasser(handler, 0.001)), [src], now);
    expect(t.sources[src.id]).toMatchObject({ got: 6 });
    const afterTrack = (await ugc.creators()).find((c) => c.handle === 'oldie')!;
    expect(afterTrack).toMatchObject({ status: 'removed', display_name: 'OLDIE' });
    expect(afterTrack.baseline).toBeGreaterThan(0);
    // 整理随后跑：按策略里的源同步成跟踪并记下 tracked_at；当天与第二天都不降频（降频从 tracked_at 起算）
    mod.get(GlasserService).override = new FakeGlasser(handler, 0.001);
    await curate.creators(now);
    const synced = (await ugc.creators()).find((c) => c.handle === 'oldie')!;
    expect(synced.status).toBe('tracked');
    expect(Math.abs(Date.parse(synced.tracked_at) - now.getTime())).toBeLessThan(5_000);
    await curate.creators(new Date(now.getTime() + 24 * H));
    expect((await ugc.creators()).find((c) => c.handle === 'oldie')!.status).toBe('tracked');
    mod.get(GlasserService).override = undefined;
  });

  test('采集先于整理给新账号建档：抓回空页时，显示名和粉丝用名单里审过的兜底', async () => {
    const [batch] = creatorBatches({ batch: '2026-12-creators-t2', creators: [{ platform: 'x', handle: 'seedfirst', category: 'vibe coding', display_name: '先采集', followers: 4321 }] });
    const empty = new FakeGlasser((p, ep, input) => (ep === '/twitter.user_posts' ? anyapi({ items: [] }) : handler(p, ep, input)), 0.001);
    await collect.track(collect.newCtx(empty), batch.sources, now);
    expect(await ugc.creator('x', 'seedfirst')).toMatchObject({ display_name: '先采集', followers: 4321, category: 'vibe coding', origin: 'seed' });
    await ugc.saveCreator({ platform: 'x', handle: 'seedfirst', status: 'removed' }, await ugc.creator('x', 'seedfirst'));   // 不影响后面按候选算的用例
  });

  test('X 时间线不带粉丝数：没有粉丝数的账号另查资料，有了以后每 7 天按账号错开刷新一次', async () => {
    const src = { ...(await strategy.sources('marketing_ugc', false)).find((x) => x.type === 'ugc_search')!, id: 'ugc_creator-x-profiled', type: 'ugc_creator' as const, params: { platform: 'x', handle: 'profiled', origin: 'seed' } };
    const withProfile = () => new FakeGlasser((p, ep, input) => (ep === '/twitter.profile' ? anyapi({ id: '42', handle: 'Profiled', displayName: 'Pro File', followers: 8888 }) : handler(p, ep, input)), 0.001);
    const profileCalls = (api: FakeGlasser) => api.calls.filter((c) => c.endpoint === '/twitter.profile').length;
    const first = withProfile();
    await collect.track(collect.newCtx(first), [src], now);
    expect(profileCalls(first)).toBe(1);
    expect(await ugc.creator('x', 'profiled')).toMatchObject({ followers: 8888, display_name: 'Pro File', author_id: '42' });
    expect((await ugc.creator('x', 'profiled'))!.baseline).toBeGreaterThan(0);
    // 有了粉丝数：不到刷新日不查，到了刷新日再查
    const days = Array.from({ length: 7 }, (_, i) => new Date(now.getTime() + i * 24 * H));
    const due = days.find((d) => dueToday(`${src.id}:profile`, CREATOR_PROFILE_DAYS, d))!, idle = days.find((d) => !dueToday(`${src.id}:profile`, CREATOR_PROFILE_DAYS, d))!;
    const a = withProfile(); await collect.track(collect.newCtx(a), [src], idle); expect(profileCalls(a)).toBe(0);
    const b = withProfile(); await collect.track(collect.newCtx(b), [src], due); expect(profileCalls(b)).toBe(1);
    // 资料接口失败不影响基线与入库：时间线没带粉丝数时保留旧值（假时间线带了 5000，就用它）
    const failing = new FakeGlasser((p, ep, input) => (ep === '/twitter.profile' ? { http: 500 } : ep === '/twitter.user_posts' ? anyapi({ items: [] }) : handler(p, ep, input)), 0.001);
    const r = await collect.track(collect.newCtx(failing), [src], due);
    expect(r.sources[src.id]).toMatchObject({ got: 0 });
    expect((await ugc.creator('x', 'profiled'))!.followers).toBeGreaterThan(0);
    await ugc.saveCreator({ platform: 'x', handle: 'profiled', status: 'removed' }, await ugc.creator('x', 'profiled'));
  });

  test('track 写回前重读这一行：抓取期间整理任务改了状态，不会被这一轮开头读的旧快照盖回去', async () => {
    await ugc.saveCreator({ platform: 'x', handle: 'flip', status: 'tracked', origin: 'seed', first_seen: now.toISOString(), tracked_at: now.toISOString() });
    const src = { ...(await strategy.sources('marketing_ugc', false)).find((s) => s.type === 'ugc_search')!, id: 'ugc_creator-x-flip', type: 'ugc_creator' as const, params: { platform: 'x', handle: 'flip' } };
    const inner = new FakeGlasser(handler, 0.001);
    // 抓时间线的同时，整理任务把它降了频
    const racing: GlasserApi = { run: async (p, e, i) => {
      if (e === '/twitter.user_posts') await ugc.saveCreator({ platform: 'x', handle: 'flip', status: 'slowed', slowed_at: now.toISOString() }, await ugc.creator('x', 'flip'));
      return inner.run(p, e, i);
    } };
    await new Promise((r) => setTimeout(r, 5));
    await collect.track(collect.newCtx(racing), [src], now);
    const c = (await ugc.creators()).find((x) => x.handle === 'flip')!;
    expect(c.status).toBe('slowed');
    expect(c.baseline).toBeGreaterThan(0);
  });

  test('候选基线：只给近 30 天有命中的候选抓；抓失败也记 baseline_at，7 天内不重抓', async () => {
    // user9 在爆款里（x:109 打过标）；ghost 早已没有命中，会被清零
    await ugc.saveCreator({ platform: 'x', handle: 'user9', status: 'candidate', origin: 'discovered', first_seen: now.toISOString() });
    await ugc.saveCreator({ platform: 'x', handle: 'ghost', status: 'candidate', origin: 'discovered', hits_30d: 3, first_seen: now.toISOString() });
    const failing = new FakeGlasser(() => ({ http: 500, charge: 0.0001 }));
    mod.get(GlasserService).override = failing;
    await curate.creators(now);
    const asked = (api: FakeGlasser) => api.calls.filter((c) => c.endpoint === '/twitter.user_posts').map((c) => c.input.handle);
    expect(asked(failing)).toContain('user9');
    expect(asked(failing)).not.toContain('ghost');
    expect((await ugc.creators()).find((c) => c.handle === 'user9')!.baseline_at).not.toBe('');
    // 同一天、3 天后再跑：不再抓 user9；8 天后才重试
    for (const at of [now, new Date(now.getTime() + 3 * 24 * H)]) {
      const again = new FakeGlasser(() => ({ http: 500, charge: 0.0001 }));
      mod.get(GlasserService).override = again;
      await curate.creators(at);
      expect(asked(again)).not.toContain('user9');
    }
    const later = new FakeGlasser(() => ({ http: 500, charge: 0.0001 }));
    mod.get(GlasserService).override = later;
    await curate.creators(new Date(now.getTime() + 8 * 24 * H));
    expect(asked(later)).toContain('user9');
    mod.get(GlasserService).override = undefined;
  });

  test('花费闸门在并发下也守得住：采集、快照、基线同时发起，营销日预算只够一次时只放行一次', async () => {
    const left = 0.003;   // 不够一次调用的占位（CALL_RESERVE_USD），只够第一个
    await strategy.set('budget', { ...(await strategy.budget()), marketing_ugc_daily_usd: (await store.daySpend('', 'marketing_ugc')) + left }, 'test');
    const inner = new FakeGlasser(handler, 0.001);
    const slow: GlasserApi = { run: async (p, e, i) => { await new Promise((r) => setTimeout(r, 50)); return inner.run(p, e, i); } };
    const at = new Date(now.getTime() + 22 * H);   // TikTok 两条到了 24h 快照点
    const [c, s, b] = await Promise.allSettled([
      collect.collect({ api: slow, now: at, force: true }),
      collect.snapshots({ api: slow, now: at }),
      collect.baselineOf('x', 'someone', collect.newCtx(slow)),
    ]);
    expect(inner.calls).toHaveLength(1);
    expect(c.status === 'fulfilled' && String(c.value.stopped)).toMatch(/营销日预算/);
    expect(s.status === 'fulfilled' && (s.value.due as number) > 0).toBe(true);
    if (b.status === 'rejected') expect(b.reason).toBeInstanceOf(BudgetStop);
    await strategy.set('budget', { ...(await strategy.budget()), marketing_ugc_daily_usd: 5 }, 'test');
  });

  test('营销打标：坏元素逐条丢掉、其余照收；一批全对不上任务失败；营销预算用完不打', async () => {
    expect(UgcLabelSchema.parse({ items: ['oops', { format: '小游戏' }, { id: 'x:1', format: '不认识' }] }).items).toEqual([expect.objectContaining({ id: 'x:1', format: '其他' })]);
    expect(UgcLabelSchema.parse({ items: 'nope' }).items).toEqual([]);
    // 两条新的高赞帖子进爆款、还没打标
    const fresh = parseList('x', anyapi({ items: [xTweet('901', 'newbie1', 90000, ago(3, now.getTime())), xTweet('902', 'newbie2', 80000, ago(3, now.getTime()))] }));
    await ugc.saveItems(fresh, { source_id: 'ugc_search-x-vibe-coding', discovery: 'theme_search', query: 'q', run: 't' }, now);
    llmMode = 'bad-ids';
    await expect(curate.label()).rejects.toThrow('对不上');
    await strategy.set('budget', { ...(await strategy.budget()), marketing_ugc_daily_usd: 0 }, 'test');
    llmMode = 'partial';
    const calls = llm.calls.length;
    expect(await curate.label()).toMatchObject({ labeled: 0, stopped: '营销日预算为 0' });
    expect(llm.calls.length).toBe(calls);
    await strategy.set('budget', { ...(await strategy.budget()), marketing_ugc_daily_usd: 5 }, 'test');
    const r = await curate.label();
    expect(r).toMatchObject({ missed: 0 });
    expect(Number(r.labeled)).toBeGreaterThanOrEqual(2);
    const got = await db.query<{ k: string }>(`SELECT concat(platform, ':', external_id) AS k FROM ${DB}.ugc_labels FINAL WHERE external_id IN ('901', '902') ORDER BY k`);
    expect(got.map((x) => x.k)).toEqual(['x:901', 'x:902']);
    llmMode = 'ok';
  });

  test('单条详情是字段白名单：不返回原始 JSON，联系方式不出现，媒体只给这一条自己的图和视频', async () => {
    const post = parseList('x', anyapi({ items: [xTweet('950', 'contact', 300, ago(4, now.getTime()), {
      media: [{ type: 'photo', url: 'https://pbs.twimg.com/media/m950.jpg' }], authorImage: 'https://pbs.twimg.com/profile_images/a.jpg',
      authorEmail: 'leak@example.com', authorPhone: '+1 555 0100', authorBio: 'mail me leak@example.com', quote: { media: [{ url: 'https://pbs.twimg.com/media/other.jpg' }] },
    })] }));
    await ugc.saveItems(post, { source_id: '', discovery: 'theme_search', query: 'q', run: 't' }, now);
    const one = await query.item('x', '950');
    expect(one).not.toHaveProperty('raw');
    expect(one!.media).toEqual(['https://pbs.twimg.com/media/m950.jpg']);
    const body = JSON.stringify(one);
    for (const leak of ['leak@example.com', '555 0100', 'authorEmail', 'authorPhone', 'profile_images']) expect(body).not.toContain(leak);
    expect(Object.keys(one!).sort()).toEqual(['author', 'author_followers', 'author_name', 'dataset', 'discovery', 'engagement', 'external_id', 'fetched_at', 'id', 'label', 'lang', 'media', 'metrics', 'parent_id',
      'platform', 'published_at', 'query', 'reposted_by', 'score', 'snapshots', 'source_id', 'text', 'title', 'url', 'velocity'].sort());
    // 原文存库时被截断、解析不了：按不会混淆的键名在文本里找
    expect(mediaUrlsOf('{"videoUrl":"https://v.example/1.mp4","authorImage":"https://a.example/p.jpg","text":"x')).toEqual(['https://v.example/1.mp4']);
    // TikTok 的封面取第一个；头像不要
    expect(mediaUrlsOf(JSON.stringify({ video: { cover: { url_list: ['https://p.tiktokcdn.com/c.jpg', 'https://b/c.jpg'] } }, author: { avatar_thumb: { url_list: ['https://p.tiktokcdn.com/a.jpg'] } } }))).toEqual(['https://p.tiktokcdn.com/c.jpg']);
  });

  test('列表：爆款、主题、能否做同款在库里筛，正文只给当页', async () => {
    const hits = await query.list({ days: 7, hitsOnly: true, theme: 'Pixel Pet' }, 'score', 2);
    expect(hits.data.length).toBe(2);
    expect(hits.data.every((v) => v.label?.theme === 'pixel pet' && v.text.startsWith('post '))).toBe(true);
    expect(hits.next_cursor).not.toBeNull();
    const notRep = await query.list({ days: 7, hitsOnly: false, replicable: false, platform: 'x' }, 'engagement', 100);
    expect(notRep.data.some((v) => v.label === null)).toBe(true);   // 没标签的算「不能做同款」，和之前一致
    expect(notRep.data.every((v) => !v.label?.replicable)).toBe(true);
  });

  test('广告在投按最近一次见到：连着两轮（ADS_STALE_DAYS 天）没再出现的算不在投', async () => {
    const old = new Date(Date.now() - (ADS_STALE_DAYS + 1) * 24 * H);
    await db.insert('ugc_ads', [{ network: 'meta', ad_id: 'gone-1', advertiser: 'Lovable', page_id: 'p', domain: '', title: '', text: 'old ad', cta: '', landing_url: '', media_url: '', started_at: old, ended_at: new Date(0), active: 1, source_id: 's', raw: '{}', fetched_at: old }]);
    expect((await query.ads({ activeOnly: true, days: 30 }, 50)).map((a) => a.ad_id)).not.toContain('gone-1');
    expect((await query.ads({ activeOnly: false, days: 30 }, 50)).find((a) => a.ad_id === 'gone-1')).toMatchObject({ active: false });
    expect(adActive(true, new Date().toISOString())).toBe(true);
    expect(adActive(false, new Date().toISOString())).toBe(false);
  });

  test('复盘回喂的提案在库里按数据集筛：营销提案再多也挤不掉早于 dataset 字段的旧产品情报提案', async () => {
    const t = Date.now();
    const row = (id: string, by: string, dataset: string, title: string, ago: number) => ({ proposal_id: id, created_by: by, dataset, status: 'pending', title, reason: '', evidence: '',
      changes: '[]', decided_by: '', decision_note: '', applied_version: 0, created_at: new Date(t - ago), updated_at: new Date(t - ago) });
    await db.insert('proposals', [row('prop-old-pi', 'agent:review', '', '旧产品情报提案', 60_000),
      ...Array.from({ length: 20 }, (_, i) => row(`prop-mkt-${i}`, 'agent:ugc-review', 'marketing_ugc', `营销提案 ${i}`, i * 100))]);
    const input = await mod.get(ReviewService).input(7, []) as { recent_proposals: { title: string }[] };
    const titles = input.recent_proposals.map((p) => p.title);
    expect(titles).toContain('旧产品情报提案');
    expect(titles.some((x) => x.startsWith('营销提案'))).toBe(false);
  });

  test('复盘只看产品情报：营销提案不回喂，预算占用按产品情报自己的花费对它的月上限', async () => {
    const input = await mod.get(ReviewService).input(7, []) as { recent_proposals: { title: string }[]; month_spend_usd: number; budget_used_pct: number | null };
    const mine = await strategy.proposals('', 200);
    expect(mine.some((p) => p.created_by === 'agent:ugc-review')).toBe(true);   // 前面的用例建过营销提案
    expect(input.recent_proposals.some((p) => mine.find((m) => m.title === p.title)?.created_by === 'agent:ugc-review')).toBe(false);
    expect(input.month_spend_usd).toBeCloseTo(await store.monthSpend({ dataset: 'product_intel' }), 2);
    expect(await store.monthSpend({ dataset: 'marketing_ugc' })).toBeGreaterThan(0);
    const other = new Set(['ugc_search-x-vibe-coding']);
    expect(isProductIntelProposal({ created_by: 'agent:review', changes: [{ key: 'sources', op: 'update', id: 'ugc_search-x-vibe-coding', field: 'enabled', value: false }] }, other)).toBe(false);
    expect(isProductIntelProposal({ created_by: 'agent:review', changes: [{ key: 'sources', op: 'add', value: { type: 'ugc_search', dataset: 'marketing_ugc' } }] }, other)).toBe(false);
    expect(isProductIntelProposal({ created_by: 'agent:review', changes: [{ key: 'sources', op: 'update', id: 'reddit_subreddit-1', field: 'cap', value: 5 }] }, other)).toBe(true);
  });
  test('网页接口：上升最快的前后对比与增速同口径，作者筛选，广告按竞品取，对标账号页签计数与待审批提案', async () => {
    // 三次快照：trend 取最近两次（和 velocity 同一口径），不是第一次
    const t0 = Date.now() - 20 * H;
    const snaps = [{ at: new Date(t0).toISOString(), age_hours: 1, metrics: { likes: 100 } }, { at: new Date(t0 + 10 * H).toISOString(), age_hours: 11, metrics: { likes: 400 } }, { at: new Date(t0 + 12 * H).toISOString(), age_hours: 13, metrics: { likes: 1000 } }];
    expect(trendOf(snaps)).toEqual({ from: { at: snaps[1].at, engagement: 400 }, to: { at: snaps[2].at, engagement: 1000 } });
    expect(trendOf(snaps.slice(0, 1))).toBeNull();
    expect(trendOf(undefined)).toBeNull();
    // 库里：一条有三次快照、一条只有一次；按增速排序时前者在前且 trend 取最近两次，后者 trend 为 null
    const pub = new Date(t0 - H);
    const mk = (id: string, author: string) => ({ platform: 'threads' as const, external_id: id, url: `https://www.threads.net/@${author}/post/${id}`, author, author_id: '', author_name: author, followers: 10, title: '', text: `t ${id}`, lang: '', published_at: pub, metrics: { likes: 1 }, raw: {} });
    await ugc.saveItems([mk('th-3', 'fast'), mk('th-1', 'slow')], { source_id: 's-th', discovery: 'theme_search', query: 'q', run: 'r' }, new Date(t0));
    await ugc.addSnapshots([{ platform: 'threads', external_id: 'th-3', metrics: { likes: 400 } }], 'r', new Date(t0 + 10 * H));
    await ugc.addSnapshots([{ platform: 'threads', external_id: 'th-3', metrics: { likes: 1000 } }], 'r', new Date(t0 + 12 * H));
    const rising = await query.list({ days: 7, hitsOnly: false, platform: 'threads' }, 'velocity', 10);
    expect(rising.data.map((v) => v.id)).toEqual(['threads:th-3', 'threads:th-1']);
    expect(rising.data[0].velocity).toBe(300);
    expect(rising.data[0].trend).toMatchObject({ from: { engagement: 400 }, to: { engagement: 1000 } });
    expect(rising.data[1].trend).toBeNull();
    // 作者筛选：库里是小写，参数大小写、带不带 @ 都行
    expect((await query.list({ days: 7, hitsOnly: false, author: '@FAST' }, 'published', 10)).data.map((v) => v.id)).toEqual(['threads:th-3']);

    // 广告：A 家 3 条都比 B 家新；总共只取 2 条时 B 整组被挤掉，按竞品各取 1 条则两家都在；计数给各家总条数
    const ad = (id: string, advertiser: string, started: Date) => ({ network: 'meta', ad_id: id, advertiser, page_id: 'p', domain: '', title: '', text: id, cta: '', landing_url: '', media_url: '', started_at: started, ended_at: new Date(0), active: 1, source_id: 's', raw: '{}', fetched_at: new Date() });
    await db.insert('ugc_ads', [ad('a1', 'Alpha', new Date()), ad('a2', 'Alpha', new Date(Date.now() - H)), ad('a3', 'Alpha', new Date(Date.now() - 2 * H)), ad('b1', 'Beta', new Date(Date.now() - 300 * 24 * H))]);
    const f = { activeOnly: false, days: 30, network: 'meta' };
    const top2 = await query.ads(f, 2);
    expect(top2.every((a) => a.advertiser === 'Alpha')).toBe(true);
    const per = await query.ads(f, 100, 1);
    expect(new Set(per.map((a) => a.advertiser)).size).toBe(per.length);   // 每家最多 1 条
    expect(per.map((a) => a.ad_id)).toEqual(expect.arrayContaining(['a1', 'b1']));
    const counts = await query.adCounts(f);
    expect(counts.find((c) => c.advertiser === 'Alpha')?.total).toBe(3);
    expect(counts.find((c) => c.advertiser === 'Beta')?.total).toBe(1);
    const web = new MarketingController(query);
    const webAds = await web.ads({ network: 'meta', per_advertiser: '1' });
    expect(webAds.advertisers).toEqual(counts);

    // 对标账号：页签计数不受 limit 截断；只有挂着待审批「开始跟踪」提案的候选带提案 id
    await ugc.saveCreator({ platform: 'x', handle: 'cand-with', status: 'candidate', origin: 'discovered', hits_30d: 2 });
    await ugc.saveCreator({ platform: 'x', handle: 'cand-without', status: 'candidate', origin: 'discovered', hits_30d: 1 });
    const pid = await strategy.createProposal({ title: '开始跟踪对标账号 X @cand-with', reason: 'r', evidence: 'e',
      changes: [{ key: 'sources', op: 'add', value: { type: 'ugc_creator', dataset: 'marketing_ugc', name: '营销对标 X @cand-with', params: { platform: 'x', handle: 'cand-with', origin: 'discovered' }, schedule: 'daily' } }] }, 'agent:ugc-review');
    const all = await ugc.creators();
    const byStatus = all.reduce<Record<string, number>>((m, c) => ({ ...m, [c.status]: (m[c.status] ?? 0) + 1 }), {});
    const cr = await web.creators({ status: 'candidate', limit: '1' });
    expect(cr.data).toHaveLength(1);
    expect(cr.counts).toEqual(byStatus);
    const full = await web.creators({ status: 'candidate' });
    expect(full.data.find((c) => c.handle === 'cand-with')?.pending_proposal_id).toBe(pid);
    expect(full.data.find((c) => c.handle === 'cand-without')?.pending_proposal_id).toBe('');
    // 提案被拒后不再给入口
    await strategy.decide(pid, 'reject', 'admin', 'no');
    expect((await web.creators({ status: 'candidate' })).data.find((c) => c.handle === 'cand-with')?.pending_proposal_id).toBe('');
  });

  test('首页营销卡：精选超过 7 天没更新时不放旧亮点，标题如实说最近一份是哪天的', async () => {
    const spy = jest.spyOn(ugc, 'latestPicks').mockResolvedValueOnce({ day: '2026-01-02', rows: [{ platform: 'x', external_id: '1', url: 'https://x.com/a/status/1', title: '', text: 't', hook_zh: '钩子', summary_zh: '' }] });
    const [card] = (await mod.get(DatasetOverviewService).cards(false)).filter((c) => c.id === 'marketing_ugc');
    spy.mockRestore();
    expect(card.highlights).toEqual([]);
    expect(card.headline).toBe('每日精选已超过 7 天没有更新，最近一份是 1 月 2 日');
  });

  test('对标账号的转推：不进基线、不按转推者入库；够点赞的找回原帖按原作者入库并记下谁转过，找过的不再找，找不到的只记 found = 0、不入库', async () => {
    const base = (await strategy.sources('marketing_ugc', false)).find((x) => x.type === 'ugc_search')!;
    const src = (h: string) => ({ ...base, id: `ugc_creator-x-${h}`, type: 'ugc_creator' as const, params: { platform: 'x', handle: h, origin: 'seed' } });
    const own = (h: string) => [xTweet(`${h}-own-1`, h, 100, ago(5)), xTweet(`${h}-own-2`, h, 300, ago(6))];
    // 每个账号的转推 id 不同（线上也是：转推是转推者自己的一条），转的是同一条原帖
    const timeline = (h: string) => [...own(h),
      xTweet(`${h}-rt-big`, h, 9000, ago(4), { text: 'RT @OrigAuthor: An AI village builder you can play in the browser https://t.co/v' }),
      xTweet(`${h}-rt-small`, h, REPOST_MIN_LIKES - 1, ago(4), { text: 'RT @someone: low likes, never looked up' }),
      xTweet(`${h}-rt-lost`, h, 7000, ago(4), { text: 'RT @gone: this original was deleted' }),
      xTweet(`${h}-rt-media`, h, 8000, ago(4), { text: 'RT @artist: https://t.co/pic' })];   // 纯图片：不找
    const searched: string[] = [];
    const mk = (h: string) => new FakeGlasser((p, ep, input) => {
      if (ep === '/twitter.user_posts') return anyapi({ items: timeline(h) });
      if (ep === '/twitter.profile') return anyapi({ id: '1', displayName: h, followers: 10 });
      if (ep === '/twitter.search') {
        searched.push(String(input.query));
        return String(input.query).startsWith('from:origauthor')
          ? anyapi({ items: [xTweet('orig-1', 'OrigAuthor', 9000, ago(20), { text: 'An AI village builder you can play in the browser https://t.co/v', viewCount: 300000 })] })
          : anyapi({ items: [] });
      }
      return { http: 404 };
    }, 0.001);
    const r = await collect.track(collect.newCtx(mk('sharer1')), [src('sharer1')], now);
    expect(r.sources['ugc_creator-x-sharer1']).toMatchObject({ got: 2, reposts: { seen: 4, looked: 2, found: 1 } });
    expect(searched).toEqual(['from:origauthor "An AI village builder you can play in the browser"', 'from:gone "this original was deleted"']);
    // 基线只按自己的帖子算，不被 9000 赞的转推拉高
    expect((await ugc.creator('x', 'sharer1'))!.baseline).toBe(medianOf(parseList('x', anyapi({ items: own('sharer1') })).map((p) => effectiveEngagement(p.metrics))));
    const stored = async () => db.query<{ id: string; author: string; discovery: string; query: string; views: number }>(`SELECT external_id AS id, author, discovery, query, metrics['views'] AS views FROM ${DB}.ugc_items FINAL
      WHERE external_id = 'orig-1' OR position(external_id, '-rt-') > 0 ORDER BY id`);
    // 找不到原帖的不入库（转推没有原帖的发布时间），只记一行 found = 0，下一轮不再找
    expect(await stored()).toEqual([{ id: 'orig-1', author: 'origauthor', discovery: 'creator_repost', query: 'sharer1', views: 300000 }]);
    expect(await db.query<{ id: string; f: number; e: string }>(`SELECT repost_id AS id, found AS f, external_id AS e FROM ${DB}.ugc_reposts FINAL WHERE by_handle = 'sharer1' ORDER BY id`))
      .toEqual([{ id: 'sharer1-rt-big', f: 1, e: 'orig-1' }, { id: 'sharer1-rt-lost', f: 0, e: '' }]);
    // 第二个账号也转了同一条：原帖只存一份，记下两个转发者
    searched.length = 0;
    await collect.track(collect.newCtx(mk('sharer2')), [src('sharer2')], now);
    expect(searched).toHaveLength(2);
    expect((await stored()).filter((x) => x.id === 'orig-1')).toHaveLength(1);
    const view = await query.item('x', 'orig-1');
    expect(view!.reposted_by).toEqual(['sharer1', 'sharer2']);
    expect(view!.discovery).toBe('creator_repost');
    // 找过的不再找
    searched.length = 0;
    await collect.track(collect.newCtx(mk('sharer1')), [src('sharer1')], now);
    expect(searched).toEqual([]);
    // 每轮找原帖有上限
    const c = collect.newCtx(mk('sharer3'));
    (c as { reposts?: number }).reposts = REPOST_MAX;
    await collect.track(c, [src('sharer3')], now);
    expect(searched).toEqual([]);
    for (const h of ['sharer1', 'sharer2', 'sharer3']) await ugc.saveCreator({ platform: 'x', handle: h, status: 'removed' }, await ugc.creator('x', h));
  });

  test('相关性：判为无关的不算爆款 —— 列表、增量、精选、总览、对标账号命中、主题提案都不算，网页能单独看隐藏了哪些', async () => {
    const at = ago(3.37, now.getTime());   // 和其他夹具错开，下面按这一刻数总览
    const fresh = parseList('x', anyapi({ items: [xTweet('off-1', 'politics', 99000, at, { text: 'Governor slams plan' }), xTweet('on-1', 'builder', 98000, at, { text: 'I built a game with AI' })] }));
    await ugc.saveItems(fresh, { source_id: 'ugc_search-x-vibe-coding', discovery: 'theme_search', query: 'q', run: 't' }, now);
    const prev = llm.handler;
    llm.handler = (system, user) => {
      const items = JSON.parse(user) as { id: string }[];
      expect(system).toContain('relevant');
      return { items: items.map((it) => ({ id: it.id, relevant: it.id !== 'x:off-1', format: '新闻', hook: 'h', hook_zh: '钩子', theme: it.id === 'x:off-1' ? 'political news' : 'ai game', replicable: false, replicate_how: '', risk: 'none', fit_platforms: [], summary_zh: '' })) };
    };
    try { await curate.label(); } finally { llm.handler = prev; }
    const lab = await db.query<{ id: string; relevant: number; pv: string }>(`SELECT external_id AS id, relevant, prompt_version AS pv FROM ${DB}.ugc_labels FINAL WHERE external_id IN ('off-1', 'on-1') ORDER BY id`);
    expect(lab).toEqual([{ id: 'off-1', relevant: 0, pv: PROMPT_FILES.ugc_label }, { id: 'on-1', relevant: 1, pv: PROMPT_FILES.ugc_label }]);
    const ids = (r: { data: { external_id: string }[] }) => r.data.map((x) => x.external_id);
    const f = { days: 7, hitsOnly: true };
    expect(ids(await query.list(f, 'score', 500))).toContain('on-1');
    expect(ids(await query.list(f, 'score', 500))).not.toContain('off-1');
    expect(ids(await query.list({ ...f, offtopic: 'only' }, 'score', 500))).toEqual(['off-1']);
    expect(ids(await query.list({ ...f, offtopic: 'include' }, 'score', 500))).toEqual(expect.arrayContaining(['off-1', 'on-1']));
    expect(ids(await query.list({ days: 7, hitsOnly: false }, 'score', 500))).not.toContain('off-1');
    expect(await query.offtopicCount(f)).toBe(1);
    expect(await query.offtopicCount({ ...f, platform: 'tiktok' })).toBe(0);
    const web = new MarketingController(query);
    expect(await web.items({ days: '7' })).toMatchObject({ offtopic: 1 });
    expect(await web.items({ days: '7', offtopic: 'only' })).not.toHaveProperty('offtopic');
    expect((await query.item('x', 'off-1'))!.label).toMatchObject({ relevant: false });
    // 增量：无关的只在 removed 里给键，带 include_offtopic 才放进 data
    const all = async (inc: boolean) => { const data: string[] = [], removed: string[] = []; let cur: string | undefined;
      for (let i = 0; i < 50; i++) { const r = await query.changes(cur, '2000-01-01', 100, inc); data.push(...ids(r)); removed.push(...r.removed.map((x) => x.external_id)); cur = r.next_cursor ?? undefined; if (!r.has_more) break; }
      return { data, removed }; };
    await new Promise((r) => setTimeout(r, 5200));
    const plain = await all(false), inc = await all(true);
    expect(plain.data).toContain('on-1'); expect(plain.data).not.toContain('off-1'); expect(plain.removed).toEqual(['off-1']);
    expect(inc.data).toContain('off-1'); expect(inc.removed).toEqual([]);
    // 精选、对标账号命中、总览计数都不算它
    await curate.picks(now);
    expect((await query.picks()).data.map((x) => x.item.external_id)).not.toContain('off-1');
    expect((await query.picks()).data.map((x) => x.rank)).toEqual((await query.picks()).data.map((_, i) => i + 1));
    const recent = await ugc.recent(7);
    expect(recent.find((r) => r.external_id === 'off-1')).toMatchObject({ labeled: true, hit: false });
    expect(hitAuthors(recent).find((a) => a.author === 'politics')).toBeUndefined();
    expect(await ugc.periodCounts([{ start: new Date(at.getTime() - 60_000), end: new Date(at.getTime() + 60_000) }])).toEqual([{ total: 2, useful: 1 }]);
    expect(offtopicWhere('include')).toBe('');
    // 精选出来以后才判为无关：读接口不再给，名次按剩下的重排（只靠读这一层，不靠出精选时的过滤）
    const day = (await query.picks()).day!;
    await ugc.savePicks(day, [{ platform: 'x', external_id: 'on-1', score: 9, reason: 'a' }, { platform: 'x', external_id: 'off-1', score: 8, reason: 'b' }, { platform: 'x', external_id: '107', score: 7, reason: 'c' }]);
    expect((await query.picks(day)).data.map((x) => [x.rank, x.item.external_id])).toEqual([[1, 'on-1'], [2, '107']]);
    expect((await ugc.latestPicks(10)).rows.map((x) => x.external_id)).toEqual(['on-1', '107']);
    // 周报与主题提案不算它
    const week = await ugc.hitsIn({ start: new Date(now.getTime() - 24 * H), end: new Date(Date.now() + H) }, 500);
    expect(week.top.map((h) => h.external_id)).toContain('on-1');
    expect(week.top.map((h) => h.external_id)).not.toContain('off-1');
    await ugc.upsertLabels(['off-1', 'off-1b', 'off-1c'].map((id) => ({ platform: 'x', external_id: id, relevant: 0, format: '新闻', theme: 'party politics', replicable: 0, risk: 'none', fit_platforms: [], model: 'fake', prompt_version: PROMPT_FILES.ugc_label })));
    await curate.themes(new Date(now.getTime() + 15 * 24 * H));
    expect((await strategy.proposals('pending')).filter((p) => p.title.includes('party politics'))).toEqual([]);
  }, 60_000);

  test('换提示词版本：打过标、但已经掉出前 30% 的旧标签也重打（榜单按有没有标签显示）', async () => {
    const fresh = parseList('x', anyapi({ items: [xTweet('faded-1', 'fader', 1, ago(2, now.getTime()), { text: 'old v1 label' })] }));
    await ugc.saveItems(fresh, { source_id: '', discovery: 'theme_search', query: 'q', run: 't' }, now);
    await ugc.upsertLabels([{ platform: 'x', external_id: 'faded-1', format: '新闻', theme: 't', replicable: 0, risk: 'none', fit_platforms: [], model: 'fake', prompt_version: 'ugc_label_v1' }]);
    const { hits, todo } = await curate.pending();
    expect(hits.has('x:faded-1')).toBe(false);
    expect(todo.map((r) => r.external_id)).toContain('faded-1');
  });

  test('模型返回的空标签不收、算漏打：没判相关性或只回了 id 的不默认成相关；库里已有的空标签下一轮重打', async () => {
    const [onlyId, strFalse, noRel, ok] = UgcLabelSchema.parse({ items: [{ id: 'x:a' }, { id: 'x:b', relevant: 'false', hook_zh: '政治新闻' }, { id: 'x:c', hook_zh: '没判相关性' }, { id: 'x:d', relevant: true, theme: 'ai game' }] }).items;
    expect([onlyId, strFalse, noRel, ok].map(usableLabel)).toEqual([false, true, false, true]);
    expect(strFalse.relevant).toBe(false);

    const fresh = parseList('x', anyapi({ items: [xTweet('emp-1', 'empt1', 95000, ago(2, now.getTime()), { text: 'RT @nicksortor: politics' }), xTweet('emp-2', 'empt2', 94000, ago(2, now.getTime()), { text: 'my browser game' })] }));
    await ugc.saveItems(fresh, { source_id: 'ugc_search-x-vibe-coding', discovery: 'theme_search', query: 'q', run: 't' }, now);
    const prev = llm.handler;
    llm.handler = (_system, user) => ({ items: (JSON.parse(user) as { id: string }[]).map((it) => (it.id === 'x:emp-1' ? { id: it.id } : { id: it.id, relevant: true, format: '小游戏', hook_zh: '钩子', theme: 'browser game' })) });
    try {
      const r = await curate.label();
      expect(Number(r.missed)).toBeGreaterThanOrEqual(1);
    } finally { llm.handler = prev; }
    const lab = await db.query<{ id: string }>(`SELECT external_id AS id FROM ${DB}.ugc_labels FINAL WHERE external_id IN ('emp-1', 'emp-2') ORDER BY id`);
    expect(lab.map((x) => x.id)).toEqual(['emp-2']);

    // 改版前写进库的空标签（当前版本、钩子概括主题都空）照样排进待打
    await ugc.upsertLabels([{ platform: 'x', external_id: 'emp-1', relevant: 1, format: '其他', theme: '', replicable: 0, risk: 'none', fit_platforms: [], model: 'fake', prompt_version: PROMPT_FILES.ugc_label }]);
    const { todo } = await curate.pending();
    expect(todo.map((r) => r.external_id)).toContain('emp-1');
    expect(todo.map((r) => r.external_id)).not.toContain('emp-2');
  });
});
