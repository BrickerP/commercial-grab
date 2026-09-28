// X 官方 API v2：按策略里的信息源跑。x_search = search/recent（游标 since_id 只取新帖）；x_account = from:handle 官号动态。
// 预算规则：自家产品的源不设上限；其它源每次最多 cap 条（X 不支持按互动过滤，只能按时间取最新）；
// 月度累计到 competitor_stop_usd 后只跑自家产品的源。每条读取按 x_price_per_post 记账。
// 不设上限的源首次跑（还没有游标）只取最近 24 小时，避免把 7 天存量按条全买一遍。
import { Inject, Injectable } from '@nestjs/common';
import type { Source } from '@medo-radar/shared';
import { newRunId } from '../common/util';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { fromXTweet } from '../mentions/normalize';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';
import { StrategyService } from '../strategy/strategy.service';

const BASE = 'https://api.x.com/2';
const FIELDS = { 'tweet.fields': 'created_at,public_metrics,lang,author_id,referenced_tweets,conversation_id,in_reply_to_user_id', expansions: 'author_id', 'user.fields': 'username,public_metrics' };
/** X 的 search/recent 只覆盖 7 天：比这个再老的 since_id 会被接口按 400 拒掉 */
export const SEARCH_WINDOW_HOURS = 7 * 24;
/**
 * 推文 id 是 snowflake，高位就是毫秒时间戳。源安静超过 7 天后，存下来的 since_id 会掉出检索窗口，
 * X 直接返回 400（`'since_id' must be a tweet id created after ...`），这个源就再也抓不到东西
 * （2026-09-28 实测 @ManusAI 官号源连错 5 轮）。留 2 小时余量，过期就当没有游标。
 */
export function staleSinceId(id: string, now = Date.now()): boolean {
  if (!/^\d+$/.test(id)) return true;
  const ms = Number(BigInt(id) >> 22n) + 1288834974657;
  return !Number.isFinite(ms) || ms < now - (SEARCH_WINDOW_HOURS - 2) * 3600_000;
}
/** 不设上限的源首跑回看多久 */
export const FIRST_RUN_HOURS = 24;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface XApi {
  search(query: string, maxResults: number, sinceId?: string, nextToken?: string, startTime?: string): Promise<any>;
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
  async search(query: string, maxResults = 100, sinceId?: string, nextToken?: string, startTime?: string): Promise<any> {
    const params: Record<string, string> = { query, max_results: String(Math.max(10, Math.min(100, maxResults))), ...FIELDS };
    if (sinceId) params.since_id = sinceId;
    if (nextToken) params.next_token = nextToken;
    if (startTime && !sinceId) params.start_time = startTime;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await this.get('/tweets/search/recent', params);
      if (r.status === 429) { await sleep(15_000 * (attempt + 1)); continue; }
      if (!r.ok) {
        const body = (await r.text()).slice(0, 400);
        // 兜底：游标掉出检索窗口时去掉它重试一次，否则这个源会一直卡在 400
        if (r.status === 400 && params.since_id && body.includes('since_id')) { delete params.since_id; continue; }
        throw new Error(`X API ${r.status}: ${body.slice(0, 200)}`);
      }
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

/**
 * 官号源不再用 `-is:reply` 过滤：官方公告经常是一串线程，第二条起都算 reply，整串会被丢掉
 * （2026-09-21 实测 @ManusAI 7 天内唯一一条动态就是这样丢的）。改为取回来之后用 isOwnThread 只留自己的线程。
 */
export function xQuery(s: Source, own: boolean): string {
  const base = s.params.query ? s.params.query.trim() : `from:${s.params.handle} -is:retweet`;
  // 源自己的查询整体裹一层括号：不裹的话追加的过滤器只绑最后一个 OR 分支
  // （`a OR b -is:retweet` ≡ `a OR (b AND 非转推)`，含 a 的转推照样进来）
  let q = `(${base})`;
  if (!base.includes('-is:retweet')) q += ' -is:retweet';
  if (!own && s.type === 'x_search' && !base.includes('-is:reply')) q += ' -is:reply';
  return q;
}

/**
 * 官号源保留：原创帖，以及回复自己的线程续帖；回复别人的（客服答疑、互动）不要。
 * 判据是 in_reply_to_user_id == author_id。不用展开父帖来比作者：官方线程的父帖常常取不回来
 * （2026-09-20 实测 @ManusAI 的续帖父帖返回 resource-not-found），那样续帖会被误判成回复别人。
 */
export function isOwnThread(t: { author_id?: string; in_reply_to_user_id?: string; referenced_tweets?: { type: string; id: string }[] }): boolean {
  const replied = (t.referenced_tweets ?? []).find((r) => r.type === 'replied_to');
  if (!replied) return true;
  return Boolean(t.author_id && t.in_reply_to_user_id === t.author_id);
}

@Injectable()
export class XService {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig, private readonly store: StoreService, private readonly strategy: StrategyService) {}
  client(): XApi { return new XClient(this.cfg.MEDO_X_BEARER); }

  /** 按 cap 拉取；cap=0 表示不限（仍受 since_id 限制）。 */
  private async pull(client: XApi, query: string, s: Source, kind: string, cap: number, sinceId: string | undefined, run: string): Promise<[Mention[], string | undefined]> {
    const out: Mention[] = [];
    let token: string | undefined;
    let newest: string | undefined;
    const since = sinceId && !staleSinceId(sinceId) ? sinceId : undefined;
    // 游标过期时按首跑处理：不限量的源回看 FIRST_RUN_HOURS，限量的源直接取最新 cap 条（重复的靠去重挡住）
    const startTime = !since && cap === 0 ? new Date(Date.now() - FIRST_RUN_HOURS * 3600_000).toISOString() : undefined;
    for (;;) {
      const want = cap === 0 ? 100 : Math.min(100, cap - out.length);
      if (want <= 0) break;
      const data = await client.search(query, want, since, token, startTime);
      const users: Record<string, any> = Object.fromEntries(((data.includes ?? {}).users ?? []).map((u: any) => [u.id, u]));
      for (const t of data.data ?? []) {
        if (s.type === 'x_account' && !isOwnThread(t)) continue;   // 回复别人的不算官方动态
        out.push({ ...fromXTweet(t, users, s.product, query, kind, run), source_id: s.id });
      }
      const meta = data.meta ?? {};
      newest = newest ?? meta.newest_id;
      token = meta.next_token;
      if (!token || (cap && out.length >= cap) || !(data.data ?? []).length) break;
    }
    return [cap ? out.slice(0, cap) : out, newest];
  }

  async runSources(sources: Source[], client: XApi = this.client()): Promise<Record<string, unknown>> {
    const b = await this.strategy.budget();
    const own = (await this.strategy.ownProduct())?.name ?? '';
    const run = newRunId('x');
    const spent = await this.store.monthSpend();
    const cap = Number(b.monthly_cap_usd || 0);
    // 到 competitor_stop_usd 只留自家产品的源；到月度总预算（cap>0 时）同样只留自家
    const stop = spent >= Number(b.competitor_stop_usd) || (cap > 0 && spent >= cap);
    const result: Record<string, any> = { run, sources: {}, month_spend_before: Math.round(spent * 1000) / 1000, competitors_stopped: stop };
    for (const s of sources.filter((x) => x.type === 'x_search' || x.type === 'x_account')) {
      const isOwn = Boolean(own) && s.product === own;
      if (stop && !isOwn) { result.sources[s.id] = 'skipped: budget'; continue; }
      const scope = s.type === 'x_account' ? 'x_official_cursor' : 'x_cursor';
      const cursor = await this.store.getState<{ since_id?: string }>(scope, s.id, {});
      const cap = isOwn && s.type === 'x_search' ? 0 : Number(s.cap || 60);
      try {
        const [ms, newest] = await this.pull(client, xQuery(s, isOwn), s, s.type === 'x_account' ? 'official' : 'mention', cap, cursor.since_id, run);
        const [got, nw] = await this.store.upsertMentions(ms);
        await this.store.recordUsage('x_api', s.type, s.product, got, nw, `${run}:${s.id}`, got * Number(b.x_price_per_post), s.id);
        if (newest) await this.store.setState(scope, s.id, { since_id: newest });
        result.sources[s.id] = { got, new: nw };
      } catch (e) { result.sources[s.id] = { error: (e as Error).message.slice(0, 200) }; result.failed = (result.failed ?? 0) + 1; }
    }
    return result;
  }

  /** 试抓：不写库、不动游标，最多 cap 条。 */
  async sample(s: Source, cap = 10, client: XApi = this.client()): Promise<Mention[]> {
    const [ms] = await this.pull(client, xQuery(s, false), s, s.type === 'x_account' ? 'official' : 'mention', Math.min(100, cap), undefined, 'sample');
    return ms;
  }

  async counts(client: XApi = this.client()): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const s of await this.strategy.sources()) if (s.type === 'x_search') out[s.id] = await client.count(xQuery(s, false));
    return out;
  }
}
