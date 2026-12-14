// 免费来源、网页更新页和 Wizstar 官方页。首次抓一个页面只入库最新 cap 条并建基线，之后只入新条目。
// 页面与订阅源带条件请求（ETag / Last-Modified）：没变化时对方回 304，不用下载也不用解析。
import { Injectable } from '@nestjs/common';
import type { Source } from '@medo-radar/shared';
import * as cheerio from 'cheerio';
import Parser from 'rss-parser';
import { safeFetch } from '../common/safe-fetch';
import { newRunId, sha1 } from '../common/util';
import { fromFeedEntry, fromHn, type FeedEntry } from '../mentions/normalize';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';
import { BudgetStop, PurseService } from '../sources/purse.service';
import { GlasserService, runOk, unwrap } from './glasser';
import { monidEndpoint } from './monid';

const UA = 'medo-radar/0.2 (+https://medo.dev; internal product research)';
const BROWSER_UA = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/128 Safari/537.36';
const HN = 'https://hn.algolia.com/api/v1/search_by_date';
const PH_FEED = 'https://www.producthunt.com/feed';
const parser = new Parser({ customFields: { item: [['summary', 'summary'], ['content', 'content_text'], ['id', 'id'], ['updated', 'updated'], ['author', 'author']] } });

/** url 是跟完重定向后的最终地址：相对链接要按它补全（framer.com/updates/ 会 308 到 /updates，`./firewall` 按配置的地址补就多出一层 updates/）。 */
export type Fetcher = (url: string, headers?: Record<string, string>) => Promise<{ ok: boolean; status: number; url?: string; text: () => Promise<string>; json: () => Promise<any>; headers?: { get(name: string): string | null } }>;
/** 一个页面 / 订阅源一轮最多收几条新条目（源自己设了上限的按源的）：高产的源不该一天塞进来几十条去花打标的钱 */
export const PAGE_NEW_PER_RUN = 15;
/** 带日期的条目比这个还老就不收：订阅源重排、补发旧文时会冒出一批「新」条目 */
export const PAGE_MAX_AGE_DAYS = 30;
/** 回灌时每个 HN 查询、每个订阅源最多收几条 */
export const BACKFILL_FREE_CAP = 100;
type PageState = { ids: string[]; etag?: string; modified?: string };
type Page = { entries: FeedEntry[]; etag?: string; modified?: string; charge?: number };
const WIZSTAR_SCRAPE = monidEndpoint('mrscraper', '/scrape/html')!;
const isWizstarOfficialPage = (s: Source) => s.type === 'changelog' && s.params.role === 'wizstar_official';

/** Google News 关键词订阅的时间窗（q 里的 when:7d）改成 days 天；不是 Google News 的地址原样返回。 */
export function newsWindow(url: string, days: number): string {
  let u: URL;
  try { u = new URL(url); } catch { return url; }
  if (u.hostname !== 'news.google.com') return url;
  const q = u.searchParams.get('q') ?? '';
  u.searchParams.set('q', /\bwhen:\d+[hdmy]\b/.test(q) ? q.replace(/\bwhen:\d+[hdmy]\b/, `when:${days}d`) : `${q} when:${days}d`.trim());
  return u.toString();
}
const defaultFetch: Fetcher = (url, headers = {}) => safeFetch(url, { headers });

/** xml2js 对带属性的节点会给出原型为 null 的对象（例如 blog.google 的 <author> 带 xmlns），String() 会直接抛错；这里把任何形状都收成字符串。 */
export function feedText(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return feedText(v[0]);
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    for (const k of ['_', 'name', 'href', '$text']) if (o[k] != null) return feedText(o[k]);
    return '';
  }
  return '';
}

export function stripHtml(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
}

/** Product Hunt 每条正文结尾都是「Discussion | Link」两个链接的文字，去掉，只留一句话介绍。 */
export const phEntries = (es: FeedEntry[]): FeedEntry[] => es.map((e) => ({ ...e, summary: (e.summary ?? '').replace(/\s*Discussion\s*\|\s*Link\s*$/, '') }));

export async function parseFeed(xml: string): Promise<FeedEntry[]> {
  const feed = await parser.parseString(xml);
  return (feed.items ?? []).map((e: any) => ({
    // Product Hunt 这类 Atom 把一句话介绍放在 <content type="html"> 里（customFields 映射成 content_text），要先于 rss-parser 自己截的 contentSnippet
    id: feedText(e.id) || feedText(e.guid) || feedText(e.link), link: feedText(e.link), title: feedText(e.title), summary: feedText(e.summary) || stripHtml(feedText(e.content_text)) || feedText(e.contentSnippet) || stripHtml(feedText(e.content)),
    author: feedText(e.author) || feedText(e.creator), published: feedText(e.pubDate) || feedText(e.isoDate) || null, updated: feedText(e.updated) || null,
  }));
}

/** 原始 Markdown（比如 GitHub 上的 CHANGELOG.md）：每个 ## / ### 标题一条。 */
export function extractMarkdownEntries(url: string, md: string): FeedEntry[] {
  const out: FeedEntry[] = [];
  const lines = md.split('\n');
  let cur: { title: string; body: string[] } | null = null;
  const flush = () => { if (cur && cur.title.length >= 3) out.push({ id: sha1(url + '|' + cur.title).slice(0, 20), title: cur.title, summary: cur.body.join(' ').replace(/\s+/g, ' ').trim().slice(0, 3000), link: url, published: null }); };
  for (const line of lines) {
    const m = /^#{2,3}\s+(.+)$/.exec(line);
    if (m) { flush(); cur = { title: m[1].trim().slice(0, 300), body: [] }; } else if (cur && line.trim()) cur.body.push(line.replace(/^[-*]\s+/, '').trim());
  }
  flush();
  return out.slice(0, 80);
}

/**
 * 页面里的链接按所在页面补成绝对地址：`/path`、`#锚点`、`./xx`、`../xx` 都认。
 * 以前只补了 `/` 开头的，`#锚点` 原样入库，简报里的「原文」点了打不开。解析不了的退回页面地址本身。
 */
export function absUrl(link: string, base: string): string {
  if (!link) return base;
  try { return new URL(link, base).href; } catch { return /^https?:\/\//.test(base) ? base : link; }
}

/**
 * 发布流里没有情报价值的两类条目，采集时直接跳过：
 * 1) 预发布构建：canary、nightly、alpha、beta、rc、preview、dev、insiders（Hermes 每天一个 canary，Cline 每天一个 nightly）；
 * 2) 大仓库里的子包版本：`@ai-sdk/xai@5.0.23`、`stagehand-python@4.2.0` 这种，一次发版能冒出几十条。子包的大版本（x.0.0）照收。
 * 只看前三个词里第一个带数字的词（版本号前常有「Release」或产品名：`Release v0.65.0-nightly.…`、`openclaw 2026.10.5-beta.1`）：
 * 「Preview: 新编辑器」「Gemini 4 Pro preview is here」这类正经公告不受影响；正式版本号（`v1.24.3`、`2.1.302`）照收。
 */
export function isReleaseNoise(title: string): boolean {
  // 渠道名写在括号里（「Visual Studio Code 1.146 (Insiders)」）
  if (/\((insiders?|nightly|canary)\)/i.test(title)) return true;
  const all = title.trim().split(/[\s:：]+/), words = all.slice(0, 3);
  // 不带版本号的构建渠道：以「nightly:」开头，或整条标题就三个词以内、其中一个是 nightly / canary（「Cua Spaces Nightly」）。
  // 不按「前三个词里出现」判：新闻标题里有「insider-turned-VC」「canary in the coal mine」这种说法
  if (/^(nightly|canary)\s*[:：]/i.test(title.trim()) || (all.length <= 3 && all.some((w) => /^(nightly|canary)$/i.test(w)))) return true;
  const head = words.find((w) => /\d/.test(w)) ?? '';
  if (!head) return false;
  // 按提交自动出的构建号（llama.cpp 的「b12111」）
  if (/^b\d{3,}$/i.test(head) && head === words[0]) return true;
  if (/(^|[^a-z])(canary|nightly|alpha|beta|rc|preview|dev|insiders?)([^a-z]|$)/i.test(head)) return true;
  const pkg = /^(@[\w.-]+\/)?[\w.-]+@v?(\d+)\.(\d+)\.(\d+)/i.exec(head);
  return Boolean(pkg && !(pkg[3] === '0' && pkg[4] === '0'));
}

/** 更新页 HTML → 条目列表。Atom / RSS 直接解析；Markdown 按标题；否则取带标题的块（h1/h2/h3 + 后续文本），按标题去重。 */
export async function extractEntries(url: string, body: string, base = url): Promise<FeedEntry[]> {
  const head = body.slice(0, 2000);
  if (head.includes('<feed') || head.includes('<rss')) return parseFeed(body);
  if (/\.md(\?|$)/.test(url) || (!head.includes('<') && /^#{1,3}\s/m.test(head))) return extractMarkdownEntries(url, body);
  if (head.trimStart().startsWith('{')) return extractJsonReleases(url, body);
  const byHeading = extractHeadingEntries(url, body, base);
  // 标题一条都拿不到（客户端渲染的页面）时才退回 JSON-LD；已能按标题解析的页面不换算法，条目 id 保持不变
  return byHeading.length ? byHeading : extractJsonLdPosts(url, body);
}

/** JSON 格式的更新页：{"releases":[{"version","date":"Sep 16","items":[{"category","text"}]}]}（如 tempo.new/changelog）。日期没有年份，按不晚于今天推断。 */
export function extractJsonReleases(url: string, body: string, now = new Date()): FeedEntry[] {
  let d: any;
  try { d = JSON.parse(body); } catch { return []; }
  const releases: any[] = Array.isArray(d?.releases) ? d.releases : [];
  return releases.slice(0, 80).map((r) => {
    const items: string[] = (Array.isArray(r.items) ? r.items : []).map((i: any) => String(i?.text ?? '')).filter(Boolean);
    const title = `${r.version ? `v${r.version}` : String(r.title ?? '')}${items[0] ? `：${items[0]}` : ''}`.slice(0, 300);
    return { id: sha1(url + '|' + String(r.version ?? r.title ?? title)).slice(0, 20), title, summary: items.join(' ').slice(0, 3000), link: url, published: yearless(String(r.date ?? ''), now)?.toISOString() ?? null };
  }).filter((e) => e.title.length >= 3);
}
function yearless(s: string, now: Date): Date | null {
  if (!s) return null;
  const withYear = /\d{4}/.test(s) ? new Date(s) : new Date(`${s} ${now.getUTCFullYear()} 00:00:00 UTC`);
  if (Number.isNaN(withYear.getTime())) return null;
  if (withYear.getTime() > now.getTime() + 86400_000) withYear.setUTCFullYear(withYear.getUTCFullYear() - 1);
  return withYear;
}

/** 页面里任意位置的 JSON-LD BlogPosting（含 Next.js 内嵌数据流里转义过的），取标题、摘要、链接、发布日期。 */
export function extractJsonLdPosts(url: string, body: string): FeedEntry[] {
  const text = body.replace(/\\"/g, '"');
  const out: FeedEntry[] = [];
  const seen = new Set<string>();
  const re = /"@type":"BlogPosting","headline":"((?:[^"\\]|\\.)*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) && out.length < 80) {
    const title = unescapeJson(m[1]).slice(0, 300);
    if (title.length < 3 || seen.has(title)) continue;
    seen.add(title);
    const tail = text.slice(m.index, m.index + 3000);
    const desc = /"description":"((?:[^"\\]|\\.)*)"/.exec(tail)?.[1] ?? '';
    const link = /"url":"(https?:[^"]+)"/.exec(tail)?.[1] ?? url;
    const date = /"datePublished":"([^"]+)"/.exec(tail)?.[1];
    const published = date && !Number.isNaN(new Date(date).getTime()) ? new Date(date).toISOString() : null;
    out.push({ id: sha1(url + '|' + title).slice(0, 20), title, summary: unescapeJson(desc).slice(0, 3000), link, published });
  }
  return out;
}
const unescapeJson = (s: string) => { try { return JSON.parse(`"${s}"`) as string; } catch { return s; } };

/** base 是补全相对链接用的地址（重定向后的最终地址）；条目 id 仍按 url 算。 */
function extractHeadingEntries(url: string, body: string, base = url): FeedEntry[] {
  const $ = cheerio.load(body);
  $('script, style, nav, footer, header, svg').remove();
  const out: FeedEntry[] = [];
  const seen = new Set<string>();
  $('h1, h2, h3').each((_, h) => {
    const title = $(h).text().replace(/\s+/g, ' ').trim().slice(0, 300);
    if (title.length < 6 || seen.has(title)) return;
    seen.add(title);
    const parts: string[] = [];
    let n = $(h).next();
    while (n.length && !['h1', 'h2', 'h3'].includes((n.prop('tagName') as string | undefined)?.toLowerCase() ?? '') && parts.length < 6) {
      parts.push(n.text().replace(/\s+/g, ' ').trim());
      n = n.next();
    }
    const a = $(h).find('a[href]').first();
    const parentA = a.length ? a : $(h).closest('a[href]');
    const link = absUrl(parentA.length ? String(parentA.attr('href')) : url, base);
    out.push({ id: sha1(url + '|' + title).slice(0, 20), title, summary: parts.join(' ').replace(/\s+/g, ' ').slice(0, 3000), link, published: null });
  });
  return out.slice(0, 80);
}

function wizstarSitemapEntries(xml: string): FeedEntry[] {
  const $ = cheerio.load(xml, { xml: true });
  return $('sitemapindex > sitemap, urlset > url').toArray().flatMap((node) => {
    const link = $(node).children('loc').text().trim();
    if (!/^https:\/\/(www\.)?wizstar\.com\//i.test(link)) return [];
    return [{ id: sha1(link).slice(0, 20), link, title: link, published: $(node).children('lastmod').text().trim() || null }];
  });
}

/** HTTP 200 的拦截页也不能建采集基线。 */
function deniedPage(html: string): boolean {
  const $ = cheerio.load(html);
  return /^(?:403\b|access denied\b|forbidden\b|just a moment\b|request blocked\b)/i.test($('title').first().text().trim())
    || /^(?:403\b|access denied\b|forbidden\b|request blocked\b)/i.test($('h1').first().text().trim());
}

@Injectable()
export class FreeSourcesService {
  constructor(private readonly store: StoreService, private readonly glasser: GlasserService, private readonly purse: PurseService) {}

  private async hnHits(q: string, f: Fetcher, days = 3, perPage = 50): Promise<any[]> {
    const since = Math.floor(Date.now() / 1000) - days * 86400;
    const hits: any[] = [];
    for (const tags of ['story', 'comment']) {
      const u = new URL(HN);
      u.searchParams.set('query', q); u.searchParams.set('tags', tags); u.searchParams.set('hitsPerPage', String(perPage)); u.searchParams.set('numericFilters', `created_at_i>${since}`);
      const r = await f(u.toString(), { 'User-Agent': UA });
      if (!r.ok) throw new Error(`HN ${r.status}`);
      for (const h of ((await r.json()).hits ?? []) as any[]) {
        const text = ['title', 'story_title', 'story_text', 'comment_text'].map((k) => String(h[k] ?? '')).join(' ').toLowerCase();
        if (text.includes(q.toLowerCase().split(' ')[0])) hits.push(h); // Algolia 是模糊搜索，要求首词命中
      }
    }
    return hits;
  }

  /** backfillDays：回灌，按 created_at_i 回看这么多天，每个查询最多 BACKFILL_FREE_CAP 条。 */
  async runHn(sources: Source[], f: Fetcher = defaultFetch, backfillDays?: number): Promise<Record<string, unknown>> {
    const run = newRunId('hn');
    const res: Record<string, any> = { run, sources: {} };
    for (const s of sources.filter((x) => x.type === 'hn_query')) {
      try {
        const hits = backfillDays ? (await this.hnHits(s.params.query, f, backfillDays, BACKFILL_FREE_CAP)).slice(0, BACKFILL_FREE_CAP) : await this.hnHits(s.params.query, f);
        const ms = hits.map((h) => ({ ...fromHn(h, s.product, s.params.query, run), source_id: s.id }));
        const [got, nw] = await this.store.upsertMentions(ms);
        await this.store.recordUsage({ provider: 'free', source: 'hn', brand: s.product, records: got, newRecords: nw, runId: `${run}:${s.id}`, costUsd: 0, sourceId: s.id, dataset: s.dataset });
        res.sources[s.id] = { got, new: nw };
      } catch (e) { res.sources[s.id] = { error: (e as Error).message.slice(0, 200) }; res.failed = (res.failed ?? 0) + 1; }
    }
    return res;
  }

  async runProductHunt(source: Source | undefined, f: Fetcher = defaultFetch): Promise<Record<string, unknown>> {
    if (!source) return { skipped: 'no source' };
    const run = newRunId('ph');
    const r = await f(PH_FEED, { 'User-Agent': UA });
    if (!r.ok) throw new Error(`Product Hunt ${r.status}`);
    // 只收 Wizstar 相关方向的新品：数字人、直播、视频生成、配音翻译
    const words = ['avatar', 'digital human', 'live stream', 'livestream', 'live commerce', 'video', 'lip sync', 'lipsync', 'dubbing', 'presenter', 'ugc', 'talking head', 'virtual host', 'ai host'];
    const ms: Mention[] = [];
    for (const e of phEntries(await parseFeed(await r.text()))) {
      const blob = `${e.title ?? ''} ${e.summary ?? ''}`.toLowerCase();
      if (words.some((w) => blob.includes(w))) ms.push({ ...fromFeedEntry(e, 'producthunt', '', '', 'longform', run, 'producthunt'), source_id: source.id });
    }
    const [got, nw] = await this.store.upsertMentions(ms);
    await this.store.recordUsage({ provider: 'free', source: 'producthunt', brand: '', records: got, newRecords: nw, runId: `${run}:${source.id}`, costUsd: 0, sourceId: source.id, dataset: source.dataset });
    return { run, got, new: nw };
  }

  private async fetchWizstarPage(url: string): Promise<Page> {
    const parsed = new URL(url);
    if (!['https://wizstar.com', 'https://www.wizstar.com'].includes(parsed.origin) || parsed.username || parsed.password) {
      throw new Error('Wizstar 官方页只允许无凭据的 wizstar.com HTTPS 地址');
    }
    const sitemap = parsed.pathname === '/sitemap.xml';
    const run = await this.glasser.client().run(WIZSTAR_SCRAPE.provider, WIZSTAR_SCRAPE.endpoint, {
      body: { url, browserRendering: !sitemap, blockResources: true, timeout: 45, super: false },
    });
    const fail = (message: string) => Object.assign(new Error(message), { charge: run.charge });
    if (!runOk(run)) throw fail(`Wizstar 官网页抓取失败：${run.status} ${run.http} ${run.error}`);
    const html = typeof run.output === 'string' ? run.output : unwrap(run.output).html;
    if (typeof html !== 'string' || !html.trimStart().startsWith('<')) throw fail('Wizstar 官网未返回 HTML');
    if (!sitemap && deniedPage(html)) throw fail('Wizstar 官网返回拦截页');
    let entries: FeedEntry[];
    try { entries = sitemap ? wizstarSitemapEntries(html) : await extractEntries(url, html); }
    catch (e) { throw fail(`Wizstar 官网解析失败：${(e as Error).message}`); }
    if (!entries.length) throw fail('Wizstar 官网未返回可用的公开条目');
    return { entries, charge: run.charge };
  }

  /** prev 带上次的 ETag / Last-Modified 时发条件请求；没变化返回 null。fetchUrl：实际请求的地址（回灌时改过时间窗的 Google News），条目 id 仍按 s.params.url 算。 */
  private async fetchPage(s: Source, f: Fetcher, prev?: PageState | null, fetchUrl = s.params.url): Promise<Page | null> {
    const url = s.params.url;
    if (isWizstarOfficialPage(s)) return this.fetchWizstarPage(url);
    const cond: Record<string, string> = {};
    if (prev?.etag) cond['If-None-Match'] = prev.etag;
    if (prev?.modified) cond['If-Modified-Since'] = prev.modified;
    const r = await f(fetchUrl, { 'User-Agent': s.type === 'feed' ? UA : BROWSER_UA, Accept: s.type === 'feed' ? 'application/atom+xml, application/rss+xml, application/xml, text/xml, */*' : 'text/html,*/*', ...cond });
    if (r.status === 304) return null;
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    // 条目 id 仍按配置的地址算（换了算法就会把整页当成新条目重收）；链接按最终地址补全
    const base = r.url || url;
    const entries = (await extractEntries(url, await r.text(), base)).map((e) => ({ ...e, link: e.link ? absUrl(e.link, base) : e.link }));
    return { entries, etag: r.headers?.get('etag') ?? undefined, modified: r.headers?.get('last-modified') ?? undefined };
  }
  private async fetchEntries(s: Source, f: Fetcher): Promise<FeedEntry[]> { return (await this.fetchPage(s, f))!.entries; }
  private toMentions(s: Source, entries: FeedEntry[], run: string): Mention[] {
    const platform = s.type === 'feed' ? 'feed' : 'changelog';
    const kind = s.type === 'feed' ? 'longform' : 'changelog';
    const community = s.params.url.replace(/^https?:\/\//, '').slice(0, 80);
    // 所有解析方式出来的链接都在这里补成绝对地址（订阅源、Markdown 也可能给相对链接）；没有链接的保持空，不拿订阅源地址顶替
    return entries.filter((e) => !isReleaseNoise(String(e.title ?? '')))
      .map((e) => ({ ...fromFeedEntry({ ...e, link: e.link ? absUrl(e.link, s.params.url) : e.link }, platform, s.product, s.params.url, kind, run, community), source_id: s.id }));
  }

  /**
   * 网页更新页 / 博客 / RSS：和上次条目 id 集合比对，新条目入库。首次只入最新 cap 条；之后每轮最多收 cap（没设则 PAGE_NEW_PER_RUN）条，多出来的只记为已见。
   * backfillDays：回灌，不发条件请求，Google News 的时间窗改成这么多天；收这么多天内自带日期的条目（不管见没见过，入库按 id 去重），每个源最多 BACKFILL_FREE_CAP 条。
   * 没有日期的 HTML 更新页条目判断不了是不是窗口内的，回灌时照常只收新出现的。
   */
  async runPages(sources: Source[], f: Fetcher = defaultFetch, backfillDays?: number): Promise<Record<string, unknown>> {
    const run = newRunId('pg');
    const res: Record<string, any> = { run, sources: {} };
    for (const s of sources.filter((x) => x.type === 'changelog' || x.type === 'feed')) {
      // 一个源出错只记到它自己头上，不能拖垮整轮
      const paid = isWizstarOfficialPage(s);
      let release: (() => void) | undefined;
      let charge = 0, recorded = false;
      const usage = (records: number, newRecords: number, costUsd: number) => this.store.recordUsage({
        provider: paid ? 'glasser' : 'free', source: paid ? `monid:${WIZSTAR_SCRAPE.provider}${WIZSTAR_SCRAPE.endpoint}` : s.type,
        brand: s.product, records, newRecords, runId: `${run}:${s.id}`, costUsd, sourceId: s.id, dataset: s.dataset,
      });
      try {
        if (paid) release = await this.purse.reserve(s.dataset, WIZSTAR_SCRAPE.price);
        const prev = await this.store.getState<PageState | null>('page_seen', s.params.url, null);
        const page = await this.fetchPage(s, f, backfillDays ? null : prev, backfillDays ? newsWindow(s.params.url, backfillDays) : s.params.url);
        if (!page) {
          await usage(0, 0, 0);
          res.sources[s.id] = { entries: 0, new: 0, not_modified: true };
          continue;
        }
        charge = page.charge ?? 0;
        const entries = page.entries;
        const ids = new Set(entries.map((e) => String(e.id)));
        const prevIds = new Set(prev?.ids ?? []);
        // 首次抓取只收自带日期的条目（RSS / Atom）；HTML / Markdown 更新页的条目没有日期，
        // 若按抓取时间入库会把几个月前的旧更新当成「今天发布」，所以首次只记为已见，之后新出现的才收（那时抓取时间≈发布时间）
        const tooOld = (e: FeedEntry) => { const t = Date.parse(String(e.published || e.updated || '')); return Number.isFinite(t) && t < Date.now() - PAGE_MAX_AGE_DAYS * 86400_000; };
        // 预发布与子包版本先剔掉再按上限截：否则一天几十条 canary 会把上限占满，真正的正式版反而被记成「已见」漏掉
        const usable = entries.filter((e) => !isReleaseNoise(String(e.title ?? '')));
        const inWindow = (e: FeedEntry) => { const t = Date.parse(String(e.published || e.updated || '')); return Number.isFinite(t) && t >= Date.now() - (backfillDays ?? 0) * 86400_000; };
        const fresh = backfillDays ? usable.filter((e) => inWindow(e) || (prev && !prevIds.has(String(e.id)) && !(e.published || e.updated))).slice(0, Math.max(s.cap, BACKFILL_FREE_CAP))
          : prev ? usable.filter((e) => !prevIds.has(String(e.id)) && !tooOld(e)).slice(0, s.cap || PAGE_NEW_PER_RUN) : usable.filter((e) => (e.published || e.updated) && !tooOld(e)).slice(0, s.cap || 10);
        const [got, nw] = await this.store.upsertMentions(this.toMentions(s, fresh, run));
        await usage(got, nw, charge);
        recorded = true;
        await this.store.setState('page_seen', s.params.url, { ids: [...new Set([...ids, ...prevIds])].sort().slice(-3000), etag: page.etag, modified: page.modified });
        res.sources[s.id] = { entries: entries.length, new: nw, baseline: !prev };
      } catch (e) {
        if (e instanceof BudgetStop) { res.sources[s.id] = `skipped: ${e.message}`; continue; }
        const cost = charge || Number((e as { charge?: number }).charge ?? 0);
        if (paid && !recorded && cost > 0) await usage(0, 0, cost);
        res.sources[s.id] = { error: String((e as Error).message ?? e).slice(0, 200) };
        res.failed = (res.failed ?? 0) + 1;
      } finally { release?.(); }
    }
    return res;
  }

  /** 试抓不写内容；付费官网试抓只记费用。 */
  async sample(s: Source, cap = 10, f: Fetcher = defaultFetch): Promise<Mention[]> {
    if (s.type === 'hn_query') return (await this.hnHits(s.params.query, f, 30)).slice(0, cap).map((h) => fromHn(h, s.product, s.params.query, 'sample'));
    if (s.type === 'producthunt') { const r = await f(PH_FEED, { 'User-Agent': UA }); if (!r.ok) throw new Error(`Product Hunt ${r.status}`); return phEntries(await parseFeed(await r.text())).slice(0, cap).map((e) => fromFeedEntry(e, 'producthunt', '', '', 'longform', 'sample', 'producthunt')); }
    if (isWizstarOfficialPage(s)) {
      const release = await this.purse.reserve(s.dataset, WIZSTAR_SCRAPE.price);
      let charge = 0, count = 0;
      try {
        const page = await this.fetchWizstarPage(s.params.url);
        charge = page.charge ?? 0;
        const items = this.toMentions(s, page.entries.slice(0, cap), 'sample');
        count = items.length;
        return items;
      } catch (e) {
        charge ||= Number((e as { charge?: number }).charge ?? 0);
        throw e;
      } finally {
        try {
          if (charge > 0) await this.store.recordUsage({ provider: 'glasser', source: 'sample', brand: s.product, records: count, newRecords: 0, runId: newRunId('sample'), costUsd: charge, dataset: s.dataset });
        } finally { release(); }
      }
    }
    if (s.type === 'changelog' || s.type === 'feed') return this.toMentions(s, (await this.fetchEntries(s, f)).slice(0, cap), 'sample');
    throw new Error(`不支持试抓 ${s.type}`);
  }
}
