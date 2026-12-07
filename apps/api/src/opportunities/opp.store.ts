// 机会帖数据集的读写：帖子与模型判定。表结构见 apps/api/ddl/011_opportunities.sql。
import { Injectable } from '@nestjs/common';
import { OPP_BACKFILL_DAYS, OPP_OPEN_DAYS, type ReplyPolicy } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { clip, esc } from '../common/util';
import type { OppPost } from './parse';
import { scrubContacts } from './parse';

/** 送判的窗口：回补拿回来的最老到 30 天，多留几天余量 */
export const JUDGE_WINDOW_DAYS = OPP_BACKFILL_DAYS + 5;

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

  /** 还没判（或要按新版重判）的条数，管理员在总览卡上看。 */
  async pendingCount(version: string): Promise<number> {
    const [r] = await this.db.query<Row>(`SELECT count() AS n ${this.pendingFrom(version, '')} SETTINGS join_use_nulls = 0`);
    return Number(r?.n) || 0;
  }

  async upsertLabels(rows: OppLabel[], now = new Date()): Promise<void> {
    if (!rows.length) return;
    await this.db.insert('opp_labels', rows.map((r) => ({ ...r, industry: clip(r.industry, 100), region_hint: clip(r.region_hint, 100), reply_angle_zh: clip(r.reply_angle_zh, 300), summary_zh: clip(r.summary_zh, 300), judged_at: now })));
  }
}
