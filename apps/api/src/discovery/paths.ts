// Monid 的 discover 只产生能力候选。程序按读取合同生成请求，模型不能指定端点和任意参数。
import { SearchSpec, type SearchChannel, type SearchPath, type DiscoveryPolicy } from '@medo-radar/shared';
import { clip, sha1 } from '../common/util';
import type { CatalogEntry } from '../collectors/monid-client';
import { unwrap } from '../collectors/monid-client';
import { monidMention, monidNext, publicationDate, redactText } from '../collectors/monid';
import { normDomain } from '../leads/lead-rules';
import { fromRedditComment, fromRedditPost, fromXPost, redditCommentPage, redditPostsFrom, xPostsFromAnyApi } from '../mentions/normalize';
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
/** 交给模型的公开文本：隐去邮箱、电话、网址和账号。模型引用的原话按同一口径核对（`includesQuote`）。 */
export function publicText(value: string): string {
  return redactText(value).replace(/https?:\/\/\S+|@[\w.-]+|\+?\d[\d ().-]{8,}\d/giu, ' ').replace(/\s+/g, ' ').trim();
}
export function publicSnippet(value: string, n = 480): string {
  return publicText(value).slice(0, n);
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
const blocked = {
  inspect_failed: '目录核对暂不可用', identity: '目录声明与已授权渠道不符', outage: '渠道当前不可用',
  currency: '目录未给出美元报价', price: '单价缺失、无效或超过授权', free: '缺少免费标记',
  billing: '计价方式或单次金额上限不符', schema: '请求方式或参数声明不完整', required: '缺少必填参数',
  unsupported: '渠道不支持部分参数', invalid: '参数类型、取值或范围不符合声明',
};
function validField(field: unknown, value: unknown, query: boolean) {
  if (!field || typeof field !== 'object') return true;
  const spec = field as { type?: string | string[]; enum?: unknown[]; minimum?: number; maximum?: number };
  const types = Array.isArray(spec.type) ? spec.type : spec.type ? [spec.type] : [];
  const v = query && types.includes('string') ? String(value) : value;
  if (types.length && !types.includes(typeof v) && !(types.includes('integer') && Number.isSafeInteger(v))) return false;
  if (Array.isArray(spec.enum) && spec.enum.length && !spec.enum.includes(v)) return false;
  return typeof value !== 'number' || Number.isFinite(value) &&
    (spec.minimum == null || value >= spec.minimum) && (spec.maximum == null || value <= spec.maximum);
}

/** 只保留本地合同、受控错误类别和字段名。供应商响应、查询原词与实际参数值不进入诊断。 */
export function catalogBlock(entry: CatalogEntry | undefined, c: Contract, args: Record<string, unknown>) {
  const price = entry?.price;
  const amount = price?.amount?.value;
  const currency = price?.amount?.currency;
  const billing = price?.type;
  const schema = entry?.input?.[c.query ? 'queryParams' : 'body'];
  const fields = schema?.properties;
  const required = schema?.required ?? [];
  const missing = Array.isArray(required) ? required.filter((k) => !Object.hasOwn(args,k) || args[k] == null || args[k] === '') : [];
  const unexpected = fields ? Object.keys(args).filter((k) => !Object.hasOwn(fields,k)) : [];
  const invalid = fields ? Object.keys(args).filter((k) => Object.hasOwn(fields,k) && !validField(fields[k],args[k],!!c.query)) : [];
  let code: keyof typeof blocked;
  if (!entry) code = 'inspect_failed';
  else if (entry.provider !== c.provider || entry.endpoint !== c.endpoint) code = 'identity';
  else if (entry.outage || entry.metrics?.status === 'outage') code = 'outage';
  else if (currency !== 'USD') code = 'currency';
  else if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > c.maxUsd) code = 'price';
  else if (c.maxUsd === 0 && !(Array.isArray(entry.tags) && entry.tags.includes('free'))) code = 'free';
  else if (billing !== 'PER_CALL' && !(billing === 'PER_UNIT_MATRIX' && args.max_cost_usd === c.maxUsd)) code = 'billing';
  else if (!fields || typeof fields !== 'object' || Array.isArray(fields) || !Array.isArray(required)) code = 'schema';
  else if (missing.length) code = 'required';
  else if (unexpected.length) code = 'unsupported';
  else if (invalid.length) code = 'invalid';
  else return null;
  const names = (xs: string[]) => xs.filter((k) => typeof k === 'string' && /^[a-z][a-z0-9_]{0,47}$/i.test(k)).slice(0,24);
  return { code, reason: blocked[code], provider:c.provider, endpoint:c.endpoint, maxUsd:c.maxUsd,
    amount: typeof amount === 'number' && Number.isFinite(amount) ? amount : null,
    currency: currency && /^[A-Z]{3}$/.test(currency) ? currency : '',
    billing: billing && /^PER_[A-Z_]{1,22}$/.test(billing) ? billing : '',
    missing:names(missing), unexpected:names(unexpected), invalid:names(invalid) };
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
    case 'jobs': return { query: q, location: p.market, posted: timeframe, with_description: true, timeout: 90,
      ...(cursor ? { start: Number(cursor), limit: JOB_ROWS } : {}) };
    case 'projects': return { query: t, route: 'everyinfra', limit: 10, sort: p.sort === 'new' ? 'newest' : 'relevance', ...cap };
    case 'forums': return { q, gl: p.market.toLowerCase(), hl: p.language, start_date: min.replaceAll('-',''),
      end_date: max.replaceAll('-',''), start: Number(cursor || 0) };
    case 'semantic': return { query: t, ...(p.target ? { site: p.target } : {}), max_results: 20, published_after: from.toISOString(), published_before: end.toISOString() };
    case 'web': return { query: q, gl: p.market.toLowerCase(), hl: p.language, timeframe: p.days === 1 ? '1d' : p.days === 7 ? '7d' : 'all',
      limit: 10, requireDirectLinks: true, ...(cursor ? { page: Number(cursor) } : {}), ...cap };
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
  verificationOnly?: { origin: string; hash: string; published: Date }[];
};
/** 结果类型按已调用的读取合同解释。空的同级数组不能掩盖另一组真实结果。 */
function collectionFor(channel: SearchChannel, data: Raw, root: Raw): Raw[] | undefined {
  const rows = [root?.rows, data.rows];
  const other = [data.items, data.results, ...rows];
  const choose = (...options: unknown[]) => {
    const lists = options.filter(Array.isArray);
    return lists.find((v) => v.length > 0) ?? lists[0];
  };
  switch (channel) {
    case 'comments': case 'thread': return choose(data.comments, ...other);
    case 'reddit': case 'subreddit': case 'sft_reddit': case 'linkedin': return choose(data.posts, ...other);
    case 'sft_x': case 'x': case 'x_community': return choose(data.tweets, data.posts, ...other);
    case 'x_groups': return choose(data.communities, ...other);
    case 'linkedin_groups': return choose(data.groups, ...other);
    case 'jobs': return choose(...rows, data.jobs, data.jobs_results, data.results, data.items);
    case 'projects': return choose(data.jobs, ...other);
    case 'ads': return choose(...rows, data.ads, data.results, data.items);
    case 'forums': return choose(data.organic_results, ...other);
    case 'semantic': case 'web': return choose(data.results, ...other);
  }
}

const JOB_ROWS = 25;
function pageCursor(p: SearchSpec, output: unknown, data: Raw, count: number, cursor: string): string {
  if (!count) return '';
  const contract = CONTRACTS[p.channel];
  switch (p.channel) {
    case 'web':
      return String(monidNext({ ...contract, cursor: 'page' }, output, Number(cursor || 1)) ?? '');
    case 'jobs': {
      // 首次请求保持供应商默认的 25 行。仅满页后，才可按已授权的页数读取下一段。
      const offset = Number(cursor || 0) + count;
      return count === JOB_ROWS && offset <= 975 ? String(offset) : '';
    }
    case 'forums':
      return data.serpapi_pagination?.next ? String(Number(cursor || 0) + count) : '';
    case 'linkedin_groups': {
      const page = Number(data.page);
      return Number.isSafeInteger(page) && page > 0 && page < Math.min(100, Number(data.totalPages)) ? String(page + 1) : '';
    }
    case 'reddit': case 'subreddit': case 'thread': case 'comments': case 'x': case 'x_groups': case 'linkedin': {
      const next = monidNext({ ...contract, cursor: p.channel === 'comments' ? 'after' : 'cursor' }, output, cursor);
      if (!next || p.channel === 'linkedin' && Number(next) > 11) return '';
      return String(next);
    }
    default: return '';
  }
}

export function parsePage(p: SearchSpec, output: unknown, run: string, source: string, cursor: string, now: Date): SearchPage {
  const data = unwrap(output);
  const root = output as Raw;
  const collection = collectionFor(p.channel, data, root);
  const list = collection ?? [];
  // SerpApi 的论坛索引在空结果时可省略 organic_results，仍然按次收费。
  const noForum = p.channel === 'forums' && data.search_information?.organic_results_state === 'Fully empty' &&
    /not returned any results|hasn.t returned any results|did not match any documents|no results/i.test(String(data.error ?? ''));
  const result: SearchPage = { recognized: !!collection || noForum || root?.found === false && root.reason === 'not_found',
    items: [], hints: [], raw: list.length, cursor: pageCursor(p, output, data, list.length, cursor) };
  if (p.channel === 'comments' || p.channel === 'thread') {
    // 版内搜索的 target 是版名。只有回读指定讨论时才允许拿它作父帖编号。
    const comments = redditCommentPage({ ...data, comments: list }, p.channel === 'thread' ? p.target : '');
    result.raw = comments.raw;
    for (const { comment, community, row, rank } of comments.items) {
      if (comment.locked || comment.archived) continue;
      const sub = community || (p.channel === 'comments' ? p.target : '');
      const date = publicationDate(row, now) ?? new Date(0);
      if (!sub && !comment.url) {
        // 原讨论回读可能缺少版名。只允许核对指定帖下已有评论的原话，不制造新链接或客户。
        if (p.channel === 'thread') (result.verificationOnly ??= []).push({
          origin: 'reddit_comment:' + comment.id, published: date,
          hash: sha1(redactText(clip(comment.text,20000)).normalize('NFKC').replace(/\s+/gu,' ').trim()),
        });
        continue;
      }
      const post = fromRedditComment(comment, sub, '', run, source);
      if (!/^https?:\/\/(?:(?:www|old)\.)?reddit\.com\//i.test(post.url)) continue;
      post.keyword = p.term;
      post.text = redactText(post.text);
      post.published_at = date;
      result.items.push({ post, rank });
    }
    return result;
  }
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
    const date = publicationDate(row, now);
    if (['reddit','subreddit','sft_reddit'].includes(p.channel)) {
      const t = redditPostsFrom({ posts: [{ ...row, subreddit: row.subreddit?.name ?? row.subreddit,
        selftext: row.selftext ?? row.body ?? row.text }] })[0];
      if (!t || t.locked || t.removed || t.archived) continue;
      post = fromRedditPost({ ...t, createdAt: date }, '', p.term, run, source);
    } else if (['x','x_community','sft_x'].includes(p.channel)) {
      const x = xPostsFromAnyApi({ items: [row] })[0];
      if (!x || x.isRetweet) continue;
      post = { ...fromXPost(x, '', p.term, 'mention', run), source_id: source, community: p.target };
    } else {
      const ad = p.channel === 'ads';
      if (ad && row.is_active !== true && row.is_active !== 1 && row.is_active !== 'true') continue;
      const record = ad ? { id: row.ad_archive_id, url: row.ad_url, title: row.page_name, text: row.body || row.title,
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

export type RouteResult = { issued: number; hits: number; fresh: number; subjects: number; failed: boolean; reason: string;
  pending?: number; newDirectoryHints?: number };
export function advance(p: SearchPath, evidence: RouteResult | { contribution: 'delayed' | 'directory'; reason: string },
  day: string, policy: DiscoveryPolicy): SearchPath {
  // 历史首入的补判和目录子路径的贡献只调整下次调度。保留实际请求日，休眠路径仍须真实探测。
  if ('contribution' in evidence) {
    const next = { ...p, successes: p.successes + 1, reason: evidence.reason, next: later(day,1) };
    if (['cooldown','paused','probe'].includes(p.status)) return next;
    return { ...next, misses: 0, status: next.successes >= policy.promoteAfter ? 'active' : 'trial' };
  }
  if (!evidence.issued) return { ...p };
  const success = evidence.subjects > 0 && evidence.fresh > 0 && !evidence.failed;
  // 已确认的断点与真实零产出分开。既不能因调查堵塞降频，也不能把待核实当作探测成功。
  if (!success && !evidence.failed && (evidence.pending || evidence.newDirectoryHints)) {
    return { ...p, reason: evidence.reason, last: day, next: later(day,1) };
  }
  const successes = p.successes + Number(success), misses = success ? 0 : p.misses + 1;
  const status = success ? (successes >= policy.promoteAfter ? 'active' : 'trial') :
    misses >= 5 ? 'paused' : misses >= 2 ? 'cooldown' : 'trial';
  return { ...p, status, successes, misses, last: day, reason: evidence.reason,
    next: later(day, status === 'paused' ? policy.retryDays * 2 : status === 'cooldown' ? policy.retryDays : 1) };
}
