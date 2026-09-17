// 把各来源的原始记录规范化为 Mention。字段缺失给空值，不抛错。
import { clip, parseDate, stripTags, toInt } from '../common/util';
import { mention, type Mention } from './types';

type Raw = Record<string, any>;
const js = (v: unknown, n = 0) => { const s = JSON.stringify(v ?? {}); return n ? s.slice(0, n) : s; };

// ---------- X 官方 API v2 ----------
export function fromXTweet(t: Raw, users: Record<string, Raw>, brand: string, keyword: string, kind = 'mention', run = ''): Mention {
  const u = users[t.author_id ?? ''] ?? {};
  const pm = t.public_metrics ?? {};
  const handle: string = u.username ?? '';
  const ref = Array.isArray(t.referenced_tweets) && t.referenced_tweets.length ? String(t.referenced_tweets[0]?.id ?? '') : '';
  return mention({
    platform: 'x', external_id: String(t.id), kind, brand_hint: brand, keyword, author: handle, author_id: String(t.author_id ?? ''),
    text: clip(t.text), url: `https://x.com/${handle || 'i'}/status/${t.id}`, lang: t.lang ?? '',
    metrics: { likes: toInt(pm.like_count), replies: toInt(pm.reply_count), reposts: toInt(pm.retweet_count) + toInt(pm.quote_count),
               views: toInt(pm.impression_count), followers: toInt(u.public_metrics?.followers_count) },
    parent_id: ref, published_at: parseDate(t.created_at), raw: js(t), source_run: run,
  });
}

// ---------- Bright Data ----------
export function fromBdRedditPost(r: Raw, brand: string, keyword: string, run = ''): Mention | null {
  const pid = r.post_id || redditId(r.url ?? '');
  if (!pid) return null;
  return mention({
    platform: 'reddit', external_id: String(pid), kind: 'longform', brand_hint: brand, keyword,
    author: clip(r.user_posted, 200), title: clip(r.title, 500), text: clip(r.description || r.description_markdown), url: r.url ?? '',
    community: clip(r.community_name, 200),
    metrics: { upvotes: toInt(r.num_upvotes), comments: toInt(r.num_comments), community_members: toInt(r.community_members_num) },
    published_at: parseDate(r.date_posted), raw: js(r), source_run: run,
  });
}
export function fromBdRedditComment(r: Raw, brand: string, keyword: string, run = ''): Mention | null {
  const cid = r.comment_id || redditCommentId(r.url ?? '');
  if (!cid) return null;
  return mention({
    platform: 'reddit_comment', external_id: String(cid), kind: 'longform', brand_hint: brand, keyword,
    author: clip(r.user_posted, 200), text: clip(r.comment), url: r.url ?? '', community: clip(r.community_name, 200),
    metrics: { upvotes: toInt(r.num_upvotes), replies: toInt(r.num_replies) },
    parent_id: String(r.post_id || redditId(r.post_url ?? '')), published_at: parseDate(r.date_posted), raw: js(r), source_run: run,
  });
}
export function fromBdYoutube(r: Raw, brand: string, keyword: string, run = ''): Mention | null {
  const vid = r.shortcode || ytId(r.url ?? '');
  if (!vid) return null;
  let text = clip(r.description, 4000);
  const tr = r.formatted_transcript || r.transcript;
  if (tr) text += '\n\n[transcript]\n' + clip(typeof tr === 'string' ? tr : JSON.stringify(tr), 12000);
  return mention({
    platform: 'youtube', external_id: String(vid), kind: 'longform', brand_hint: brand, keyword,
    author: clip(r.handle_name || r.youtuber, 200), title: clip(r.title, 500), text, url: `https://www.youtube.com/watch?v=${vid}`,
    metrics: { views: toInt(r.views), likes: toInt(r.likes), comments: toInt(r.num_comments), subscribers: toInt(r.subscribers) },
    published_at: parseDate(r.date_posted), raw: js(r, 60000), source_run: run,
  });
}
export function fromBdXPost(r: Raw, brand: string, keyword: string, run = ''): Mention | null {
  const tid = r.id || xId(r.url ?? '');
  if (!tid) return null;
  return mention({
    platform: 'x', external_id: String(tid), kind: 'official', brand_hint: brand, keyword, author: clip(r.user_posted, 200),
    text: clip(r.description), url: r.url ?? '',
    metrics: { likes: toInt(r.likes), replies: toInt(r.replies), reposts: toInt(r.reposts), views: toInt(r.views), followers: toInt(r.followers) },
    published_at: parseDate(r.date_posted), raw: js(r), source_run: run,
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

// ---------- id 提取 ----------
export const redditId = (url: string) => /\/comments\/([a-z0-9]+)\//.exec(url ?? '')?.[1] ?? '';
export const redditCommentId = (url: string) => /\/comments\/[a-z0-9]+\/[^/]+\/([a-z0-9]+)\/?/.exec(url ?? '')?.[1] ?? '';
export const ytId = (url: string) => /[?&]v=([A-Za-z0-9_-]{6,})/.exec(url ?? '')?.[1] ?? '';
export const xId = (url: string) => /\/status\/(\d+)/.exec(url ?? '')?.[1] ?? '';
