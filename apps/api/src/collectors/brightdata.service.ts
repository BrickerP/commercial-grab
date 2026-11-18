// Bright Data Datasets API v3：X 官号按账号抓帖子；Reddit 帖子按社区 / 关键词发现、Reddit 评论按帖子 URL。
// X 官号是主路径（2026-10 起）：按账号 + 起止时间抓，起点精确到秒实测生效（2026-10-09），游标记到最新一条帖子的时间，所以不为已经入库的帖子付费；
// 它不支持关键词搜索（discover_by 只有 profile_url）。自家产品的官号仍走 X 官方接口：那边每小时抓一次，游标是帖子 id。
// Reddit 只作兜底：平时走免费 RSS（reddit-rss.service），RSS 连续 24 小时拿不到内容时才触发这里。
// 计费教训：按返回条数计费，limit_per_input 给多少就返回多少，「Today」并不生效 —— 上限必须跟着真实新帖量走，
// 否则大部分钱花在已经入库的帖子上（2026-09-25 ～ 10-08 计费 6454 条里只有 1567 条是新的）。
// 实测边界（2026-09-16/17）：trigger → ready 约 135 秒，必须两阶段（trigger 落 state.bd_job，稍后 collect）；
// discover_by=keyword 时 date / sort_by 必填，date 只接受 Today / Past week 等固定值（Past day 会 400）；
// discover_by=subreddit_url 用 sort_by=New + sort_by_time=Today；假 URL 返回 error 行要过滤；每千条 1.5 美元按 records 记账。
import { Inject, Injectable } from '@nestjs/common';
import { isBloggerSource, type Source } from '@medo-radar/shared';
import { AnalyticsService } from '../analytics/analytics.service';
import { esc, newRunId } from '../common/util';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { fromBdRedditComment, fromBdRedditPost, fromBdXPost } from '../mentions/normalize';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';
import { StrategyService } from '../strategy/strategy.service';

const BASE = 'https://api.brightdata.com/datasets/v3';
export const DATASET_REDDIT_POSTS = 'gd_lvz8ah06191smkebj4';
export const DATASET_REDDIT_COMMENTS = 'gd_lvzdpsdlw09j6t702';
export const DATASET_X_POSTS = 'gd_lwxkxvnf1cynvib9co';
/** X 官号一次触发里每个账号最多返回几条：limit_per_input 是整次触发共用的参数，所以把额度归到这几档，一档一次触发 */
export const X_ACCOUNT_LIMITS = [5, 10, 20] as const;
/** 官号没有游标时（首次）回看几天 */
export const X_ACCOUNT_FIRST_DAYS = 2;
/** 行业博主第一次抓回看几天：周报的「博主观点」要有上一整周的帖子 */
export const X_ACCOUNT_FIRST_DAYS_BLOGGER = 7;
export const handleOf = (url: unknown) => String(url ?? '').replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, '').replace(/[/?#].*$/, '').toLowerCase();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface BdApi {
  trigger(datasetId: string, inputs: Record<string, unknown>[], params?: Record<string, string | number>): Promise<string>;
  progress(snapshotId: string): Promise<string>;
  download(snapshotId: string): Promise<Record<string, any>[]>;
}

export class BdClient implements BdApi {
  constructor(private readonly token: string) {
    if (!token) throw new Error('缺 MEDO_BRIGHTDATA_TOKEN');
  }
  private headers() { return { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }; }
  async trigger(datasetId: string, inputs: Record<string, unknown>[], params: Record<string, string | number> = {}): Promise<string> {
    const u = new URL(`${BASE}/trigger`);
    u.searchParams.set('dataset_id', datasetId); u.searchParams.set('include_errors', 'true');
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
    const r = await fetch(u, { method: 'POST', headers: this.headers(), body: JSON.stringify(inputs), signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`Bright Data trigger ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return ((await r.json()) as any).snapshot_id;
  }
  async progress(snapshotId: string): Promise<string> {
    const r = await fetch(`${BASE}/progress/${snapshotId}`, { headers: this.headers(), signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`Bright Data progress ${r.status}`);
    return ((await r.json()) as any).status ?? 'unknown';
  }
  async download(snapshotId: string): Promise<Record<string, any>[]> {
    const r = await fetch(`${BASE}/snapshot/${snapshotId}?format=json`, { headers: this.headers(), signal: AbortSignal.timeout(120_000) });
    if (r.status === 202) return [];
    if (!r.ok) throw new Error(`Bright Data snapshot ${r.status}`);
    const data = await r.json();
    return Array.isArray(data) ? data : [];
  }
}

type Job = { snapshot_id: string; dataset: string; brand: string; keyword: string; source_id: string; run: string; status: string; triggered_at: number; records?: number; new?: number; brand_by_url?: Record<string, string>; source_by_url?: Record<string, string>;
  /** x_posts：账号名（小写）→ 源 */
  accounts?: Record<string, { id: string; product: string; handle: string }>; };

export function redditTriggerArgs(s: Source, cap?: number): [Record<string, unknown>[], Record<string, string | number>] {
  if (s.type === 'reddit_subreddit') return [[{ url: `https://www.reddit.com/r/${s.params.subreddit.replace(/^r\//, '')}/`, sort_by: 'New', sort_by_time: 'Today' }], { type: 'discover_new', discover_by: 'subreddit_url', limit_per_input: cap || s.cap || 25 }];
  return [[{ keyword: s.params.keyword, date: 'Today', sort_by: 'New' }], { type: 'discover_new', discover_by: 'keyword', limit_per_input: cap || s.cap || 10 }];
}

@Injectable()
export class BrightDataService {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig, private readonly store: StoreService, private readonly strategy: StrategyService, private readonly analytics: AnalyticsService) {}
  client(): BdApi { return new BdClient(this.cfg.MEDO_BRIGHTDATA_TOKEN); }

  /** 月度总预算（monthly_cap_usd，0 = 不限）用完就不再触发付费快照。 */
  private async overBudget(): Promise<boolean> {
    const cap = Number((await this.strategy.budget()).monthly_cap_usd || 0);
    return cap > 0 && (await this.store.monthSpend()) >= cap;
  }
  /**
   * X 官号：按「每账号最多几条」分档，一档触发一次；每个账号从自己上次收到的最新一条帖子之后抓到现在。
   * quota 是预算分配器给的当日额度，没有的（新源）按源自己的上限或 10 条。当日 Bright Data 花费到 bd_daily_usd 后这一轮不再触发。
   * 返回里 failed_ids 是触发失败的源，调用方可以拿去走 X 官方接口回退。
   * 触发成功只记在 triggered 里，不写进 sources：信源健康状态把 sources 里没有 error 的条目当成「这一轮抓成功了」，
   * 而触发成功离抓成功还差一个快照 —— 成败要等 collect 收到快照才算数。
   */
  async triggerXAccounts(sources: Source[], quota: Record<string, number> = {}, client: BdApi = this.client(), now = new Date()): Promise<Record<string, any>> {
    const accounts = sources.filter((x) => x.type === 'x_account' && x.params.handle);
    if (!accounts.length) return { jobs: 0 };
    if (await this.overBudget()) return { skipped: 'budget', jobs: 0 };
    const b = await this.strategy.budget();
    // 月度停止线：到了就停掉竞品与领域的付费采集（传进来的都不是自家产品的官号）
    if ((await this.store.monthSpend()) >= Number(b.competitor_stop_usd)) return { skipped: 'budget', jobs: 0 };
    const dayCap = Number(b.bd_daily_usd || 0);
    if (dayCap > 0 && (await this.store.daySpend('brightdata')) >= dayCap) return { skipped: 'daily budget', jobs: 0 };
    const run = newRunId('bdx');
    const res: Record<string, any> = { run, jobs: 0, triggered: {}, sources: {}, failed_ids: [] as string[] };
    const groups = new Map<number, Source[]>();
    const since = new Map<string, string>();
    for (const s of accounts) {
      const cur = await this.store.getState<{ since?: string }>('bd_x_cursor', s.id, {});
      if (cur.since) since.set(s.id, cur.since);
      // 行业博主第一次抓回看一周、取满一档：周报要用到他们上一周的帖子；官号只回看 2 天
      const firstBlogger = isBloggerSource(s) && !cur.since;
      const want = firstBlogger ? X_ACCOUNT_LIMITS[X_ACCOUNT_LIMITS.length - 1] : Number(quota[s.id] || s.cap || 10);
      const limit = X_ACCOUNT_LIMITS.find((x) => want <= x) ?? X_ACCOUNT_LIMITS[X_ACCOUNT_LIMITS.length - 1];
      groups.set(limit, [...(groups.get(limit) ?? []), s]);
    }
    const end = new Date(now.getTime() + 86400_000).toISOString();
    for (const [limit, list] of groups) {
      try {
        const inputs = [];
        for (const s of list) {
          const firstDays = isBloggerSource(s) ? X_ACCOUNT_FIRST_DAYS_BLOGGER : X_ACCOUNT_FIRST_DAYS;
          inputs.push({ url: `https://x.com/${s.params.handle.replace(/^@/, '')}`, start_date: since.get(s.id) || new Date(now.getTime() - firstDays * 86400_000).toISOString(), end_date: end });
        }
        const sid = await client.trigger(DATASET_X_POSTS, inputs, { type: 'discover_new', discover_by: 'profile_url', limit_per_input: limit });
        const job: Job = { snapshot_id: sid, dataset: 'x_posts', brand: '', keyword: '', source_id: '', run, status: 'running', triggered_at: now.getTime() / 1000,
          accounts: Object.fromEntries(list.map((s) => [s.params.handle.replace(/^@/, '').toLowerCase(), { id: s.id, product: s.product, handle: s.params.handle.replace(/^@/, '') }])) };
        await this.store.setState('bd_job', sid, job);
        res.jobs++;
        for (const s of list) res.triggered[s.id] = { snapshot: sid, limit };
      } catch (e) {
        for (const s of list) { res.sources[s.id] = { error: (e as Error).message.slice(0, 200) }; res.failed_ids.push(s.id); }
        res.failed = (res.failed ?? 0) + list.length;
      }
    }
    return res;
  }

  /** 阶段一（Reddit 兜底）：每个 Reddit 源触发一次发现。caps：源 id → 这一次的条数上限（按真实新帖量算出来的），没给的用源自己的上限。 */
  async triggerRedditPosts(sources: Source[], client: BdApi = this.client(), caps: Record<string, number> = {}): Promise<Record<string, unknown>> {
    if (await this.overBudget()) return { skipped: 'budget', jobs: 0 };
    const run = newRunId('bdr');
    const res: Record<string, any> = { run, jobs: 0, sources: {} };
    for (const s of sources.filter((x) => x.type === 'reddit_subreddit' || x.type === 'reddit_keyword')) {
      try {
        const [inputs, params] = redditTriggerArgs(s, caps[s.id]);
        const sid = await client.trigger(DATASET_REDDIT_POSTS, inputs, params);
        const job: Job = { snapshot_id: sid, dataset: 'reddit_posts', brand: s.product, keyword: s.type === 'reddit_keyword' ? s.params.keyword : 'r/' + s.params.subreddit, source_id: s.id, run, status: 'running', triggered_at: Date.now() / 1000 };
        await this.store.setState('bd_job', sid, job);
        res.jobs++; res.sources[s.id] = sid;
      } catch (e) { res.sources[s.id] = { error: (e as Error).message.slice(0, 200) }; res.failed = (res.failed ?? 0) + 1; }
    }
    return res;
  }

  /** 挑近 3 天互动最高、还没抓过评论、且已判定相关的帖子（未打标的只认产品社区），按 URL 触发评论抓取。 */
  async triggerRedditComments(client: BdApi = this.client(), maxPosts?: number): Promise<Record<string, unknown>> {
    if (await this.overBudget()) return { skipped: 'budget', jobs: 0 };
    const b = await this.strategy.budget();
    const max = maxPosts ?? Number(b.reddit_comment_posts_per_day);
    const d = this.store.d;
    const subs = new Set<string>();
    for (const s of await this.strategy.sources()) if (s.type === 'reddit_subreddit' && s.product) subs.add(s.params.subreddit.toLowerCase());
    const subsSql = [...subs].sort().map((x) => `'${esc(x)}'`).join(',') || "''";
    const rows = await this.store.db.query<{ external_id: string; url: string; brand_hint: string; source_id: string }>(`
      SELECT m.external_id AS external_id, m.url AS url, m.brand_hint AS brand_hint, m.source_id AS source_id, m.metrics['comments'] AS c
      FROM ${d}.mentions AS m
      LEFT JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      LEFT JOIN (SELECT DISTINCT key FROM ${d}.state WHERE scope = 'reddit_comments_done') AS s ON s.key = m.external_id
      WHERE m.platform = 'reddit' AND m.published_at >= now() - INTERVAL 3 DAY AND m.metrics['comments'] >= 3 AND s.key = ''
        AND (v.useful = 1 OR (v.external_id = '' AND lower(m.community) IN (${subsSql})))
      ORDER BY c DESC LIMIT ${Math.trunc(max)}`);
    if (!rows.length) return { jobs: 0 };
    const run = newRunId('bdc');
    const sid = await client.trigger(DATASET_REDDIT_COMMENTS, rows.map((r) => ({ url: r.url })));
    const job: Job = { snapshot_id: sid, dataset: 'reddit_comments', brand: '', keyword: '', source_id: '', run, status: 'running', triggered_at: Date.now() / 1000,
      brand_by_url: Object.fromEntries(rows.map((r) => [r.url, r.brand_hint])), source_by_url: Object.fromEntries(rows.map((r) => [r.url, r.source_id])) };
    await this.store.setState('bd_job', sid, job);
    for (const r of rows) await this.store.setState('reddit_comments_done', r.external_id, { snapshot_id: sid });
    return { run, jobs: 1, posts: rows.length };
  }

  /** 阶段二：收集已 ready 的快照。 */
  private collecting?: Promise<Record<string, any>>;
  /** 收快照：daily 的 waitAndCollect 与 hourly 的 collect 可能撞在一起，同一时刻只跑一份，后来的直接复用结果，避免同一快照双写双记账。 */
  /** now 只给测试用：快照按触发时间算过没过期，测试里的触发时间是写死的日期，不能拿真实时钟比。 */
  collect(client: BdApi = this.client(), maxAgeHours = 48, now = new Date()): Promise<Record<string, any>> {
    if (!this.collecting) this.collecting = this.collectOnce(client, maxAgeHours, now).finally(() => { this.collecting = undefined; });
    return this.collecting;
  }
  private async collectOnce(client: BdApi, maxAgeHours: number, now: Date): Promise<Record<string, any>> {
    const b = await this.strategy.budget();
    const pending = await this.store.db.query<{ key: string; value: string }>(`SELECT key, argMax(value, updated_at) AS value FROM ${this.store.d}.state WHERE scope = 'bd_job' GROUP BY key HAVING JSONExtractString(value, 'status') = 'running'`);
    const out: Record<string, any> = { collected: 0, still_running: 0, failed: 0, expired: 0, new: 0 };
    // 快照没成的 X 官号记到各自头上：信源健康状态靠任务输出里的 sources 判成败
    const fail = (job: Job, why: string) => { for (const a of Object.values(job.accounts ?? {})) (out.sources ??= {})[a.id] = { error: why }; };
    for (const p of pending) {
      const job = JSON.parse(p.value) as Job;
      if (job.status !== 'running') continue;
      if (now.getTime() / 1000 - Number(job.triggered_at ?? 0) > maxAgeHours * 3600) { job.status = 'expired'; await this.store.setState('bd_job', job.snapshot_id, job); out.expired++; fail(job, 'Bright Data 快照超时未就绪'); continue; }
      const st = await client.progress(job.snapshot_id);
      if (st === 'running') { out.still_running++; continue; }
      if (st !== 'ready') { job.status = 'failed:' + st; await this.store.setState('bd_job', job.snapshot_id, job); out.failed++; fail(job, `Bright Data 快照 ${st}`); continue; }
      const rows = (await client.download(job.snapshot_id)).filter((r) => !r.error && !r.warning_code);
      let ms: Mention[] = [];
      if (job.dataset === 'reddit_posts') ms = rows.map((r) => fromBdRedditPost(r, job.brand, job.keyword, job.run)).filter((m): m is Mention => !!m).map((m) => ({ ...m, source_id: job.source_id ?? '' }));
      else if (job.dataset === 'reddit_comments') {
        const bbu = job.brand_by_url ?? {}, sbu = job.source_by_url ?? {};
        ms = rows.map((r) => fromBdRedditComment(r, bbu[r.post_url ?? ''] ?? '', '', job.run)).filter((m): m is Mention => !!m).map((m) => ({ ...m, source_id: sbu[(m as any).raw ? JSON.parse(m.raw).post_url ?? '' : ''] ?? '' }));
      }
      if (job.dataset === 'x_posts') {
        // 按账号分开入库和记账：每个源的新增量与单条成本是预算分配器的输入
        let total = 0;
        for (const [handle, a] of Object.entries(job.accounts ?? {})) {
          const mine = rows.filter((r) => handleOf(r.discovery_input?.url) === handle);
          const [, n] = await this.store.upsertMentions(mine.map((r) => fromBdXPost(r, a.product, `@${a.handle}`, job.run)).filter((m): m is Mention => !!m).map((m) => ({ ...m, kind: isBloggerSource({ id: a.id }) ? 'mention' : m.kind, source_id: a.id })));
          await this.store.recordUsage('brightdata', 'x_posts', a.product, mine.length, n, `${job.run}:${job.snapshot_id}:${a.id}`, (mine.length * Number(b.bd_price_per_1k)) / 1000, a.id);
          // 游标 = 这次收到的最新一条的时间 + 1 秒；没收到就不动，下次还从原来的起点抓（没有返回就不计费）。
          // 只往前不往后：同一个账号的两个快照可能乱序收到，回退了下次就要为同一批帖子再付一次钱
          const newest = Math.max(0, ...mine.map((r) => Date.parse(String(r.date_posted ?? ''))).filter((t) => Number.isFinite(t)));
          const prev = Date.parse((await this.store.getState<{ since?: string }>('bd_x_cursor', a.id, {})).since ?? '') || 0;
          if (newest > 0 && newest + 1000 > prev) await this.store.setState('bd_x_cursor', a.id, { since: new Date(newest + 1000).toISOString() });
          (out.sources ??= {})[a.id] = { got: mine.length, new: n };
          total += n;
        }
        job.status = 'done'; job.records = rows.length; job.new = total;
        await this.store.setState('bd_job', job.snapshot_id, job);
        out.collected++; out.new += total;
        continue;
      }
      const [, nw] = await this.store.upsertMentions(ms);
      await this.store.recordUsage('brightdata', job.dataset, job.brand ?? '', rows.length, nw, `${job.run}:${job.snapshot_id}`, (rows.length * Number(b.bd_price_per_1k)) / 1000, job.source_id ?? '');
      job.status = 'done'; job.records = rows.length; job.new = nw;
      await this.store.setState('bd_job', job.snapshot_id, job);
      out.collected++; out.new += nw;
    }
    return out;
  }

  /** 触发后等快照就绪再收集：最多等 maxWaitSec，没等到的留给下一轮 hourly 收。 */
  async waitAndCollect(client: BdApi = this.client(), maxWaitSec = 480, firstWaitMs = 120_000): Promise<Record<string, any>> {
    const t0 = Date.now();
    await sleep(firstWaitMs);
    let last: Record<string, any> = { collected: 0, still_running: 0, failed: 0, expired: 0, new: 0 };
    for (;;) {
      const r = await this.collect(client);
      last = { ...last, collected: last.collected + r.collected, failed: last.failed + r.failed, expired: last.expired + r.expired, new: last.new + r.new, still_running: r.still_running, ...(r.sources || last.sources ? { sources: { ...last.sources, ...r.sources } } : {}) };
      if (!r.still_running || Date.now() - t0 > maxWaitSec * 1000) return last;
      await sleep(30_000);
    }
  }

  /** 试抓：触发一个小快照并等它就绪（约 2～3 分钟），不写库。 */
  async sample(s: Source, cap = 10, client: BdApi = this.client()): Promise<Mention[]> {
    const [inputs, params] = redditTriggerArgs({ ...s, cap });
    const sid = await client.trigger(DATASET_REDDIT_POSTS, inputs, params);
    const t0 = Date.now();
    for (;;) {
      await sleep(15_000);
      const st = await client.progress(sid);
      if (st === 'ready') break;
      if (st !== 'running') throw new Error(`Bright Data 快照 ${st}`);
      // 等待 + 最后一次查询 + 下载（各有 60s / 120s 超时）要落在 Ingress 600s 之内
      if (Date.now() - t0 > 360_000) throw new Error('Bright Data 快照 6 分钟未就绪，稍后再试');
    }
    const rows = (await client.download(sid)).filter((r) => !r.error && !r.warning_code);
    return rows.map((r) => fromBdRedditPost(r, s.product, s.name, 'sample')).filter((m): m is Mention => !!m);
  }
}
