// X：经 Monid 抓。x_search = 关键词搜索（AnyAPI twitter.search，按最新排序）；x_account = 官号 / 博主时间线（AnyAPI twitter.user_posts，ScrapeCreators 备用）。
// 两类都按页计费（一页约 20 条，单价约 $0.0005），没有 since_id 参数，所以游标是「已入库的最新帖子 id」：从最新一页往回翻，翻到不比游标新的帖子就停。
// 预算规则：自家产品的源不限量（最多翻 OWN_MAX_PAGES 页）；其它源每轮最多翻「当日额度 / 每页条数」页（额度由预算分配器按真实新增量算，见 sources/source-rules）。
// 当日 Monid 花费到 glasser_daily_usd、或产品情报当月累计到 competitor_stop_usd / monthly_cap_usd 后只跑自家产品的源。费用按 Run 实收记账。
import { Injectable } from '@nestjs/common';
import { DATASET_DAILY_BUDGET_KEY, DATASET_MONTHLY_BUDGET_KEY, isBloggerSource, type Source } from '@medo-radar/shared';
import { esc, newRunId } from '../common/util';
import { fromXPost, xPostsFromAnyApi, xPostsFromScrapeCreators, type XPost } from '../mentions/normalize';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';
import { isUnlimited } from '../sources/source-rules';
import { BudgetStop, CALL_RESERVE_USD, PurseService } from '../sources/purse.service';
import { classifyError, failureSummary, type EndpointFailureKind } from '../sources/endpoint-health';
import { EndpointHealthService } from '../sources/endpoint-health.service';
import { sharedPages } from './source-payment';
import { StrategyService } from '../strategy/strategy.service';
import { ChainError, isEndpointCooling, MonidService, runChain, unwrap, type MonidApi, type Step } from './monid-client';

/** AnyAPI 自动选路默认只按最低有价档预留，最低费率上调时会拒单；允许到目录下一档。 */
const X_SEARCH_MAX_COST_USD = 0.00046;
/** 一页大约多少条：AnyAPI 两个端点默认都是 20 */
export const X_PAGE = 20;
/** 竞品与领域的源一轮最多翻几页 */
export const MAX_PAGES = 5;
/** 自家产品的源每小时跑，不限量，但也封个顶 */
export const OWN_MAX_PAGES = 10;
/** 没有游标时回看多久：关键词搜索 24 小时，官号 2 天，行业博主 7 天（周报的「博主观点」要有上一整周） */
export const FIRST_RUN_HOURS = 24;
export const ACCOUNT_FIRST_DAYS = 2;
export const BLOGGER_FIRST_DAYS = 7;
/** 回灌一个源最多翻几页（约 200 条） */
export const BACKFILL_PAGES = 10;

/** 帖子 id 是 snowflake，按数值比新旧 */
export const newer = (a: string, b: string | undefined) => !b || (/^\d+$/.test(a) && /^\d+$/.test(b) && BigInt(a) > BigInt(b));

/**
 * 源自己的查询整体裹一层括号：不裹的话追加的过滤器只绑最后一个 OR 分支（`a OR b -is:retweet` ≡ `a OR (b AND 非转推)`）。
 * 产品情报过滤一般互动。线索源保留回复中的第一方问题和工具替换请求。
 */
export function xQuery(s: Source, own: boolean): string {
  const base = s.params.query ? s.params.query.trim() : `from:${s.params.handle} -is:retweet`;
  let q = `(${base})`;
  if (!base.includes('-is:retweet')) q += ' -is:retweet';
  if (!own && s.dataset !== 'leads' && s.type === 'x_search' && !base.includes('-is:reply')) q += ' -is:reply';
  return q;
}

/**
 * 官号与博主只留原创帖和自己的线程续帖；转推（别人的内容）与回复别人的（客服答疑、互动）不要。
 * 有 inReplyToUserId 时直接和作者比；AnyAPI 的时间线不给它，就看续帖所在的会话是不是这个账号自己发起的（ownIds 里有会话根帖）。
 */
export function keepAccountPost(p: XPost, ownIds: Set<string>): boolean {
  if (p.isRetweet) return false;
  if (!p.isReply) return true;
  if (p.inReplyToUserId) return p.inReplyToUserId === p.authorId;
  return Boolean(p.conversationId) && p.conversationId !== p.id && ownIds.has(p.conversationId);
}

export function accountSteps(handle: string, cursor?: string): Step[] {
  const h = handle.replace(/^@/, '');
  const steps: Step[] = [{ provider: 'anyapi', endpoint: '/twitter.user_posts', input: { handle: h, ...(cursor ? { cursor } : {}) } }];
  // ScrapeCreators 只有第一页（不分页）：AnyAPI 整页失败时至少把最新的那批拿回来
  if (!cursor) steps.push({ provider: 'scrapecreators', endpoint: '/twitter/user-tweets', input: { handle: h, trim: true } });
  return steps;
}
export function searchSteps(query: string, cursor?: string): Step[] {
  return [{ provider: 'anyapi', endpoint: '/twitter.search', input: { query, queryType: 'Latest', max_cost_usd: X_SEARCH_MAX_COST_USD, ...(cursor ? { cursor } : {}) } }];
}

type Page = { receipt: string; posts: XPost[]; next?: string; charge: number; via: string };

@Injectable()
export class XService {
  constructor(private readonly store: StoreService, private readonly strategy: StrategyService, private readonly monid: MonidService, private readonly purse: PurseService, private readonly endpointHealth: EndpointHealthService) {}

  private async page(api: MonidApi, s: Source, query: string, cursor?: string): Promise<Page> {
    const handle = String(s.params.handle ?? '').replace(/^@/, '');
    const r = await runChain(api, s.type === 'x_account' ? accountSteps(handle, cursor) : searchSteps(query, cursor));
    if (r.step.provider === 'scrapecreators') return { receipt: r.run.id, posts: xPostsFromScrapeCreators((r.run.output ?? {}) as Record<string, any>, handle), charge: r.charge, via: r.step.provider };
    const data = unwrap(r.run.output);
    return { receipt: r.run.id, posts: xPostsFromAnyApi(data, handle), next: data.nextCursor ? String(data.nextCursor) : undefined, charge: r.charge, via: r.step.provider };
  }

  /**
   * 从最新一页往回翻：翻到不比游标新（或早于首跑回看起点）的帖子、没有下一页、或页数用完就停。置顶帖不参与判断（它常常是很久以前的）。
   * 返回 [新帖子, 实际拿回的条数, 总费用, 用到的服务商]。部分页失败时，已经拿到的照常返回，费用一并带上。
   */
  async pull(api: MonidApi, s: Source, query: string, maxPages: number, cursorId: string | undefined, since: Date | undefined, task?: string): Promise<{ posts: XPost[]; fetched: number; charge: number; via: string[]; error?: string; failure_kind?: EndpointFailureKind }> {
    const posts: XPost[] = [];
    let charge = 0, fetched = 0, cursor: string | undefined;
    const via = new Set<string>();
    for (let i = 0; i < maxPages; i++) {
      let pg: Page;
      try { pg = await this.page(api, s, query, cursor); } catch (e) {
        charge += e instanceof ChainError ? e.charge : 0;
        if (!posts.length) throw Object.assign(e as Error, { charge });
        return { posts, fetched, charge, via: [...via], error: (e as Error).message.slice(0, 200), failure_kind: classifyError(e).kind };
      }
      charge += pg.charge; fetched += pg.posts.length; via.add(pg.via);
      if (task) {
        const input = pg.posts.map((p, rank) => ({
          post: { ...fromXPost(p, s.product, query, 'mention', task), source_id: s.id, published_at: p.createdAt ?? new Date(0) },
          rank: rank + 1,
        }));
        await this.store.recordHits(input, pg.receipt);
        await this.store.setState('source_page', task + ':' + s.id + ':' + i, { source: s.id, run: pg.receipt, rank: i + 1,
          via: pg.via, records: input.length, amount: pg.charge, next: !!pg.next });
      }
      let reachedOld = false;
      for (const p of pg.posts) {
        const fresh = newer(p.id, cursorId) && (!since || !p.createdAt || p.createdAt >= since);
        if (fresh) posts.push(p);
        else if (!p.isPinned) reachedOld = true;
      }
      if (reachedOld || !pg.next || !pg.posts.length) break;
      cursor = pg.next;
    }
    return { posts, fetched, charge, via: [...via] };
  }

  /** 会话根帖是不是这个账号自己发的：本批里有，或者库里有这个账号的这条帖子。 */
  private async ownConversationIds(handle: string, posts: XPost[]): Promise<Set<string>> {
    const ids = new Set(posts.filter((p) => !p.isReply).map((p) => p.id));
    const ask = [...new Set(posts.filter((p) => p.isReply && p.conversationId && !ids.has(p.conversationId)).map((p) => p.conversationId))];
    if (ask.length) {
      const rows = await this.store.db.query<{ external_id: string }>(`SELECT DISTINCT external_id FROM ${this.store.d}.mentions
        WHERE platform = 'x' AND lower(author) = '${esc(handle.toLowerCase())}' AND external_id IN (${ask.map((x) => `'${esc(x)}'`).join(',')})`);
      for (const r of rows) ids.add(r.external_id);
    }
    return ids;
  }

  /**
   * quota：源 id → 这一轮最多取几条（预算分配器给的当日额度），按页数折算；没给的用源自己的上限，再没有就一页。
   * backfillDays：回灌，不看游标，从最新往回翻到这么多天前（关键词搜索另加 since:），最多 BACKFILL_PAGES 页。
   */
  async runSources(sources: Source[], api: MonidApi = this.monid.client(), quota: Record<string, number> = {}, now = new Date(), backfillDays?: number): Promise<Record<string, unknown>> {
    const b = await this.strategy.budget();
    const own = (await this.strategy.ownProduct())?.name ?? '';
    const run = newRunId('x');
    // 月度闸门只看产品情报自己的当月花费（含模型费）：别的数据集花多少都不挤占这里
    const spent = await this.store.monthSpend({ dataset: 'product_intel' });
    const cap = Number(b[DATASET_MONTHLY_BUDGET_KEY.product_intel] || 0);
    const stop = (!isUnlimited(b.competitor_stop_usd) && spent >= Number(b.competitor_stop_usd)) || (cap > 0 && spent >= cap);
    const dayCap = Number(b[DATASET_DAILY_BUDGET_KEY.product_intel] || 0);
    let daySpent = dayCap > 0 ? await this.store.daySpend('glasser', 'product_intel', own) : 0;
    const pageFor = sharedPages(this.endpointHealth.wrap(api));
    const result: Record<string, any> = { run, sources: {}, month_spend_before: Math.round(spent * 1000) / 1000, competitors_stopped: stop };
    for (const s of sources.filter((x) => x.type === 'x_search' || x.type === 'x_account')) {
      const intel = s.dataset === 'product_intel';
      const isOwn = intel && Boolean(own) && s.product === own;
      if (intel && stop && !isOwn) { result.sources[s.id] = 'skipped: budget'; continue; }
      if (intel && !isOwn && dayCap > 0 && daySpent >= dayCap) { result.sources[s.id] = 'skipped: daily budget'; continue; }
      const cursor = await this.store.getState<{ newest_id?: string }>('x_cursor', s.id, {});
      const want = Number(quota[s.id] || s.cap || X_PAGE);
      const back = backfillDays ? new Date(now.getTime() - backfillDays * 86400_000) : undefined;
      const pages = back ? BACKFILL_PAGES : isOwn ? OWN_MAX_PAGES : Math.min(MAX_PAGES, Math.max(1, Math.ceil(want / X_PAGE)));
      const firstHours = s.type === 'x_search' ? (s.dataset === 'leads' ? 7 * 24 : FIRST_RUN_HOURS) : 24 * (isBloggerSource(s) ? BLOGGER_FIRST_DAYS : ACCOUNT_FIRST_DAYS);
      const since = back ?? (cursor.newest_id ? undefined : new Date(now.getTime() - firstHours * 3600_000));
      const query = back && s.type === 'x_search' ? `${xQuery(s, isOwn)} since:${back.toISOString().slice(0, 10)}` : xQuery(s, isOwn);
      let release: (() => void) | undefined;
      const request = pageFor();
      try {
        // 一次查询按页封顶，账号首屏还可能有一次备用请求。收到账单并写入后再放掉占位。
        const bound = s.type === 'x_search' ? pages * X_SEARCH_MAX_COST_USD : (pages + 1) * CALL_RESERVE_USD;
        if (!isOwn) release = await this.purse.reserve(s.dataset, bound, own);
        const got = await this.pull(request.api, s, query, pages, back ? undefined : cursor.newest_id, since, run);
        const handle = String(s.params.handle ?? '').replace(/^@/, '');
        let keep = got.posts;
        if (s.type === 'x_account') { const mine = await this.ownConversationIds(handle, keep); keep = keep.filter((p) => keepAccountPost(p, mine)); }
        else keep = keep.filter((p) => !p.isRetweet && (isOwn || s.dataset === 'leads' || !p.isReply));
        const kind = s.type === 'x_account' && !isBloggerSource(s) ? 'official' : 'mention';
        const ms: Mention[] = keep.map((p) => ({ ...fromXPost(p, s.product, s.type === 'x_account' ? `@${handle}` : s.params.query, kind, run), source_id: s.id }));
        const [, nw] = await this.store.upsertMentions(ms, false);
        if (request.issued()) await this.store.recordUsage({ provider: 'glasser', source: s.type, brand: s.product, records: got.fetched, newRecords: nw, runId: `${run}:${s.id}`, costUsd: got.charge, sourceId: s.id, dataset: s.dataset });
        if (intel && !isOwn) daySpent += got.charge;
        // 游标只往前：已经过滤掉的转推、回复也算看过了。中途有页失败时不动游标：已拿到的这页和旧游标之间可能还有没翻到的帖子，下一轮重翻（按 id 去重，不会重复入库）
        const newest = got.posts.reduce<string | undefined>((m, p) => (newer(p.id, m) ? p.id : m), cursor.newest_id);
        if (!got.error && newest && newest !== cursor.newest_id) await this.store.setState('x_cursor', s.id, { newest_id: newest });
        result.sources[s.id] = { got: got.fetched, new: nw, via: got.via.join(','), ...(got.error ? { partial: got.error, ...(got.failure_kind ? { partial_failure_kind: got.failure_kind } : {}) } : {}) };
      } catch (e) {
        if (e instanceof BudgetStop) { result.sources[s.id] = 'skipped: ' + e.message; continue; }
        if (isEndpointCooling(e)) { result.sources[s.id] = 'skipped: ' + e.message; continue; }
        const charge = Number((e as { charge?: number }).charge ?? 0);
        if (charge > 0) { await this.store.recordUsage({ provider: 'glasser', source: s.type, brand: s.product, records: 0, newRecords: 0, runId: `${run}:${s.id}`, costUsd: charge, sourceId: s.id, dataset: s.dataset }); if (intel && !isOwn) daySpent += charge; }
        result.sources[s.id] = { error: (e as Error).message.slice(0, 200), ...failureSummary(classifyError(e)) }; result.failed = (result.failed ?? 0) + 1;
      } finally { release?.(); }
    }
    return result;
  }

  /** 首次预览沿用正式采集的回复过滤规则，不推进游标。 */
  async sample(s: Source, cap: number, api: MonidApi): Promise<Mention[]> {
    const own = (await this.strategy.ownProduct())?.name;
    const isOwn = Boolean(own && s.product === own);
    const got = await this.pull(api, s, xQuery(s, isOwn), 1, undefined, undefined);
    const handle = String(s.params.handle ?? '').replace(/^@/, '');
    const ids = s.type === 'x_account' ? await this.ownConversationIds(handle, got.posts) : new Set<string>();
    const keep = s.type === 'x_account' ? got.posts.filter((p) => keepAccountPost(p,ids)) :
      got.posts.filter((p) => !p.isRetweet && (isOwn || s.dataset === 'leads' || !p.isReply));
    const kind = s.type === 'x_account' && !isBloggerSource(s) ? 'official' : 'mention';
    return keep.slice(0, cap).map((p) => fromXPost(p, s.product, s.type === 'x_account' ? `@${handle}` : s.params.query, kind, 'sample'));
  }
}
