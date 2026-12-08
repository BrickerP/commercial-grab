// 营销爆款数据集的读：/v1/marketing 与网页的 /api/marketing 共用。返回原文全文、最新互动数、营销标签和 UGC 分；字段是白名单，不返回平台原始 JSON。
import { Injectable } from '@nestjs/common';
import { effectiveEngagement, ugcScore, velocityOf, type CreatorView, type UgcAdView, type UgcItemView, type UgcItemDetailView, type UgcOfftopic, type UgcPickView, type UgcSnapshotView, type UgcTrend } from '@medo-radar/shared';
import { type Row } from '../clickhouse/clickhouse.service';
import { esc } from '../common/util';
import { ApiProblem } from '../open-api/problem';
import { decodeCursor, encodeCursor, isOffsetCursor } from '../open-api/v1.service';
import { mediaUrlsOf } from './normalize';
import { ADS_STALE_DAYS } from './ugc-collect.service';
import { UgcStore, isoOf, metricsOf } from './ugc.store';

/** offtopic：判为无关的爆款怎么处理（不传按 hide），见 UGC_OFFTOPIC。 */
export type UgcFilter = { platform?: string; discovery?: string; theme?: string; author?: string; words?: string[]; days: number; hitsOnly: boolean; replicable?: boolean; minScore?: number; offtopic?: UgcOfftopic };
export const UGC_SORTS = ['score', 'engagement', 'velocity', 'published'] as const;
export type UgcSort = (typeof UGC_SORTS)[number];

/** ugc_items 的列：多表 JOIN 里 i.* 会带上表前缀，逐列起别名 */
const ITEM_COLS = ['platform', 'external_id', 'url', 'author', 'author_id', 'author_name', 'author_followers', 'title', 'text', 'lang', 'published_at', 'metrics', 'source_id', 'discovery', 'query', 'parent_id', 'fetched_at'];
/** 最近两次快照的互动量（和 velocity 同一口径）；不足两次为 null */
export function trendOf(snaps: UgcSnapshotView[] | undefined): UgcTrend | null {
  if (!snaps || snaps.length < 2) return null;
  const a = snaps[snaps.length - 2], b = snaps[snaps.length - 1];
  return { from: { at: a.at, engagement: effectiveEngagement(a.metrics) }, to: { at: b.at, engagement: effectiveEngagement(b.metrics) } };
}
const isChanges = (v: Record<string, unknown>) => typeof v.t === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v.t) && typeof v.p === 'string' && typeof v.e === 'string';

/** 判为无关的爆款在列表里怎么筛（作用在关联后的标签 l 上）。没标签的行 relevant 是 0，所以 hide 要放过没标签的（不只看爆款时）。 */
export function offtopicWhere(mode: UgcOfftopic = 'hide'): string {
  return mode === 'include' ? '' : mode === 'only' ? `(l.external_id != '' AND l.relevant = 0)` : `(l.external_id = '' OR l.relevant = 1)`;
}

/** 对标账号没有分类（自动发现）时，在筛选参数与分类计数里用的值。 */
export const CREATOR_NO_CATEGORY = 'none';
export const inCategory = (c: string, want?: string): boolean => (want === undefined ? true : want === CREATOR_NO_CATEGORY ? !c : c === want);

@Injectable()
export class UgcQueryService {
  constructor(private readonly ugc: UgcStore) {}
  private get d() { return this.ugc.d; }

  /**
   * 条目宽表：原文 + 最新快照 + 营销标签 + 作者基线。where 作用在 ugc_items 上，labelWhere 作用在关联后的标签上（l.*，没标签的行各列是空值）。
   * text：列表先不取正文（几千条的正文很大），排好序后只给当页补；raw（平台原始 JSON）只有单条详情拿来挑媒体链接，不对外返回。
   */
  private async wide(where: string, opts: { text?: boolean; raw?: boolean; labelWhere?: string } = {}): Promise<Row[]> {
    const d = this.d;
    const cols = [...ITEM_COLS.filter((c) => opts.text !== false || c !== 'text'), ...(opts.raw ? ['raw'] : [])];
    return this.ugc.db.query<Row>(`
      SELECT ${cols.map((c) => `i.${c} AS ${c}`).join(', ')}, s.m AS latest, l.format AS l_format, l.hook AS l_hook, l.hook_zh AS l_hook_zh, l.theme AS l_theme, l.replicable AS l_replicable, l.replicate_how AS l_replicate_how,
             l.risk AS l_risk, l.fit_platforms AS l_fit, l.summary_zh AS l_summary, l.labeled_last AS l_at, l.external_id != '' AS l_has, l.relevant AS l_relevant, c.baseline AS baseline, r.by AS reposted_by
      FROM (SELECT ${cols.join(', ')} FROM ${d}.ugc_items FINAL WHERE ${where}) AS i
      LEFT JOIN ${this.ugc.latestSql()} AS s ON s.platform = i.platform AND s.external_id = i.external_id
      LEFT JOIN ${this.ugc.labelsSql()} AS l ON l.platform = i.platform AND l.external_id = i.external_id
      LEFT JOIN (SELECT platform, handle, argMax(baseline, updated_at) AS baseline FROM ${d}.creators GROUP BY platform, handle) AS c ON c.platform = i.platform AND c.handle = i.author
      LEFT JOIN ${this.ugc.repostsSql()} AS r ON r.platform = i.platform AND r.external_id = i.external_id
      ${opts.labelWhere ? `WHERE ${opts.labelWhere}` : ''}
      SETTINGS join_use_nulls = 0`);
  }
  /** 快照与增速。keys 是少量主键（单条、精选）；列表一次可能几千条，传 itemsWhere 让库里用子查询关联，不把主键拼进 SQL（会超过 max_query_size）。 */
  private async velocities(keys: { platform: string; external_id: string }[], itemsWhere?: string): Promise<Map<string, { v: number; snaps: UgcSnapshotView[] }>> {
    if (!keys.length) return new Map();
    const cond = itemsWhere !== undefined
      ? `(platform, external_id) IN (SELECT platform, external_id FROM ${this.d}.ugc_items WHERE ${itemsWhere})`
      : keys.map((k) => `(platform = '${esc(k.platform)}' AND external_id = '${esc(k.external_id)}')`).join(' OR ');
    const rows = await this.ugc.db.query<Row>(`SELECT platform, external_id, taken_at, age_hours, metrics FROM ${this.d}.ugc_snapshots FINAL WHERE ${cond} ORDER BY taken_at`);
    const m = new Map<string, UgcSnapshotView[]>();
    for (const r of rows) {
      const k = `${r.platform}:${r.external_id}`;
      m.set(k, [...(m.get(k) ?? []), { at: isoOf(r.taken_at), age_hours: Number(r.age_hours) || 0, metrics: metricsOf(r.metrics) }]);
    }
    return new Map([...m].map(([k, snaps]) => [k, { v: velocityOf(snaps), snaps }]));
  }
  private view(r: Row, velocity: number): UgcItemView {
    const metrics = Object.keys(metricsOf(r.latest)).length ? metricsOf(r.latest) : metricsOf(r.metrics);
    const has = Number(r.l_has) === 1;
    return {
      id: `${r.platform}:${r.external_id}`, dataset: 'marketing_ugc', platform: String(r.platform), external_id: String(r.external_id), url: String(r.url),
      author: String(r.author), author_name: String(r.author_name), author_followers: Number(r.author_followers) || 0, title: String(r.title), text: String(r.text ?? ''), lang: String(r.lang),
      published_at: isoOf(r.published_at), discovery: String(r.discovery) as UgcItemView['discovery'], query: String(r.query), source_id: String(r.source_id), parent_id: String(r.parent_id),
      metrics, engagement: effectiveEngagement(metrics), velocity: Math.round(velocity * 10) / 10,
      score: ugcScore({ metrics, followers: Number(r.author_followers) || 0, baseline: Number(r.baseline) || 0, velocity }), fetched_at: isoOf(r.fetched_at),
      reposted_by: ((r.reposted_by as string[] | undefined) ?? []).map(String).sort(),
      label: has ? { relevant: Number(r.l_relevant) === 1, format: String(r.l_format), hook: String(r.l_hook), hook_zh: String(r.l_hook_zh), theme: String(r.l_theme), replicable: Number(r.l_replicable) === 1, replicate_how: String(r.l_replicate_how),
        risk: String(r.l_risk), fit_platforms: (r.l_fit as string[]) ?? [], summary_zh: String(r.l_summary), labeled_at: isoOf(r.l_at) } : null,
    };
  }

  /**
   * 条目列表：近 days 天发布的，默认只要爆款（打过营销标签的）。排序在代码里算（UGC 分要用快照算增速），所以 days 最多 30。
   * 判为无关的默认不给（offtopic = hide）；include 一起给，only 只给判为无关的（网页抽查误杀用）。
   */
  async list(f: UgcFilter, sort: UgcSort, limit: number, cursor?: string): Promise<{ data: UgcItemView[]; next_cursor: string | null }> {
    const off = decodeCursor<{ o: number }>(cursor, isOffsetCursor)?.o ?? 0;
    if (off > 5_000) throw new ApiProblem(400, 'cursor_too_deep', '翻页太深：缩小时间范围或加筛选条件，或者改用 /v1/marketing/items/changes 增量拉取');
    const itemsWhere = this.itemsWhere(f);
    // 爆款、主题、能否做同款都是标签上的条件，在库里关联时筛（没标签的行标签列是空值：主题对不上、能否做同款算 0）
    const labelWhere = [f.hitsOnly ? `l.external_id != ''` : '', offtopicWhere(f.offtopic), f.theme ? `l.theme = '${esc(f.theme.toLowerCase())}'` : '', f.replicable !== undefined ? `l.replicable = ${f.replicable ? 1 : 0}` : ''].filter(Boolean).join(' AND ');
    const rows = await this.wide(itemsWhere, { text: false, labelWhere });
    const vel = sort === 'score' || sort === 'velocity' || f.minScore !== undefined ? await this.velocities(rows.map((r) => ({ platform: String(r.platform), external_id: String(r.external_id) })), itemsWhere) : new Map();
    const withTrend = sort === 'score' || sort === 'velocity';
    let views = rows.map((r) => {
      const v = vel.get(`${r.platform}:${r.external_id}`);
      const out = this.view(r, v?.v ?? 0);
      return withTrend ? { ...out, trend: trendOf(v?.snaps) } : out;
    });
    if (f.minScore !== undefined) views = views.filter((v) => v.score >= f.minScore!);
    const key: Record<UgcSort, (v: UgcItemView) => number> = { score: (v) => v.score, engagement: (v) => v.engagement, velocity: (v) => v.velocity, published: (v) => Date.parse(v.published_at) || 0 };
    views.sort((a, b) => key[sort](b) - key[sort](a) || a.id.localeCompare(b.id));
    const page = views.slice(off, off + limit);
    if (page.length) {
      const texts = new Map((await this.ugc.db.query<Row>(`SELECT platform, external_id, text FROM ${this.d}.ugc_items FINAL WHERE ${page.map((v) => `(platform = '${esc(v.platform)}' AND external_id = '${esc(v.external_id)}')`).join(' OR ')}`))
        .map((r) => [`${r.platform}:${r.external_id}`, String(r.text ?? '')]));
      for (const v of page) v.text = texts.get(v.id) ?? '';
    }
    return { data: page, next_cursor: off + limit < views.length ? encodeCursor({ o: off + limit }) : null };
  }

  /** 判为无关的爆款有几条（网页在榜单上方说明「已隐藏 N 条」）：条件同 list，只是换成只看无关的。 */
  async offtopicCount(f: UgcFilter): Promise<number> {
    const where = this.itemsWhere(f);
    const labelWhere = [offtopicWhere('only'), f.theme ? `l.theme = '${esc(f.theme.toLowerCase())}'` : '', f.replicable !== undefined ? `l.replicable = ${f.replicable ? 1 : 0}` : ''].filter(Boolean).join(' AND ');
    const [row] = await this.ugc.db.query<{ n: number }>(`SELECT count() AS n FROM (SELECT platform, external_id FROM ${this.d}.ugc_items FINAL WHERE ${where}) AS i
      INNER JOIN ${this.ugc.labelsSql()} AS l ON l.platform = i.platform AND l.external_id = i.external_id WHERE ${labelWhere}`);
    return Number(row?.n) || 0;
  }

  private itemsWhere(f: UgcFilter): string {
    const where = [`published_at >= now() - INTERVAL ${Math.trunc(f.days)} DAY`];
    if (f.platform) where.push(`platform = '${esc(f.platform)}'`);
    if (f.discovery) where.push(`discovery = '${esc(f.discovery)}'`);
    // 入库时账号名已转小写（normalize 的 handle），这里只把参数也转小写，列上不套函数
    if (f.author) where.push(`author = '${esc(f.author.toLowerCase().replace(/^@/, ''))}'`);
    for (const w of f.words ?? []) where.push(`(positionCaseInsensitiveUTF8(text, '${esc(w)}') > 0 OR positionCaseInsensitiveUTF8(title, '${esc(w)}') > 0)`);
    return where.join(' AND ');
  }

  /** 一条的详情：原文、标签、历次快照与媒体链接。字段同列表（白名单），不返回平台原始 JSON。 */
  async item(platform: string, externalId: string): Promise<UgcItemDetailView | null> {
    const rows = await this.wide(`platform = '${esc(platform)}' AND external_id = '${esc(externalId)}'`, { raw: true });
    if (!rows.length) return null;
    const vel = await this.velocities([{ platform, external_id: externalId }]);
    const v = vel.get(`${platform}:${externalId}`);
    return { ...this.view(rows[0], v?.v ?? 0), snapshots: v?.snaps ?? [], media: mediaUrlsOf(String(rows[0].raw ?? '')) };
  }

  /**
   * 增量拉取：按营销标签的写入时间，游标 (labeled_at, platform, external_id)。只给爆款；互动数变化不进增量，要最新互动看单条或列表。
   * 判为无关的默认不给正文，只在 removed 里给出键（重判成无关的条目，下游已经同步过的副本据此删掉），游标照样前进；includeOfftopic 时一起放进 data。
   */
  async changes(cursor: string | undefined, since: string | undefined, limit: number, includeOfftopic = false): Promise<{ data: UgcItemView[]; removed: { platform: string; external_id: string; reason: 'offtopic' }[]; next_cursor: string | null; has_more: boolean }> {
    const c = decodeCursor<{ t: string; p: string; e: string }>(cursor, isChanges);
    let cond = `labeled_last <= now64(3) - INTERVAL 5 SECOND`;
    if (c) cond += ` AND (labeled_last, platform, external_id) > (toDateTime64('${c.t.replace('T', ' ').replace('Z', '')}', 3, 'UTC'), '${esc(c.p)}', '${esc(c.e)}')`;
    else if (since) {
      if (!/^\d{4}-\d\d-\d\d(T[\d:.]+Z?)?$/.test(since)) throw new ApiProblem(400, 'invalid_param', 'since 写 UTC 日期或时间，例如 2026-12-01 或 2026-12-01T08:00:00Z');
      cond += ` AND labeled_last >= parseDateTime64BestEffort('${esc(since)}', 3, 'UTC')`;
    }
    const keys = await this.ugc.db.query<Row>(`SELECT platform, external_id, labeled_last, relevant FROM ${this.ugc.labelsSql()} WHERE ${cond} ORDER BY labeled_last, platform, external_id LIMIT ${Math.trunc(limit) + 1}`);
    const more = keys.length > limit;
    const page = keys.slice(0, limit);
    if (!page.length) return { data: [], removed: [], next_cursor: cursor ?? null, has_more: false };
    const want = page.filter((k) => includeOfftopic || Number(k.relevant) === 1);
    const removed = includeOfftopic ? [] : page.filter((k) => Number(k.relevant) !== 1).map((k) => ({ platform: String(k.platform), external_id: String(k.external_id), reason: 'offtopic' as const }));
    const rows = want.length ? await this.wide(want.map((k) => `(platform = '${esc(k.platform)}' AND external_id = '${esc(k.external_id)}')`).join(' OR ')) : [];
    const byKey = new Map(rows.map((r) => [`${r.platform}:${r.external_id}`, r]));
    const data = want.map((k) => byKey.get(`${k.platform}:${k.external_id}`)).filter((r): r is Row => Boolean(r)).map((r) => this.view(r, 0));
    const last = page[page.length - 1];
    return { data, removed, next_cursor: encodeCursor({ t: isoOf(last.labeled_last), p: String(last.platform), e: String(last.external_id) }), has_more: more };
  }

  /** category：名单里的分类原文；`none` 是没有分类的（自动发现的账号）。不传不按分类筛。 */
  async creators(f: { status?: string; platform?: string; category?: string }, limit: number): Promise<CreatorView[]> {
    const where = [f.status ? `status_ = '${esc(f.status)}'` : '', f.platform ? `platform = '${esc(f.platform)}'` : ''].filter(Boolean).join(' AND ');
    return (await this.ugc.creators(where)).filter((c) => inCategory(c.category, f.category)).sort((a, b) => b.hits_30d - a.hits_30d || b.followers - a.followers).slice(0, limit).map((c) => ({
      platform: c.platform, handle: c.handle, display_name: c.display_name, followers: c.followers, category: c.category, status: c.status, origin: c.origin,
      baseline: Math.round(c.baseline * 10) / 10, hits_30d: c.hits_30d, last_hit_at: c.last_hit_at, first_seen: c.first_seen, note: c.note, updated_at: c.updated_at,
    }));
  }

  /** 某个状态下各分类的人数（网页分组用；键是分类原文，没有分类的记在 `none`）。列表截断不影响计数。 */
  async creatorCategories(f: { status?: string; platform?: string }): Promise<Record<string, number>> {
    const where = [f.status ? `status_ = '${esc(f.status)}'` : '', f.platform ? `platform = '${esc(f.platform)}'` : ''].filter(Boolean).join(' AND ');
    const out: Record<string, number> = {};
    for (const c of await this.ugc.creators(where)) { const k = c.category || CREATOR_NO_CATEGORY; out[k] = (out[k] ?? 0) + 1; }
    return out;
  }

  /** 对标账号各状态的人数（网页页签用；列表截断不影响计数）。 */
  async creatorCounts(platform?: string): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const c of await this.ugc.creators(platform ? `platform = '${esc(platform)}'` : '')) out[c.status] = (out[c.status] ?? 0) + 1;
    return out;
  }

  /**
   * 待审批的「开始跟踪对标账号」提案：键是 平台:账号，值是提案 id。网页的候选行据此决定给不给「去批准」入口。
   * 只认 changes 里加 ugc_creator 源的提案，按提案自己的最新状态（proposals 表按 updated_at 取最新一行）判断。
   */
  async pendingCreatorProposals(): Promise<Map<string, string>> {
    const rows = await this.ugc.db.query<Row>(`SELECT proposal_id, argMax(status, updated_at) AS st, argMax(changes, updated_at) AS ch
      FROM ${this.d}.proposals GROUP BY proposal_id HAVING st = 'pending' AND position(ch, 'ugc_creator') > 0 ORDER BY min(created_at)`);
    const out = new Map<string, string>();
    for (const r of rows) {
      let changes: { op?: string; value?: { type?: string; params?: { platform?: string; handle?: string } } }[] = [];
      try { changes = JSON.parse(String(r.ch || '[]')); } catch { continue; }
      for (const c of changes) {
        const v = c.value;
        if (c.op === 'add' && v?.type === 'ugc_creator' && v.params?.platform && v.params.handle) out.set(`${v.params.platform}:${String(v.params.handle).toLowerCase().replace(/^@/, '')}`, String(r.proposal_id));
      }
    }
    return out;
  }

  private adWhere(f: { advertiser?: string; network?: string; activeOnly: boolean; days: number }): string {
    const where = [`fetched_at >= now() - INTERVAL ${Math.trunc(f.days)} DAY`];
    if (f.advertiser) where.push(`lower(advertiser) = '${esc(f.advertiser.toLowerCase())}'`);
    if (f.network) where.push(`network = '${esc(f.network)}'`);
    if (f.activeOnly) where.push(`active = 1 AND fetched_at >= now() - INTERVAL ${ADS_STALE_DAYS} DAY`);
    return where.join(' AND ');
  }
  /** 各竞品符合条件的广告条数（网页按竞品分组时说明「共几条、显示了几条」）。 */
  async adCounts(f: { advertiser?: string; network?: string; activeOnly: boolean; days: number }): Promise<{ advertiser: string; total: number }[]> {
    const rows = await this.ugc.db.query<Row>(`SELECT advertiser, count() AS n FROM ${this.d}.ugc_ads FINAL WHERE ${this.adWhere(f)} GROUP BY advertiser ORDER BY n DESC, advertiser`);
    return rows.map((r) => ({ advertiser: String(r.advertiser), total: Number(r.n) || 0 }));
  }
  /** perAdvertiser：每个竞品最多取几条（按首次投放从新到旧），投放早的竞品不会被别家挤出去。 */
  async ads(f: { advertiser?: string; network?: string; activeOnly: boolean; days: number }, limit: number, perAdvertiser?: number): Promise<UgcAdView[]> {
    const by = perAdvertiser ? ` LIMIT ${Math.trunc(perAdvertiser)} BY advertiser` : '';
    const rows = await this.ugc.db.query<Row>(`SELECT * FROM ${this.d}.ugc_ads FINAL WHERE ${this.adWhere(f)} ORDER BY started_at DESC, ad_id${by} LIMIT ${Math.trunc(limit)}`);
    return rows.map((r) => ({ network: String(r.network), ad_id: String(r.ad_id), advertiser: String(r.advertiser), page_id: String(r.page_id), domain: String(r.domain), text: String(r.text), title: String(r.title),
      cta: String(r.cta), landing_url: String(r.landing_url), media_url: String(r.media_url), started_at: isoOf(r.started_at), ended_at: isoOf(r.ended_at), active: adActive(Number(r.active) === 1, isoOf(r.fetched_at)), fetched_at: isoOf(r.fetched_at) }));
  }

  /** 每日精选：给了 day 取那一天，没给取最近一天。精选出来以后才判为无关的条目不再给，名次按剩下的重排。 */
  async picks(day?: string): Promise<{ day: string | null; data: UgcPickView[]; days: string[] }> {
    if (day && !/^\d{4}-\d\d-\d\d$/.test(day)) throw new ApiProblem(400, 'invalid_param', 'day 写北京时间日期，例如 2026-12-08');
    const days = (await this.ugc.db.query<{ day: string }>(`SELECT DISTINCT toString(day) AS day FROM ${this.d}.ugc_picks FINAL WHERE external_id != '' ORDER BY day DESC LIMIT 60`)).map((r) => String(r.day));
    const want = day ?? days[0];
    if (!want) return { day: null, data: [], days };
    const picks = await this.ugc.db.query<Row>(`SELECT rank, platform, external_id, reason FROM ${this.d}.ugc_picks FINAL WHERE day = '${esc(want)}' AND external_id != '' ORDER BY rank`);
    if (!picks.length) return { day: want, data: [], days };
    const rows = await this.wide(picks.map((p) => `(platform = '${esc(p.platform)}' AND external_id = '${esc(p.external_id)}')`).join(' OR '), { labelWhere: offtopicWhere('hide') });
    const vel = await this.velocities(picks.map((p) => ({ platform: String(p.platform), external_id: String(p.external_id) })));
    const byKey = new Map(rows.map((r) => [`${r.platform}:${r.external_id}`, r]));
    const data = picks.flatMap((p) => {
      const r = byKey.get(`${p.platform}:${p.external_id}`);
      return r ? [{ day: want, rank: Number(p.rank), reason: String(p.reason), item: this.view(r, vel.get(`${p.platform}:${p.external_id}`)?.v ?? 0) }] : [];
    }).map((x, i) => ({ ...x, rank: i + 1 }));
    return { day: want, data, days };
  }
}

/** 在投：最近一次见到时广告库标为在投，且 ADS_STALE_DAYS 天内还见到过（fetched_at 就是最近一次见到的时间）。 */
export function adActive(flag: boolean, lastSeen: string, now = Date.now()): boolean {
  return flag && Boolean(lastSeen) && now - Date.parse(lastSeen) < ADS_STALE_DAYS * 86400_000;
}
