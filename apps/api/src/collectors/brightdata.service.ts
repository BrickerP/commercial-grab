// Bright Data Datasets API v3：Reddit 帖子按社区 / 关键词发现、Reddit 评论按帖子 URL。
// 2026-10 起只作兜底：Reddit 平时走免费 RSS（reddit-rss.service），RSS 连续 24 小时拿不到内容时才触发这里。
// 计费教训：按返回条数计费，limit_per_input 给多少就返回多少，「Today」并不生效 —— 上限必须跟着真实新帖量走，
// 否则大部分钱花在已经入库的帖子上（2026-09-25 ～ 10-08 计费 6454 条里只有 1567 条是新的）。
// 实测边界（2026-09-16/17）：trigger → ready 约 135 秒，必须两阶段（trigger 落 state.bd_job，稍后 collect）；
// discover_by=keyword 时 date / sort_by 必填，date 只接受 Today / Past week 等固定值（Past day 会 400）；
// discover_by=subreddit_url 用 sort_by=New + sort_by_time=Today；假 URL 返回 error 行要过滤；每千条 1.5 美元按 records 记账。
import { Inject, Injectable } from '@nestjs/common';
import type { Source } from '@medo-radar/shared';
import { AnalyticsService } from '../analytics/analytics.service';
import { esc, newRunId } from '../common/util';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { fromBdRedditComment, fromBdRedditPost } from '../mentions/normalize';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';
import { StrategyService } from '../strategy/strategy.service';

const BASE = 'https://api.brightdata.com/datasets/v3';
export const DATASET_REDDIT_POSTS = 'gd_lvz8ah06191smkebj4';
export const DATASET_REDDIT_COMMENTS = 'gd_lvzdpsdlw09j6t702';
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

type Job = { snapshot_id: string; dataset: string; brand: string; keyword: string; source_id: string; run: string; status: string; triggered_at: number; records?: number; new?: number; brand_by_url?: Record<string, string>; source_by_url?: Record<string, string> };

export function redditTriggerArgs(s: Source, cap?: number): [Record<string, unknown>[], Record<string, string | number>] {
  if (s.type === 'reddit_subreddit') return [[{ url: `https://www.reddit.com/r/${s.params.subreddit.replace(/^r\//, '')}/`, sort_by: 'New', sort_by_time: 'Today' }], { type: 'discover_new', discover_by: 'subreddit_url', limit_per_input: cap || s.cap || 25 }];
  return [[{ keyword: s.params.keyword, date: 'Today', sort_by: 'New' }], { type: 'discover_new', discover_by: 'keyword', limit_per_input: cap || s.cap || 10 }];
}

@Injectable()
export class BrightDataService {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig, private readonly store: StoreService, private readonly strategy: StrategyService, private readonly analytics: AnalyticsService) {}
  client(): BdApi { return new BdClient(this.cfg.MEDO_BRIGHTDATA_TOKEN); }

  /** 阶段一：每个 Reddit 源触发一次发现。 */
  /** 月度总预算（monthly_cap_usd，0 = 不限）用完就不再触发付费快照。 */
  private async overBudget(): Promise<boolean> {
    const cap = Number((await this.strategy.budget()).monthly_cap_usd || 0);
    return cap > 0 && (await this.store.monthSpend()) >= cap;
  }
  /** caps：源 id → 这一次的条数上限（按真实新帖量算出来的），没给的用源自己的上限。 */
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
  private collecting?: Promise<Record<string, number>>;
  /** 收快照：daily 的 waitAndCollect 与 hourly 的 collect 可能撞在一起，同一时刻只跑一份，后来的直接复用结果，避免同一快照双写双记账。 */
  collect(client: BdApi = this.client(), maxAgeHours = 48): Promise<Record<string, number>> {
    if (!this.collecting) this.collecting = this.collectOnce(client, maxAgeHours).finally(() => { this.collecting = undefined; });
    return this.collecting;
  }
  private async collectOnce(client: BdApi, maxAgeHours: number): Promise<Record<string, number>> {
    const b = await this.strategy.budget();
    const pending = await this.store.db.query<{ key: string; value: string }>(`SELECT key, argMax(value, updated_at) AS value FROM ${this.store.d}.state WHERE scope = 'bd_job' GROUP BY key HAVING JSONExtractString(value, 'status') = 'running'`);
    const out = { collected: 0, still_running: 0, failed: 0, expired: 0, new: 0 };
    for (const p of pending) {
      const job = JSON.parse(p.value) as Job;
      if (job.status !== 'running') continue;
      if (Date.now() / 1000 - Number(job.triggered_at ?? 0) > maxAgeHours * 3600) { job.status = 'expired'; await this.store.setState('bd_job', job.snapshot_id, job); out.expired++; continue; }
      const st = await client.progress(job.snapshot_id);
      if (st === 'running') { out.still_running++; continue; }
      if (st !== 'ready') { job.status = 'failed:' + st; await this.store.setState('bd_job', job.snapshot_id, job); out.failed++; continue; }
      const rows = (await client.download(job.snapshot_id)).filter((r) => !r.error && !r.warning_code);
      let ms: Mention[] = [];
      if (job.dataset === 'reddit_posts') ms = rows.map((r) => fromBdRedditPost(r, job.brand, job.keyword, job.run)).filter((m): m is Mention => !!m).map((m) => ({ ...m, source_id: job.source_id ?? '' }));
      else if (job.dataset === 'reddit_comments') {
        const bbu = job.brand_by_url ?? {}, sbu = job.source_by_url ?? {};
        ms = rows.map((r) => fromBdRedditComment(r, bbu[r.post_url ?? ''] ?? '', '', job.run)).filter((m): m is Mention => !!m).map((m) => ({ ...m, source_id: sbu[(m as any).raw ? JSON.parse(m.raw).post_url ?? '' : ''] ?? '' }));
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
  async waitAndCollect(client: BdApi = this.client(), maxWaitSec = 480): Promise<Record<string, number>> {
    const t0 = Date.now();
    await sleep(120_000);
    let last: Record<string, number> = { collected: 0, still_running: 0, failed: 0, expired: 0, new: 0 };
    for (;;) {
      const r = await this.collect(client);
      last = { ...last, collected: last.collected + r.collected, failed: last.failed + r.failed, expired: last.expired + r.expired, new: last.new + r.new, still_running: r.still_running };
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
