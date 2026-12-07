// 机会帖数据集的读写：帖子与模型判定。表结构见 apps/api/ddl/011_opportunities.sql。
import { Injectable } from '@nestjs/common';
import { OPP_BACKFILL_DAYS, OPP_OPEN_DAYS, type ReplyPolicy } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { clip, esc } from '../common/util';
import type { OppPost } from './parse';
import { scrubContacts } from './parse';
import { isoOf } from '../marketing/ugc.store';

/** 送判的窗口：回补拿回来的最老到 30 天，多留几天余量 */
export const JUDGE_WINDOW_DAYS = OPP_BACKFILL_DAYS + 5;

/** 一行判定的首次判定时间：早于 first_judged_at 字段的旧判定是 0，按它自己的 judged_at 算。 */
const FIRST_JUDGED = `if(toUnixTimestamp64Milli(first_judged_at) > 0, first_judged_at, judged_at)`;

export type OppLabel = {
  platform: string; external_id: string; qualified: number; scenario: string; requester_type: string; industry: string; region_hint: string; asks_for_tool: number;
  suspected_planted: number; reply_angle_zh: string; summary_zh: string; model: string; prompt_version: string;
};

@Injectable()
export class OppStore {
  constructor(readonly db: ClickHouseService) {}
  get d() { return this.db.database; }

  /** 每条最新的判定。 */
  labelsSql(): string {
    const cols = ['qualified', 'scenario', 'requester_type', 'industry', 'region_hint', 'asks_for_tool', 'suspected_planted', 'reply_angle_zh', 'summary_zh', 'model', 'prompt_version'];
    return `(SELECT platform, external_id, ${cols.map((c) => `argMax(${c}, judged_at) AS ${c}`).join(', ')}, max(judged_at) AS judged_last FROM ${this.d}.opp_labels GROUP BY platform, external_id)`;
  }

  /**
   * 写一批搜到的帖子：每条都重写一行（版本列 sampled_at），锁帖、归档、评论数跟着最近一次采样走；第一次见到的时间沿用库里的。
   * 返回新入库的条数。正文与标题入库前抹掉邮箱和电话。
   */
  async saveItems(posts: OppPost[], ctx: { source_id: string; reply_policy: ReplyPolicy; query: string; run: string }, now = new Date()): Promise<number> {
    const uniq = [...new Map(posts.map((p) => [p.external_id, p])).values()];
    if (!uniq.length) return 0;
    const seen = new Map((await this.db.query<Row>(`SELECT external_id, min(first_seen_at) AS f, argMax(query, sampled_at) AS q FROM ${this.d}.opp_items
      WHERE platform = 'reddit' AND external_id IN (${uniq.map((p) => `'${esc(p.external_id)}'`).join(',')}) GROUP BY external_id`)).map((r) => [String(r.external_id), r]));
    await this.db.insert('opp_items', uniq.map((p) => {
      const old = seen.get(p.external_id);
      return {
        platform: 'reddit', external_id: p.external_id, community: p.community, url: clip(p.url, 1000), title: clip(scrubContacts(p.title), 500), text: clip(scrubContacts(p.text), 20000),
        author: clip(p.author, 100), published_at: p.published_at, comments: Math.min(4_294_967_295, p.comments), locked: p.locked ? 1 : 0, archived: p.archived ? 1 : 0,
        reply_policy: ctx.reply_policy, source_id: ctx.source_id, query: old ? String(old.q) : clip(ctx.query, 200), first_seen_at: old ? String(old.f) : now, sampled_at: now, source_run: ctx.run,
      };
    }));
    return uniq.filter((p) => !seen.has(p.external_id)).length;
  }

  /**
   * 待判：还没有判定的（回补拿回来的最老 30 天也判），或者判定是旧版提示词给的、帖子还在可回复的 7 天内。新发的在前。
   */
  async pending(version: string, limit: number): Promise<Row[]> {
    return this.db.query<Row>(`
      SELECT i.platform AS platform, i.external_id AS external_id, i.community AS community, i.title AS title, i.text AS text, i.published_at AS published_at, i.reply_policy AS reply_policy
      ${this.pendingFrom(version, 'community, title, text, reply_policy')}
      ORDER BY i.published_at DESC LIMIT ${Math.trunc(limit)}
      SETTINGS join_use_nulls = 0`);
  }
  private pendingFrom(version: string, cols: string): string {
    return `FROM (SELECT platform, external_id, published_at${cols ? `, ${cols}` : ''} FROM ${this.d}.opp_items FINAL WHERE published_at >= now() - INTERVAL ${JUDGE_WINDOW_DAYS} DAY) AS i
      LEFT JOIN ${this.labelsSql()} AS l ON l.platform = i.platform AND l.external_id = i.external_id
      WHERE l.external_id = '' OR (l.prompt_version != '${esc(version)}' AND i.published_at >= now() - INTERVAL ${OPP_OPEN_DAYS} DAY)`;
  }

  /** 总览卡：各时间窗按发布时间算入库条数，「合格」是判成合格且不是疑似托帖的条数。 */
  async periodCounts(ranges: { start: Date; end: Date }[]): Promise<{ total: number; useful: number }[]> {
    const t = (d: Date) => `toDateTime('${d.toISOString().slice(0, 19).replace('T', ' ')}', 'UTC')`;
    const cols = ranges.flatMap((r, i) => [`countIf(i.published_at >= ${t(r.start)} AND i.published_at < ${t(r.end)}) AS t${i}`,
      `countIf(i.published_at >= ${t(r.start)} AND i.published_at < ${t(r.end)} AND l.qualified = 1 AND l.suspected_planted = 0) AS u${i}`]);
    const [row] = await this.db.query<Row>(`SELECT ${cols.join(', ')}
      FROM (SELECT platform, external_id, published_at FROM ${this.d}.opp_items FINAL) AS i
      LEFT JOIN ${this.labelsSql()} AS l ON l.platform = i.platform AND l.external_id = i.external_id
      SETTINGS join_use_nulls = 0`);
    return ranges.map((_, i) => ({ total: Number(row?.[`t${i}`]) || 0, useful: Number(row?.[`u${i}`]) || 0 }));
  }

  /**
   * 一段时间内（含头不含尾）首次判定、按最新判定合格且不是疑似托帖的机会帖：总条数、按场景的条数、代表帖 limit 条。周报用。
   * 按首次判定时间算，不按发帖时间：帖子在每天两轮采集时才进库判定，周二晚上发的帖子要到周三才判，按发帖时间算会哪一期都进不去。
   * 生成周报时还没判完的，首次判定时间落在下一期，算进下一期；重判不改首次判定时间，不会再算进一期。
   * 所以首次判为不合格、之后重判（换提示词版本）转为合格的帖子不会补进任何一期周报：重判只发生在换版本时、量小，按接受的口径处理。
   * 代表帖先挑在问工具的，再按评论数、发帖时间。
   */
  async qualifiedIn(range: { start: Date; end: Date }, limit: number): Promise<{ qualified: number; by_scenario: Record<string, number>; top: Row[] }> {
    const t = (d: Date) => `toDateTime64('${d.toISOString().slice(0, 23).replace('T', ' ')}', 3, 'UTC')`;
    const from = `FROM (SELECT platform, external_id, community, url, title, comments, reply_policy, published_at FROM ${this.d}.opp_items FINAL
        WHERE (platform, external_id) IN (SELECT platform, external_id FROM ${this.d}.opp_labels GROUP BY platform, external_id
          HAVING min(${FIRST_JUDGED}) >= ${t(range.start)} AND min(${FIRST_JUDGED}) < ${t(range.end)})) AS i
      INNER JOIN ${this.labelsSql()} AS l ON l.platform = i.platform AND l.external_id = i.external_id
      WHERE l.qualified = 1 AND l.suspected_planted = 0`;
    const counts = await this.db.query<Row>(`SELECT l.scenario AS scenario, count() AS n ${from} GROUP BY scenario`);
    const by_scenario = Object.fromEntries(counts.map((r) => [String(r.scenario), Number(r.n) || 0]));
    const qualified = Object.values(by_scenario).reduce((a, b) => a + b, 0);
    if (!qualified) return { qualified: 0, by_scenario: {}, top: [] };
    const top = await this.db.query<Row>(`SELECT i.external_id AS external_id, i.community AS community, i.url AS url, i.title AS title, i.comments AS comments, i.reply_policy AS reply_policy, i.published_at AS published_at,
        l.scenario AS scenario, l.asks_for_tool AS asks_for_tool, l.summary_zh AS summary_zh ${from}
      ORDER BY l.asks_for_tool DESC, i.comments DESC, i.published_at DESC, i.external_id LIMIT ${Math.trunc(limit)}`);
    return { qualified, by_scenario, top };
  }

  /** 还没判（或要按新版重判）的条数，管理员在总览卡上看。 */
  async pendingCount(version: string): Promise<number> {
    const [r] = await this.db.query<Row>(`SELECT count() AS n ${this.pendingFrom(version, '')} SETTINGS join_use_nulls = 0`);
    return Number(r?.n) || 0;
  }

  /** 写判定。first_judged_at 是第一次判定的时间：重判时沿用库里的，周报靠它把每条机会帖只算进一期。 */
  async upsertLabels(rows: OppLabel[], now = new Date()): Promise<void> {
    if (!rows.length) return;
    const keys = rows.map((r) => `('${esc(r.platform)}', '${esc(r.external_id)}')`).join(',');
    const first = new Map((await this.db.query<Row>(`SELECT platform, external_id, min(${FIRST_JUDGED}) AS f FROM ${this.d}.opp_labels WHERE (platform, external_id) IN (${keys}) GROUP BY platform, external_id`))
      .map((r) => [`${r.platform}:${r.external_id}`, isoOf(r.f)]));
    await this.db.insert('opp_labels', rows.map((r) => {
      const f = first.get(`${r.platform}:${r.external_id}`);
      return { ...r, industry: clip(r.industry, 100), region_hint: clip(r.region_hint, 100), reply_angle_zh: clip(r.reply_angle_zh, 300), summary_zh: clip(r.summary_zh, 300), judged_at: now, first_judged_at: f ? new Date(f) : now };
    }));
  }
}
