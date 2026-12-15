// Monid 的 discover 只产生能力候选。程序按读取合同生成请求，模型不能指定端点和任意参数。
import { SearchSpec, type SearchChannel, type SearchPath, type DiscoveryPolicy } from '@medo-radar/shared';
import { sha1 } from '../common/util';
import type { CatalogEntry } from '../collectors/glasser';
import { unwrap } from '../collectors/glasser';
import { monidMention, parseWhen, redactText } from '../collectors/monid';
import { normDomain } from '../leads/lead-rules';
import { fromRedditComment, fromRedditPost, fromXPost, redditCommentsFrom, redditPostsFrom, xPostsFromAnyApi } from '../mentions/normalize';
import type { Mention } from '../mentions/types';

export type Contract = {
  provider: string; endpoint: string; maxUsd: number; directory?: boolean; query?: boolean;
};
export const CONTRACTS: Record<SearchChannel, Contract> = {
  reddit: { provider: 'anyapi', endpoint: '/reddit.search', maxUsd: 0.00085 },
  subreddit: { provider: 'anyapi', endpoint: '/reddit.subreddit_search', maxUsd: 0.00085 },
  comments: { provider: 'scrapecreators', endpoint: '/reddit/search', maxUsd: 0.00188, query: true },
  thread: { provider: 'anyapi', endpoint: '/reddit.post_comments', maxUsd: 0.0011 },
  sft_reddit: { provider: 'sft', endpoint: '/free/reddit/search', maxUsd: 0 },
  sft_x: { provider: 'sft', endpoint: '/free/x/search', maxUsd: 0 },
  x: { provider: 'anyapi', endpoint: '/twitter.search', maxUsd: 0.00046 },
  x_groups: { provider: 'everyinfra', endpoint: '/twitter/search_communities', maxUsd: 0.000806, directory: true },
  x_community: { provider: 'litescrape', endpoint: '/x/community-posts', maxUsd: 0.00015, query: true },
  linkedin_groups: { provider: 'anyapi', endpoint: '/linkedin.search_groups', maxUsd: 0.0015, directory: true },
  linkedin: { provider: 'scrapecreators', endpoint: '/linkedin/search-posts', maxUsd: 0.00188, query: true },
  jobs: { provider: 'crawl4ai', endpoint: '/linkedin/jobs', maxUsd: 0.0005 },
  projects: { provider: 'anyapi', endpoint: '/upwork.jobs', maxUsd: 0.007 },
  forums: { provider: 'serpapi', endpoint: '/google/forums', maxUsd: 0.015, query: true },
  semantic: { provider: 'keenable', endpoint: '/v1/search', maxUsd: 0.004 },
  web: { provider: 'anyapi', endpoint: '/google.search', maxUsd: 0.0009 },
  ads: { provider: 'crawl4ai', endpoint: '/meta-ads/search', maxUsd: 0.00056 },
};
export const DAY_MS = 86400000;
const iso = (v: Date) => v.toISOString().slice(0, 10);
export const later = (day: string, n: number) => iso(new Date(Date.parse(day) + n * DAY_MS));
export function publicSnippet(value: string, n = 480): string {
  return redactText(value).replace(/https?:\/\/\S+|@[\w.-]+|\+?\d[\d ().-]{8,}\d/giu, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
}

export function pathKey(p: SearchSpec): string {
  const e = CONTRACTS[p.channel];
  const term = p.term.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  return sha1(JSON.stringify([e.provider, e.endpoint, p.channel, p.target.toLowerCase(), p.market, p.language, term, p.sort, p.days, p.exact]));
}
export function parsePath(input: unknown): SearchSpec | undefined {
  const s = SearchSpec.safeParse(input);
  if (!s.success) return;
  const p = s.data;
  if (p.channel === 'x_community' && !/^\d{5,25}$/.test(p.target)) return;
  if (p.channel === 'thread' && !/^[a-z0-9]{3,16}$/.test(p.target)) return;
  if (p.channel === 'subreddit' && !/^[a-z0-9_]{2,24}$/i.test(p.target)) return;
  if (p.channel === 'comments' && p.target && !/^[a-z0-9_]{2,24}$/i.test(p.target)) return;
  if (p.channel === 'semantic' && p.target && (!/^(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,26}$/i.test(p.target) ||
    /(?:^|\.)(?:localhost|local|internal|invalid|test)$/i.test(p.target))) return;
  if (!['subreddit','comments','thread','x_community','semantic'].includes(p.channel) && p.target) return;
  if (!/[\p{L}\p{N}]/u.test(p.term) || /[\r\n]|(?:^|\s)[a-z_]+:|(?:https?:|www\.)/i.test(p.term)) return;
  if (p.term !== publicSnippet(p.term, 160)) return;
  return p;
}
export function allowed(p: SearchSpec, policy: DiscoveryPolicy): boolean {
  const raw = SearchSpec.strip().safeParse(p);
  return raw.success && !!parsePath(raw.data) && policy.channels.includes(p.channel) && !policy.disabled.includes(pathKey(p))
    && !policy.disabled.includes(p.channel) && (!p.target || !policy.disabled.some((s) => s.toLowerCase() === p.target.toLowerCase()));
}
export function checkCatalog(entry: CatalogEntry, c: Contract, args: Record<string, unknown>): boolean {
  if (entry.provider !== c.provider || entry.endpoint !== c.endpoint || entry.outage || entry.metrics?.status === 'outage') return false;
  const price = entry.price;
  const usd = price?.amount?.value;
  if (price?.amount?.currency !== 'USD' || typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0 || usd > c.maxUsd) return false;
  if (c.maxUsd === 0 && !entry.tags?.includes('free')) return false;
  if (price?.type !== 'PER_CALL' && !(price?.type === 'PER_UNIT_MATRIX' && args.max_cost_usd === c.maxUsd)) return false;
  const schema = entry.input?.[c.query ? 'queryParams' : 'body'];
  return !!schema?.properties && (schema.required ?? []).every((k) => Object.hasOwn(args, k))
    && Object.keys(args).every((k) => Object.hasOwn(schema.properties!, k));
}

export function searchInput(p: SearchSpec, end: Date, cursor = ''): Record<string, unknown> {
  const c = CONTRACTS[p.channel];
  const from = new Date(end.getTime() - p.days * DAY_MS);
  const min = iso(from), max = iso(end);
  const timeframe = p.days === 1 ? 'day' : p.days === 7 ? 'week' : 'month';
  const when = p.days === 1 ? 'last-day' : p.days === 7 ? 'last-week' : 'last-month';
  const t = p.term.replace(/"/g, '').trim();
  const q = p.exact ? '"' + t + '"' : t;
  const next = cursor ? { cursor } : {};
  const cap = { max_cost_usd: c.maxUsd };
  switch (p.channel) {
    case 'reddit': return { query: q, timeframe, sort: p.sort, ...next, ...cap };
    case 'subreddit': return { subreddit: p.target, query: q, timeframe, sort: p.sort, ...next, ...cap };
    case 'comments': return { query: (p.target ? 'subreddit:' + p.target + ' ' : '') + q, timeframe,
      sort: p.sort, filter: 'comments', trim: true, ...(cursor ? { after: cursor } : {}) };
    case 'thread': return { id: p.target, ...next, ...cap };
    case 'sft_reddit': return { query: t.replace(/\b(?:OR|AND|NOT)\b/ig, '').trim().split(/\s+/).slice(0, 3).join(' '),
      postedWithin: p.days === 1 ? 'yesterday' : p.days === 7 ? 'this-week' : 'this-month', limit: 10 };
    case 'sft_x': return { query: `${q} after:${min} before:${later(max, 1)}`, limit: 10 };
    case 'x': return { query: `(${q}) -is:retweet since:${min} until:${later(max, 1)}`, queryType: p.sort === 'new' ? 'Latest' : 'Top', ...next, ...cap };
    case 'x_groups': return { keyword: t, ...(cursor ? { page_token: cursor } : {}) };
    case 'x_community': return { community_id: p.target };
    case 'linkedin_groups': return { query: t, page: Number(cursor || 1), ...cap };
    case 'linkedin': return { query: q, date_posted: when, ...next };
    case 'jobs': return { query: q, location: p.market, posted: timeframe, with_description: true, timeout: 90 };
    case 'projects': return { query: t, route: 'everyinfra', limit: 10, sort: p.sort === 'new' ? 'newest' : 'relevance', ...cap };
    case 'forums': return { q, gl: p.market.toLowerCase(), hl: p.language, start_date: min.replaceAll('-',''),
      end_date: max.replaceAll('-',''), start: Number(cursor || 0) };
    case 'semantic': return { query: t, ...(p.target ? { site: p.target } : {}), max_results: 20, published_after: from.toISOString(), published_before: end.toISOString() };
    case 'web': return { query: q, gl: p.market.toLowerCase(), hl: p.language, timeframe: p.days === 1 ? '1d' : p.days === 7 ? '7d' : 'all',
      limit: 10, requireDirectLinks: true, ...next, ...cap };
    case 'ads': return { query: t, country: p.market, limit: 25, active_status: 'active', shown_from: min,
      sort_by: p.sort === 'new' ? 'newest' : 'impressions', media_type: 'video', exact_phrase: p.exact };
  }
}

/** 语义路径保留原始提议。判断是不是新试验则比较同一窗口内实际会提交的参数。 */
export function firstRequestKey(p: SearchSpec, end: Date) {
  const c = CONTRACTS[p.channel];
  return sha1(JSON.stringify([c.provider,c.endpoint,searchInput(p,end)]));
}

function isForumEntry(url: URL) {
  const path = url.pathname;
  return /(?:^|\/)(?:forums?|threads?|topics?|discussion|discussions|t)\/[^/]+/i.test(path) ||
    /\/viewtopic\.php$/i.test(path) && /^\d+$/.test(url.searchParams.get('t') ?? '');
}
/** 同一页可能同时含冻结窗口样本、请求期间新增的实时内容以及时间缺失的索引。 */
export function timeBucket(event: Date, lower: Date, end: Date, receivedAt: Date) {
  const t = event.getTime();
  if (!t || !Number.isFinite(t)) return 'undated';
  if (event < lower || event > receivedAt) return 'outside';
  return event < end ? 'window' : 'incremental';
}

export type SourceHint = { name: string; id: string; url: string; channel: SearchChannel };
type Raw = Record<string, any>;
export type SearchPage = {
  items: { post: Mention; rank: number }[]; hints: SourceHint[]; raw: number; cursor: string; recognized: boolean;
};
export function parsePage(p: SearchSpec, output: unknown, run: string, source: string, cursor: string, now: Date): SearchPage {
  const data = unwrap(output);
  const root = output as Raw;
  const collection = [root?.rows, data.posts, data.comments, data.tweets, data.items, data.jobs, data.results, data.organic_results,
    ...(CONTRACTS[p.channel].directory ? [data.groups, data.communities] : [])]
    .find(Array.isArray);
  const list: Raw[] = collection ?? [];
  const next = data.nextCursor ?? data.cursor ?? data.after ?? data.next_page_token;
  // SerpApi 的论坛索引在空结果时可省略 organic_results，仍然按次收费。
  const noForum = p.channel === 'forums' && data.search_information?.organic_results_state === 'Fully empty' &&
    /not returned any results|hasn.t returned any results|did not match any documents|no results/i.test(String(data.error ?? ''));
  const result: SearchPage = { recognized: !!collection || noForum || root?.found === false && root.reason === 'not_found', items: [], hints: [], raw: list.length, cursor: typeof next === 'string' ? next : '' };
  if (p.channel === 'linkedin_groups' && data.page < data.totalPages) result.cursor = String(Number(data.page) + 1);
  if (p.channel === 'forums' && data.serpapi_pagination?.next && list.length) result.cursor = String(Number(cursor || 0) + list.length);
  for (const [i, row] of list.entries()) {
    if (!row || typeof row !== 'object' || row.nsfw || row.isNsfw || row.is_nsfw || row.over_18 || row.possibly_sensitive) continue;
    if (CONTRACTS[p.channel].directory) {
      const link = typeof row.url === 'string' ? row.url : '';
      const id = link.match(p.channel === 'x_groups' ? /^https:\/\/(?:www\.)?x\.com\/i\/communities\/(\d+)(?:[/?#]|$)/i :
        /^https:\/\/(?:www\.)?linkedin\.com\/groups\/(\d+)(?:[/?#]|$)/i)?.[1];
      if (!id || row.id != null && String(row.id) !== id) continue;
      result.hints.push({ channel: p.channel, name: publicSnippet(String(row.name ?? row.title ?? ''), 110), id, url: link.split(/[?#]/)[0] });
      continue;
    }
    let post: Mention | undefined;
    const date = parseWhen(row.createdUtc ?? row.created_utc ?? row.created_at_iso ?? row.postedAt ?? row.start_date ??
      row.datePublished ?? row.publishedUtc ?? row.published_at ?? row.created_at ?? row.posted_on ?? row.posted_at ??
      row.published_date ?? row.createdAt ?? row.date ?? row.created, now);
    if (['reddit','subreddit','sft_reddit'].includes(p.channel)) {
      const t = redditPostsFrom({ posts: [{ ...row, selftext: row.selftext ?? row.body ?? row.text }] })[0];
      if (!t || t.locked || t.removed || t.archived) continue;
      post = fromRedditPost({ ...t, createdAt: date }, '', p.term, run, source);
    } else if (p.channel === 'comments' || p.channel === 'thread') {
      const parent = String(row.post_id ?? row.postId ?? row.post?.id ?? p.target).replace(/^t3_/, '');
      const a = redditCommentsFrom({ comments: [row] }, parent)[0];
      if (!a || a.locked || a.archived || !/^[a-z0-9]+$/.test(parent)) continue;
      post = fromRedditComment(a, String(row.subreddit?.name ?? row.subreddit ?? ''), '', run, source);
      post.keyword = p.term;
    } else if (['x','x_community','sft_x'].includes(p.channel)) {
      const x = xPostsFromAnyApi({ items: [row] })[0];
      if (!x || x.isRetweet) continue;
      post = { ...fromXPost(x, '', p.term, 'mention', run), source_id: source, community: p.target };
    } else {
      const ad = p.channel === 'ads';
      if (ad && !row.is_active) continue;
      const record = ad ? { id: row.ad_archive_id, url: row.ad_url, title: row.page_name, text: row.body ?? row.title,
        advertiser: row.page_name, link_url: row.link_url } : row;
      const platform = ad ? 'meta_ad' : p.channel === 'jobs' ? 'jobs' : p.channel === 'linkedin' ? 'linkedin' : 'web';
      post = monidMention(record, { platform, kind: ad ? '广告' : p.channel === 'projects' ? '采购' : platform === 'jobs' ? '招聘' : '帖子',
        brand: '', keyword: p.term, community: '', lang: p.language, sourceId: source, run, fallbackUrl: '' }, now) ?? undefined;
      if (post && p.channel === 'projects' && row.jobId) post.external_id = String(row.jobId);
    }
    if (!post || !/^https?:\/\//i.test(post.url)) continue;
    // 搜索摘要需要主动回到首发页，不能单凭索引的发布日期和摘要交付。
    if (post.platform === 'web' && p.channel !== 'projects') post.kind = '搜索摘要';
    post.text = redactText(post.text);
    post.title = redactText(post.title);
    post.published_at = date ?? new Date(0);
    if (p.channel === 'forums' || p.channel === 'semantic' || p.channel === 'web') {
      try {
        const u = new URL(post.url);
        const community = u.hostname.match(/^(?:www\.|old\.)?reddit\.com$/i) && u.pathname.match(/^\/r\/([a-z0-9_]{2,24})\//i);
        if (community) post.community = community[1];
        else if ((p.channel === 'forums' || isForumEntry(u)) && !p.target && !result.hints.some((h) => h.id === u.hostname) &&
          u.protocol === 'https:' && normDomain(u.href) && /^[a-z0-9.-]+\.[a-z]{2,26}$/i.test(u.hostname)) {
          result.hints.push({ channel: 'forums', id: u.hostname, name: publicSnippet(post.title, 120), url: u.origin });
        }
      } catch { continue; }
    }
    result.items.push({ post, rank: i + 1 });
  }
  return result;
}

export type RouteResult = { issued: number; hits: number; fresh: number; subjects: number; failed: boolean; reason: string; pending?: number };
export function advance(p: SearchPath, evidence: RouteResult, day: string, policy: DiscoveryPolicy): SearchPath {
  if (!evidence.issued) return { ...p };
  const success = evidence.subjects > 0 && evidence.fresh > 0 && !evidence.failed;
  // 已确认的断点与真实零产出分开。既不能因调查堵塞降频，也不能把待核实当作探测成功。
  if (!success && !evidence.failed && evidence.pending) {
    return { ...p, reason: evidence.reason, last: day, next: later(day,1) };
  }
  const successes = p.successes + Number(success), misses = success ? 0 : p.misses + 1;
  const status = success ? (successes >= policy.promoteAfter ? 'active' : 'trial') :
    misses >= 5 ? 'paused' : misses >= 2 ? 'cooldown' : 'trial';
  return { ...p, status, successes, misses, last: day, reason: evidence.reason,
    next: later(day, status === 'paused' ? policy.retryDays * 2 : status === 'cooldown' ? policy.retryDays : 1) };
}
