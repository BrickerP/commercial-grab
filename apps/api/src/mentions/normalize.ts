// 把各来源的原始记录规范化为 Mention。字段缺失给空值，不抛错。
import { clip, parseDate, stripTags, toInt } from '../common/util';
import { mention, type Mention } from './types';
import { safeJsonRaw } from './raw';

type Raw = Record<string, any>;
const js = (v: unknown, n = 0) => { const s = JSON.stringify(v ?? {}); return n ? s.slice(0, n) : s; };
/** raw.via 是已入库提及里的历史来源标记，继续写 'glasser'，避免同源新旧记录的原始值不一致。 */
const LEGACY_RAW_VIA = 'glasser';

/** 只使用平台给出的公开账号。显示名、空对象和缺失字段不能成为合并身份。 */
export function publicHandle(source: unknown): string {
  const obj = source && typeof source === 'object' ? source as Raw : undefined;
  const value = obj ? obj.handle ?? obj.username ?? obj.screen_name : source;
  if (typeof value !== 'string') return '';
  const raw = value.trim().replace(/^(?:\/?u\/|@)/i,'');
  if (/^(?:\[deleted\]|\[removed\])$/i.test(raw)) return raw.toLowerCase();
  return /^[\p{L}\p{M}\p{N}_.-]{1,80}$/u.test(raw) ? raw : '';
}

// ---------- Monid：X ----------
/**
 * X 帖子的统一形状。AnyAPI（twitter.user_posts / twitter.search）与 ScrapeCreators（twitter/user-tweets）字段各不相同，先收成这一种再入库。
 * 同一条帖子不管哪家抓回来，external_id 都是帖子 id，所以换服务商不会重复入库。
 */
export type XPost = {
  id: string; text: string; url: string; lang: string; handle: string; authorId: string; createdAt: Date | null;
  likes: number; replies: number; retweets: number; quotes: number; views: number; followers: number;
  isReply: boolean; inReplyToId: string; inReplyToUserId: string; conversationId: string; isRetweet: boolean; isPinned: boolean;
};
const fromUnix = (v: unknown): Date | null => { const n = Number(v); return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : null; };
const dateOf = (v: unknown): Date | null => { const t = Date.parse(String(v ?? '')); return Number.isFinite(t) ? new Date(t) : null; };
const isRt = (text: string) => /^RT @\w+:/.test(text);

/** AnyAPI：user_posts 的列表在 data.tweets，search 的在 data.items；两边的计数字段名不一样（likes / likeCount）。 */
export function xPostsFromAnyApi(data: Raw, fallbackHandle = ''): XPost[] {
  const list: Raw[] = Array.isArray(data.tweets) ? data.tweets : Array.isArray(data.items) ? data.items : [];
  return list.filter((t) => /^\d+$/.test(String(t.id ?? ''))).map((t) => {
    const text = String(t.text ?? '');
    const handle = publicHandle(t.authorHandle ?? t.authorUsername) || publicHandle(t.author) || fallbackHandle;
    return {
      id: String(t.id), text, url: String(t.url || `https://x.com/${handle || 'i'}/status/${t.id}`), lang: String(t.lang ?? ''), handle, authorId: String(t.authorId ?? ''),
      createdAt: fromUnix(t.createdUtc), likes: toInt(t.likes ?? t.likeCount), replies: toInt(t.replies ?? t.replyCount), retweets: toInt(t.retweets ?? t.retweetCount),
      quotes: toInt(t.quotes ?? t.quoteCount), views: toInt(t.views ?? t.viewCount), followers: toInt(t.authorFollowers),
      isReply: Boolean(t.isReply), inReplyToId: String(t.inReplyToId ?? ''), inReplyToUserId: String(t.inReplyToUserId ?? ''), conversationId: String(t.conversationId ?? ''),
      isRetweet: isRt(text), isPinned: Boolean(t.isPinned),
    };
  });
}

/** ScrapeCreators 的 user-tweets：原样是 X 网页接口的 legacy 结构；它只给账号自己的时间线（不含回复别人的）。 */
export function xPostsFromScrapeCreators(out: Raw, handle: string): XPost[] {
  const list: Raw[] = Array.isArray(out.tweets) ? out.tweets : [];
  return list.map((t) => {
    const l: Raw = t.legacy ?? {};
    const id = String(t.rest_id ?? l.id_str ?? '');
    const text = String(l.full_text ?? '');
    return {
      id, text, url: String(t.url || `https://x.com/${handle}/status/${id}`), lang: String(l.lang ?? ''), handle, authorId: String(l.user_id_str ?? ''),
      createdAt: dateOf(l.created_at), likes: toInt(l.favorite_count), replies: toInt(l.reply_count), retweets: toInt(l.retweet_count), quotes: toInt(l.quote_count),
      views: toInt(t.views?.count), followers: 0, isReply: Boolean(l.in_reply_to_status_id_str), inReplyToId: String(l.in_reply_to_status_id_str ?? ''),
      inReplyToUserId: String(l.in_reply_to_user_id_str ?? ''), conversationId: String(l.conversation_id_str ?? ''),
      isRetweet: Boolean(l.retweeted_status_result || t.retweeted_status_result) || isRt(text), isPinned: false,
    };
  }).filter((p) => /^\d+$/.test(p.id));
}

export function fromXPost(p: XPost, brand: string, keyword: string, kind = 'mention', run = ''): Mention {
  return mention({
    platform: 'x', external_id: p.id, kind, brand_hint: brand, keyword, author: clip(p.handle, 200), author_id: p.authorId,
    text: clip(p.text), url: p.url, lang: p.lang,
    metrics: { likes: p.likes, replies: p.replies, reposts: p.retweets + p.quotes, views: p.views, followers: p.followers },
    parent_id: p.inReplyToId, published_at: p.createdAt ?? new Date(), raw: safeJsonRaw({ via: LEGACY_RAW_VIA, ...p }, 8000), source_run: run,
  });
}

// ---------- Monid：Reddit ----------
export const REDDIT_CLOSED = 'reddit_closed';
export type RedditPost = { locked?: boolean; archived?: boolean; removed?: boolean; id: string; title: string; text: string; author: string; subreddit: string; url: string; link: string; createdAt: Date | null; score: number; comments: number };
export type RedditComment = { locked?: boolean; archived?: boolean; id: string; postId: string; text: string; author: string; url: string; createdAt: Date | null; score: number };
const bare = (id: unknown) => String(id ?? '').replace(/^t[13]_/, '');
const permalinkUrl = (p: unknown, sub: string, id: string) => (p ? `https://www.reddit.com${String(p)}` : `https://www.reddit.com/r/${sub}/comments/${id}/`);

/** AnyAPI（data.posts，createdUtc / numComments）与 ScrapeCreators（posts，created_utc / num_comments）。链接帖的 url 是外链，帖子地址用 permalink 拼。 */
export function redditPostsFrom(data: Raw): RedditPost[] {
  const list: Raw[] = Array.isArray(data.posts) ? data.posts : [];
  return list.map((r) => {
    const id = bare(r.id ?? r.name);
    const sub = String(r.subreddit ?? '');
    const url = String(r.url ?? '');
    const isSelf = /reddit\.com\/r\/[^/]+\/comments\//.test(url);
    return { id, title: String(r.title ?? ''), text: String(r.selftext ?? r.body ?? ''), author: publicHandle(r.author), subreddit: sub,
      url: isSelf ? url : permalinkUrl(r.permalink, sub, id), link: isSelf ? '' : url,
      locked: r.locked === true || r.isLocked === true, archived: r.archived === true || r.isArchived === true, removed: Boolean(r.removed_by_category || r.removedByCategory || r.is_removed === true || r.isRemoved === true
        || ['[deleted]', '[removed]'].includes(r.selftext ?? r.body) || ['[deleted]', '[removed]'].includes(publicHandle(r.author))),
      createdAt: fromUnix(r.createdUtc ?? r.created_utc ?? r.created), score: toInt(r.score ?? r.ups), comments: toInt(r.numComments ?? r.num_comments) };
  }).filter((p) => /^[a-z0-9]+$/.test(p.id));
}

/** AnyAPI 评论是平铺列表，ScrapeCreators 还会在 replies.items 里给出回复。
 * 排名沿用最外层命中，子回复继承帖号和社区，不继承时间、作者或正文。 */
export function redditCommentPage(data: Raw, postId: string) {
  const items: { comment: RedditComment; row: Raw; community: string; rank: number }[] = [];
  let raw = 0;
  const communityOf = (v: unknown) => {
    const name = typeof v === 'string' ? v : (v as Raw | null)?.name;
    return typeof name === 'string' && /^[a-z0-9_]{1,24}$/i.test(name) ? name : '';
  };
  const walk = (list: unknown, parent: string, community: string, rank = 0) => {
    if (!Array.isArray(list)) return;
    for (const [index, c] of list.entries()) {
      raw++;
      if (!c || typeof c !== 'object' || c.nsfw || c.isNsfw || c.is_nsfw || c.over_18 || c.possibly_sensitive) continue;
      const id = bare(c.id ?? c.name);
      const body = typeof c.body === 'string' ? c.body : '';
      const link = String(c.url || c.permalink || '');
      const url = link.startsWith('/r/') ? 'https://www.reddit.com' + link : link;
      const parts = /^https?:\/\/(?:(?:www|old)\.)?reddit\.com\/(?:r\/([a-z0-9_]+)\/)?comments\/([a-z0-9]+)(?:\/|$)/i.exec(url);
      const claimed = [parent, c.post_id, c.postId, c.post?.id, c.link_id, parts?.[2]].filter(Boolean).map(bare);
      if (new Set(claimed).size > 1) continue;
      const root = claimed[0] ?? '';
      const sub = communityOf(c.subreddit) || communityOf(c.post?.subreddit) || communityOf(parts?.[1]) || community;
      const position = rank || index + 1;
      const author = publicHandle(c.author);
      if (/^[a-z0-9]+$/.test(id) && /^[a-z0-9]+$/.test(root) && body &&
        !['[deleted]', '[removed]'].includes(body.trim()) && !['[deleted]', '[removed]'].includes(author) &&
        !c.isRemoved && !c.is_removed && !c.removed_by_category && !c.removedByCategory) {
        const comment: RedditComment = {
          id, postId: root, text: body, author, url, createdAt: fromUnix(c.createdUtc ?? c.created_utc), score: toInt(c.score ?? c.ups),
          locked: [c, c.post, data, data.post].some((r) => r?.locked === true || r?.isLocked === true),
          archived: [c, c.post, data, data.post].some((r) => r?.archived === true || r?.isArchived === true),
        };
        items.push({ comment, row: c, community: sub, rank: position });
      }
      walk(c.replies?.items, root, sub, position);
    }
  };
  walk(data.comments, bare(postId), communityOf(data.subreddit) || communityOf(data.post?.subreddit));
  return { raw, items };
}

export function redditCommentsFrom(data: Raw, postId: string): RedditComment[] {
  return redditCommentPage(data, postId).items.map((r) => r.comment);
}

/** 入库 id 沿用库里已有的写法：帖子带 t3_ 前缀，评论不带前缀，评论的 parent_id 是不带前缀的帖子 id。 */
export function fromRedditPost(p: RedditPost, brand: string, keyword: string, run = '', sourceId = ''): Mention {
  return mention({
    platform: 'reddit', external_id: `t3_${p.id}`, kind: 'longform', brand_hint: brand, keyword, source_id: sourceId, author: clip(p.author, 200), title: clip(p.title, 500),
    text: clip(p.text, 20000), url: p.url, community: clip(p.subreddit, 200), metrics: { upvotes: p.score, comments: p.comments },
    published_at: p.createdAt ?? new Date(), raw: js({ via: LEGACY_RAW_VIA, id: p.id, link: p.link, locked: p.locked, archived: p.archived, is_removed: p.removed }), source_run: run,
  });
}
export function fromRedditComment(c: RedditComment, community: string, brand: string, run = '', sourceId = ''): Mention {
  return mention({
    platform: 'reddit_comment', external_id: c.id, kind: 'longform', brand_hint: brand, source_id: sourceId, author: clip(c.author, 200), text: clip(c.text, 20000),
    url: c.url || `https://www.reddit.com/r/${community}/comments/${c.postId}/comment/${c.id}/`, community: clip(community, 200), metrics: { upvotes: c.score },
    parent_id: c.postId, published_at: c.createdAt ?? new Date(), raw: js({ via: LEGACY_RAW_VIA, id: c.id, locked: c.locked, archived: c.archived }), source_run: run,
  });
}

// ---------- 免费源 ----------
export function fromHn(h: Raw, brand: string, keyword: string, run = ''): Mention {
  const oid = String(h.objectID);
  const isComment = Array.isArray(h._tags) && h._tags.includes('comment');
  const text = clip(h.story_text || h.comment_text || '', 8000);
  return mention({
    platform: 'hn', external_id: oid, kind: 'longform', brand_hint: brand, keyword, author: clip(h.author, 100),
    title: clip(h.title || h.story_title || '', 300), text: stripTags(text), url: h.url || `https://news.ycombinator.com/item?id=${oid}`,
    community: 'hn', metrics: { upvotes: toInt(h.points), comments: toInt(h.num_comments) },
    parent_id: isComment ? String(h.story_id ?? '') : '', published_at: parseDate(h.created_at), raw: js(h), source_run: run,
  });
}
export type FeedEntry = { id?: string; link?: string; title?: string; summary?: string; content_text?: string; author?: string; published?: string | null; updated?: string | null };
export function fromFeedEntry(e: FeedEntry, platform: string, brand: string, keyword: string, kind: string, run = '', community = ''): Mention {
  const eid = e.id || e.link || '';
  return mention({
    platform, external_id: clip(eid, 500), kind, brand_hint: brand, keyword, author: clip(e.author, 200), title: clip(e.title, 500),
    text: stripTags(clip(e.summary || e.content_text || '', 8000)), url: e.link ?? '', community,
    published_at: parseDate(e.published || e.updated), raw: js(e, 20000), source_run: run,
  });
}
