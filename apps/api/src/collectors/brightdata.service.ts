// Bright Data Datasets API v3：Reddit 帖子按社区 / 关键词发现、Reddit 评论按帖子 URL。
// 实测边界（2026-09-16/17）：trigger → ready 约 135 秒，必须两阶段（trigger 落 state.bd_job，稍后 collect）；
// discover_by=keyword 时 date / sort_by 必填，date 只接受 Today / Past week 等固定值（Past day 会 400）；
// discover_by=subreddit_url 用 sort_by=New + sort_by_time=Today；假 URL 返回 error 行要过滤；每千条 1.5 美元按 records 记账。
import { Inject, Injectable } from '@nestjs/common';
import { AnalyticsService } from '../analytics/analytics.service';
import { BrandsService } from '../brands/brands.service';
import { esc, newRunId } from '../common/util';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { fromBdRedditComment, fromBdRedditPost } from '../mentions/normalize';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';

const BASE = 'https://api.brightdata.com/datasets/v3';
export const DATASET_REDDIT_POSTS = 'gd_lvz8ah06191smkebj4';
export const DATASET_REDDIT_COMMENTS = 'gd_lvzdpsdlw09j6t702';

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
    return ((await r.json()) as any).status ?? "unknown";
  }
  async download(snapshotId: string): Promise<Record<string, any>[]> {
    const r = await fetch(`${BASE}/snapshot/${snapshotId}?format=json`, { headers: this.headers(), signal: AbortSignal.timeout(120_000) });
    if (r.status === 202) return [];
    if (!r.ok) throw new Error(`Bright Data snapshot ${r.status}`);
    const data = await r.json();
    return Array.isArray(data) ? data : [];
  }
}

type Job = { snapshot_id: string; dataset: string; brand: string; keyword: string; run: string; status: string; triggered_at: number; records?: number; new?: number; brand_by_url?: Record<string, string> };

@Injectable()
export class BrightDataService {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig, private readonly store: StoreService, private readonly brands: BrandsService, private readonly analytics: AnalyticsService) {}
  client(): BdApi { return new BdClient(this.cfg.MEDO_BRIGHTDATA_TOKEN); }

  /** 两类发现各触发一次：品牌 / 赛道社区按 subreddit 拉当天最新帖（主力）；域名级精确关键词兜底。 */
  async triggerRedditPosts(client: BdApi = this.client()): Promise<Record<string, unknown>> {
    const b = await this.brands.budget();
    const run = newRunId('bdr');
    const perSub = Number(b.reddit_posts_per_subreddit), perKw = Number(b.reddit_posts_per_keyword);
    const targets: [string, 'subreddit_url' | 'keyword', string][] = [];
    for (const br of await this.brands.brands()) {
      for (const sub of br.reddit_subreddits ?? []) targets.push([br.name, 'subreddit_url', `https://www.reddit.com/r/${sub}/`]);
      for (const kw of br.reddit_keywords ?? []) targets.push([br.name, 'keyword', kw]);
    }
    for (const sub of await this.brands.industrySubreddits()) targets.push(['', 'subreddit_url', `https://www.reddit.com/r/${sub}/`]);
    let jobs = 0;
    for (const [brand, by, value] of targets) {
      const sid = by === 'subreddit_url'
        ? await client.trigger(DATASET_REDDIT_POSTS, [{ url: value, sort_by: 'New', sort_by_time: 'Today' }], { type: 'discover_new', discover_by: 'subreddit_url', limit_per_input: perSub })
        : await client.trigger(DATASET_REDDIT_POSTS, [{ keyword: value, date: 'Today', sort_by: 'New' }], { type: 'discover_new', discover_by: 'keyword', limit_per_input: perKw });
      const job: Job = { snapshot_id: sid, dataset: 'reddit_posts', brand, keyword: by === 'keyword' ? value : 'r/' + value.replace(/\/$/, '').split('/').pop(), run, status: 'running', triggered_at: Date.now() / 1000 };
      await this.store.setState('bd_job', sid, job);
      jobs++;
    }
    return { run, jobs };
  }

  /** 挑近 3 天互动最高、还没抓过评论、且已判定相关的帖子（未打标的只认品牌社区），按 URL 触发评论抓取。 */
  async triggerRedditComments(client: BdApi = this.client(), maxPosts?: number): Promise<Record<string, unknown>> {
    const b = await this.brands.budget();
    const max = maxPosts ?? Number(b.reddit_comment_posts_per_day);
    const d = this.store.d;
    const subs = new Set<string>();
    for (const br of await this.brands.brands()) for (const s of br.reddit_subreddits ?? []) subs.add(s.toLowerCase());
    const subsSql = [...subs].sort().map((x) => `'${esc(x)}'`).join(',') || "''";
    const rows = await this.store.db.query<{ external_id: string; url: string; brand_hint: string }>(`
      SELECT m.external_id AS external_id, m.url AS url, m.brand_hint AS brand_hint, m.metrics['comments'] AS c
      FROM ${d}.mentions AS m
      LEFT JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      LEFT JOIN (SELECT DISTINCT key FROM ${d}.state WHERE scope = 'reddit_comments_done') AS s ON s.key = m.external_id
      WHERE m.platform = 'reddit' AND m.published_at >= now() - INTERVAL 3 DAY AND m.metrics['comments'] >= 3 AND s.key = ''
        AND (v.relevant = 1 OR (v.external_id = '' AND lower(m.community) IN (${subsSql})))
      ORDER BY c DESC LIMIT ${Math.trunc(max)}`);
    if (!rows.length) return { jobs: 0 };
    const run = newRunId('bdc');
    const sid = await client.trigger(DATASET_REDDIT_COMMENTS, rows.map((r) => ({ url: r.url })));
    const brandByUrl = Object.fromEntries(rows.map((r) => [r.url, r.brand_hint]));
    await this.store.setState('bd_job', sid, { snapshot_id: sid, dataset: 'reddit_comments', brand: '', keyword: '', run, status: 'running', triggered_at: Date.now() / 1000, brand_by_url: brandByUrl } satisfies Job);
    for (const r of rows) await this.store.setState('reddit_comments_done', r.external_id, { snapshot_id: sid });
    return { run, jobs: 1, posts: rows.length };
  }

  /** 阶段二：收集已 ready 的快照。 */
  async collect(client: BdApi = this.client(), maxAgeHours = 48): Promise<Record<string, number>> {
    const b = await this.brands.budget();
    const pending = await this.store.db.query<{ key: string; value: string }>(`SELECT key, argMax(value, updated_at) AS value FROM ${this.store.d}.state WHERE scope = 'bd_job' GROUP BY key`);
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
      if (job.dataset === 'reddit_posts') ms = rows.map((r) => fromBdRedditPost(r, job.brand, job.keyword, job.run)).filter((m): m is Mention => !!m);
      else if (job.dataset === 'reddit_comments') {
        const bbu = job.brand_by_url ?? {};
        ms = rows.map((r) => fromBdRedditComment(r, bbu[r.post_url ?? ''] ?? '', '', job.run)).filter((m): m is Mention => !!m);
      }
      const [, nw] = await this.store.upsertMentions(ms);
      await this.store.recordUsage('brightdata', job.dataset, job.brand ?? '', rows.length, nw, job.run, (rows.length * Number(b.bd_price_per_1k)) / 1000);
      job.status = 'done'; job.records = rows.length; job.new = nw;
      await this.store.setState('bd_job', job.snapshot_id, job);
      out.collected++; out.new += nw;
    }
    return out;
  }
}
