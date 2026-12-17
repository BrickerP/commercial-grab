// Reddit：经 Monid 抓社区最新帖、关键词搜索与已判有用帖子的评论。AnyAPI 为主，ScrapeCreators 备用（同名端点）。
// 2026-11-17 起 Reddit 的公开 RSS 全部 404，帖子与评论都只能走数据服务商。按次计费（一次约 25 条，约 $0.0004；ScrapeCreators 约 $0.0019），
// 带赞数与评论数，所以评论可以按互动挑帖子。
import { Injectable } from '@nestjs/common';
import { RedditHistory } from './reddit-history.service';
import { DATASET_DAILY_BUDGET_KEY, DATASET_MONTHLY_BUDGET_KEY, type Source } from '@medo-radar/shared';
import { esc, newRunId } from '../common/util';
import { AnalyticsService } from '../analytics/analytics.service';
import { REDDIT_CLOSED, fromRedditComment, fromRedditPost, redditCommentsFrom, redditPostsFrom } from '../mentions/normalize';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';
import { isUnlimited } from '../sources/source-rules';
import { BudgetStop, CALL_RESERVE_USD, PurseService } from '../sources/purse.service';
import { classifyError, failureSummary } from '../sources/endpoint-health';
import { EndpointHealthService } from '../sources/endpoint-health.service';
import { sharedPages } from './source-payment';
import { StrategyService } from '../strategy/strategy.service';
import { ChainError, isEndpointCooling, MonidService, runChain, unwrap, type MonidApi, type Step } from './monid-client';

/** 只收最近几天发的帖子：冷清的社区「最新」能翻回去十几天，不设这条第一次跑会把一批旧帖当新内容灌进来 */
export const POST_MAX_AGE_DAYS = 3;
/** 一个 Reddit 源一轮最多收几条新帖（源自己设了上限的按源的）：每条都要花打标费 */
export const POSTS_NEW_PER_RUN = 30;
/** 帖子至少有这么多评论才去抓评论 */
export const COMMENTS_MIN = 3;

const sub = (s: string) => s.replace(/^\/?r\//, '').replace(/\/$/, '');

/** 关键词搜索的时间范围：平时一周；回灌按天数放大 */
export const searchTimeframe = (days = 7) => (days <= 1 ? 'day' : days <= 7 ? 'week' : days <= 31 ? 'month' : 'year');
export function postSteps(s: Source, timeframe = 'week'): Step[] {
  if (s.type === 'reddit_subreddit') {
    const subreddit = sub(s.params.subreddit);
    return [
      { provider: 'anyapi', endpoint: '/reddit.subreddit_posts', input: { subreddit, sort: 'new', limit: 50 } },
      { provider: 'scrapecreators', endpoint: '/reddit/subreddit-posts', input: { subreddit, sort: 'new', trim: true } },
    ];
  }
  const term = String(s.params.keyword).replace(/"/g, '').trim();
  const exact = s.params.match === 'phrase' || (s.dataset === 'product_intel' && s.params.match !== 'broad');
  const query = exact ? '"' + term + '"' : term;
  return [
    { provider: 'anyapi', endpoint: '/reddit.search', input: { query, sort: 'new', timeframe } },
    { provider: 'scrapecreators', endpoint: '/reddit/search', input: { query, sort: 'new', timeframe, trim: true } },
  ];
}
export function commentSteps(url: string): Step[] {
  return [
    { provider: 'anyapi', endpoint: '/reddit.post_comments', input: { url } },
    { provider: 'scrapecreators', endpoint: '/reddit/post-comments', input: { url, trim: true } },
  ];
}

@Injectable()
export class RedditService {
  constructor(private readonly store: StoreService, private readonly strategy: StrategyService, private readonly analytics: AnalyticsService, private readonly monid: MonidService, private readonly history: RedditHistory, private readonly purse: PurseService, private readonly endpointHealth: EndpointHealthService) {}

  private async budgetStop(): Promise<{ stop: boolean; dayCap: number; daySpent: number; own: string }> {
    const b = await this.strategy.budget();
    const own = (await this.strategy.ownProduct())?.name ?? '';
    // 月度闸门只看产品情报自己的当月花费（含模型费）
    const spent = await this.store.monthSpend({ dataset: 'product_intel' });
    const cap = Number(b[DATASET_MONTHLY_BUDGET_KEY.product_intel] || 0);
    const dayCap = Number(b[DATASET_DAILY_BUDGET_KEY.product_intel] || 0);
    const stop = (!isUnlimited(b.competitor_stop_usd) && spent >= Number(b.competitor_stop_usd)) || (cap > 0 && spent >= cap);
    return { stop, dayCap, daySpent: dayCap > 0 ? await this.store.daySpend('glasser', 'product_intel', own) : 0, own };
  }

  /**
   * 社区最新帖与关键词搜索：每个源一次请求，只收近 POST_MAX_AGE_DAYS 天、库里还没有的，最多 cap 条。
   * 历史采集走独立游标。普通轮只读取增量，不推进或重置历史断点。
   */
  async runPosts(sources: Source[], api: MonidApi = this.monid.client(), now = new Date(), backfillDays?: number): Promise<Record<string, unknown>> {
    const run = newRunId('rdr');
    const res: Record<string, any> = { run, sources: {} };
    const g = await this.budgetStop();
    const pageFor = sharedPages(this.endpointHealth.wrap(api));
    for (const s of sources.filter((x) => x.type === 'reddit_subreddit' || x.type === 'reddit_keyword')) {
      const intel = s.dataset === 'product_intel';
      const isOwn = intel && Boolean(g.own) && s.product === g.own;
      if (intel && g.stop && !isOwn) { res.sources[s.id] = 'skipped: budget'; continue; }
      if (intel && !isOwn && g.dayCap > 0 && g.daySpent >= g.dayCap) { res.sources[s.id] = 'skipped: daily budget'; continue; }
      const keyword = s.type === 'reddit_subreddit' ? `r/${sub(s.params.subreddit)}` : s.params.keyword;
      let release: (() => void) | undefined;
      const request = pageFor();
      try {
        if (backfillDays) {
          const history = await this.history.read(s, api, now, backfillDays, run, postSteps(s, searchTimeframe(backfillDays))[0].input);
          res.sources[s.id] = { ...history, got: history.hits, new: history.added, via: 'anyapi' };
          res.cost = (res.cost ?? 0) + history.cost;
          if (history.gap) res.incomplete = (res.incomplete ?? 0) + 1;
          continue;
        }
        if (!isOwn) release = await this.purse.reserve(s.dataset, CALL_RESERVE_USD * 2, g.own);
        const r = await runChain(request.api, postSteps(s));
        const posts = redditPostsFrom(r.step.provider === 'anyapi' ? unwrap(r.run.output) : ((r.run.output ?? {}) as Record<string, any>));
        // 原文按 ID 只入库一次。重见原帖时也要保留后来锁帖、归档和删除的信息。
        const closed = posts.filter((p) => p.locked || p.archived || p.removed);
        if (closed.length) await this.store.db.insert('state', closed.map((p) => ({
          scope: REDDIT_CLOSED, key: p.id, value: JSON.stringify({ run, source: s.id, locked: p.locked, archived: p.archived, removed: p.removed }),
          updated_at: now,
        })));
        const cutoff = now.getTime() - POST_MAX_AGE_DAYS * 86400_000;
        const all = posts.map((p) => fromRedditPost(p, s.product, keyword, run, s.id));

        const recent = all.filter((m, i) => posts[i].createdAt && m.published_at.getTime() >= cutoff && m.published_at <= now);
        const have = await this.store.existingKeys('reddit', recent.map((m) => m.external_id));
        const fresh = recent.filter((m) => !have.has(m.external_id)).sort((a, b) => b.published_at.getTime() - a.published_at.getTime()).slice(0, s.cap || POSTS_NEW_PER_RUN);
        await this.store.recordHits(all.map((post, i) => ({
          post: posts[i].createdAt ? post : { ...post, published_at: new Date(0) }, rank: i + 1,
          reason: !recent.includes(post) ? 'outside_or_undated' : have.has(post.external_id) ? 'known' : fresh.includes(post) ? 'included' : 'cap',
        })), r.run.id);
        await this.store.setState('source_page', run + ':' + s.id + ':0', {
          source: s.id, run: r.run.id, via: r.step.provider, records: all.length, amount: r.charge, kept: fresh.length,
        });
        const [, nw] = await this.store.upsertMentions(fresh, false);
        if (request.issued()) await this.store.recordUsage({ provider: 'glasser', source: 'reddit_posts', brand: s.product, records: posts.length, newRecords: nw, runId: `${run}:${s.id}`, costUsd: r.charge, sourceId: s.id, dataset: s.dataset });
        if (intel && !isOwn) g.daySpent += r.charge;
        res.sources[s.id] = { got: posts.length, new: nw, via: r.step.provider };
      } catch (e) {
        if (e instanceof BudgetStop) { res.sources[s.id] = 'skipped: ' + e.message; continue; }
        if (isEndpointCooling(e)) { res.sources[s.id] = 'skipped: ' + e.message; continue; }
        const charge = e instanceof ChainError ? e.charge : 0;
        if (charge > 0) { await this.store.recordUsage({ provider: 'glasser', source: 'reddit_posts', brand: s.product, records: 0, newRecords: 0, runId: `${run}:${s.id}`, costUsd: charge, sourceId: s.id, dataset: s.dataset }); if (intel && !isOwn) g.daySpent += charge; }
        res.sources[s.id] = { error: (e as Error).message.slice(0, 200), ...failureSummary(classifyError(e)) }; res.failed = (res.failed ?? 0) + 1;
      } finally { release?.(); }
    }
    return res;
  }

  /**
   * 评论：近 3 天已判有用、发布满 6 小时（评论攒起来了）、评论数不少于 COMMENTS_MIN、还没抓过评论的帖子，按评论数从多到少取前 N 个，每帖一次请求。
   * 未打标的产品社区帖子也算（产品社区里的帖子大概率相关，等打标完再抓会错过时机）。
   */
  async runComments(maxPosts?: number, api: MonidApi = this.monid.client()): Promise<Record<string, unknown>> {
    const b = await this.strategy.budget();
    const max = Math.trunc(maxPosts ?? Number(b.reddit_comment_posts_per_day));
    if (max <= 0) return { posts: 0 };
    const g = await this.budgetStop();
    const d = this.store.d;
    const subs = new Set<string>();
    for (const s of await this.strategy.sources('product_intel')) if (s.type === 'reddit_subreddit' && s.product) subs.add(sub(s.params.subreddit).toLowerCase());
    const leads = (await this.strategy.sources('leads',false)).filter((s) => s.type === 'reddit_subreddit' || s.type === 'reddit_keyword');
    const leadById = new Map(leads.map((s) => [s.id,s]));
    const leadSources = leads.filter((s) => s.enabled).map((s) => "'" + esc(s.id) + "'").join(',') || "''";
    const subsSql = [...subs].sort().map((x) => `'${esc(x)}'`).join(',') || "''";
    const rows = await this.store.db.query<{ external_id: string; url: string; community: string; brand_hint: string; source_id: string }>(`
      SELECT m.external_id AS external_id, m.url AS url, m.community AS community, m.brand_hint AS brand_hint, m.source_id AS source_id, m.metrics['comments'] AS c
      FROM ${d}.mentions AS m
      LEFT JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      LEFT JOIN (SELECT DISTINCT key FROM ${d}.state WHERE scope = 'reddit_comments_done') AS s ON s.key = m.external_id
      WHERE m.platform = 'reddit' AND m.published_at >= now() - INTERVAL 3 DAY AND m.published_at < now() - INTERVAL 6 HOUR
        AND m.metrics['comments'] >= 1 AND s.key = '' AND m.url != ''
        AND ((m.metrics['comments'] >= ${COMMENTS_MIN} AND (v.useful = 1 OR (v.external_id = '' AND lower(m.community) IN (${subsSql}))))
          OR m.source_id IN (${leadSources}))
      ORDER BY if(m.source_id IN (${leadSources}) AND cityHash64(m.external_id, today()) % 5=0, 0, 1), c DESC LIMIT ${max}`);
    if (!rows.length) return { posts: 0 };
    const run = newRunId('rdc');
    const pageFor = sharedPages(this.endpointHealth.wrap(api));
    const res: Record<string, any> = { run, posts: 0, got: 0, new: 0, cost: 0 };
    for (const r of rows) {
      const lead = leadById.get(r.source_id);
      if (lead && !lead.enabled) continue;
      const dataset = lead ? 'leads' : 'product_intel';
      if (!lead && (g.stop || g.dayCap > 0 && g.daySpent >= g.dayCap)) {
        res.skipped = g.stop ? 'budget' : 'daily budget';
        continue;
      }
      let release: (() => void) | undefined;
      try {
        release = await this.purse.reserve(dataset, CALL_RESERVE_USD * 2, g.own);
        const request = pageFor();
        const out = await runChain(request.api, commentSteps(r.url));
        const data = out.step.provider === 'anyapi' ? unwrap(out.run.output) : ((out.run.output ?? {}) as Record<string, any>);
        const ms: Mention[] = redditCommentsFrom(data, r.external_id).map((c) => fromRedditComment(c, r.community, r.brand_hint, run, r.source_id));
        const [got, nw] = await this.store.upsertMentions(ms);
        if (request.issued()) await this.store.recordUsage({ provider: 'glasser', source: 'reddit_comments', brand: r.brand_hint, records: got, newRecords: nw, runId: `${run}:${r.external_id}`, costUsd: out.charge, sourceId: r.source_id, dataset });
        await this.store.setState('reddit_comments_done', r.external_id, { via: out.step.provider, comments: got });
        if (!lead) g.daySpent += out.charge;
        res.cost += out.charge;
        res.posts++; res.got += got; res.new += nw;
      } catch (e) {
        if (e instanceof BudgetStop) { res.skipped = e.message; continue; }
        if (isEndpointCooling(e)) { res.skipped = e.message; continue; }
        const charge = e instanceof ChainError ? e.charge : 0;
        if (charge > 0) { await this.store.recordUsage({ provider: 'glasser', source: 'reddit_comments', brand: r.brand_hint, records: 0, newRecords: 0, runId: `${run}:${r.external_id}`, costUsd: charge, sourceId: r.source_id, dataset }); if (!lead) g.daySpent += charge; res.cost += charge; }
        const diagnostic = classifyError(e);
        res.failed = (res.failed ?? 0) + 1; res.last_error = (e as Error).message.slice(0, 200); res.failure_kind = diagnostic.kind;
      } finally { release?.(); }
    }
    res.cost = Math.round(res.cost * 1e5) / 1e5;
    return res;
  }

  /** 只读首屏，不写入帖子和游标。 */
  async sample(s: Source, cap: number, api: MonidApi): Promise<Mention[]> {
    const r = await runChain(api, postSteps(s));
    const posts = redditPostsFrom(r.step.provider === 'anyapi' ? unwrap(r.run.output) : ((r.run.output ?? {}) as Record<string, any>));
    const now = Date.now();
    return posts.filter((p) => p.createdAt && p.createdAt.getTime() >= now - POST_MAX_AGE_DAYS * 86400_000 && p.createdAt.getTime() <= now)
      .slice(0, cap).map((p) => fromRedditPost(p, s.product, s.name, 'sample', s.id));
  }
}
