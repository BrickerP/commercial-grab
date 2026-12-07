// 机会帖的读：/v1/opportunities 与网页的 /api/opportunities 共用。字段是白名单（OppItemView），不返回采集批次等内部字段；
// 疑似托帖默认不返回（include_planted=true 才返回），单条详情也一样。
import { Injectable } from '@nestjs/common';
import { OPP_OPEN_DAYS, oppOpen, type OppItemView, type OppJudgmentView, type OppRequester, type OppScenario, type ReplyPolicy } from '@medo-radar/shared';
import { type Row } from '../clickhouse/clickhouse.service';
import { esc } from '../common/util';
import { isoOf } from '../marketing/ugc.store';
import { ApiProblem } from '../open-api/problem';
import { decodeCursor, encodeCursor, isOffsetCursor } from '../open-api/cursor';
import { OppStore } from './opp.store';

export type OppFilter = {
  scenario?: OppScenario; community?: string; replyPolicy?: ReplyPolicy; days: number;
  /** 合格 / 不合格；undefined = 判过的都要（还没判的不返回） */
  qualified?: boolean;
  /** 只要还能回复的（没锁、没归档、7 天内） */
  openOnly?: boolean;
  includePlanted: boolean;
};

const ITEM_COLS = ['platform', 'external_id', 'community', 'url', 'title', 'text', 'author', 'published_at', 'first_seen_at', 'sampled_at', 'comments', 'locked', 'archived', 'reply_policy', 'source_id', 'query'];
const isChanges = (v: Record<string, unknown>) => typeof v.t === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v.t) && typeof v.e === 'string' && v.e.length <= 40;
const OPEN_SQL = `locked = 0 AND archived = 0 AND published_at >= now() - INTERVAL ${OPP_OPEN_DAYS} DAY`;

@Injectable()
export class OppQueryService {
  constructor(private readonly opp: OppStore) {}
  private get d() { return this.opp.d; }

  /** 帖子 + 最新判定。where 作用在 opp_items 上，labelWhere 作用在判定上（l.*）。只返回判过的。 */
  private async wide(where: string, labelWhere: string, tail = ''): Promise<Row[]> {
    return this.opp.db.query<Row>(`
      SELECT ${ITEM_COLS.map((c) => `i.${c} AS ${c}`).join(', ')}, l.qualified AS l_qualified, l.scenario AS l_scenario, l.requester_type AS l_requester, l.industry AS l_industry,
             l.region_hint AS l_region, l.asks_for_tool AS l_asks, l.suspected_planted AS l_planted, l.reply_angle_zh AS l_angle, l.summary_zh AS l_summary, l.prompt_version AS l_version, l.judged_last AS l_at
      FROM (SELECT ${ITEM_COLS.join(', ')} FROM ${this.d}.opp_items FINAL WHERE ${where}) AS i
      INNER JOIN ${this.opp.labelsSql()} AS l ON l.platform = i.platform AND l.external_id = i.external_id
      ${labelWhere ? `WHERE ${labelWhere}` : ''}
      ${tail}`);
  }

  /** 字段白名单：只拼这里列出的字段，库里新加的列不会自己流到对外接口。 */
  view(r: Row, now = Date.now()): OppItemView {
    const published = isoOf(r.published_at), locked = Number(r.locked) === 1, archived = Number(r.archived) === 1;
    const judgment: OppJudgmentView = {
      qualified: Number(r.l_qualified) === 1, scenario: String(r.l_scenario) as OppScenario, requester_type: String(r.l_requester) as OppRequester, industry: String(r.l_industry), region_hint: String(r.l_region),
      asks_for_tool: Number(r.l_asks) === 1, suspected_planted: Number(r.l_planted) === 1, reply_angle_zh: String(r.l_angle), summary_zh: String(r.l_summary), judged_at: isoOf(r.l_at), prompt_version: String(r.l_version),
    };
    return {
      id: `reddit:${r.external_id}`, dataset: 'opportunities', platform: 'reddit', external_id: String(r.external_id), url: String(r.url), community: String(r.community), title: String(r.title), text: String(r.text ?? ''),
      author: String(r.author), published_at: published, first_seen_at: isoOf(r.first_seen_at), sampled_at: isoOf(r.sampled_at),
      age_hours: published ? Math.max(0, Math.round((now - Date.parse(published)) / 3600_000)) : 0, locked, archived, open: oppOpen({ locked, archived, published_at: published }, now),
      comments: Number(r.comments) || 0, reply_policy: String(r.reply_policy) as ReplyPolicy, source_id: String(r.source_id), query: String(r.query), judgment,
    };
  }

  private labelWhere(f: Pick<OppFilter, 'scenario' | 'qualified' | 'includePlanted'>): string {
    return [f.includePlanted ? '' : 'l.suspected_planted = 0', f.qualified !== undefined ? `l.qualified = ${f.qualified ? 1 : 0}` : '', f.scenario ? `l.scenario = '${esc(f.scenario)}'` : ''].filter(Boolean).join(' AND ');
  }

  /** 列表：近 days 天发布、判过的，新发的在前。 */
  async list(f: OppFilter, limit: number, cursor?: string): Promise<{ data: OppItemView[]; next_cursor: string | null }> {
    const off = decodeCursor<{ o: number }>(cursor, isOffsetCursor)?.o ?? 0;
    if (off > 5_000) throw new ApiProblem(400, 'cursor_too_deep', '翻页太深：缩小时间范围或加筛选条件，或者改用 /v1/opportunities/items/changes 增量拉取');
    const where = [`platform = 'reddit'`, `published_at >= now() - INTERVAL ${Math.trunc(f.days)} DAY`];
    if (f.community) where.push(`lower(community) = '${esc(f.community.toLowerCase().replace(/^\/?r\//, ''))}'`);
    if (f.replyPolicy) where.push(`reply_policy = '${esc(f.replyPolicy)}'`);
    if (f.openOnly) where.push(OPEN_SQL);
    const rows = await this.wide(where.join(' AND '), this.labelWhere(f), `ORDER BY published_at DESC, external_id LIMIT ${Math.trunc(off)}, ${Math.trunc(limit) + 1}`);
    const now = Date.now();
    return { data: rows.slice(0, limit).map((r) => this.view(r, now)), next_cursor: rows.length > limit ? encodeCursor({ o: off + limit }) : null };
  }

  /** 单条：疑似托帖不带 include_planted 时当作不存在。 */
  async item(externalId: string, includePlanted: boolean): Promise<OppItemView | null> {
    const rows = await this.wide(`platform = 'reddit' AND external_id = '${esc(externalId)}'`, this.labelWhere({ includePlanted }));
    return rows.length ? this.view(rows[0]) : null;
  }

  /**
   * 增量拉取：按判定的写入时间，游标 (judged_at, external_id)。合格与不合格都给（调用方按 judgment.qualified 取）；
   * 疑似托帖默认不给正文，只在 removed 里给出 id（重判成托帖的帖子，下游已经同步过的副本据此删掉），游标照样前进。
   */
  async changes(cursor: string | undefined, since: string | undefined, limit: number, includePlanted: boolean): Promise<{ data: OppItemView[]; removed: { platform: 'reddit'; external_id: string; reason: 'suspected_planted' }[]; next_cursor: string | null; has_more: boolean }> {
    const c = decodeCursor<{ t: string; e: string }>(cursor, isChanges);
    let cond = `judged_last <= now64(3) - INTERVAL 5 SECOND`;
    if (c) cond += ` AND (judged_last, external_id) > (toDateTime64('${c.t.replace('T', ' ').replace('Z', '')}', 3, 'UTC'), '${esc(c.e)}')`;
    else if (since) {
      if (!/^\d{4}-\d\d-\d\d(T[\d:.]+Z?)?$/.test(since)) throw new ApiProblem(400, 'invalid_param', 'since 写 UTC 日期或时间，例如 2026-12-01 或 2026-12-01T08:00:00Z');
      cond += ` AND judged_last >= parseDateTime64BestEffort('${esc(since)}', 3, 'UTC')`;
    }
    const keys = await this.opp.db.query<Row>(`SELECT external_id, judged_last, suspected_planted FROM ${this.opp.labelsSql()} WHERE platform = 'reddit' AND ${cond} ORDER BY judged_last, external_id LIMIT ${Math.trunc(limit) + 1}`);
    const more = keys.length > limit;
    const page = keys.slice(0, limit);
    if (!page.length) return { data: [], removed: [], next_cursor: cursor ?? null, has_more: false };
    const want = page.filter((k) => includePlanted || Number(k.suspected_planted) !== 1);
    const removed = includePlanted ? [] : page.filter((k) => Number(k.suspected_planted) === 1).map((k) => ({ platform: 'reddit' as const, external_id: String(k.external_id), reason: 'suspected_planted' as const }));
    const rows = want.length ? await this.wide(`platform = 'reddit' AND external_id IN (${want.map((k) => `'${esc(k.external_id)}'`).join(',')})`, this.labelWhere({ includePlanted })) : [];
    const byId = new Map(rows.map((r) => [String(r.external_id), r]));
    const now = Date.now();
    const data = want.map((k) => byId.get(String(k.external_id))).filter((r): r is Row => Boolean(r)).map((r) => this.view(r, now));
    const last = page[page.length - 1];
    return { data, removed, next_cursor: encodeCursor({ t: isoOf(last.judged_last), e: String(last.external_id) }), has_more: more };
  }

  /** 有数据的版块（给网页的筛选下拉用），按条数排。 */
  async communities(days: number): Promise<{ community: string; n: number }[]> {
    const rows = await this.opp.db.query<Row>(`SELECT community, count() AS n FROM ${this.d}.opp_items FINAL WHERE published_at >= now() - INTERVAL ${Math.trunc(days)} DAY GROUP BY community ORDER BY n DESC LIMIT 50`);
    return rows.map((r) => ({ community: String(r.community), n: Number(r.n) }));
  }
}
