// Reddit 免费 RSS：社区最新帖、单帖评论、关键词搜索。
// 实测边界（2026-10-09，从线上集群出口）：`/r/<社区>/new/.rss` 返回 200，同一出口约每分钟 1 次请求，超出返回 429
// 并带 x-ratelimit-reset（秒）；`.json` 接口 403，所以拿不到点赞数与评论数；`/r/<社区>/comments/<帖子>/.rss` 第一条是帖子本身，其余是评论。
// 2026-09-17 同一出口全部入口 403，所以保留 Bright Data 兜底：RSS 连续 24 小时一条都拿不到才启用（见 PipelineService.collectReddit）。
import { Injectable } from '@nestjs/common';
import { PROMPT_VERSION, decodeEntities, type Source } from '@medo-radar/shared';
import { clip, newRunId, parseDate } from '../common/util';
import { RULE_DUP_MODEL } from '../labeling/labeling.service';
import { label, mention, type Mention } from '../mentions/types';
import { StoreService } from '../mentions/store.service';
import { AnalyticsService } from '../analytics/analytics.service';
import { StrategyService } from '../strategy/strategy.service';
import { TopicsService } from '../topics/topics.service';
import { parseFeed } from './free-sources.service';

const UA = 'medo-radar/1.0 (+https://medo.dev; internal product research)';
const BASE = 'https://www.reddit.com';
/** 两次请求之间的间隔：限流窗口约 60 秒，留 10 秒余量 */
export const REDDIT_GAP_MS = 70_000;
/** 一次 429 之后最多等多久再试 */
const MAX_BACKOFF_MS = 120_000;
/**
 * 只收最近几天发的帖子。RSS 一次给最新 100 条，冷清的社区能翻回去十几天；
 * 不设这条的话第一次跑会把一批旧帖当成新内容灌进来。
 */
export const POST_MAX_AGE_DAYS = 3;
/** 一个 Reddit 源一轮最多收几条新帖（源自己设了上限的按源的） */
export const POSTS_NEW_PER_RUN = 30;
/** RSS 多久拿不到任何内容才改走 Bright Data */
export const RSS_DOWN_HOURS = 24;

export type RedditResponse = { status: number; text: string; resetSec: number };
export type RedditFetch = (url: string) => Promise<RedditResponse>;
const defaultFetch: RedditFetch = async (url) => {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/atom+xml, application/xml, */*' }, redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  return { status: r.status, text: await r.text(), resetSec: Number(r.headers.get('x-ratelimit-reset') ?? 0) || 0 };
};
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class RedditBlockedError extends Error {
  constructor(readonly status: number) { super(`Reddit RSS ${status}`); }
}

const sub = (s: string) => s.replace(/^\/?r\//, '').replace(/\/$/, '');
export const postsUrl = (subreddit: string, limit = 100) => `${BASE}/r/${sub(subreddit)}/new/.rss?limit=${limit}`;
export const commentsUrl = (subreddit: string, postId: string, limit = 100) => `${BASE}/r/${sub(subreddit)}/comments/${bareId(postId)}/.rss?limit=${limit}`;
/** 帖子 id 去掉 t3_ 前缀 */
export const bareId = (id: string) => id.replace(/^t3_/, '');
export const searchUrl = (keyword: string, limit = 50) => `${BASE}/search.rss?q=${encodeURIComponent(`"${keyword.replace(/"/g, '')}"`)}&sort=new&t=week&limit=${limit}`;

/** 帖子正文结尾固定带「submitted by /u/xx [link] [comments]」，去掉 */
/** 正文是转义过两层的 HTML：去标签之后还剩 &#32; 这类数字实体，要再解一次 */
const clean = (s: string) => decodeEntities(s).replace(/\s+/g, ' ').trim();
const stripFooter = (s: string) => clean(s).replace(/\s*submitted by\s+\/u\/\S+\s*(\[link\])?\s*(\[comments\])?\s*$/i, '').trim();
const author = (s: string) => s.replace(/^\/?u\//, '');
const communityOf = (link: string) => /\/r\/([^/]+)\//.exec(link)?.[1] ?? '';

/**
 * 把一份 Reddit Atom 拆成帖子与评论。id 形如 t3_<帖子> / t1_<评论>。
 * 入库的 external_id 要和 Bright Data 入库的同一条内容一致（去重靠它）：库里帖子带 t3_ 前缀、评论不带前缀、评论的 parent_id 是不带前缀的帖子 id
 *（2026-10-09 查线上库确认；此前按「都不带前缀」写，上线第一轮重复入库了约 200 条帖子）。
 */
export async function parseRedditFeed(xml: string, brand: string, keyword: string, run: string, sourceId: string): Promise<{ posts: Mention[]; comments: Mention[] }> {
  const posts: Mention[] = [];
  const comments: Mention[] = [];
  for (const e of await parseFeed(xml)) {
    const id = String(e.id ?? '');
    const link = String(e.link ?? '');
    const base = { brand_hint: brand, keyword, author: clip(author(e.author ?? ''), 200), url: link, community: clip(communityOf(link), 200), published_at: parseDate(e.published || e.updated), source_run: run, source_id: sourceId, kind: 'longform' };
    if (id.startsWith('t3_')) {
      posts.push(mention({ ...base, platform: 'reddit', external_id: id, title: clip(e.title, 500), text: clip(stripFooter(e.summary ?? ''), 20000), raw: JSON.stringify({ via: 'rss', id, link }) }));
    } else if (id.startsWith('t1_')) {
      const parent = /\/comments\/([a-z0-9]+)\//.exec(link)?.[1] ?? '';
      comments.push(mention({ ...base, platform: 'reddit_comment', external_id: id.slice(3), text: clip(clean(e.summary ?? ''), 20000), parent_id: parent, raw: JSON.stringify({ via: 'rss', id, link }) }));
    }
  }
  return { posts, comments };
}

@Injectable()
export class RedditRssService {
  /** 上一次请求发出的时间：全进程共用一个节拍，定时任务和试抓不会叠在一起把出口打成 429 */
  private lastAt = 0;
  private chain: Promise<unknown> = Promise.resolve();
  gapMs = REDDIT_GAP_MS;
  fetcher: RedditFetch = defaultFetch;
  sleep: (ms: number) => Promise<void> = defaultSleep;

  constructor(private readonly store: StoreService, private readonly strategy: StrategyService, private readonly analytics: AnalyticsService, private readonly topics: TopicsService) {}

  /** 按节拍发一次请求。429 按响应头等到窗口重置再试一次；403 / 404 等直接抛。 */
  private paced(url: string): Promise<string> {
    const run = async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const wait = this.lastAt + this.gapMs - Date.now();
        if (wait > 0) await this.sleep(wait);
        this.lastAt = Date.now();
        const r = await this.fetcher(url);
        if (r.status === 200) return r.text;
        if (r.status === 429 && attempt === 0) { await this.sleep(Math.min(MAX_BACKOFF_MS, (r.resetSec || 60) * 1000 + 2000)); continue; }
        throw new RedditBlockedError(r.status);
      }
      throw new RedditBlockedError(429);
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  /** 社区最新帖与关键词搜索：每个源一次请求。 */
  async runPosts(sources: Source[]): Promise<Record<string, unknown>> {
    const run = newRunId('rdr');
    const res: Record<string, any> = { run, sources: {}, ok: 0 };
    // 清理出错不能挡住采集：只记下来
    try { const folded = await this.foldLegacyTwins(); if (folded) res.folded_duplicates = folded; } catch (e) { res.fold_error = (e as Error).message.slice(0, 200); }
    for (const s of sources.filter((x) => x.type === 'reddit_subreddit' || x.type === 'reddit_keyword')) {
      try {
        const isSub = s.type === 'reddit_subreddit';
        const xml = await this.paced(isSub ? postsUrl(s.params.subreddit) : searchUrl(s.params.keyword));
        const { posts } = await parseRedditFeed(xml, s.product, isSub ? `r/${sub(s.params.subreddit)}` : s.params.keyword, run, s.id);
        const cutoff = Date.now() - POST_MAX_AGE_DAYS * 86400_000;
        const recent = posts.filter((m) => m.published_at.getTime() >= cutoff);
        // 高产社区一轮能回来 100 条：只收最新的 cap 条新帖（没设上限按 POSTS_NEW_PER_RUN），其余不入库。
        // RSS 不带赞数，没法按热度挑；不封顶的话钱会花在给这些帖子打标上
        // 两种写法都查：上线第一轮按不带前缀的 id 入过一批帖子，它们不能再以带前缀的 id 进来一次
        const have = await this.store.existingKeys('reddit', recent.flatMap((m) => [m.external_id, bareId(m.external_id)]));
        const fresh = recent.filter((m) => !have.has(m.external_id) && !have.has(bareId(m.external_id))).sort((a, b) => b.published_at.getTime() - a.published_at.getTime()).slice(0, s.cap || POSTS_NEW_PER_RUN);
        const [, nw] = await this.store.upsertMentions(fresh);
        const got = recent.length;
        await this.store.recordUsage('free', 'reddit_posts', s.product, got, nw, `${run}:${s.id}`, 0, s.id);
        res.sources[s.id] = { got, new: nw };
        res.ok++;
      } catch (e) { res.sources[s.id] = { error: (e as Error).message.slice(0, 200) }; res.failed = (res.failed ?? 0) + 1; }
    }
    if (res.ok) await this.store.setState('reddit_rss', 'health', { last_ok_at: new Date().toISOString() });
    return res;
  }

  /**
   * 收拾上线第一轮留下的重复：不带前缀的帖子如果有一条带 t3_ 前缀的孪生记录，就给它记一条「重复」规则标签
   *（标签按最新一条为准，所以已经被模型判过的也会被盖掉），并把它从话题里放出来、重算话题计数。不删数据。
   * 不设时间窗口：换提示词重洗时打标那一步会直接给这些帖子记规则标签（见 labeling 的 legacyRedditTwins），这里是兜底，平时是空操作。
   */
  async foldLegacyTwins(): Promise<number> {
    const d = this.store.d;
    // 候选：有带前缀孪生记录的裸 id 帖里，「最新标签还不是重复」或「还挂在某个话题上」的。
    // 两个条件都看：打标那一步可能先一步给它记了重复标签（那里不放话题归属），或者上一次在放归属时失败了
    const rows = await this.store.db.query<{ external_id: string; labeled: number }>(`
      SELECT m.external_id AS external_id, toUInt8(l.model = '${RULE_DUP_MODEL}') AS labeled
      FROM (SELECT DISTINCT external_id FROM ${d}.mentions WHERE platform = 'reddit' AND NOT startsWith(external_id, 't3_')
              AND concat('t3_', external_id) IN (SELECT external_id FROM ${d}.mentions WHERE platform = 'reddit' AND startsWith(external_id, 't3_'))) AS m
      LEFT JOIN (SELECT external_id, argMax(model, judged_at) AS model FROM ${d}.labels WHERE platform = 'reddit' GROUP BY external_id) AS l ON l.external_id = m.external_id
      LEFT JOIN (SELECT external_id, argMax(topic_id, assigned_at) AS topic_id FROM ${d}.topic_assignments WHERE platform = 'reddit' GROUP BY external_id) AS ta ON ta.external_id = m.external_id
      WHERE l.model != '${RULE_DUP_MODEL}' OR ta.topic_id != ''
      LIMIT 2000`);
    if (!rows.length) return 0;
    // 先放归属再写标签：反过来的话，放归属失败时标签已经写了，下一轮就认不出它还没收拾完
    await this.topics.releaseMentions('reddit', rows.map((r) => r.external_id), 'system:dedupe');
    const unlabeled = rows.filter((r) => !Number(r.labeled)).map((r) => r.external_id);
    if (unlabeled.length) await this.store.upsertLabels(unlabeled.map((id) => label({ platform: 'reddit', external_id: id, relevant: false, brand: 'other', summary_zh: '规则：与另一条 Reddit 帖子重复（同一帖两种 id 写法）', model: RULE_DUP_MODEL, prompt_version: PROMPT_VERSION })));
    return rows.length;
  }

  /** RSS 是否已经连续 RSS_DOWN_HOURS 小时拿不到任何内容。从没成功过的新环境按「刚开始」算，不立刻判死。 */
  async rssDown(now = Date.now()): Promise<boolean> {
    const h = await this.store.getState<{ last_ok_at?: string; first_try_at?: string }>('reddit_rss', 'health', {});
    const since = h.last_ok_at ?? h.first_try_at;
    if (!since) { await this.store.setState('reddit_rss', 'health', { first_try_at: new Date(now).toISOString() }); return false; }
    return now - new Date(since).getTime() > RSS_DOWN_HOURS * 3600_000;
  }

  /**
   * 评论：挑近 3 天已判有用、还没抓过评论的帖子，每帖一次请求。发布不满 6 小时的先不抓，等评论攒起来。
   * RSS 没有评论数，所以按发布时间取最新，不能像 Bright Data 那样按互动排序。
   */
  async runComments(maxPosts?: number): Promise<Record<string, unknown>> {
    const b = await this.strategy.budget();
    const max = Math.trunc(maxPosts ?? Number(b.reddit_comment_posts_per_day));
    if (max <= 0) return { posts: 0 };
    const d = this.store.d;
    const rows = await this.store.db.query<{ external_id: string; community: string; brand_hint: string; source_id: string }>(`
      SELECT m.external_id AS external_id, m.community AS community, m.brand_hint AS brand_hint, m.source_id AS source_id
      FROM ${d}.mentions AS m
      INNER JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      LEFT JOIN (SELECT DISTINCT key FROM ${d}.state WHERE scope = 'reddit_comments_done') AS s ON s.key = m.external_id
      WHERE m.platform = 'reddit' AND m.published_at >= now() - INTERVAL 3 DAY AND m.published_at < now() - INTERVAL 6 HOUR
        AND m.community != '' AND s.key = '' AND v.useful = 1
      ORDER BY m.published_at DESC LIMIT ${max}`);
    if (!rows.length) return { posts: 0 };
    const run = newRunId('rdc');
    const res: Record<string, any> = { run, posts: 0, got: 0, new: 0 };
    for (const r of rows) {
      try {
        const xml = await this.paced(commentsUrl(r.community, r.external_id));
        const { comments } = await parseRedditFeed(xml, r.brand_hint, '', run, r.source_id);
        const [got, nw] = await this.store.upsertMentions(comments);
        await this.store.recordUsage('free', 'reddit_comments', r.brand_hint, got, nw, `${run}:${r.external_id}`, 0, r.source_id);
        await this.store.setState('reddit_comments_done', r.external_id, { via: 'rss', comments: got });
        res.posts++; res.got += got; res.new += nw;
      } catch (e) {
        res.failed = (res.failed ?? 0) + 1; res.last_error = (e as Error).message.slice(0, 200);
        if (e instanceof RedditBlockedError && e.status !== 404) break;   // 出口被拒时不必把剩下的帖子挨个撞一遍
      }
    }
    return res;
  }

  /** 试抓：不写库。正在跑采集时要排在它后面，等太久不如直接告诉人稍后再试。 */
  async sample(s: Source, cap = 10): Promise<Mention[]> {
    if (this.lastAt + this.gapMs - Date.now() > 5_000 && this.gapMs > 5_000) throw new Error('Reddit 每分钟只能请求一次，刚请求过，稍后再试');
    const isSub = s.type === 'reddit_subreddit';
    const xml = await this.paced(isSub ? postsUrl(s.params.subreddit, 25) : searchUrl(s.params.keyword, 25));
    return (await parseRedditFeed(xml, s.product, s.name, 'sample', s.id)).posts.slice(0, cap);
  }

  /** 各 Reddit 源近 7 天的日均新帖：Bright Data 兜底时用它定条数上限。 */
  async dailyNew(): Promise<Record<string, number>> {
    const rows = await this.store.db.query<{ source_id: string; n: number | string }>(`SELECT source_id, sum(new_records) AS n FROM ${this.store.d}.usage
      WHERE source = 'reddit_posts' AND ran_at >= now() - INTERVAL 7 DAY AND source_id != '' GROUP BY source_id`);
    return Object.fromEntries(rows.map((r) => [String(r.source_id), Number(r.n) / 7]));
  }
}

/** Bright Data 兜底时的条数上限：近 7 天日均新帖 × 1.5 + 2，不超过源自己的上限；没有数据的源给 10。 */
export function fallbackCap(dailyNew: number | undefined, sourceCap: number): number {
  const want = dailyNew === undefined ? 10 : Math.ceil(dailyNew * 1.5) + 2;
  return Math.max(3, sourceCap > 0 ? Math.min(sourceCap, want) : want);
}
