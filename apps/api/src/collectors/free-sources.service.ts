// 免费来源：Hacker News（Algolia）、Product Hunt（Atom）、竞品官网更新日志（HTML / Atom 逐日对比）。全部从 AWS 直连实测可达。
import { Injectable } from '@nestjs/common';
import * as cheerio from 'cheerio';
import Parser from 'rss-parser';
import { BrandsService } from '../brands/brands.service';
import { newRunId, sha1 } from '../common/util';
import { fromFeedEntry, fromHn, type FeedEntry } from '../mentions/normalize';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';

const UA = 'medo-radar/0.1 (+https://medo.dev; internal product research)';
const BROWSER_UA = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/128 Safari/537.36';
const HN = 'https://hn.algolia.com/api/v1/search_by_date';
const PH_FEED = 'https://www.producthunt.com/feed';
const parser = new Parser({ customFields: { item: [['summary', 'summary'], ['content', 'content_text'], ['id', 'id'], ['updated', 'updated'], ['author', 'author']] } });

export type Fetcher = (url: string, headers?: Record<string, string>) => Promise<{ ok: boolean; status: number; text: () => Promise<string>; json: () => Promise<any> }>;
const defaultFetch: Fetcher = (url, headers = {}) => fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(40_000) });

async function parseFeed(xml: string): Promise<FeedEntry[]> {
  const feed = await parser.parseString(xml);
  return (feed.items ?? []).map((e: any) => ({
    id: e.id || e.guid || e.link, link: e.link, title: e.title ?? '', summary: e.summary ?? e.contentSnippet ?? e.content ?? '',
    author: typeof e.author === 'string' ? e.author : e.creator ?? '', published: e.pubDate ?? e.isoDate ?? null, updated: e.updated ?? null,
  }));
}

/** 更新页 HTML → 条目列表。Atom 直接解析；否则取带标题的块（h1/h2/h3 + 后续文本），按标题去重。 */
export async function extractEntries(url: string, html: string): Promise<FeedEntry[]> {
  const head = html.slice(0, 2000);
  if (head.includes('<feed') || head.includes('<rss')) return parseFeed(html);
  const $ = cheerio.load(html);
  $('script, style, nav, footer, header, svg').remove();
  const out: FeedEntry[] = [];
  const seen = new Set<string>();
  const origin = /https?:\/\/[^/]+/.exec(url)?.[0] ?? '';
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
    let link = parentA.length ? String(parentA.attr('href')) : url;
    if (link.startsWith('/')) link = origin + link;
    out.push({ id: sha1(url + '|' + title).slice(0, 20), title, summary: parts.join(' ').replace(/\s+/g, ' ').slice(0, 3000), link, published: null });
  });
  return out.slice(0, 80);
}

@Injectable()
export class FreeSourcesService {
  constructor(private readonly store: StoreService, private readonly brands: BrandsService) {}

  async runHn(f: Fetcher = defaultFetch): Promise<Record<string, unknown>> {
    const run = newRunId('hn');
    const res: Record<string, any> = { run, brands: {} };
    const since = Math.floor(Date.now() / 1000) - 3 * 86400;
    for (const br of await this.brands.brands()) {
      const q = br.hn_query || br.name;
      const ms: Mention[] = [];
      for (const tags of ['story', 'comment']) {
        const u = new URL(HN);
        u.searchParams.set('query', q); u.searchParams.set('tags', tags); u.searchParams.set('hitsPerPage', '50'); u.searchParams.set('numericFilters', `created_at_i>${since}`);
        const r = await f(u.toString(), { 'User-Agent': UA });
        if (!r.ok) throw new Error(`HN ${r.status}`);
        for (const h of ((await r.json()).hits ?? []) as any[]) {
          const text = ['title', 'story_title', 'story_text', 'comment_text'].map((k) => String(h[k] ?? '')).join(' ').toLowerCase();
          if (text.includes(q.toLowerCase().split(' ')[0])) ms.push(fromHn(h, br.name, q, run)); // Algolia 是模糊搜索，要求首词命中
        }
      }
      const [got, nw] = await this.store.upsertMentions(ms);
      await this.store.recordUsage('free', 'hn', br.name, got, nw, run, 0);
      res.brands[br.name] = { got, new: nw };
    }
    return res;
  }

  async runProductHunt(f: Fetcher = defaultFetch): Promise<Record<string, unknown>> {
    const run = newRunId('ph');
    const r = await f(PH_FEED, { 'User-Agent': UA });
    if (!r.ok) throw new Error(`Product Hunt ${r.status}`);
    const words = ['ai', 'app builder', 'vibe', 'no-code', 'agent', 'build', 'generate', 'website'];
    const ms: Mention[] = [];
    for (const e of await parseFeed(await r.text())) {
      const blob = `${e.title ?? ''} ${e.summary ?? ''}`.toLowerCase();
      if (words.some((w) => blob.includes(w))) ms.push(fromFeedEntry(e, 'producthunt', '', '', 'longform', run, 'producthunt'));
    }
    const [got, nw] = await this.store.upsertMentions(ms);
    await this.store.recordUsage('free', 'producthunt', '', got, nw, run, 0);
    return { run, got, new: nw };
  }

  /** 逐页抓取，和上次条目 id 集合比对；新条目入库为 kind=changelog。首次运行只建基线不入库。 */
  async runChangelogs(f: Fetcher = defaultFetch): Promise<Record<string, unknown>> {
    const run = newRunId('cl');
    const res: Record<string, any> = { run, pages: {} };
    for (const br of await this.brands.brands()) {
      for (const url of br.changelog_urls ?? []) {
        let html: string;
        try {
          const r = await f(url, { 'User-Agent': BROWSER_UA });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          html = await r.text();
        } catch (e) { res.pages[url] = `error: ${(e as Error).message}`; continue; }
        const entries = await extractEntries(url, html);
        const ids = new Set(entries.map((e) => String(e.id)));
        const prev = await this.store.getState<{ ids: string[] } | null>('changelog_seen', url, null);
        if (!prev) { await this.store.setState('changelog_seen', url, { ids: [...ids].sort() }); res.pages[url] = { baseline: ids.size }; continue; }
        const prevIds = new Set(prev.ids ?? []);
        const ms = entries.filter((e) => !prevIds.has(String(e.id))).map((e) => fromFeedEntry(e, 'changelog', br.name, url, 'changelog', run, url.replace(/^https?:\/\//, '').slice(0, 80)));
        const [got, nw] = await this.store.upsertMentions(ms);
        await this.store.recordUsage('free', 'changelog', br.name, got, nw, run, 0);
        await this.store.setState('changelog_seen', url, { ids: [...new Set([...ids, ...prevIds])].sort().slice(-2000) });
        res.pages[url] = { entries: entries.length, new: nw };
      }
    }
    return res;
  }
}
