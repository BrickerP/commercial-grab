// 营销爆款数据集的读写：原始内容、快照、标签、对标账号、转发、每日精选、竞品广告。表结构见 apps/api/ddl/010_marketing_ugc.sql、012_ugc_relevance.sql。
import { Injectable } from '@nestjs/common';
import { effectiveEngagement, ugcScore, velocityOf, type CreatorStatus, type UgcDiscovery } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { clip, esc } from '../common/util';
import type { UgcAd, UgcPost } from './normalize';

const D0 = new Date(0);
const asDate = (v: unknown): Date | undefined => {
  if (!v) return undefined;
  const s = String(v).replace(' ', 'T');
  const d = new Date(/[Z+]/.test(s.slice(10)) ? s : s + 'Z');
  return Number.isNaN(d.getTime()) || d.getTime() <= 0 ? undefined : d;
};
export const isoOf = (v: unknown): string => asDate(v)?.toISOString() ?? '';
export const metricsOf = (m: unknown): Record<string, number> => Object.fromEntries(Object.entries((m ?? {}) as Record<string, unknown>).map(([k, v]) => [k, Number(v) || 0]));

/** 周报用的一条爆款：原文链接、营销标签和算好的 UGC 分。 */
export type WeekHit = {
  platform: string; external_id: string; url: string; author: string; author_name: string; published_at: string; metrics: Record<string, number>; engagement: number; score: number;
  /** 作者是已跟踪的对标账号（状态 tracked 或 slowed） */
  tracked: boolean;
  format: string; hook_zh: string; theme: string; replicable: boolean; replicate_how: string; risk: string; summary_zh: string;
};
const utcSql = (d: Date) => `toDateTime64('${d.toISOString().slice(0, 23).replace('T', ' ')}', 3, 'UTC')`;
/** 一行标签的首次打标时间：早于 first_labeled_at 字段的旧标签是 0，按它自己的 labeled_at 算。 */
const FIRST_LABELED = `if(toUnixTimestamp64Milli(first_labeled_at) > 0, first_labeled_at, labeled_at)`;
/**
 * 爆款的键：打过营销标签、且最新一版标签判为相关的。判为无关的（relevant = 0）不算爆款：不进爆款榜、精选、周报、总览计数、快照回抓，
 * 也不算对标账号命中与信息源产出。凡是「算爆款」的地方都用它，不直接拿 ugc_labels 的键。
 */
export const ugcHitKeysSql = (d: string) => `(SELECT platform, external_id FROM ${d}.ugc_labels GROUP BY platform, external_id HAVING argMax(relevant, labeled_at) = 1)`;

export type CreatorRow = {
  platform: string; handle: string; author_id: string; display_name: string; followers: number; category: string; status: CreatorStatus; origin: string;
  baseline: number; baseline_at: string; hits_30d: number; last_hit_at: string; first_seen: string; slowed_at: string; tracked_at: string; note: string; updated_at: string;
};
const CREATOR_COLS = ['author_id', 'display_name', 'followers', 'category', 'status', 'origin', 'baseline', 'baseline_at', 'hits_30d', 'last_hit_at', 'first_seen', 'slowed_at', 'tracked_at', 'note'] as const;

@Injectable()
export class UgcStore {
  constructor(readonly db: ClickHouseService) {}
  get d() { return this.db.database; }

  /** 每条内容最新一次快照的互动数。 */
  latestSql(): string {
    return `(SELECT platform, external_id, argMax(metrics, taken_at) AS m, max(taken_at) AS last_at, count() AS snaps FROM ${this.d}.ugc_snapshots GROUP BY platform, external_id)`;
  }
  /** 每条内容最新的营销标签。 */
  labelsSql(): string {
    const cols = ['relevant', 'format', 'hook', 'hook_zh', 'theme', 'replicable', 'replicate_how', 'risk', 'fit_platforms', 'summary_zh', 'model', 'prompt_version'];
    return `(SELECT platform, external_id, ${cols.map((c) => `argMax(${c}, labeled_at) AS ${c}`).join(', ')}, max(labeled_at) AS labeled_last FROM ${this.d}.ugc_labels GROUP BY platform, external_id)`;
  }

  /** 转发过每条原帖的对标账号。 */
  repostsSql(): string {
    return `(SELECT platform, external_id, groupUniqArray(by_handle) AS by FROM ${this.d}.ugc_reposts WHERE external_id != '' GROUP BY platform, external_id)`;
  }
  hitKeysSql(): string { return ugcHitKeysSql(this.d); }

  async existingKeys(platform: string, ids: string[]): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const rows = await this.db.query<{ external_id: string }>(`SELECT DISTINCT external_id FROM ${this.d}.ugc_items WHERE platform = '${esc(platform)}' AND external_id IN (${ids.map((x) => `'${esc(x)}'`).join(',')})`);
    return new Set(rows.map((r) => String(r.external_id)));
  }

  /**
   * 写一批发现的内容：库里没有的写进 ugc_items，全部（含已有的）各记一次互动快照 —— 搜索重新返回一条老帖子时，它的最新互动数是白拿的。
   * 返回新入库的条数。
   */
  async saveItems(posts: UgcPost[], ctx: { source_id: string; discovery: UgcDiscovery; query: string; run: string; parent_id?: string }, now = new Date()): Promise<number> {
    const uniq = [...new Map(posts.map((p) => [`${p.platform}:${p.external_id}`, p])).values()];
    if (!uniq.length) return 0;
    const fresh: UgcPost[] = [];
    for (const platform of new Set(uniq.map((p) => p.platform))) {
      const list = uniq.filter((p) => p.platform === platform);
      const have = await this.existingKeys(platform, list.map((p) => p.external_id));
      fresh.push(...list.filter((p) => !have.has(p.external_id)));
    }
    if (fresh.length) await this.db.insert('ugc_items', fresh.map((p) => ({
      platform: p.platform, external_id: p.external_id, url: p.url, author: p.author, author_id: p.author_id, author_name: p.author_name, author_followers: p.followers,
      title: clip(p.title, 500), text: clip(p.text, 20000), lang: p.lang, published_at: p.published_at ?? now, metrics: p.metrics, source_id: ctx.source_id,
      discovery: ctx.discovery, query: clip(ctx.query, 300), parent_id: ctx.parent_id ?? '', raw: clip(JSON.stringify(p.raw ?? {}), 60000), source_run: ctx.run, fetched_at: now,
    })));
    await this.addSnapshots(uniq.map((p) => ({ platform: p.platform, external_id: p.external_id, metrics: p.metrics as Record<string, number>, published_at: p.published_at })), ctx.run, now);
    return fresh.length;
  }

  /** 已经处理过的转推（按转推自己的 id）：找过原帖的不再花钱找。 */
  async knownReposts(platform: string, ids: string[]): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const rows = await this.db.query<{ repost_id: string }>(`SELECT DISTINCT repost_id FROM ${this.d}.ugc_reposts WHERE platform = '${esc(platform)}' AND repost_id IN (${ids.map((x) => `'${esc(x)}'`).join(',')})`);
    return new Set(rows.map((r) => String(r.repost_id)));
  }
  async saveRepost(r: { platform: string; repost_id: string; by_handle: string; external_id: string; found: boolean }, now = new Date()): Promise<void> {
    await this.db.insert('ugc_reposts', [{ ...r, found: r.found ? 1 : 0, seen_at: now }]);
  }

  async addSnapshots(rows: { platform: string; external_id: string; metrics: Record<string, number>; published_at?: Date }[], run: string, now = new Date()): Promise<void> {
    if (!rows.length) return;
    await this.db.insert('ugc_snapshots', rows.map((r) => ({
      platform: r.platform, external_id: r.external_id, taken_at: now, metrics: r.metrics, source_run: run,
      age_hours: r.published_at ? Math.max(0, Math.round(((now.getTime() - r.published_at.getTime()) / 3600_000) * 10) / 10) : 0,
    })));
  }

  /** 发布时间缺失（YouTube Shorts 搜索不给）的条目由单条回抓补上：重写一行 ugc_items（版本列更新，其余字段沿用）。 */
  async fixPublishedAt(platform: string, externalId: string, at: Date): Promise<void> {
    const rows = await this.db.query<Row>(`SELECT * FROM ${this.d}.ugc_items FINAL WHERE platform = '${esc(platform)}' AND external_id = '${esc(externalId)}' LIMIT 1`);
    if (!rows.length) return;
    await this.db.insert('ugc_items', [{ ...rows[0], published_at: at, fetched_at: new Date() }]);
  }

  /**
   * 近 days 天发布的内容与它们的最新互动数、作者基线、有没有营销标签：算爆款、挑送标、选每日精选都从这里取。
   */
  /** labeled：打过营销标签（不管相关不相关，送标看它）；hit：算爆款（打过标签且判为相关）。 */
  async recent(days: number, extraWhere = ''): Promise<{ platform: string; external_id: string; author: string; author_id: string; author_name: string; author_followers: number; published_at: string; discovery: string; metrics: Record<string, number>; engagement: number; baseline: number; labeled: boolean; hit: boolean; prompt_version: string; empty_label: boolean; snaps: number }[]> {
    const d = this.d;
    const rows = await this.db.query<Row>(`
      SELECT i.platform AS platform, i.external_id AS external_id, i.author AS author, i.author_id AS author_id, i.author_name AS author_name, i.author_followers AS author_followers, i.published_at AS published_at, i.discovery AS discovery,
             s.m AS m, s.snaps AS snaps, c.baseline AS baseline, l.prompt_version AS pv, l.external_id != '' AS labeled, l.relevant AS rel,
             (l.hook_zh = '' AND l.summary_zh = '' AND l.theme = '') AS empty
      FROM (SELECT platform, external_id, author, author_id, author_name, author_followers, published_at, discovery FROM ${d}.ugc_items FINAL WHERE published_at >= now() - INTERVAL ${Math.trunc(days)} DAY ${extraWhere}) AS i
      LEFT JOIN ${this.latestSql()} AS s ON s.platform = i.platform AND s.external_id = i.external_id
      LEFT JOIN (SELECT platform, handle, argMax(baseline, updated_at) AS baseline FROM ${d}.creators GROUP BY platform, handle) AS c ON c.platform = i.platform AND c.handle = i.author
      LEFT JOIN ${this.labelsSql()} AS l ON l.platform = i.platform AND l.external_id = i.external_id
      SETTINGS join_use_nulls = 0`);
    return rows.map((r) => {
      const metrics = metricsOf(r.m);
      return { platform: String(r.platform), external_id: String(r.external_id), author: String(r.author), author_id: String(r.author_id), author_name: String(r.author_name), author_followers: Number(r.author_followers) || 0, published_at: isoOf(r.published_at),
        discovery: String(r.discovery), metrics, engagement: effectiveEngagement(metrics), baseline: Number(r.baseline) || 0, labeled: Number(r.labeled) === 1, hit: Number(r.labeled) === 1 && Number(r.rel) === 1, prompt_version: String(r.pv ?? ''), empty_label: Number(r.labeled) === 1 && Number(r.empty) === 1, snaps: Number(r.snaps) || 0 };
    });
  }

  async items(keys: { platform: string; external_id: string }[]): Promise<Row[]> {
    if (!keys.length) return [];
    const cond = keys.map((k) => `(platform = '${esc(k.platform)}' AND external_id = '${esc(k.external_id)}')`).join(' OR ');
    return this.db.query<Row>(`SELECT platform, external_id, author, author_name, title, text, url, metrics FROM ${this.d}.ugc_items FINAL WHERE ${cond}`);
  }

  /** 写营销标签。first_labeled_at 是第一次打标的时间：重打（换提示词版本）时沿用库里的，周报靠它把每条爆款只算进一期。 */
  async upsertLabels(rows: Record<string, unknown>[], now = new Date()): Promise<void> {
    if (!rows.length) return;
    const keys = rows.map((r) => `('${esc(String(r.platform))}', '${esc(String(r.external_id))}')`).join(',');
    const first = new Map((await this.db.query<Row>(`SELECT platform, external_id, min(${FIRST_LABELED}) AS f FROM ${this.d}.ugc_labels WHERE (platform, external_id) IN (${keys}) GROUP BY platform, external_id`))
      .map((r) => [`${r.platform}:${r.external_id}`, asDate(r.f)]));
    await this.db.insert('ugc_labels', rows.map((r) => ({ ...r, labeled_at: now, first_labeled_at: first.get(`${r.platform}:${r.external_id}`) ?? now })));
  }

  /** 每个时间段（按发布时间，含头不含尾）的入库条数与其中进了爆款（有营销标签且判为相关）的条数。首页总览用。 */
  async periodCounts(ranges: { start: Date; end: Date }[]): Promise<{ total: number; useful: number }[]> {
    const t = (d: Date) => `toDateTime('${d.toISOString().slice(0, 19).replace('T', ' ')}', 'UTC')`;
    const cols = ranges.flatMap((r, i) => [`countIf(i.published_at >= ${t(r.start)} AND i.published_at < ${t(r.end)}) AS t${i}`,
      `countIf(i.published_at >= ${t(r.start)} AND i.published_at < ${t(r.end)} AND l.external_id != '') AS u${i}`]);
    const [row] = await this.db.query<Row>(`SELECT ${cols.join(', ')}
      FROM (SELECT platform, external_id, published_at FROM ${this.d}.ugc_items FINAL) AS i
      LEFT JOIN ${this.hitKeysSql()} AS l ON l.platform = i.platform AND l.external_id = i.external_id
      SETTINGS join_use_nulls = 0`);
    return ranges.map((_, i) => ({ total: Number(row?.[`t${i}`]) || 0, useful: Number(row?.[`u${i}`]) || 0 }));
  }

  /**
   * 一段时间内（含头不含尾）进了爆款的内容：总条数与按 UGC 分排的前 limit 条。周报用。
   * 按首次打标时间算，不按发布时间：爆款要起量后才打标，上周末发、本周才打标的算本周；重打不改首次打标时间，不会再算进一期。
   * 标签字段取最新一版。UGC 分和 /v1 列表同一口径：最新快照的互动数、作者基线、最近两次快照的增速。
   */
  async hitsIn(range: { start: Date; end: Date }, limit: number): Promise<{ total: number; top: WeekHit[] }> {
    const d = this.d;
    const where = `(platform, external_id) IN (SELECT platform, external_id FROM ${d}.ugc_labels GROUP BY platform, external_id
      HAVING min(${FIRST_LABELED}) >= ${utcSql(range.start)} AND min(${FIRST_LABELED}) < ${utcSql(range.end)} AND argMax(relevant, labeled_at) = 1)`;
    const rows = await this.db.query<Row>(`
      SELECT i.platform AS platform, i.external_id AS external_id, i.url AS url, i.author AS author, i.author_name AS author_name, i.author_followers AS author_followers, i.published_at AS published_at,
             i.metrics AS metrics, s.m AS latest, c.baseline AS baseline, c.status AS creator_status, l.format AS format, l.hook_zh AS hook_zh, l.theme AS theme, l.replicable AS replicable, l.replicate_how AS replicate_how, l.risk AS risk, l.summary_zh AS summary_zh
      FROM (SELECT platform, external_id, url, author, author_name, author_followers, published_at, metrics FROM ${d}.ugc_items FINAL WHERE ${where}) AS i
      INNER JOIN ${this.labelsSql()} AS l ON l.platform = i.platform AND l.external_id = i.external_id
      LEFT JOIN ${this.latestSql()} AS s ON s.platform = i.platform AND s.external_id = i.external_id
      LEFT JOIN (SELECT platform, handle, argMax(baseline, updated_at) AS baseline, argMax(status, updated_at) AS status FROM ${d}.creators GROUP BY platform, handle) AS c ON c.platform = i.platform AND c.handle = i.author
      SETTINGS join_use_nulls = 0`);
    if (!rows.length) return { total: 0, top: [] };
    const snaps = new Map<string, { at: string; metrics: Record<string, number> }[]>();
    for (const r of await this.db.query<Row>(`SELECT platform, external_id, taken_at, metrics FROM ${d}.ugc_snapshots FINAL
      WHERE (platform, external_id) IN (SELECT platform, external_id FROM ${d}.ugc_items WHERE ${where}) ORDER BY taken_at`)) {
      const k = `${r.platform}:${r.external_id}`;
      snaps.set(k, [...(snaps.get(k) ?? []), { at: isoOf(r.taken_at), metrics: metricsOf(r.metrics) }]);
    }
    const hits: WeekHit[] = rows.map((r) => {
      const latest = metricsOf(r.latest);
      const metrics = Object.keys(latest).length ? latest : metricsOf(r.metrics);
      const velocity = velocityOf(snaps.get(`${r.platform}:${r.external_id}`) ?? []);
      return {
        platform: String(r.platform), external_id: String(r.external_id), url: String(r.url), author: String(r.author), author_name: String(r.author_name), published_at: isoOf(r.published_at), metrics,
        engagement: effectiveEngagement(metrics), score: Math.round(ugcScore({ metrics, followers: Number(r.author_followers) || 0, baseline: Number(r.baseline) || 0, velocity }) * 10) / 10,
        tracked: ['tracked', 'slowed'].includes(String(r.creator_status ?? '')),
        format: String(r.format), hook_zh: String(r.hook_zh), theme: String(r.theme), replicable: Number(r.replicable) === 1, replicate_how: String(r.replicate_how), risk: String(r.risk), summary_zh: String(r.summary_zh),
      };
    });
    hits.sort((a, b) => b.score - a.score || b.engagement - a.engagement || `${a.platform}:${a.external_id}`.localeCompare(`${b.platform}:${b.external_id}`));
    return { total: hits.length, top: hits.slice(0, Math.trunc(limit)) };
  }

  /**
   * 最近一份每日精选的前 limit 条，带原文链接与营销标签里的钩子、概括。首页总览用；
   * 不经 UgcQueryService：那边依赖 /v1 的游标工具，首页的控制器再引它会成循环引用。
   */
  async latestPicks(limit: number): Promise<{ day: string | null; rows: { platform: string; external_id: string; url: string; title: string; text: string; hook_zh: string; summary_zh: string }[] }> {
    const [last] = await this.db.query<{ day: string }>(`SELECT toString(max(day)) AS day FROM ${this.d}.ugc_picks FINAL WHERE external_id != ''`);
    const day = last && last.day && last.day !== '1970-01-01' ? String(last.day) : null;
    if (!day) return { day: null, rows: [] };
    const rows = await this.db.query<Row>(`
      SELECT p.rank AS rank, i.platform AS platform, i.external_id AS external_id, i.url AS url, i.title AS title, i.text AS text, l.hook_zh AS hook_zh, l.summary_zh AS summary_zh
      FROM (SELECT rank, platform, external_id FROM ${this.d}.ugc_picks FINAL WHERE day = '${esc(day)}' AND external_id != '' ORDER BY rank LIMIT ${Math.trunc(limit)}) AS p
      INNER JOIN (SELECT platform, external_id, url, title, text FROM ${this.d}.ugc_items FINAL) AS i ON i.platform = p.platform AND i.external_id = p.external_id
      LEFT JOIN ${this.labelsSql()} AS l ON l.platform = p.platform AND l.external_id = p.external_id
      WHERE l.external_id = '' OR l.relevant = 1
      ORDER BY rank SETTINGS join_use_nulls = 0`);
    return { day, rows: rows.map((r) => ({ platform: String(r.platform), external_id: String(r.external_id), url: String(r.url), title: String(r.title), text: String(r.text), hook_zh: String(r.hook_zh ?? ''), summary_zh: String(r.summary_zh ?? '') })) };
  }

  // ---------- 对标账号 ----------
  async creators(where = ''): Promise<CreatorRow[]> {
    const rows = await this.db.query<Row>(`SELECT platform, handle, ${CREATOR_COLS.map((c) => `argMax(${c}, updated_at) AS ${c}_`).join(', ')}, max(updated_at) AS updated_last
      FROM ${this.d}.creators GROUP BY platform, handle ${where ? `HAVING ${where}` : ''}`);
    return rows.map((r) => ({
      platform: String(r.platform), handle: String(r.handle), author_id: String(r.author_id_), display_name: String(r.display_name_), followers: Number(r.followers_) || 0, category: String(r.category_),
      status: String(r.status_) as CreatorStatus, origin: String(r.origin_), baseline: Number(r.baseline_) || 0, baseline_at: isoOf(r.baseline_at_), hits_30d: Number(r.hits_30d_) || 0,
      last_hit_at: isoOf(r.last_hit_at_), first_seen: isoOf(r.first_seen_), slowed_at: isoOf(r.slowed_at_), tracked_at: isoOf(r.tracked_at_), note: String(r.note_), updated_at: isoOf(r.updated_last),
    }));
  }
  /** 一个账号的当前版本（没有返回 undefined）。 */
  async creator(platform: string, handle: string): Promise<CreatorRow | undefined> {
    return (await this.creators(`platform = '${esc(platform)}' AND handle = '${esc(handle.toLowerCase().replace(/^@/, ''))}'`))[0];
  }
  /** 写一个账号的新版本：没给的字段沿用旧值。 */
  async saveCreator(c: Partial<CreatorRow> & { platform: string; handle: string }, prev?: CreatorRow): Promise<void> {
    const base: Partial<CreatorRow> = prev ?? { author_id: '', display_name: '', followers: 0, category: '', status: 'candidate', origin: 'discovered', baseline: 0, hits_30d: 0, note: '' };
    const m = { ...base, ...c };
    const dt = (v: unknown) => asDate(v) ?? D0;
    await this.db.insert('creators', [{
      platform: m.platform, handle: String(m.handle).toLowerCase().replace(/^@/, ''), author_id: m.author_id ?? '', display_name: m.display_name ?? '', followers: Math.max(0, Math.trunc(m.followers ?? 0)),
      category: m.category ?? '', status: m.status ?? 'candidate', origin: m.origin ?? 'discovered', baseline: m.baseline ?? 0, baseline_at: dt(m.baseline_at), hits_30d: Math.max(0, m.hits_30d ?? 0),
      last_hit_at: dt(m.last_hit_at), first_seen: dt(m.first_seen) === D0 ? new Date() : dt(m.first_seen), slowed_at: dt(m.slowed_at), tracked_at: dt(m.tracked_at), note: clip(m.note ?? '', 500), updated_at: new Date(),
    }]);
  }

  // ---------- 竞品广告与精选 ----------
  /**
   * 写一批广告：全部写入（同一条再写一次刷新在投状态、最后见到的时间），返回其中库里原来没有的条数，任务输出与用量的「新增」按它记。
   */
  async saveAds(ads: UgcAd[], advertiser: string, sourceId: string): Promise<number> {
    if (!ads.length) return 0;
    const fresh = new Set<string>();
    for (const network of new Set(ads.map((a) => a.network))) {
      const ids = [...new Set(ads.filter((a) => a.network === network).map((a) => a.ad_id))];
      const have = new Set((await this.db.query<{ ad_id: string }>(`SELECT DISTINCT ad_id FROM ${this.d}.ugc_ads WHERE network = '${esc(network)}' AND ad_id IN (${ids.map((x) => `'${esc(x)}'`).join(',')})`)).map((r) => String(r.ad_id)));
      for (const id of ids) if (!have.has(id)) fresh.add(`${network}:${id}`);
    }
    await this.db.insert('ugc_ads', ads.map((a) => ({
      network: a.network, ad_id: a.ad_id, advertiser, page_id: a.page_id, domain: a.domain, title: clip(a.title, 500), text: clip(a.text, 5000), cta: clip(a.cta, 200),
      landing_url: clip(a.landing_url, 1000), media_url: clip(a.media_url, 1000), started_at: a.started_at ?? D0, ended_at: a.ended_at ?? D0, active: a.active ? 1 : 0, source_id: sourceId,
      raw: clip(JSON.stringify(a.raw ?? {}), 30000), fetched_at: new Date(),
    })));
    return fresh.size;
  }
  async hasPicks(day: string): Promise<boolean> {
    const [r] = await this.db.query<{ n: number }>(`SELECT count() AS n FROM ${this.d}.ugc_picks WHERE day = '${esc(day)}'`);
    return Number(r?.n ?? 0) > 0;
  }
  async savePicks(day: string, picks: { platform: string; external_id: string; score: number; reason: string }[]): Promise<void> {
    const now = new Date();
    // 同一天重跑：名次少了的那几行要清掉，否则旧的第 19、20 名会留着。写一行空占位覆盖它们（读取时过滤掉 external_id 为空的）
    const rows = picks.map((p, i) => ({ day, rank: i + 1, platform: p.platform, external_id: p.external_id, score: p.score, reason: clip(p.reason, 300), built_at: now }));
    for (let r = picks.length + 1; r <= 20; r++) rows.push({ day, rank: r, platform: '', external_id: '', score: 0, reason: '', built_at: now });
    await this.db.insert('ugc_picks', rows);
  }
}
