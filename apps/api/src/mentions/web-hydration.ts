// 历史 Web 提及的原文补全：只解析目标、抓公开 HTML、提取可回查的标题/正文/明确发布日期。
// 不调用模型，不把 AI 搜索答案或搜索结果页当正文；不认识的页面状态按分类记录，不用空内容占位。
import { load } from 'cheerio';
import { parseWhen, redactText } from '../collectors/monid';
import { readCapped, safeFetch } from '../common/safe-fetch';
import { sha1 } from '../common/util';
import { normalizeUrl } from '../leads/lead-rules';
import { publicUrl } from '../leads/outreach.rules';

export const RAW_HYDRATION_SCOPE = 'raw_hydration';
/** 一次命令最多处理的记录数：历史补齐必须由操作者显式指定，默认不接调度。 */
export const WEB_HYDRATION_MAX_LIMIT = 500;
/** 同一条提及累计最多尝试次数（含首次）；旧状态没有 attempts 时按已尝试 1 次归一。 */
export const RAW_HYDRATION_MAX_ATTEMPTS = 3;
export const HYDRATION_TIMEOUT_MS = 9000;
export const HYDRATION_MAX_BYTES = 1_500_000;
export const HYDRATION_MIN_TEXT_CHARS = 90;
export const HYDRATION_TITLE_CHARS = 300;
export const HYDRATION_TEXT_CHARS = 4000;

export type HydrationResult =
  | 'hydrated'
  | 'redirect_unresolved'
  | 'target_rejected'
  | 'target_blocked'
  | 'search_result_page'
  | 'login_required'
  | 'paywall'
  | 'js_required'
  | 'access_denied'
  | 'http_failed'
  | 'not_html'
  | 'too_large'
  | 'timeout'
  | 'fetch_failed'
  | 'low_quality';

export type WebTarget =
  | { ok: true; kind: 'direct' | 'redirect'; sourceUrl: string; targetUrl: string; url: URL }
  | { ok: false; result: 'redirect_unresolved' | 'target_rejected'; sourceUrl: string; targetUrl: string; reason: string };

const GOOGLE_REDIRECT_HOST = /^(?:www\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?$/i;
const CREDENTIAL_PARAM = /(?:^|[-_])(?:token|auth|authorization|signature|sig|session|password|passwd|credential|credentials|secret|api_?key)(?:$|[-_])/i;

function hasCredentialQuery(url: URL): boolean {
  return [...url.searchParams.keys()].some((key) => CREDENTIAL_PARAM.test(key));
}

/** 识别 Google 的 /goto 与 /url 跳转壳；带凭据、端口或伪装成其他域名的地址不算。 */
export function isGoogleRedirectUrl(raw: string): boolean {
  try {
    const url = new URL(String(raw ?? '').trim());
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && !url.port &&
      GOOGLE_REDIRECT_HOST.test(url.hostname) && /^\/(?:goto|url)(?:\/|$)/i.test(url.pathname);
  } catch {
    return false;
  }
}

/** 只接受公开可抓取的 http(s) 页面：拒绝凭据、内网字面量、无点主机名、特殊端口与静态资源。 */
export function validatePublicWebTarget(raw: string): { ok: true; url: URL; href: string } | { ok: false; reason: string } {
  const value = String(raw ?? '').trim();
  if (!value) return { ok: false, reason: '缺少目标地址' };
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, reason: '目标地址不合法' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: '目标只支持 http(s) 地址' };
  if (parsed.username || parsed.password) return { ok: false, reason: '目标地址包含凭据' };
  if (hasCredentialQuery(parsed)) return { ok: false, reason: '目标地址包含凭据参数' };
  const approved = publicUrl(value);
  if (!approved) return { ok: false, reason: '目标不是可公开抓取的网页地址' };
  return { ok: true, url: approved, href: approved.href };
}

function validateTarget(raw: string, kind: 'direct' | 'redirect', sourceUrl: string, missingResult: 'redirect_unresolved' | 'target_rejected'): WebTarget {
  const value = String(raw ?? '').trim();
  if (!value) return { ok: false, result: missingResult, sourceUrl, targetUrl: '', reason: kind === 'redirect' ? 'Google 重定向缺少 url 目标参数' : '缺少目标地址' };
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    const result = kind === 'redirect' ? 'redirect_unresolved' : 'target_rejected';
    return { ok: false, result, sourceUrl, targetUrl: value, reason: '目标地址不合法' };
  }
  if (isGoogleRedirectUrl(value)) return { ok: false, result: 'target_rejected', sourceUrl, targetUrl: parsed.href, reason: '目标仍是 Google 重定向地址' };
  const checked = validatePublicWebTarget(value);
  // 拒绝带有用户信息或凭据参数的目标时不把敏感地址写进 state。
  const unsafe = parsed.username || parsed.password || hasCredentialQuery(parsed);
  if (!checked.ok) return { ok: false, result: 'target_rejected', sourceUrl, targetUrl: unsafe ? '' : parsed.href, reason: checked.reason };
  return { ok: true, kind, sourceUrl, targetUrl: checked.href, url: checked.url };
}

/**
 * 把一条历史 Web 提及的地址还原为真实来源：
 * - Google /goto 与 /url 只读取 url 参数（/url 兼容 q），只解一层，不请求 Google 跳转页；
 * - 普通引用沿用原地址，仍必须通过公开 http(s) 校验；
 * - 缺失、畸形参数与不安全目标分别返回 redirect_unresolved / target_rejected。
 */
export function resolveWebTarget(raw: string): WebTarget {
  const sourceUrl = String(raw ?? '').trim();
  if (!isGoogleRedirectUrl(sourceUrl)) return validateTarget(sourceUrl, 'direct', sourceUrl, 'target_rejected');
  let wrapper: URL;
  try {
    wrapper = new URL(sourceUrl);
  } catch {
    return { ok: false, result: 'redirect_unresolved', sourceUrl, targetUrl: '', reason: '重定向地址不合法' };
  }
  const isUrlPath = /^\/url(?:\/|$)/i.test(wrapper.pathname);
  const target = wrapper.searchParams.get('url') ?? (isUrlPath ? wrapper.searchParams.get('q') : null);
  if (!target) return { ok: false, result: 'redirect_unresolved', sourceUrl, targetUrl: '', reason: 'Google 重定向缺少 url 目标参数' };
  return validateTarget(target, 'redirect', sourceUrl, 'redirect_unresolved');
}

/** 选取需要补全的历史行：标题与正文都空（空白字符也算空），或地址是 Google 跳转壳。 */
export function needsRawHydration(row: { title?: unknown; text?: unknown; url?: unknown }): boolean {
  const title = typeof row.title === 'string' ? row.title.trim() : '';
  const text = typeof row.text === 'string' ? row.text.trim() : '';
  return (!title && !text) || isGoogleRedirectUrl(typeof row.url === 'string' ? row.url : '');
}

/** AI 搜索答案页与搜索引擎结果页只能当检索线索，不能作为原文正文写回。 */
export function isSearchResultUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (/^(?:chatgpt\.com|chat\.openai\.com|claude\.ai|perplexity\.ai|copilot\.microsoft\.com|gemini\.google\.com|poe\.com|you\.com)$/i.test(host)) return true;
  if (/^google\.[a-z]{2,3}(?:\.[a-z]{2})?$/i.test(host) && /^\/(?:search|ai|aimode)(?:\/|$)/i.test(url.pathname)) return true;
  if (/^(?:bing\.com|duckduckgo\.com|search\.brave\.com|yandex\.[a-z]{2,3}(?:\.[a-z]{2})?)$/i.test(host) && /^\/(?:search|html|web)(?:\/|$)/i.test(url.pathname)) return true;
  return false;
}

export type HydrationPage = { status: number; ok: boolean; contentType: string; url: string; html: string };
export type HydrationFetcher = (url: string, timeoutMs: number, maxBytes: number) => Promise<HydrationPage>;

export class HydrationFetchError extends Error {
  constructor(readonly code: 'too_large', message: string) {
    super(message);
    this.name = 'HydrationFetchError';
  }
}

export const normalizeContentType = (value: string | null | undefined) => String(value ?? '').split(';')[0].trim().toLowerCase();
export const isHtmlContentType = (value: string | null | undefined) => ['text/html', 'application/xhtml+xml'].includes(normalizeContentType(value));

/** 生产默认抓取器：沿用 safeFetch 的逐跳公网校验与 9 秒超时、1.5MB 体积上限，只读 HTML。 */
export async function fetchPublicHtml(url: string, timeoutMs = HYDRATION_TIMEOUT_MS, maxBytes = HYDRATION_MAX_BYTES): Promise<HydrationPage> {
  const response = await safeFetch(url, {
    timeoutMs,
    headers: {
      accept: 'text/html,application/xhtml+xml',
      'user-agent': 'Mozilla/5.0 (compatible; WizstarRadar/1.0)',
    },
  });
  const contentType = normalizeContentType(response.headers.get('content-type'));
  const finalUrl = response.url || url;
  const cancel = async () => { await response.body?.cancel().catch(() => undefined); };
  if (!response.ok) {
    await cancel();
    return { status: response.status, ok: false, contentType, url: finalUrl, html: '' };
  }
  if (!isHtmlContentType(contentType)) {
    await cancel();
    return { status: response.status, ok: true, contentType, url: finalUrl, html: '' };
  }
  let html: string;
  try {
    html = await readCapped(response, maxBytes);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('超过上限')) throw new HydrationFetchError('too_large', message);
    throw error;
  }
  return { status: response.status, ok: true, contentType, url: finalUrl, html };
}

export type HydrationFailure = Extract<HydrationResult,
  'target_blocked' | 'login_required' | 'paywall' | 'js_required' | 'access_denied' | 'http_failed' | 'not_html' | 'too_large' | 'timeout' | 'fetch_failed' | 'low_quality'>;

/** 把抓取异常分成访问限制、超时、体积与网络/技术失败；未知异常只留消息摘要，不保存响应正文。 */
export function classifyFetchError(error: unknown): { result: HydrationFailure; reason: string } {
  const e = error as { name?: unknown; message?: unknown } | null;
  const name = String(e?.name ?? '');
  const message = String(e?.message ?? error ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) || '抓取失败';
  if (message.includes('超过上限')) return { result: 'too_large', reason: message };
  if (/非网页|非 HTML|not html/i.test(message)) return { result: 'not_html', reason: message };
  if (name === 'TimeoutError' || name === 'AbortError' || /timeout|timed out|aborted/i.test(message)) return { result: 'timeout', reason: message };
  if (/地址指向内网|只支持 http\(s\) 地址|地址不合法/.test(message)) return { result: 'target_blocked', reason: message };
  return { result: 'fetch_failed', reason: message };
}

export function classifyHttpStatus(status: number): { result: 'login_required' | 'access_denied' | 'http_failed'; reason: string } {
  if (status === 401 || status === 407) return { result: 'login_required', reason: `HTTP ${status}：需要登录` };
  if (status === 403 || status === 451) return { result: 'access_denied', reason: `HTTP ${status}：站点拒绝访问` };
  if (status === 429) return { result: 'http_failed', reason: `HTTP ${status}：请求过多，稍后可重试` };
  return { result: 'http_failed', reason: `HTTP ${status}` };
}

export type HydrationBlocker = 'access_denied' | 'paywall' | 'login_required' | 'js_required';
export type ExtractedPage = { title: string; text: string; publishedAt: string | null; blocker: HydrationBlocker | null };

const ACCESS_DENIED = /^(?:access denied|just a moment|attention required|request blocked|forbidden|403\b|verify you are human|checking your browser|bot verification|captcha|security check)/i;
const PAYWALL = /(?:\bsubscribers?[- ]only\b|\bsubscription required\b|\bsubscribe (?:now )?to (?:continue|keep) reading\b|\bsubscribe to (?:read|unlock|access)\b|\balready a subscriber\b|\b(?:start|begin) (?:your )?(?:free trial|subscription) to (?:continue|read|access)\b|\b(?:to|and) (?:continue|keep) reading[^.]{0,80}\bsubscrib|\bunlock (?:this|the full) (?:article|story)\b|\bpaywall\b|付费阅读|订阅后(?:查看|继续|阅读)|訂閱後(?:查看|繼續)|开通会员(?:继续|查看|阅读)|開通會員|会员专(?:享|属)|會員專(?:享|屬)|有料会員|購読が必要|続きを読むには(?:登録|購読))/iu;
const LOGIN_WALL = /(?:\b(?:log ?in|sign ?in|sign ?up|register)\s+(?:to|now to)\s+(?:continue|view|read|access|see|download)\b|\bonly (?:members|registered users) can\b|\bmembers?[- ]only\b|\b(?:already a member|existing users?)\??\s*(?:log ?in|sign ?in)\b|\bcreate an account to (?:continue|read|view|access)\b|\blog ?in to (?:continue|view|read|access)\b|\bsign ?in to (?:continue|view|read|access)\b|请先登录|請先登入|登录后(?:查看|继续|阅读)|登入後(?:查看|繼續|閱讀)|登录以(?:查看|继续|阅读)|会員限定|ログインして(?:続き|読))/iu;
const JS_NOTICE = /(?:enable|turn on|requires?|must have)\s+javascript|javascript (?:is )?(?:required|disabled)|you need to enable javascript|请(?:启用|开启|打开)\s*javascript|請(?:啟用|開啟)\s*javascript|javascript(?:を)?(?:有効|無効)|有効にしてください/iu;
const ARTICLE_TYPES = /^(?:Article|NewsArticle|BlogPosting|TechArticle|ReportageNewsArticle|AnalysisNewsArticle|OpinionNewsArticle)$/i;

/** 从公开 HTML 提取主标题、正文片段与页面明确标注的发布日期；登录/付费/纯 JS 等页面先分类，不产出假正文。 */
export function extractPublicPage(html: string, finalUrl: string, now: Date): ExtractedPage {
  const $ = load(html);
  const metaTitle = $('meta[property="og:title"]').attr('content') || $('meta[name="twitter:title"]').attr('content') || '';
  const rawTitle = $('title').first().text() || metaTitle || $('h1').first().text() || '';
  const cleanTitle = redactText(compactHtmlText(rawTitle)).slice(0, HYDRATION_TITLE_CHARS);

  const dates = new Set<string>();
  let paywallFlag = false;
  for (const tag of $('script[type="application/ld+json"]').toArray().slice(0, 8)) {
    try {
      const parsed: unknown = JSON.parse($(tag).text());
      const walk = (value: unknown, depth: number) => {
        if (depth > 6 || value === null || typeof value !== 'object') return;
        if (Array.isArray(value)) {
          for (const item of value.slice(0, 40)) walk(item, depth + 1);
          return;
        }
        const node = value as Record<string, unknown>;
        const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
        if (types.some((t) => typeof t === 'string' && ARTICLE_TYPES.test(t)) && typeof node.datePublished === 'string'
          && typeof node.url === 'string' && normalizeUrl(node.url) === normalizeUrl(finalUrl)) {
          const at = parseWhen(node.datePublished, now);
          if (at) dates.add(at.toISOString());
        }
        if (node.isAccessibleForFree === false || node.isAccessibleForFree === 'false' || node.isAccessibleForFree === 0) paywallFlag = true;
        for (const key of ['@graph', 'mainEntity', 'hasPart', 'mainEntityOfPage']) walk(node[key], depth + 1);
      };
      walk(parsed, 0);
    } catch { /* 缺少或损坏的结构化标注仍可读取正文。 */ }
  }
  const publishedRaw = $('meta[property="article:published_time"],meta[itemprop="datePublished"]').first().attr('content')
    || $('article time[datetime]:not([itemprop="dateModified"]),time[itemprop="datePublished"]').first().attr('datetime')
    || (dates.size === 1 ? [...dates][0] : undefined);
  const published = parseWhen(publishedRaw, now);
  const publishedAt = published && published <= now ? published.toISOString() : null;

  const noscriptText = compactHtmlText($('noscript').text());
  const scriptCount = $('script').length;
  const hasAppRoot = $('[id="root"],[id="app"],[id="__next"],[id="__nuxt"],app-root').length > 0;
  $('nav,header,footer,form,aside,script,style,template,noscript,svg,iframe,object,embed,canvas,.comments,.author-bio,[itemprop="comment"]').remove();
  const article = compactHtmlText($('article').first().text());
  const main = compactHtmlText($('main').first().text());
  const body = compactHtmlText($('body').text());
  const text = redactText(article || main || body).slice(0, HYDRATION_TEXT_CHARS);
  const sample = `${cleanTitle} ${text.slice(0, 900)}`;
  let blocker: HydrationBlocker | null = null;
  if (ACCESS_DENIED.test(cleanTitle) || ACCESS_DENIED.test(text.slice(0, 200))) blocker = 'access_denied';
  else if (paywallFlag || PAYWALL.test(sample)) blocker = 'paywall';
  else if (LOGIN_WALL.test(sample)) blocker = 'login_required';
  else if (JS_NOTICE.test(noscriptText) || JS_NOTICE.test(cleanTitle) || JS_NOTICE.test(text.slice(0, 600))
    || (text.length < HYDRATION_MIN_TEXT_CHARS && (scriptCount >= 2 || hasAppRoot))) blocker = 'js_required';
  return { title: cleanTitle, text, publishedAt, blocker };
}

function compactHtmlText(value: string): string {
  return value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
}

export type RawHydrationMeta = {
  version: 1;
  hydrated_at: string;
  source_url: string;
  target_url: string;
  final_url: string;
  final_host: string;
  http_status: number;
  content_type: string;
  title: string;
  text_chars: number;
  text_sha1: string;
  published_at: string | null;
  original: { title: string; text: string; url: string };
};

/** 在原始 raw JSON 上追加 raw_hydration，原有字段与旧 title/text/url 都保留。 */
export function mergeHydrationRaw(oldRaw: string, meta: RawHydrationMeta): string {
  let base: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(oldRaw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed as Record<string, unknown>;
    else if (oldRaw) base = { original_raw: oldRaw };
  } catch {
    if (oldRaw) base = { original_raw: oldRaw };
  }
  return JSON.stringify({ ...base, raw_hydration: meta });
}

export type RawHydrationState = {
  version: 1;
  platform: string;
  external_id: string;
  run_id: string;
  at: string;
  result: HydrationResult;
  reason: string;
  source: 'public_web';
  source_url: string;
  target_url: string;
  final_url: string;
  final_host: string;
  http_status: number | null;
  content_type: string;
  published_at: string | null;
  title: string;
  text_chars: number;
  text_sha1: string;
  mentions_updated: boolean;
  url_updated: boolean;
  /** 累计尝试次数；旧格式状态没有该字段时按 1 次计算。 */
  attempts?: number;
  /** 首次尝试时间；旧格式缺失时退回 at。 */
  first_at?: string;
  /** 最近一次尝试时间。 */
  last_at?: string;
};

export function hydrationStateKey(row: { platform: string; external_id: string }): string {
  return `${row.platform}:${row.external_id}`;
}

/** 解析 state 里的历史补全记录；损坏或空值返回 null，由调用方跳过而不盲目重试。 */
export function parseRawHydrationState(raw: string): RawHydrationState | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const state = parsed as Partial<RawHydrationState>;
    return typeof state.result === 'string' && state.result ? (state as RawHydrationState) : null;
  } catch {
    return null;
  }
}

export function hydrationAttemptCount(state: Pick<RawHydrationState, 'attempts'> | null | undefined): number {
  const value = state?.attempts;
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : 1;
}

/**
 * 只有可恢复的临时失败在未耗尽时允许重试：
 * timeout、网络/技术失败 fetch_failed、HTTP 408/429/5xx（旧状态把 429 记在 access_denied，也按状态码允许）。
 * 登录、付费、JS、搜索页、目标校验、非 HTML、低质量、访问拒绝与超限都不重试；hydrated 始终跳过。
 */
export function canRetryHydrationState(state: Pick<RawHydrationState, 'result' | 'http_status' | 'attempts'> | null | undefined): boolean {
  if (!state || state.result === 'hydrated' || hydrationAttemptCount(state) >= RAW_HYDRATION_MAX_ATTEMPTS) return false;
  if (state.result === 'timeout' || state.result === 'fetch_failed') return true;
  const status = state.http_status;
  if (typeof status !== 'number' || !Number.isInteger(status)) return false;
  if (state.result === 'http_failed' && (status === 408 || status === 429 || (status >= 500 && status <= 599))) return true;
  // 旧版本把 429 归类为 access_denied；仅限流状态码按临时失败处理，其他 access_denied 不重试。
  return state.result === 'access_denied' && status === 429;
}

export function textDigest(text: string): string {
  return sha1(text);
}
