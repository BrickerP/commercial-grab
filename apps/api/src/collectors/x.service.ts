// X 官方 API v2：用户提及（search/recent）与官号动态（from:）。
// 预算规则：MeDo 自有词每小时一次不设上限（since_id 只取新帖）；竞品每天一次每品牌 x_daily_cap 条 -is:reply；
// 官号 from:handle 全抓；月度累计到 competitor_stop_usd 后只抓 MeDo。每条读取按 x_price_per_post 记账。
import { Inject, Injectable } from '@nestjs/common';
import { BrandsService } from '../brands/brands.service';
import { newRunId } from '../common/util';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { fromXTweet } from '../mentions/normalize';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';

const BASE = 'https://api.x.com/2';
const FIELDS = { 'tweet.fields': 'created_at,public_metrics,lang,author_id,referenced_tweets,conversation_id', expansions: 'author_id', 'user.fields': 'username,public_metrics' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface XApi {
  search(query: string, maxResults: number, sinceId?: string, nextToken?: string): Promise<any>;
  count(query: string): Promise<number>;
}

export class XClient implements XApi {
  constructor(private readonly bearer: string) {
    if (!bearer) throw new Error('缺 MEDO_X_BEARER');
  }
  private async get(path: string, params: Record<string, string>) {
    const u = new URL(BASE + path);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return fetch(u, { headers: { Authorization: `Bearer ${this.bearer}` }, signal: AbortSignal.timeout(30_000) });
  }
  async search(query: string, maxResults = 100, sinceId?: string, nextToken?: string): Promise<any> {
    const params: Record<string, string> = { query, max_results: String(Math.max(10, Math.min(100, maxResults))), ...FIELDS };
    if (sinceId) params.since_id = sinceId;
    if (nextToken) params.next_token = nextToken;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await this.get('/tweets/search/recent', params);
      if (r.status === 429) { await sleep(15_000 * (attempt + 1)); continue; }
      if (!r.ok) throw new Error(`X API ${r.status}: ${(await r.text()).slice(0, 200)}`);
      return r.json();
    }
    throw new Error('X API 限流，重试 3 次仍失败');
  }
  async count(query: string): Promise<number> {
    const r = await this.get('/tweets/counts/recent', { query, granularity: 'day' });
    if (!r.ok) throw new Error(`X API ${r.status}`);
    return Number((((await r.json()) as any).meta ?? {}).total_tweet_count ?? 0);
  }
}

@Injectable()
export class XService {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig, private readonly store: StoreService, private readonly brands: BrandsService) {}
  client(): XApi { return new XClient(this.cfg.MEDO_X_BEARER); }

  /** 按 cap 拉取；cap=0 表示不限（仍受 since_id 限制）。 */
  private async pull(client: XApi, query: string, brand: string, keyword: string, kind: string, cap: number, sinceId: string | undefined, run: string): Promise<[Mention[], string | undefined]> {
    const out: Mention[] = [];
    let token: string | undefined;
    let newest: string | undefined;
    for (;;) {
      const want = cap === 0 ? 100 : Math.min(100, cap - out.length);
      if (want <= 0) break;
      const data = await client.search(query, want, sinceId, token);
      const users: Record<string, any> = Object.fromEntries(((data.includes ?? {}).users ?? []).map((u: any) => [u.id, u]));
      for (const t of data.data ?? []) out.push(fromXTweet(t, users, brand, keyword, kind, run));
      const meta = data.meta ?? {};
      newest = newest ?? meta.newest_id;
      token = meta.next_token;
      if (!token || (cap && out.length >= cap) || !(data.data ?? []).length) break;
    }
    return [cap ? out.slice(0, cap) : out, newest];
  }

  /** hourly=true 只跑 x_hourly 品牌（MeDo）；false 跑每日一次的竞品。 */
  async runMentions(hourly: boolean, client: XApi = this.client()): Promise<Record<string, unknown>> {
    const b = await this.brands.budget();
    const run = newRunId('x');
    const spent = await this.store.monthSpend();
    const stop = spent >= Number(b.competitor_stop_usd);
    const result: Record<string, any> = { run, brands: {}, month_spend_before: Math.round(spent * 1000) / 1000, competitors_stopped: stop };
    for (const br of await this.brands.brands()) {
      if (Boolean(br.x_hourly) !== hourly) continue;
      if (stop && !br.is_own) { result.brands[br.name] = 'skipped: budget'; continue; }
      const cursor = await this.store.getState<{ since_id?: string }>('x_cursor', br.name, {});
      const query = `${br.x_query} -is:retweet` + (br.is_own ? '' : ' -is:reply');
      const cap = br.is_own ? 0 : Number(br.x_daily_cap || b.x_competitor_daily_cap);
      const [ms, newest] = await this.pull(client, query, br.name, br.x_query, 'mention', cap, cursor.since_id, run);
      const [got, nw] = await this.store.upsertMentions(ms);
      await this.store.recordUsage('x_api', 'x_mentions', br.name, got, nw, run, got * Number(b.x_price_per_post));
      if (newest) await this.store.setState('x_cursor', br.name, { since_id: newest });
      result.brands[br.name] = { got, new: nw };
    }
    return result;
  }

  async runOfficial(client: XApi = this.client()): Promise<Record<string, unknown>> {
    const b = await this.brands.budget();
    const run = newRunId('xo');
    const result: Record<string, any> = { run, accounts: {} };
    for (const br of await this.brands.brands()) {
      for (const handle of br.x_official ?? []) {
        const cursor = await this.store.getState<{ since_id?: string }>('x_official_cursor', handle, {});
        const [ms, newest] = await this.pull(client, `from:${handle} -is:retweet -is:reply`, br.name, `from:${handle}`, 'official', 100, cursor.since_id, run);
        const [got, nw] = await this.store.upsertMentions(ms);
        await this.store.recordUsage('x_api', 'x_official', br.name, got, nw, run, got * Number(b.x_price_per_post));
        if (newest) await this.store.setState('x_official_cursor', handle, { since_id: newest });
        result.accounts[handle] = { got, new: nw };
      }
    }
    return result;
  }

  async counts(client: XApi = this.client()): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const br of await this.brands.brands()) out[br.name] = await client.count(`${br.x_query} -is:retweet`);
    return out;
  }
}
