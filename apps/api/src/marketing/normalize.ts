// 营销采集的端点写法与返回归一。字段名各端点不一样（X 搜索是 likeCount、单条是 likes；IG 的 ScrapeCreators 是 like_count），
// 每个端点一个解析函数，入库只存统一的互动键（UGC_METRIC_KEYS）。端点与参数是 2026-12-07 实跑确认过的，见 docs/design/features/marketing-ugc.md。
import { UGC_CREATOR_PLATFORMS, type UgcMetrics, type UgcPlatform } from '@medo-radar/shared';
import type { Step } from '../collectors/glasser';
import { unwrap } from '../collectors/glasser';

export type UgcPost = {
  platform: UgcPlatform; external_id: string; url: string; author: string; author_id: string; author_name: string; followers: number;
  title: string; text: string; lang: string; published_at?: Date; metrics: UgcMetrics; raw: unknown;
  /** 这条是回复，或服务商标了转推：发现阶段丢掉（X 时间线的转推不带标记，按正文认，见 retweetOf） */
  isReply?: boolean;
};
export type UgcAd = {
  network: 'meta' | 'google'; ad_id: string; page_id: string; domain: string; title: string; text: string; cta: string; landing_url: string; media_url: string;
  started_at?: Date; ended_at?: Date; active: boolean; raw: unknown;
};

const num = (v: unknown) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.trunc(x) : 0; };
const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const fromUnix = (v: unknown): Date | undefined => { const x = Number(v); return Number.isFinite(x) && x > 0 ? new Date(x * 1000) : undefined; };
const fromIso = (v: unknown): Date | undefined => { if (!v) return undefined; const d = new Date(String(v)); return Number.isNaN(d.getTime()) ? undefined : d; };
const handle = (v: unknown) => str(v).replace(/^@/, '').toLowerCase();
/** Meta 系（IG / Threads）的帖子 id：ScrapeCreators 写成「媒体 id_作者 id」，AnyAPI 只有媒体 id。统一成媒体 id，两家抓到的同一条才能去重。 */
const mediaId = (v: unknown) => str(v).replace(/_\d+$/, '');
const metrics = (m: Record<string, unknown>): UgcMetrics => Object.fromEntries(Object.entries(m).filter(([, v]) => num(v) > 0).map(([k, v]) => [k, num(v)]));
const list = (d: Record<string, any>, ...keys: string[]): Record<string, any>[] => {
  for (const k of keys) if (Array.isArray(d[k])) return d[k];
  return Array.isArray(d) ? (d as unknown as Record<string, any>[]) : [];
};

// ---------- 端点写法 ----------
/**
 * X 搜索的主题词：多词的按整句匹配（加引号）。不加引号时 X 把词拆开、各自出现就算命中，「side project」会搜出同时提到 side 和 project 的政治新闻。
 * 已经带引号、括号、OR 或 X 运算符（from: 之类）的写法原样用。
 */
export function xPhrase(query: string): string {
  const q = query.trim();
  return /\s/.test(q) && !/["()]|\bOR\b|:/.test(q) ? `"${q}"` : q;
}
/** 平台内按热度发现：X 用 Latest + 互动门槛（Top 不按热度排），TikTok 近 7 天按赞数，YouTube 本周按播放；IG / Threads / LinkedIn 只能按时间取，回来后本地按互动筛。 */
export function searchSteps(platform: UgcPlatform, query: string, opts: { minFaves?: number; since?: Date } = {}): Step[] {
  switch (platform) {
    case 'x': {
      const q = `(${xPhrase(query)}) min_faves:${Math.max(1, opts.minFaves ?? 200)} -filter:replies -filter:retweets`;
      return [{ provider: 'anyapi', endpoint: '/twitter.search', input: { query: q, queryType: 'Latest', limit: 20 } },
        { provider: 'apify', endpoint: '/apidojo/tweet-scraper', input: { searchTerms: [q], sort: 'Latest', maxItems: 20 } }];
    }
    case 'tiktok':
      return [{ provider: 'anyapi', endpoint: '/tiktok.search_keyword', input: { query, sortBy: 'most-liked', datePosted: 7 } },
        { provider: 'scrapecreators', endpoint: '/v1/tiktok/search/keyword', input: { query, sort_by: 'most-liked', date_posted: 'this-week', trim: true } }];
    case 'youtube':
      return [{ provider: 'anyapi', endpoint: '/youtube.search', input: { query, sortBy: 'popular', uploadDate: 'this_week' } },
        { provider: 'scrapecreators', endpoint: '/v1/youtube/search', input: { query, sortBy: 'popular', uploadDate: 'this_week' } }];
    case 'instagram':
      return [{ provider: 'scrapecreators', endpoint: '/v2/instagram/reels/search', input: { query, date_posted: 'last-week' } }];
    case 'threads': {
      const since = (opts.since ?? new Date(Date.now() - 3 * 86400_000)).toISOString().slice(0, 10);
      return [{ provider: 'anyapi', endpoint: '/threads.search', input: { query, startDate: since } },
        { provider: 'scrapecreators', endpoint: '/v1/threads/search', input: { query, trim: true } }];
    }
    case 'linkedin':
      return [{ provider: 'scrapecreators', endpoint: '/v1/linkedin/search/posts', input: { query, date_posted: 'last-week' } }];
  }
}
/** 单条回抓（快照）。Threads、LinkedIn 没有可用的单条端点，不做快照。 */
export function singleSteps(platform: UgcPlatform, p: { external_id: string; url: string; author: string }): Step[] {
  switch (platform) {
    case 'x': return [{ provider: 'anyapi', endpoint: '/twitter.tweet', input: { url: p.url || `https://x.com/${p.author || 'i'}/status/${p.external_id}` } }];
    case 'tiktok': return [{ provider: 'anyapi', endpoint: '/tiktok.video', input: { url: p.url } }];
    case 'youtube': return [{ provider: 'anyapi', endpoint: '/youtube.video', input: { id: p.external_id } }];
    case 'instagram': return [{ provider: 'anyapi', endpoint: '/instagram.post', input: { url: p.url } }];
    default: return [];
  }
}
export const SNAPSHOT_PLATFORMS: readonly UgcPlatform[] = ['x', 'tiktok', 'youtube', 'instagram'];
/** 账号最近的帖子（对标账号跟踪、候选算基线）。X 与 TikTok 先做：对标名单以 X 为主，其余平台有了名单再加。 */
export function creatorSteps(platform: UgcPlatform, h: string): Step[] {
  switch (platform) {
    case 'x': return [{ provider: 'anyapi', endpoint: '/twitter.user_posts', input: { handle: h } }, { provider: 'scrapecreators', endpoint: '/v1/twitter/user-tweets', input: { handle: h, trim: true } }];
    case 'tiktok': return [{ provider: 'anyapi', endpoint: '/tiktok.profile_videos', input: { handle: h } }];
    case 'youtube': return [{ provider: 'anyapi', endpoint: '/youtube.channel_videos', input: { handle: h, sort: 'latest' } }];
    default: return [];
  }
}
export const CREATOR_PLATFORMS: readonly UgcPlatform[] = UGC_CREATOR_PLATFORMS;
/** 账号资料：X 的时间线不带粉丝数，另查一次资料。其他平台的时间线自带作者资料，不用 */
export function profileSteps(platform: UgcPlatform, h: string): Step[] {
  return platform === 'x' ? [{ provider: 'anyapi', endpoint: '/twitter.profile', input: { handle: h } }] : [];
}
export function parseProfile(output: unknown): { author_id: string; display_name: string; followers: number } | null {
  const d = unwrap(output) as Record<string, unknown> | null;
  if (!d || typeof d !== 'object' || !('followers' in d)) return null;
  return { author_id: str(d.id), display_name: str(d.displayName ?? d.name), followers: num(d.followers) };
}
/** X 时间线里的转推：正文是「RT @原作者: 原文」，不带转推标记、也没有原帖 id。不是转推返回 null。 */
export function retweetOf(p: { platform: string; text: string }): { handle: string; text: string } | null {
  if (p.platform !== 'x') return null;
  const m = /^RT @(\w{1,15}): ([\s\S]+)$/.exec(p.text);
  return m ? { handle: m[1].toLowerCase(), text: m[2] } : null;
}
const flatText = (t: string) => t.replace(/https?:\/\/\S+/g, ' ').replace(/["“”]/g, ' ').replace(/\s+/g, ' ').trim();
/** 找原帖用的短语短于这个就不找：纯图片 / 视频的转推去掉链接后是空的，「gm」之类太短，整句搜会随便命中作者的哪一条。 */
export const REPOST_SNIPPET_MIN = 15;
/**
 * 找原帖用的短语：原文开头，去掉链接和引号，最多 60 个字符；英文在词边界截断。
 * 时间线会把长转推截断成「…」结尾：去掉省略号和被截了一半的最后一个词。太短返回空串（不找）。
 */
export function repostSnippet(text: string): string {
  let flat = flatText(text);
  if (/(…|\.\.\.)$/.test(flat)) flat = flat.replace(/(…|\.\.\.)$/, '').replace(/\s+\S*$/, '').trim();
  if (flat.length > 60) {
    const cut = flat.slice(0, 60), sp = cut.lastIndexOf(' ');
    flat = sp >= 20 ? cut.slice(0, sp) : cut;
  }
  return flat.length >= REPOST_SNIPPET_MIN ? flat : '';
}
/** 找回转推的原帖：按原作者 + 原文开头的整句搜。 */
export const repostSteps = (rt: { handle: string; text: string }): Step[] =>
  [{ provider: 'anyapi', endpoint: '/twitter.search', input: { query: `from:${rt.handle} "${repostSnippet(rt.text)}"`, queryType: 'Top', limit: 5 } }];
/** 搜索结果里挑原帖：作者对得上、本身不是转推、正文开头对得上。 */
export function pickOriginal(posts: UgcPost[], rt: { handle: string; text: string }): UgcPost | null {
  const want = repostSnippet(rt.text).toLowerCase();
  if (!want) return null;
  return posts.find((p) => p.author === rt.handle && !retweetOf(p) && flatText(p.text).toLowerCase().startsWith(want)) ?? null;
}
/** 引用溯源：谁引用了这条推文 */
export const quoteSteps = (tweetId: string): Step[] => [{ provider: 'anyapi', endpoint: '/twitter.search', input: { query: `quoted_tweet_id:${tweetId}`, queryType: 'Latest', limit: 20 } }];
/** 竞品广告：Meta 必须按主页 id 查（按公司名会撞同名品牌），Google 按域名查。 */
export function adSteps(network: string, params: Record<string, string>): Step[] {
  if (network === 'meta') return [{ provider: 'anyapi', endpoint: '/facebook.company_ads', input: { pageId: params.page_id, status: 'ACTIVE', country: params.country || 'US' } },
    { provider: 'scrapecreators', endpoint: '/v1/facebook/adLibrary/company/ads', input: { pageId: params.page_id, status: 'ACTIVE', country: params.country || 'US' } }];
  if (network === 'google') return [{ provider: 'anyapi', endpoint: '/google_ads.company_ads', input: { domain: params.domain, region: params.region || 'US' } },
    { provider: 'scrapecreators', endpoint: '/v1/google/company/ads', input: { domain: params.domain, region: params.region || 'US' } }];
  return [];
}

// ---------- 返回解析 ----------
function xItem(it: Record<string, any>): UgcPost {
  const author = it.author && typeof it.author === 'object' ? it.author : null;   // apify 的作者是嵌套对象
  const h = handle(it.authorUsername ?? it.authorHandle ?? author?.userName);
  return {
    platform: 'x', external_id: str(it.id), url: str(it.url || it.twitterUrl) || (h ? `https://x.com/${h}/status/${str(it.id)}` : ''),
    author: h, author_id: str(it.authorId ?? author?.id), author_name: str(it.authorName ?? author?.name), followers: num(it.authorFollowers ?? author?.followers),
    title: '', text: str(it.text ?? it.fullText), lang: str(it.lang), published_at: fromUnix(it.createdUtc) ?? fromIso(it.createdAt),
    metrics: metrics({ views: it.viewCount ?? it.views, likes: it.likeCount ?? it.likes, comments: it.replyCount ?? it.replies, reposts: it.retweetCount ?? it.retweets,
      quotes: it.quoteCount ?? it.quotes, bookmarks: it.bookmarkCount ?? it.bookmarks }),
    isReply: Boolean(it.isReply || it.isRetweet || it.inReplyToId), raw: it,
  };
}
/** TikTok 返回的视频地址带分享追踪参数（u_code、sharer_language、share_item_id 等，可能对应分享人）：只留 @账号/video/id 的路径。 */
export function cleanTikTokUrl(u: string): string {
  try {
    const x = new URL(u);
    return /(^|\.)tiktok\.com$/.test(x.hostname) ? `${x.origin}${x.pathname}` : u;
  } catch { return u; }
}
function tiktokItem(it: Record<string, any>): UgcPost {
  // AnyAPI 是扁平字段；ScrapeCreators 的作者是对象、互动数在 statistics 里
  const a = it.author && typeof it.author === 'object' ? it.author : null;
  const st = it.statistics && typeof it.statistics === 'object' ? it.statistics : it;
  const h = handle(a ? a.unique_id : (it.author ?? it.authorHandle));
  const id = str(it.id ?? it.aweme_id);
  return {
    platform: 'tiktok', external_id: id, url: cleanTikTokUrl(str(it.url)) || (h ? `https://www.tiktok.com/@${h}/video/${id}` : ''),
    author: h, author_id: str(it.authorUserId ?? a?.uid), author_name: str(it.authorName ?? a?.nickname), followers: num(it.authorFollowers ?? a?.follower_count), title: '', text: str(it.caption ?? it.desc), lang: str(it.desc_language),
    published_at: fromUnix(it.createdUtc ?? it.create_time),
    metrics: metrics({ views: st.views ?? st.play_count, likes: st.likes ?? st.digg_count, comments: st.comments ?? st.comment_count, shares: st.shares ?? st.share_count, saves: st.saves ?? st.collect_count }),
    raw: it,
  };
}
function youtubeItem(it: Record<string, any>): UgcPost {
  return {
    platform: 'youtube', external_id: str(it.id ?? it.videoId), url: str(it.url) || `https://www.youtube.com/watch?v=${str(it.id ?? it.videoId)}`,
    author: handle(it.channelHandle ?? it.channel ?? it.channelTitle), author_id: str(it.authorId ?? it.channelId), author_name: str(it.channel ?? it.channelTitle), followers: 0,
    title: str(it.title), text: str(it.description), lang: '', published_at: fromUnix(it.createdUtc) ?? fromIso(it.publishedAt),
    metrics: metrics({ views: it.views ?? it.viewCount, likes: it.likes ?? it.likeCount, comments: it.comments ?? it.commentCount }), raw: it,
  };
}
function igItem(it: Record<string, any>): UgcPost {
  const owner = it.owner && typeof it.owner === 'object' ? it.owner : { username: it.owner };
  const code = str(it.shortcode ?? it.code);
  return {
    platform: 'instagram', external_id: mediaId(it.id ?? it.pk), url: str(it.url) || (code ? `https://www.instagram.com/reel/${code}/` : ''),
    author: handle(owner?.username ?? it.username), author_id: str(owner?.id ?? it.userId), author_name: str(owner?.full_name ?? it.displayName), followers: num(owner?.follower_count),
    title: '', text: str(typeof it.caption === 'object' ? it.caption?.text : it.caption), lang: '',
    published_at: fromIso(it.taken_at) ?? fromUnix(it.createdUtc ?? it.taken_at_timestamp),
    metrics: metrics({ views: it.video_view_count ?? it.plays ?? it.play_count ?? it.views, likes: it.like_count ?? it.likes, comments: it.comment_count ?? it.comments, shares: it.reshares }), raw: it,
  };
}
function threadsItem(it: Record<string, any>): UgcPost {
  const h = handle(it.username ?? it.user?.username);
  return {
    platform: 'threads', external_id: mediaId(it.id ?? it.pk), url: str(it.url) || (h && it.code ? `https://www.threads.com/@${h}/post/${it.code}` : ''),
    author: h, author_id: '', author_name: str(it.fullName), followers: 0, title: '', text: str(it.text ?? it.caption?.text), lang: '',
    published_at: fromUnix(it.createdUtc ?? it.taken_at), metrics: metrics({ likes: it.likeCount ?? it.like_count, comments: it.replyCount, reposts: it.repostCount, quotes: it.quoteCount }), raw: it,
  };
}
function linkedinItem(it: Record<string, any>): UgcPost {
  const a = it.author && typeof it.author === 'object' ? it.author : {};
  // ScrapeCreators 给 activity urn；AnyAPI 只给帖子地址，id 在地址的 activity-<数字> 里
  const urn = str(it.activityUrn ?? it.urn).replace(/^urn:li:activity:/, '') || (str(it.url).match(/activity[-:](\d{10,})/)?.[1] ?? '');
  const h = handle(str(a.url).replace(/\/+$/, '').split('/').pop() || (str(it.url).match(/linkedin\.com\/posts\/([^_/]+)_/)?.[1] ?? ''));
  return {
    platform: 'linkedin', external_id: urn || str(it.url), url: str(it.url), author: h, author_id: '', author_name: str(a.name), followers: num(a.followers),
    title: '', text: str(it.description ?? it.text), lang: '', published_at: fromIso(it.datePublished),
    metrics: metrics({ likes: it.likeCount ?? it.reactionCount, comments: it.commentCount }), raw: it,
  };
}

/** 搜索与账号时间线：取出列表并归一。AnyAPI 包两层，ScrapeCreators / apify 原样（apify 直接是数组）。 */
export function parseList(platform: UgcPlatform, output: unknown): UgcPost[] {
  const d = Array.isArray(output) ? ({ items: output } as Record<string, any>) : unwrap(output);
  const rows = list(d, 'items', 'tweets', 'videos', 'reels', 'posts', 'shorts', 'aweme_list', 'search_item_list', 'data');
  const one = (it: Record<string, any>) => {
    // ScrapeCreators 的 TikTok 与 IG 搜索结果套了一层（aweme_info / media 对象）；X 的 media 是附件数组，不能当成套层
    const x = it.aweme_info ?? (platform === 'instagram' && it.media && typeof it.media === 'object' && !Array.isArray(it.media) ? it.media : it);
    switch (platform) {
      case 'x': return xItem(x);
      case 'tiktok': return tiktokItem(x);
      case 'youtube': return youtubeItem(x);
      case 'instagram': return igItem(x);
      case 'threads': return threadsItem(x);
      case 'linkedin': return linkedinItem(x);
    }
  };
  return rows.filter((x) => x && typeof x === 'object').map(one).filter((p) => p.external_id);
}
/** 单条回抓的完整条目（评测补正文用）。 */
export function parseSinglePost(platform: UgcPlatform, output: unknown): UgcPost | null {
  const d = unwrap(output);
  if (!d || typeof d !== 'object' || !Object.keys(d).length) return null;
  return platform === 'x' ? xItem(d) : platform === 'tiktok' ? tiktokItem(d) : platform === 'youtube' ? youtubeItem(d) : platform === 'instagram' ? igItem(d) : null;
}
/** 单条回抓：只要互动数与发布时间（Shorts 搜索不给发布时间，靠这里补）。 */
export function parseSingle(platform: UgcPlatform, output: unknown): { metrics: UgcMetrics; published_at?: Date; followers: number } | null {
  const p = parseSinglePost(platform, output);
  return p ? { metrics: p.metrics, published_at: p.published_at, followers: p.followers } : null;
}
export function parseAds(network: 'meta' | 'google', output: unknown, now = new Date()): UgcAd[] {
  const d = unwrap(output);
  const rows = list(d, 'ads', 'results', 'items');
  if (network === 'meta') return rows.map((a) => ({
    network, ad_id: str(a.id ?? a.adArchiveId ?? a.ad_archive_id), page_id: str(a.pageId), domain: '', title: str(a.title), text: str(a.text ?? a.body),
    cta: str(a.ctaText), landing_url: str(a.linkUrl), media_url: str(Array.isArray(a.media) ? (a.media[0]?.url ?? a.media[0]) : a.media?.url ?? ''),
    started_at: fromIso(a.startDate) ?? fromUnix(a.startDate), ended_at: fromIso(a.endDate) ?? fromUnix(a.endDate), active: a.active !== false, raw: a,
  })).filter((a) => a.ad_id);
  return rows.map((a) => ({
    // 广告透明度中心不给文案，只有素材图、形式（raw.format：text / image / video）与首末展示时间；末次展示在 7 天内算还在投
    network, ad_id: str(a.creativeId ?? a.id), page_id: '', domain: str(a.domain), title: '', text: '', cta: '', landing_url: str(a.adUrl), media_url: str(a.imageUrl),
    started_at: fromIso(a.firstShown), ended_at: fromIso(a.lastShown), active: (now.getTime() - (fromIso(a.lastShown)?.getTime() ?? 0)) < 7 * 86400_000, raw: a,
  })).filter((a) => a.ad_id);
}

// ---------- 单条详情的媒体链接 ----------
/** 值直接是媒体链接的键（图、视频、封面、缩略图） */
const MEDIA_KEYS = new Set(['videoUrl', 'video_url', 'displayUrl', 'display_url', 'display_uri', 'thumbnail', 'thumbnail_src', 'thumbnail_url', 'thumbnailUrl', 'videoThumbnail', 'media_url_https', 'imageUrl', 'image']);
/** 值是媒体数组的键：元素是链接，或带 url / videoUrl / media_url_https 的对象 */
const MEDIA_LIST_KEYS = new Set(['media', 'thumbnails', 'images']);
/** TikTok 的封面与播放地址：{ url_list: [...] }，取第一个 */
const URL_LIST_KEYS = new Set(['cover', 'origin_cover', 'play_addr']);
/** 这些键下面是作者、被引用帖或头像，不是这一条自己的媒体 */
const NOT_MEDIA = /author|user|owner|avatar|profile|quote|icon|retweet|repost/i;
const MEDIA_FALLBACK = /"(videoUrl|video_url|displayUrl|display_url|media_url_https|thumbnail_src|videoThumbnail)"\s*:\s*"(https:\/\/[^"\\]+)"/g;

/**
 * 从入库的平台原始 JSON 里挑出这一条的媒体链接（https，去重，最多 max 个），给单条详情用；接口不再返回原始 JSON。
 * 原文存库时截断过、解析不了的，按几个不会混淆的键名在文本里找。
 */
export function mediaUrlsOf(raw: string, max = 8): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => { if (typeof v === 'string' && v.startsWith('https://') && out.size < max) out.add(v); };
  const walk = (o: unknown, inList: boolean, depth: number): void => {
    if (depth > 8 || out.size >= max || !o || typeof o !== 'object') return;
    if (Array.isArray(o)) { for (const x of o) walk(x, inList, depth + 1); return; }
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (NOT_MEDIA.test(k)) continue;
      if (typeof v === 'string') { if (MEDIA_KEYS.has(k) || (inList && k === 'url')) add(v); continue; }
      if (URL_LIST_KEYS.has(k) && v && typeof v === 'object' && Array.isArray((v as { url_list?: unknown }).url_list)) { add((v as { url_list: unknown[] }).url_list[0]); continue; }
      if (MEDIA_LIST_KEYS.has(k) && Array.isArray(v)) { for (const x of v) { if (typeof x === 'string') add(x); else walk(x, true, depth + 1); } continue; }
      walk(v, false, depth + 1);
    }
  };
  try { walk(JSON.parse(raw || '{}'), false, 0); } catch {
    for (const m of raw.matchAll(MEDIA_FALLBACK)) add(m[2]);
  }
  return [...out];
}
