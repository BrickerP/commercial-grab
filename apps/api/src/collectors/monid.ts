// 通用 Monid 端点源（Source.type = 'monid'）的纯逻辑：端点白名单、参数校验、请求参数、把各家返回规整成 Mention。不碰库，方便单测。
// 白名单是 PRD「信源」两张表里列出的全部端点（2026-12-10 Monid 目录的单价），代码写死：策略里写不进白名单外的端点。
// 返回形状 2026-12-10 用两次真实调用核对过：scrapecreators /linkedin/search-posts 是 { posts: [{ url, datePublished(ISO), description, author: { name, url, followers }, likeCount, commentCount }], cursor }；
// litescrape /youtube/search 是 { video_results: [{ video_id, title, link, channel: { name, channel_id }, published_date: '11d ago', views: '41 views' }], shorts_results, pagination: { next_page_token } }。
// AnyAPI 的结果在 output.data 里（monid inspect 的说明：output.data.items / posts / videos / ads），其余按服务商原样。
import { sha1 } from '../common/util';
import type { Mention } from '../mentions/types';
import { unwrap } from './monid-client';

export type MonidEndpoint = {
  provider: string; endpoint: string;
  /** 单价（美元）：per = call 是每次调用，item 是每条结果 */
  price: number; per: 'call' | 'item';
  /** 参数放在 queryParams 还是 body：按 monid inspect 的 input 结构，和 HTTP 方法无关（mrscraper 的 GET 端点收 body） */
  input: 'query' | 'body';
  /** 翻页参数名；page 是页码自增，其余是把上一页返回的游标原样传回 */
  cursor?: string;
  /** 游标要单独发（litescrape 的 page_token：带上别的参数会被当成新搜索） */
  cursorAlone?: boolean;
  /** 条数参数与它的最小值：按条计费的端点用它把请求量压到 cap */
  limit?: { param: string; min: number; max: number };
  /** 全部源合计每天最多调用几次 */
  dailyMax?: number;
  /** 回灌时按时间窗改写的参数 */
  window?: (days: number) => Record<string, unknown>;
  /** 将已有策略保存的参数收敛到端点的请求契约。 */
  normalize?: (params: Record<string, unknown>) => Record<string, unknown>;
  /** 结果数组不在通用位置时，按这些键找（AI 搜索只收答案引用的原文，答案本身不入库） */
  items?: string[];
};

const pick = <T>(days: number, steps: [number, T][], last: T): T => steps.find(([d]) => days <= d)?.[1] ?? last;
const ymd = (days: number) => new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
const AI_ITEMS = ['references', 'reference_links', 'citations', 'cited_sources', 'sources', 'links'];

export const MONID_ENDPOINTS: MonidEndpoint[] = [
  // 竞品与行业
  { provider: 'litescrape', endpoint: '/linkedin/company', price: 0.00015, per: 'call', input: 'query' },
  { provider: 'litescrape', endpoint: '/linkedin/company-posts', price: 0.00015, per: 'call', input: 'query', limit: { param: 'limit', min: 1, max: 20 } },
  { provider: 'anyapi', endpoint: '/tiktok.ad_library_search', price: 0.0008, per: 'item', input: 'body', cursor: 'cursor', window: (d) => ({ days: Math.min(365, Math.max(1, d)) }) },
  { provider: 'everyinfra', endpoint: '/tiktok/top_ads', price: 0.00079, per: 'call', input: 'body', cursor: 'page_token', window: (d) => ({ time_window: pick(d, [[7, '7d'], [30, '30d']], '180d') }) },
  { provider: 'litescrape', endpoint: '/youtube/search', price: 0.00015, per: 'call', input: 'query', cursor: 'page_token', cursorAlone: true,
    window: (d) => ({ upload_date: pick(d, [[1, 'today'], [7, 'this_week'], [31, 'this_month']], 'this_year') }) },
  { provider: 'anyapi', endpoint: '/tiktok.search_keyword', price: 0.0003, per: 'item', input: 'body', cursor: 'cursor',
    window: (d) => ({ sortBy: 'date-posted', datePosted: pick(d, [[1, 1], [7, 7], [30, 30], [90, 90]], 180) }) },
  { provider: 'anyapi', endpoint: '/g2.reviews', price: 0.00005, per: 'item', input: 'body', limit: { param: 'limit', min: 50, max: 500 }, window: (d) => ({ sortBy: 'recent', startDate: ymd(d) }) },
  { provider: 'anyapi', endpoint: '/capterra.reviews', price: 0.00084, per: 'item', input: 'body', limit: { param: 'limit', min: 10, max: 500 }, window: (d) => ({ sortBy: 'recent', startDate: ymd(d) }) },
  { provider: 'anyapi', endpoint: '/trustpilot.reviews', price: 0.0006, per: 'item', input: 'body', limit: { param: 'limit', min: 1, max: 200 }, window: (d) => ({ sortBy: 'recent', startDate: ymd(d) }) },
  { provider: 'litescrape', endpoint: '/app-store/reviews', price: 0.00015, per: 'call', input: 'query', cursor: 'page', window: () => ({ sort: 'mostrecent' }) },
  { provider: 'litescrape', endpoint: '/google-play/reviews', price: 0.00015, per: 'call', input: 'query', cursor: 'next_page_token', limit: { param: 'num', min: 1, max: 199 }, window: () => ({ sort_by: 2 }) },
  { provider: 'mrscraper', endpoint: '/gpt/web-search', price: 0.001, per: 'call', input: 'body', items: AI_ITEMS },
  { provider: 'mrscraper', endpoint: '/google/ai-mode', price: 0.001, per: 'call', input: 'body', items: AI_ITEMS },
  // 目标用户与线索
  { provider: 'scrapecreators', endpoint: '/linkedin/search-posts', price: 0.00188, per: 'call', input: 'query', cursor: 'cursor',
    window: (d) => ({ date_posted: pick(d, [[1, 'last-day'], [7, 'last-week'], [31, 'last-month']], 'last-year') }) },
  { provider: 'scrapecreators', endpoint: '/linkedin/profile', price: 0.00188, per: 'call', input: 'query', dailyMax: 300 },
  { provider: 'anyapi', endpoint: '/facebook.group_posts', price: 0.00119, per: 'item', input: 'body', cursor: 'cursor', window: () => ({ sort: 'CHRONOLOGICAL' }) },
  { provider: 'litescrape', endpoint: '/facebook/page-posts', price: 0.00015, per: 'call', input: 'query' },
  { provider: 'litescrape', endpoint: '/facebook/search-pages', price: 0.00015, per: 'call', input: 'query',
    normalize: (params) => ({ ...params, limit: Math.min(15, Math.max(1, Math.trunc(Number(params.limit) || 15))) }) },
  { provider: 'mrscraper', endpoint: '/scrape/markdown', price: 0.001, per: 'call', input: 'body' },
  { provider: 'mrscraper', endpoint: '/scrape/html', price: 0.001, per: 'call', input: 'body' },
  { provider: 'everyinfra', endpoint: '/shopee/shop_info', price: 0.00056, per: 'call', input: 'body' },
  { provider: 'litescrape', endpoint: '/tiktok/user-live', price: 0.00015, per: 'call', input: 'query' },
  { provider: 'datalegion', endpoint: '/company/enrich/base', price: 0.01, per: 'call', input: 'body' },
  { provider: 'clutch', endpoint: '/search_companies', price: 0.01, per: 'call', input: 'query', cursor: 'page' },
  { provider: 'crawl4ai', endpoint: '/linkedin/jobs', price: 0.00013, per: 'call', input: 'body',
    limit: { param: 'limit', min: 1, max: 60 }, window: (d) => ({ posted: pick(d, [[1, 'day'], [7, 'week']], 'month') }) },
  { provider: 'litescrape', endpoint: '/indeed/search', price: 0.00015, per: 'call', input: 'query', cursor: 'page',
    normalize: (params) => typeof params.country === 'string' ? { ...params, country: params.country.trim().toUpperCase() } : params,
    window: (d) => ({ sort: 'date', fromage: d }) },
  { provider: 'serpapi', endpoint: '/google/jobs', price: 0.015, per: 'call', input: 'query', cursor: 'next_page_token' },
  // 只接收原站直链，拒绝把 Google 带会话的跳转页当作证据或联系入口。
  { provider: 'anyapi', endpoint: '/google.search', price: 0.0009, per: 'call', input: 'body', cursor: 'page',
    normalize: (p) => ({ ...p, limit: 10, requireDirectLinks: true, max_cost_usd: 0.0009 }),
    window: (d) => ({ timeframe: pick(d, [[1, '1d'], [7, '7d']], 'all') }) },
];

/** 返回个人邮箱、手机号的服务商（ContactOut、Apollo 等联系方式反查）：不管哪个端点一律不接 */
export const MONID_BANNED_PROVIDERS = ['contactout', 'apollo', 'apolloio', 'rocketreach', 'hunter', 'lusha', 'snov', 'peopledatalabs', 'pdl'];
/** 白名单之外再挡一道：端点名像是在查个人联系方式的 */
const BANNED_ENDPOINT = /email|phone|contact|reverse|person|people/i;

export function monidEndpoint(provider: string, endpoint: string): MonidEndpoint | undefined {
  return MONID_ENDPOINTS.find((e) => e.provider === provider && e.endpoint === endpoint);
}

/** 解析 params.input（JSON 字符串）。空串是 {}；不是 JSON 对象时抛错。 */
export function monidParams(params: Record<string, string>): Record<string, unknown> {
  const raw = String(params.input ?? '').trim();
  if (!raw) return {};
  const v = JSON.parse(raw) as unknown;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('input 必须是 JSON 对象');
  return v as Record<string, unknown>;
}

/** 校验一个 monid 源：端点在白名单、不是联系方式类、input 是 JSON 对象、platform 写了、按条计费的设了 cap。返回错误说明，合法返回 null。 */
export function validateMonidSource(s: { params: Record<string, string>; cap: number }): string | null {
  const provider = String(s.params.provider ?? '').trim().toLowerCase(), endpoint = String(s.params.endpoint ?? '').trim();
  if (!provider || !endpoint) return 'monid 源需要参数 provider 与 endpoint';
  if (MONID_BANNED_PROVIDERS.includes(provider) || BANNED_ENDPOINT.test(endpoint)) return `${provider}${endpoint} 会返回个人联系方式，禁止接入`;
  const e = monidEndpoint(provider, endpoint);
  if (!e) return `${provider}${endpoint} 不在 Monid 端点白名单里（apps/api/src/collectors/monid.ts）`;
  try { monidParams(s.params); } catch (err) { return `input 不是合法的 JSON 对象：${(err as Error).message}`.slice(0, 200); }
  if (!/^[a-z0-9_]{2,30}$/.test(String(s.params.platform ?? ''))) return 'monid 源需要参数 platform（入库的平台名，如 linkedin / tiktok / youtube）';
  if (e.per === 'item' && !(s.cap > 0)) return `${provider}${endpoint} 按条计费，必须设 cap`;
  if (e.dailyMax && !(s.cap > 0 && s.cap <= e.dailyMax)) return `${provider}${endpoint} 每天最多 ${e.dailyMax} 次，cap 必须在 1～${e.dailyMax}`;
  return null;
}

/** 上游要求的最低量大于本次可用额度时不能向上取整购买。显式参数只能收紧上限。 */
export function boundedCount(spec: { min: number; max: number }, requested: unknown, remaining: number) {
  const explicit = requested === undefined ? spec.max : Number(requested);
  if (![spec.min, spec.max, explicit, remaining].every(Number.isSafeInteger) || spec.min < 1) throw new Error('无法核实本页请求数量');
  const n = Math.min(spec.max, explicit, remaining);
  if (n < spec.min) throw new Error('该端点的最低请求量超过当前上限');
  return n;
}

/**
 * 一次调用的 input：queryParams 类端点包成 { queryParams }（scrapecreators 由 MonidClient 自己包，传普通对象），body 类直接给对象。
 * limit：本次还能购买的条数，与已配置参数及端点上限取小。
 * cursor：翻页游标；cursorAlone 的端点只发游标。
 */
export function monidInput(e: MonidEndpoint, base: Record<string, unknown>, opts: { limit?: number; cursor?: string | number; windowDays?: number } = {}): Record<string, unknown> {
  if (e.per === 'item' && ['body','queryParams','pathParams'].some((k) => Object.hasOwn(base,k))) {
    throw new Error('按条计费的源只接收直接请求参数，不能嵌套请求上限');
  }
  let input: Record<string, unknown> = { ...(e.normalize ? e.normalize(base) : base) };
  if (opts.windowDays && e.window) input = { ...input, ...e.window(opts.windowDays) };
  if (e.limit && (opts.limit !== undefined || input[e.limit.param] !== undefined)) {
    input[e.limit.param] = boundedCount(e.limit, input[e.limit.param], opts.limit ?? e.limit.max);
  } else if (e.per === 'item' && opts.limit !== undefined && Object.hasOwn(input,'limit')) {
    input.limit = boundedCount({ min:1, max:opts.limit },input.limit,opts.limit);
  }
  if (opts.cursor !== undefined && e.cursor) input = e.cursorAlone ? { [e.cursor]: opts.cursor } : { ...input, [e.cursor]: opts.cursor };
  if (e.input === 'query' && e.provider !== 'scrapecreators') return { queryParams: input };
  return input;
}

type Raw = Record<string, any>;
const isObj = (v: unknown): v is Raw => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

/** 下一页的游标：页码类按本页的页码 + 1；其余在返回里找常见的游标字段。没有下一页返回 undefined。 */
export function monidNext(e: Pick<MonidEndpoint, 'provider' | 'endpoint' | 'cursor'>, output: unknown, page: number | string | undefined): string | number | undefined {
  if (!e.cursor) return undefined;
  if (e.endpoint === '/google.search') {
    // Google 不足一页时仍可能带 nextCursor，继续请求空页会产生 502。
    const result = unwrap(output);
    if (!result.nextCursor || !Array.isArray(result.results) || result.results.length < 10) return;
  }
  if (e.cursor === 'page') return (typeof page === 'number' ? page : e.provider === 'clutch' ? 0 : 1) + 1;
  const o = unwrap(output);
  for (const x of [o, o.pagination, o.litescrape_pagination, o.serpapi_pagination]) {
    if (!isObj(x)) continue;
    const keys = e.cursor === 'after' ? ['after','nextCursor','next_cursor'] :
      ['nextCursor','next_cursor','next_page_token','nextPageToken','cursor'];
    for (const k of keys) {
      const v = x[k];
      if ((typeof v === 'string' && v) || typeof v === 'number') return v;
    }
  }
  return undefined;
}

const LIST_KEYS = ['items', 'posts', 'videos', 'video_results', 'shorts_results', 'organic_results', 'jobs_results', 'jobs', 'reviews', 'ads', 'pages', 'companies', 'results', 'data'];
/** 找结果数组：先认常见键（YouTube 的视频与短视频两组都收），都没有就取最长的对象数组；整个返回是一条记录（店铺、公司、直播状态、网页）时当一条。 */
export function monidRecords(output: unknown, e?: Pick<MonidEndpoint, 'items'>): Raw[] {
  const o = unwrap(output);
  const objs = (v: unknown): Raw[] => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' && /^https?:\/\//.test(x) ? { url: x } : x)).filter(isObj) : []);
  if (e?.items) {
    for (const x of [o, o.result, o.answer]) if (isObj(x)) for (const k of e.items) if (objs(x[k]).length) return objs(x[k]);
    return [];
  }
  // Crawl4AI 的 data 是调用元数据，职位数组与它平级。
  if (isObj(output) && Array.isArray(output.rows)) return objs(output.rows);
  const known = LIST_KEYS.flatMap((k) => objs(o[k]));
  if (known.length) return known;
  let best: Raw[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 3 || !isObj(v)) return;
    for (const x of Object.values(v)) {
      const arr = objs(x);
      if (arr.length > best.length) best = arr;
      else if (isObj(x)) walk(x, depth + 1);
    }
  };
  walk(o, 0);
  if (best.length) return best;
  return ['url', 'link', 'name', 'title', 'markdown', 'shop_id', 'room', 'user'].some((k) => o[k] !== undefined && o[k] !== null) ? [o] : [];
}

/** 个人联系方式字段（邮箱、电话、手机、WhatsApp 等）整个去掉，正文里的邮箱和电话号码打码。 */
const PII_KEY = /e-?mail|phone|mobile|whatsapp|telephone|^tel$|fax|contact_?info/i;
export function scrubPii<T>(v: T): T {
  if (Array.isArray(v)) return v.map(scrubPii) as T;
  if (isObj(v)) return Object.fromEntries(Object.entries(v).filter(([k]) => !PII_KEY.test(k)).map(([k, x]) => [k, scrubPii(x)])) as T;
  if (typeof v === 'string') return redactText(v) as T;
  return v;
}
export function redactText(s: string): string {
  return s.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[邮箱已隐去]').replace(/(\+\d{1,3}[\s.-]?|\b0)\d{2,4}([\s.-]?\d{3,4}){2,3}\b/g, '[电话已隐去]');
}

/** 「11d ago」「1mo ago」「5d」「2 weeks ago」、秒或毫秒时间戳、ISO 字符串 → 时间；认不出或明显不对（未来、2000 年以前）的返回 null。 */
export function parseWhen(v: unknown, now = new Date()): Date | null {
  if (v === null || v === undefined || v === '') return null;
  let d: Date | null = null;
  const num = typeof v === 'number' ? v : typeof v === 'string' && /^\d{9,13}$/.test(v.trim()) ? Number(v) : NaN;
  if (Number.isFinite(num)) d = new Date(num > 1e12 ? num : num * 1000);
  else if (typeof v === 'string') {
    const m = /^(?:streamed\s+)?(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mos?|years?|yrs?|y)\b\.?(?:\s+ago)?$/i.exec(v.trim());
    if (m) {
      const unit = m[2].toLowerCase();
      const sec = unit.startsWith('mo') ? 30 * 86400 : unit.startsWith('s') ? 1 : unit.startsWith('mi') || unit === 'm' ? 60 : unit.startsWith('h') ? 3600 : unit.startsWith('d') ? 86400 : unit.startsWith('w') ? 7 * 86400 : 365 * 86400;
      d = new Date(now.getTime() - Number(m[1]) * sec * 1000);
    } else {
      const t = Date.parse(v);
      if (Number.isFinite(t)) d = new Date(t);
    }
  }
  if (!d || Number.isNaN(d.getTime()) || d.getTime() > now.getTime() + 86400_000 || d.getUTCFullYear() < 2000) return null;
  return d;
}

/** 只读指向原始事件的时间。空值或损坏字段不能挡住后续可解析字段，缺失时由调用方区分收录时间。 */
export function publicationDate(row: Record<string, unknown>, now: Date): Date | null {
  for (const field of ['createdUtc', 'created_utc', 'created_at_iso', 'postedAt', 'start_date', 'datePublished',
    'publishedUtc', 'published_at', 'publishedAt', 'created_at', 'posted_on', 'posted_at', 'published_date',
    'publishTime', 'creation_time', 'review_date', 'createdAt', 'firstShownUtc', 'startTime', 'timestamp', 'date', 'created']) {
    const d = parseWhen(row[field], now);
    if (d) return d;
  }
  return null;
}

/** 「41 views」「1.2K」「3,400」→ 数字 */
export function parseCount(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v !== 'string') return undefined;
  const m = /([\d][\d,.]*)\s*([kmb])?/i.exec(v);
  if (!m) return undefined;
  const n = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(n)) return undefined;
  return Math.round(n * ({ k: 1e3, m: 1e6, b: 1e9 }[(m[2] ?? '').toLowerCase() as 'k' | 'm' | 'b'] ?? 1));
}

const first = (r: Raw, keys: string[]): unknown => { for (const k of keys) { const v = r[k]; if (v !== undefined && v !== null && v !== '') return v; } return undefined; };
const nameOf = (v: unknown): string => (isObj(v) ? str(first(v, ['name', 'nickname', 'uniqueId', 'username', 'handle', 'title'])) : str(v));
const METRICS: [string, string[]][] = [
  ['likes', ['likes', 'likeCount', 'like_count', 'reactionCount', 'reaction_count', 'diggCount']],
  ['comments', ['comments', 'commentCount', 'comment_count']],
  ['shares', ['shares', 'shareCount', 'share_count']],
  ['views', ['views', 'viewCount', 'view_count', 'playCount']],
  ['saves', ['saves']],
  ['rating', ['rating']],
  ['followers', ['authorFollowers', 'followers', 'follower_count']],
  ['helpful', ['helpfulVotes']],
];

export type MonidMentionCtx = { platform: string; kind: string; brand: string; keyword: string; community: string; lang: string; sourceId: string; run: string; fallbackUrl: string };

/** 一条原始记录 → Mention。没有链接也没有正文的返回 null。raw 保留去掉联系方式后的原始记录。 */
export function monidMention(rec: Raw, ctx: MonidMentionCtx, now = new Date()): Mention | null {
  const r = scrubPii(rec);
  const url = str(first(r, ['url', 'link', 'permalink', 'post_url', 'postUrl', 'share_url', 'shareUrl', 'share_link', 'shareLink', 'job_link', 'productUrl'])) || (Array.isArray(r.apply_options) && isObj(r.apply_options[0]) ? str(r.apply_options[0].link) : '') || (isObj(r.room) || isObj(r.user) ? '' : ctx.fallbackUrl);
  if (ctx.platform === 'web' && /^https?:\/\/(?:www\.)?google\.com\/(?:goto|url)(?:[?/#]|$)/i.test(url)) return null;
  const title = str(first(r, ['title', 'adTitle', 'headline', 'name', 'shop_name', 'job_title'])).slice(0, 500);
  const parts = [first(r, ['text', 'description', 'caption', 'content', 'body', 'snippet', 'markdown', 'review', 'summary', 'about'])];
  for (const k of ['pros', 'cons', 'comments_text', 'ownerResponseText']) if (typeof r[k] === 'string' && r[k]) parts.push(`${k}: ${r[k]}`);
  if (typeof r.comments === 'string' && r.comments) parts.push(`comments: ${r.comments}`);
  for (const k of ['company_name', 'company', 'location']) if (typeof r[k] === 'string' && r[k] && title) parts.push(`${k}: ${r[k]}`);
  const text = parts.map(str).filter(Boolean).join('\n').slice(0, 20000);
  if (!url && !text && !title) return null;
  const metrics: Record<string, number> = {};
  // 同名键可能是列表（LinkedIn 的 comments 是评论数组）：按顺序取第一个能读成数字的
  for (const [k, keys] of METRICS) for (const key of keys) { const n = parseCount(r[key]); if (n !== undefined) { metrics[k] = n; break; } }
  if (metrics.followers === undefined && isObj(r.author)) { const n = parseCount(r.author.followers); if (n !== undefined) metrics.followers = n; }
  const author = nameOf(first(r, ['author', 'authorName', 'user', 'channel', 'company_name', 'company', 'brandName', 'brand_name', 'advertiser', 'username']));
  const authorId = str(first(r, ['authorId', 'authorUserId', 'author_id'])) || (isObj(r.author) ? str(first(r.author, ['id', 'url'])) : '') || (isObj(r.channel) ? str(first(r.channel, ['channel_id', 'id'])) : '') || (isObj(r.user) ? str(first(r.user, ['id', 'uniqueId'])) : '');
  const id = str(first(r, ['id', 'post_id', 'postId', 'video_id', 'job_id', 'adId', 'ad_id', 'review_id', 'activityUrn', 'share_urn', 'urn', 'page_id', 'shop_id']));
  const published = publicationDate(r, now);
  return {
    platform: ctx.platform, external_id: (id || sha1(url || `${title}|${text}`).slice(0, 24)).slice(0, 200), kind: ctx.kind, brand_hint: ctx.brand, keyword: ctx.keyword.slice(0, 200), source_id: ctx.sourceId,
    author: author.slice(0, 200), author_id: authorId.slice(0, 200), title, text, url, lang: ctx.lang || str(r.language).slice(0, 10), community: ctx.community.slice(0, 80),
    metrics, parent_id: '', published_at: published ?? now, raw: JSON.stringify(r).slice(0, 20000), source_run: ctx.run,
  };
}
