// /v1 的数据查询。口径与网页一致：标签取最新一条并合并人工改动，话题取最新归属，赛道按产品名单定（名单外的用模型判的）。
// 数字的含义（与「问雷达」技能一致）：
// - n / people / prev 只统计当前筛选范围（时间、产品、赛道）内的内容；prev 是再往前同样长的一段。
// - total 是话题全部时间、全部产品的累计。
// - people 是有署名的不同作者数，不能跨话题相加；去重人数看 stats。
import { Injectable } from '@nestjs/common';
import { DEFAULT_TRACK, PROMPT_VERSION, SIGNAL_TYPES, TRACKS, type DatasetId, type EvidenceSummaryStatus, type Product } from '@medo-radar/shared';
import { AnalyticsService } from '../analytics/analytics.service';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { esc } from '../common/util';
import { MonidService } from '../collectors/monid-client';
import { DigestService } from '../digest/digest.service';
import { maskActor, stripCost } from '../http/public.controller';
import { StoreService } from '../mentions/store.service';
import { SourceStateService } from '../sources/source-state.service';
import { StrategyService } from '../strategy/strategy.service';
import { TasksService } from '../tasks/tasks.service';
import { WeeklyService } from '../weekly/weekly.service';
import { decodeCursor, encodeCursor, isOffsetCursor } from './cursor';
import { ApiProblem } from './problem';

/** 这个服务的接口读的都是产品情报（mentions、labels、topics 这一套表）。 */
export const DATASET: DatasetId = 'product_intel';
const lit = (v: unknown) => `'${esc(v)}'`;
const since = (days: number, col = 'published_at') => `${col} >= now() - INTERVAL ${Math.trunc(days)} DAY`;
const TEXT_MAX = 2000;
/** 产品 × 信号表的列：除「其他」以外的全部信号类型 */
const BOARD_SIGNALS = SIGNAL_TYPES.filter((x) => x !== '其他');
/** 赛道标签从这天才有：更早的对比期 prev 不完整 */
export const TRACK_SINCE = '2026-10-02';

export type ItemFilter = {
  product?: string; brand?: string; signal?: string; role?: string; track?: string; platform?: string; source_id?: string; topic_id?: string;
  useful?: boolean; words?: string[]; match?: 'any' | 'all'; in?: 'summary' | 'all'; days?: number; since?: string; until?: string;
};

// 游标工具单独成文件，免得经这里绕回 http/public.controller 形成循环引用
export { decodeCursor, encodeCursor, isOffsetCursor };
export const isChangesCursor = (v: Record<string, unknown>) =>
  typeof v.t === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z?$/.test(v.t) && typeof v.p === 'string' && v.p.length <= 40 && typeof v.e === 'string' && v.e.length <= 200;
const isoT = (v: unknown) => { const s = String(v ?? ''); return !s || s.startsWith('1970-01-01') ? '' : s.replace(' ', 'T') + (/(Z|[+-]\d\d:?\d\d)$/.test(s) ? '' : 'Z'); };
const SLUG = /^[a-z0-9][a-z0-9_.-]{0,79}$/;
export function slugOr400(v: string, what = '产品'): string {
  const s = String(v ?? '').trim().toLowerCase();
  if (!SLUG.test(s)) throw new ApiProblem(400, 'invalid_slug', `${what}标识只用小写字母、数字、点、横线和下划线`);
  return s;
}
const DAY_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?)?$/;
function timeLit(v: string, name: string): string {
  if (!DAY_RE.test(v) || Number.isNaN(Date.parse(v))) throw new ApiProblem(400, 'invalid_time', `${name} 写成 YYYY-MM-DD 或 ISO 8601 时间（UTC）`);
  return `parseDateTimeBestEffort(${lit(v)})`;
}

@Injectable()
export class V1Service {
  constructor(private readonly db: ClickHouseService, private readonly analytics: AnalyticsService, private readonly strategy: StrategyService, private readonly digest: DigestService,
    private readonly weekly: WeeklyService, private readonly sourceState: SourceStateService, private readonly store: StoreService, private readonly tasks: TasksService, private readonly monid: MonidService) {}
  private get d() { return this.db.database; }
  /** changes 不给最近几秒写入的内容（测试里设 0） */
  settleSeconds = 5;

  /** 赛道表达式，与 shared 的 trackOf 同一口径：名单里的产品在它的赛道里取模型判的、否则取主赛道；名单外用模型判的，再没有归 DEFAULT_TRACK。 */
  private trackExpr(products: Product[]): string {
    const named = products.filter((p) => p.tracks.length);
    const tracks = `[${TRACKS.map(lit).join(',')}]`;
    const fallback = `if(has(${tracks}, v.track), v.track, ${lit(DEFAULT_TRACK)})`;
    if (!named.length) return fallback;
    const names = `[${named.map((p) => lit(p.name)).join(',')}]`;
    // transform 不能返回数组，「产品挂了这条赛道」按 slug|赛道 拼成一个字符串集合来查
    const pairs = `[${named.flatMap((p) => p.tracks.map((t) => lit(`${p.name}|${t}`))).join(',')}]`;
    return `if(has(${names}, v.brand), if(has(${pairs}, concat(v.brand, '|', v.track)), v.track, transform(v.brand, ${names}, [${named.map((p) => lit(p.track)).join(',')}], '')), ${fallback})`;
  }

  /** 原文 + 最新标签（含人工改动）+ 话题归属 + 赛道，一条内容一行。 */
  async itemsSql(): Promise<string> {
    const products = (await this.strategy.get()).products;
    return `(SELECT m.platform AS platform, m.external_id AS external_id, m.author AS author, m.title AS title, m.text AS text, m.url AS url, m.community AS community,
        m.metrics AS metrics, m.published_at AS published_at, m.source_id AS source_id, m.lang AS lang,
        v.brand AS brand, v.products AS products, v.signal_type AS signal, v.source_role AS role, v.sentiment AS sentiment, ${this.trackExpr(products)} AS track, v.module AS module,
        v.summary_zh AS summary, v.summary_status AS summary_status, v.quote AS quote, v.quote_zh AS quote_zh, v.topic AS topic_phrase, v.why_useful AS why_useful, v.useful AS useful, v.relevant AS relevant,
        v.impact AS impact, greatest(toDateTime64(v.judged_at, 3, 'UTC'), toDateTime64(o.o_at, 3, 'UTC')) AS labeled_at, a.topic_id AS topic_id
      FROM ${this.d}.mentions AS m
      INNER JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      LEFT JOIN ${this.analytics.assignmentsSql()} AS a ON a.platform = m.platform AND a.external_id = m.external_id
      LEFT JOIN (SELECT platform, external_id, max(updated_at) AS o_at FROM ${this.d}.label_overrides GROUP BY platform, external_id) AS o ON o.platform = m.platform AND o.external_id = m.external_id)`;
  }
  /** 每个话题的最新版本；total_* 是全部时间、全部产品的累计。 */
  topicsSql(): string {
    return `(SELECT topic_id, argMax(kind, updated_at) AS kind,
      if(argMax(title_override, updated_at) != '', argMax(title_override, updated_at), argMax(title, updated_at)) AS title,
      argMax(description, updated_at) AS description, argMax(status, updated_at) AS status, argMax(merged_into, updated_at) AS merged_into,
      toUInt32(argMax(mention_count, updated_at)) AS total_mentions, toUInt32(argMax(author_count, updated_at)) AS total_people,
      argMax(products, updated_at) AS products, argMax(first_seen, updated_at) AS first_seen, argMax(last_seen, updated_at) AS last_seen
      FROM ${this.d}.topics GROUP BY topic_id)`;
  }

  private wordsCond(words: string[], cols: string[], all = false): string {
    const hay = cols.length > 1 ? `concat(${cols.join(", ' ', ")})` : cols[0];
    const parts = words.filter((w) => w.trim()).map((w) => `positionCaseInsensitiveUTF8(${hay}, ${lit(w.trim())}) > 0`);
    return parts.length ? `(${parts.join(all ? ' AND ' : ' OR ')})` : '1';
  }
  private labelCols = ['title', 'summary', 'topic_phrase', 'quote', 'quote_zh'];

  /** 内容的筛选条件（不含时间窗）。 */
  conds(f: ItemFilter): string[] {
    const c: string[] = [];
    if (f.useful !== false) c.push('useful = 1');
    if (f.product) { const p = lit(slugOr400(f.product)); c.push(`(brand = ${p} OR has(products, ${p}))`); }
    if (f.brand) c.push(`brand = ${lit(slugOr400(f.brand))}`);
    if (f.signal) c.push(`signal = ${lit(f.signal)}`);
    if (f.role) c.push(`role = ${lit(f.role)}`);
    if (f.track) c.push(`track = ${lit(f.track)}`);
    if (f.platform) c.push(`platform = ${lit(f.platform)}`);
    if (f.source_id) c.push(`source_id = ${lit(f.source_id)}`);
    if (f.topic_id) c.push(`topic_id = ${lit(f.topic_id)}`);
    if (f.words?.length) c.push(this.wordsCond(f.words, f.in === 'summary' ? this.labelCols : [...this.labelCols, 'text'], f.match === 'all'));
    return c;
  }
  timeConds(f: ItemFilter): string[] {
    const c: string[] = [];
    if (f.since) c.push(`published_at >= ${timeLit(f.since, 'since')}`);
    if (f.until) c.push(`published_at < ${timeLit(f.until, 'until')}`);
    if (!f.since) c.push(since(f.days ?? 7));
    return c;
  }

  item(r: Row, full = false) {
    const text = String(r.text ?? '');
    const summaryStatus = String(r.summary_status ?? 'model_empty') as EvidenceSummaryStatus;
    const summary = summaryStatus === 'model' ? String(r.summary ?? '') : '';
    return {
      id: `${r.platform}:${r.external_id}`, dataset: DATASET, platform: String(r.platform), external_id: String(r.external_id), url: String(r.url ?? ''),
      title: String(r.title ?? ''), text: full ? text : text.slice(0, TEXT_MAX), text_truncated: !full && text.length > TEXT_MAX,
      author: String(r.author ?? ''), community: String(r.community ?? ''), lang: String(r.lang ?? ''), published_at: isoT(r.published_at), metrics: r.metrics ?? {}, source_id: String(r.source_id ?? ''),
      product: String(r.brand ?? ''), products: (r.products as string[]) ?? [], signal: String(r.signal ?? ''), role: String(r.role ?? ''), sentiment: String(r.sentiment ?? ''),
      track: String(r.track ?? ''), module: String(r.module ?? ''), summary, summary_status: summaryStatus, quote: String(r.quote ?? ''), quote_zh: String(r.quote_zh ?? ''),
      topic_phrase: String(r.topic_phrase ?? ''), topic_id: String(r.topic_id ?? ''), ...(r.topic_title !== undefined ? { topic_title: String(r.topic_title ?? '') } : {}),
      why_useful: String(r.why_useful ?? ''), useful: Number(r.useful) === 1, relevant: Number(r.relevant) === 1, impact: Number(r.impact ?? 0), labeled_at: isoT(r.labeled_at),
      ...(r.hit !== undefined ? { hit: String(r.hit) } : {}),
    };
  }

  /** 列内容 / 搜索。有关键词时摘要、标题、引语里命中的排前面（hit = summary），只在原文命中的排后面（hit = text）。分页用游标（内部是偏移量）。 */
  async items(f: ItemFilter, limit: number, cursor?: string, withStats = false, full = false) {
    const I = await this.itemsSql();
    const where = [...this.conds(f), ...this.timeConds(f)].join(' AND ');
    const off = decodeCursor<{ o: number }>(cursor, isOffsetCursor)?.o ?? 0;
    if (off > 10_000) throw new ApiProblem(400, 'cursor_too_deep', '翻页太深：缩小时间范围或加筛选条件，或者改用 /v1/items/changes 增量拉取');
    const words = f.words?.filter((w) => w.trim()) ?? [];
    const hit = words.length ? `, if(${this.wordsCond(words, this.labelCols, f.match === 'all')}, 'summary', 'text') AS hit` : '';
    const rows = await this.db.query<Row>(`SELECT i.*, t.title AS topic_title FROM (SELECT *${hit} FROM ${I} WHERE ${where}
        ORDER BY ${words.length ? 'hit = \'summary\' DESC, ' : ''}published_at DESC, platform, external_id LIMIT ${limit + 1} OFFSET ${off}) AS i
      LEFT JOIN ${this.topicsSql()} AS t ON t.topic_id = i.topic_id AND i.topic_id != ''
      ORDER BY ${words.length ? 'i.hit = \'summary\' DESC, ' : ''}i.published_at DESC, i.platform, i.external_id`);
    const more = rows.length > limit;
    const out: Record<string, unknown> = { data: rows.slice(0, limit).map((r) => this.item(r, full)), next_cursor: more ? encodeCursor({ o: off + limit }) : null };
    if (withStats) {
      const inLabel = words.length ? this.wordsCond(words, this.labelCols, f.match === 'all') : '1';
      const t = (await this.db.query<Row>(`SELECT toUInt32(count()) AS matched, toUInt32(countIf(${inLabel})) AS in_summary, toUInt32(uniqExactIf(author, author != '')) AS people FROM ${I} WHERE ${where}`))[0] ?? {};
      const by = await this.db.query<Row>(`SELECT brand AS product, toUInt32(count()) AS n, toUInt32(uniqExactIf(author, author != '')) AS people FROM ${I} WHERE ${where} GROUP BY brand ORDER BY n DESC, people DESC LIMIT 10`);
      out.stats = { matched: Number(t.matched ?? 0), in_summary: Number(t.in_summary ?? 0), people: Number(t.people ?? 0), by_product: by.map((r) => ({ product: String(r.product), n: Number(r.n), people: Number(r.people) })) };
    }
    return out;
  }

  /**
   * 增量拉取：标签或人工改动写入时间晚于游标的内容，按写入时间从早到晚。拿到 next_cursor 存下来，下次接着拉。
   * 默认返回全部（含被改成「没用」的），调用方按 id 覆盖、按 useful 字段决定留不留；只想要有用的传 useful=true（与 /v1/items 一致：useful=false 表示不按有用筛）。
   * 最近 5 秒内写入的先不给：同一秒里还可能有后写入的行，游标越过去就会漏。
   */
  async changes(cursor: string | undefined, startAt: string | undefined, limit: number, useful: boolean | undefined, full = false) {
    const I = await this.itemsSql();
    const c = decodeCursor<{ t: string; p: string; e: string }>(cursor, isChangesCursor);
    const where: string[] = [`labeled_at < now64(3) - INTERVAL ${Math.trunc(this.settleSeconds)} SECOND`];
    if (useful === true) where.push('useful = 1');
    if (c) where.push(`(labeled_at, platform, external_id) > (parseDateTime64BestEffort(${lit(c.t)}, 3, 'UTC'), ${lit(c.p)}, ${lit(c.e)})`);
    else where.push(startAt ? `labeled_at >= ${timeLit(startAt, 'since')}` : 'labeled_at >= now() - INTERVAL 1 DAY');
    const rows = await this.db.query<Row>(`SELECT * FROM ${I} WHERE ${where.join(' AND ')} ORDER BY labeled_at, platform, external_id LIMIT ${limit}`);
    const last = rows[rows.length - 1];
    const next = last ? encodeCursor({ t: String(last.labeled_at), p: String(last.platform), e: String(last.external_id) }) : cursor ?? encodeCursor({ t: new Date(Date.now() - 86400_000).toISOString(), p: '', e: '' });
    return { data: rows.map((r) => this.item(r, full)), next_cursor: next, has_more: rows.length === limit };
  }

  async oneItem(platform: string, externalId: string) {
    const rows = await this.db.query<Row>(`SELECT * FROM ${await this.itemsSql()} WHERE platform = ${lit(platform)} AND external_id = ${lit(externalId)} LIMIT 1`);
    if (!rows[0]) throw new ApiProblem(404, 'not_found', '没有这条内容（或还没打标）');
    return { data: this.item(rows[0], true) };
  }

  /** 话题排行：n / people / prev 只算筛选范围内；total 是全量累计。 */
  async topicRank(o: { days: number; product?: string; kind?: string; track?: string; words?: string[]; sort?: 'n' | 'people' | 'growth'; limit: number; ids?: string[] }) {
    const I = await this.itemsSql();
    const conds = [...this.conds({ product: o.product, track: o.track }), "topic_id != ''", since(2 * o.days)];
    const cur = since(o.days);
    const outer = ["t.merged_into = ''"];
    if (o.kind) outer.push(`t.kind = ${lit(o.kind)}`);
    if (o.words?.length) outer.push(this.wordsCond(o.words, ['t.title', 't.description']));
    if (o.ids?.length) outer.push(`t.topic_id IN (${o.ids.map(lit).join(',')})`);
    const order = { n: 'n DESC, people DESC', people: 'people DESC, n DESC', growth: '(toInt64(n) - toInt64(prev)) DESC, n DESC' }[o.sort ?? 'n'];
    const rows = await this.db.query<Row>(`SELECT s.topic_id AS topic_id, t.kind AS kind, t.title AS title, t.description AS description, s.n AS n, s.people AS people, s.prev AS prev,
        t.total_mentions AS total, t.status AS status, s.last AS last, s.sample AS sample, s.sample_url AS sample_url
      FROM (SELECT topic_id, toUInt32(countIf(${cur})) AS n, toUInt32(uniqExactIf(author, ${cur} AND author != '')) AS people, toUInt32(countIf(NOT (${cur}))) AS prev,
          toDate(maxIf(published_at, ${cur})) AS last, argMaxIf(summary, published_at, ${cur}) AS sample, argMaxIf(url, published_at, ${cur}) AS sample_url
        FROM ${I} WHERE ${conds.join(' AND ')} GROUP BY topic_id HAVING n > 0) AS s
      INNER JOIN ${this.topicsSql()} AS t ON t.topic_id = s.topic_id
      WHERE ${outer.join(' AND ')} ORDER BY ${order} LIMIT ${Math.trunc(o.limit)}`);
    const totalConds = [...this.conds({ product: o.product, track: o.track }), "topic_id != ''", cur];
    const tOuter = outer.map((x) => x.replace(/\bt\./g, ''));
    const tot = (await this.db.query<Row>(`SELECT toUInt32(uniqExact(topic_id)) AS topics, toUInt32(count()) AS n, toUInt32(uniqExactIf(author, author != '')) AS people FROM ${I}
      WHERE ${totalConds.join(' AND ')} AND topic_id IN (SELECT topic_id FROM ${this.topicsSql()} WHERE ${tOuter.join(' AND ')})`))[0] ?? {};
    return {
      data: rows.map((r) => ({ topic_id: String(r.topic_id), kind: String(r.kind), title: String(r.title), description: String(r.description), n: Number(r.n), people: Number(r.people), prev: Number(r.prev),
        total: Number(r.total), status: String(r.status), last: String(r.last), sample: String(r.sample ?? ''), sample_url: String(r.sample_url ?? '') })),
      stats: { topics: Number(tot.topics ?? 0), n: Number(tot.n ?? 0), people: Number(tot.people ?? 0) },
      coverage: await this.coverage(o.days, { product: o.product, signal: o.kind, track: o.track }),
      ...(o.track && this.prevIncomplete(o.days) ? { note: `赛道标签从 ${TRACK_SINCE} 才有，prev 不完整，不要据此谈涨跌` } : {}),
    };
  }
  private prevIncomplete(days: number) { return Date.now() - 2 * days * 86400_000 < Date.parse(TRACK_SINCE); }

  /** 有用内容里还没归进话题的比例：话题归并有滞后，最近几天的话题条数偏低。 */
  async coverage(days: number, f: ItemFilter) {
    const r = (await this.db.query<Row>(`SELECT toUInt32(count()) AS items, toUInt32(countIf(topic_id = '')) AS untopiced FROM ${await this.itemsSql()} WHERE ${[...this.conds(f), since(days)].join(' AND ')}`))[0] ?? {};
    return { items: Number(r.items ?? 0), untopiced: Number(r.untopiced ?? 0) };
  }

  async topic(id: string, o: { product?: string; role?: string; days?: number; limit: number }) {
    const origin = slugOr400(id, '话题');
    const headOf = async (t: string) => (await this.db.query<Row>(`SELECT topic_id, kind, title, description, status, merged_into, total_mentions, total_people, toDate(first_seen) AS first_seen, toDate(last_seen) AS last_seen
      FROM ${this.topicsSql()} WHERE topic_id = ${lit(t)}`))[0];
    let tid = origin;
    let head = await headOf(tid);
    if (!head) throw new ApiProblem(404, 'not_found', '没有这个话题');
    // 已被合并的话题跟到合并后的那个（最多跟 10 层，防环）
    const seen = new Set([tid]);
    while (head && head.merged_into && !seen.has(String(head.merged_into)) && seen.size < 10) {
      tid = String(head.merged_into);
      seen.add(tid);
      head = await headOf(tid);
    }
    if (!head) throw new ApiProblem(404, 'not_found', `话题 ${origin} 已被合并，但合并目标 ${tid} 不存在`);
    // 代表性原文：话题的第一条样本（KU 与群推送里给读者点的链接）
    const sample = (await this.db.query<Row>(`SELECT url FROM ${this.d}.mentions WHERE concat(platform, ':', external_id) = (SELECT arrayElement(argMax(sample_ids, updated_at), 1) FROM ${this.d}.topics WHERE topic_id = ${lit(tid)}) LIMIT 1`))[0];
    const I = await this.itemsSql();
    const conds = [`topic_id = ${lit(tid)}`, ...this.conds({ product: o.product, role: o.role, useful: false }), ...(o.days ? [since(o.days)] : [])];
    const by = await this.db.query<Row>(`SELECT brand AS product, toUInt32(count()) AS n, toUInt32(uniqExactIf(author, author != '')) AS people, toUInt32(countIf(role = 'user')) AS from_users, toDate(max(published_at)) AS last
      FROM ${I} WHERE ${conds.join(' AND ')} GROUP BY brand ORDER BY n DESC LIMIT 10`);
    const items = await this.db.query<Row>(`SELECT * FROM ${I} WHERE ${conds.join(' AND ')} ORDER BY published_at DESC LIMIT ${Math.trunc(o.limit)}`);
    return {
      data: { topic_id: String(head.topic_id), kind: String(head.kind), title: String(head.title), description: String(head.description), status: String(head.status), merged_into: String(head.merged_into),
        total: Number(head.total_mentions), total_people: Number(head.total_people), first_seen: String(head.first_seen), last_seen: String(head.last_seen), sample_url: String(sample?.url ?? ''), ...(tid !== origin ? { merged_from: origin } : {}) },
      by_product: by.map((r) => ({ product: String(r.product), n: Number(r.n), people: Number(r.people), from_users: Number(r.from_users), last: String(r.last) })),
      items: items.map((r) => this.item(r)),
    };
  }

  async products() {
    const s = await this.strategy.get();
    return { data: s.products.filter((p) => p.enabled).map((p) => ({ slug: p.name, label: p.label, tier: p.tier, track: p.track, tracks: p.tracks, is_own: p.is_own, website: p.website, aliases: p.aliases })) };
  }

  /** 某产品口径的一页：信号构成、话题排行、还没归进话题的需求求助与用户卡点、官方动作。 */
  async productSummary(slug: string, days: number, limit = 8) {
    const p = slugOr400(slug);
    const s = await this.strategy.get();
    const prod = s.products.find((x) => x.name === p);
    const I = await this.itemsSql();
    const base = this.conds({ product: p });
    const cur = since(days);
    const mix = await this.db.query<Row>(`SELECT signal, role, toUInt32(countIf(${cur})) AS n, toUInt32(uniqExactIf(author, ${cur} AND author != '')) AS people, toUInt32(countIf(NOT (${cur}))) AS prev
      FROM ${I} WHERE ${[...base, since(2 * days)].join(' AND ')} GROUP BY signal, role HAVING n > 0 ORDER BY n DESC`);
    if (!mix.length) {
      const similar = await this.db.query<Row>(`SELECT brand AS product, toUInt32(count()) AS n FROM ${I} WHERE useful = 1 AND brand != '' AND positionCaseInsensitiveUTF8(brand, ${lit(p.slice(0, 4))}) > 0 AND ${since(days)} GROUP BY brand ORDER BY n DESC LIMIT 8`);
      const near = [...new Set([...s.products.filter((x) => x.name !== p && (x.name.includes(p) || p.includes(x.name) || x.label.toLowerCase().includes(p))).map((x) => x.name), ...similar.map((r) => String(r.product))])].filter((x) => x !== p);
      throw new ApiProblem(404, 'unknown_product', `近 ${days} 天没有提到 ${p} 的有用内容${near.length ? `；名字相近的有：${near.slice(0, 8).join('、')}` : '；用 /v1/products 看名单，或加大 days'}`);
    }
    const untopiced = [...base, since(days), "signal IN ('用户卡点', '需求求助')", "topic_id = ''"];
    const uCount = (await this.db.query<Row>(`SELECT toUInt32(count()) AS n FROM ${I} WHERE ${untopiced.join(' AND ')}`))[0];
    const uItems = await this.db.query<Row>(`SELECT * FROM ${I} WHERE ${untopiced.join(' AND ')} ORDER BY published_at DESC LIMIT ${Math.trunc(limit)}`);
    const actions = await this.db.query<Row>(`SELECT * FROM ${I} WHERE useful = 1 AND brand = ${lit(p)} AND role = 'official' AND signal = '产品动作' AND ${cur} ORDER BY published_at DESC LIMIT ${Math.trunc(limit)}`);
    const [blockers, needs] = await Promise.all(['用户卡点', '需求求助'].map((kind) => this.topicRank({ days, product: p, kind, limit })));
    return {
      product: prod ? { slug: prod.name, label: prod.label, track: prod.track, is_own: prod.is_own, website: prod.website, listed: true } : { slug: p, label: p, track: '', is_own: false, website: '', listed: false },
      days,
      mix: mix.map((r) => ({ signal: String(r.signal), role: String(r.role), n: Number(r.n), people: Number(r.people), prev: Number(r.prev) })),
      topics: { 用户卡点: { data: blockers.data, stats: blockers.stats }, 需求求助: { data: needs.data, stats: needs.stats } },
      coverage: blockers.coverage.items ? await this.coverage(days, { product: p }) : blockers.coverage,
      untopiced: { n: Number(uCount?.n ?? 0), items: uItems.map((r) => this.item(r)) },
      official_actions: actions.map((r) => this.item(r)),
    };
  }

  /** 领域全景：信号类型总数、产品 × 信号、涨得最快的话题、话题覆盖。 */
  async overview(days: number, track?: string) {
    const I = await this.itemsSql();
    const base = [...this.conds({ track }), since(2 * days)];
    const cur = since(days);
    const signals = await this.db.query<Row>(`SELECT signal, toUInt32(countIf(${cur})) AS n, toUInt32(countIf(NOT (${cur}))) AS prev FROM ${I} WHERE ${base.join(' AND ')} GROUP BY signal HAVING n > 0 ORDER BY n DESC`);
    const cells = BOARD_SIGNALS.map((s, i) => `toUInt32(countIf(${cur} AND signal = ${lit(s)})) AS s${i}`).join(', ');
    const board = await this.db.query<Row>(`SELECT brand AS product, toUInt32(countIf(${cur})) AS n, toUInt32(countIf(NOT (${cur}))) AS prev, ${cells} FROM ${I} WHERE ${base.join(' AND ')} GROUP BY brand HAVING n > 0 ORDER BY n DESC LIMIT 15`);
    return {
      days, track: track ?? null,
      signals: signals.map((r) => ({ signal: String(r.signal), n: Number(r.n), prev: Number(r.prev) })),
      products: board.map((r) => ({ product: String(r.product), n: Number(r.n), prev: Number(r.prev), by_signal: Object.fromEntries(BOARD_SIGNALS.map((s, i) => [s, Number(r[`s${i}`])])) })),
      // 涨得最快：至少 3 条且比上一段多
      rising_topics: (await this.topicRank({ days, track, sort: 'growth', limit: 30 })).data.filter((t) => t.n >= 3 && t.n > t.prev).slice(0, 10),
      top_topics: (await this.topicRank({ days, track, limit: 10 })).data,
      coverage: await this.coverage(days, { track }),
      ...(track && this.prevIncomplete(days) ? { note: `赛道标签从 ${TRACK_SINCE} 才有，prev 不完整，不要据此谈涨跌` } : {}),
    };
  }

  async sources() {
    const s = await this.strategy.get();
    const st = await this.sourceState.states();
    return { data: s.sources.filter((x) => x.dataset === DATASET).map((x) => ({ id: x.id, type: x.type, name: x.name, enabled: x.enabled, product: x.product, schedule: x.schedule, params: x.params,
      health: st[x.id]?.health ?? 'unknown', quality: st[x.id]?.quality ?? null, last_item_at: st[x.id]?.last_item_at ?? '' })) };
  }

  /** 日报与近 7 天简报（花费字段已清零）。 */
  async reports(type: 'daily' | 'weekly', limit: number, day?: string) {
    if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ApiProblem(400, 'invalid_day', 'day 写成 YYYY-MM-DD（统计周期的第一天）');
    const list = await this.digest.list(type, day ? 400 : limit);
    const pick = day ? list.filter((r) => String(r.period_start).slice(0, 10) === day) : list;
    return { data: pick.slice(0, limit).map((r) => ({ type: r.report_type, period_start: String(r.period_start).slice(0, 10), period_end: String(r.period_end).slice(0, 10), built_at: isoT(r.built_at), summary_md: r.summary_md, stats: safeJson(stripCost(r.stats)) })) };
  }

  async weeklyList(limit: number) { return { data: (await this.weekly.list(limit)).map((w) => ({ ...w, built_by: maskActor(w.built_by) })) }; }
  async weeklyGet(docId: string) {
    const w = await this.weekly.get(docId);
    if (!w) throw new ApiProblem(404, 'not_found', '没有这份周报');
    const { data: _drop, ...rest } = w;
    return { data: { ...rest, built_by: maskActor(rest.built_by) } };
  }

  async status() {
    const b = await this.strategy.budget();
    const [h, d] = await Promise.all([this.tasks.lastDone('collect_community'), this.tasks.lastDone('collect_daily')]);
    const balance = await this.monid.balance();
    return { last_collect_at: [h?.finished_at, d?.finished_at].filter(Boolean).map(String).sort().pop() ?? null, unlabeled: await this.store.unlabeledCount(PROMPT_VERSION),
      collection_funds_low: balance !== null && balance < Number(b.glasser_low_balance_usd ?? 0) };
  }
}

function safeJson(s: string): unknown { try { return JSON.parse(s || '{}'); } catch { return {}; } }
