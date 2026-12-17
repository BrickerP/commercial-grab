// 提及入库（去重）、状态游标、用量记账、标签写入与待打标读取。所有采集器都只通过这里写库。
import { Injectable } from '@nestjs/common';
import type { DatasetId } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { chDate, esc, sha1 } from '../common/util';
import { TaskContext } from '../tasks/task-context';
import { labelRow, mentionKey, mentionRow, type Label, type Mention } from './types';

/** 换打标提示词后只重洗近几天的内容 */
export const RELABEL_DAYS = 7;

@Injectable()
export class StoreService {
  constructor(readonly db: ClickHouseService, private readonly ctx: TaskContext) {}
  get d() { return this.db.database; }

  async existingKeys(platform: string, ids: Iterable<string>): Promise<Set<string>> {
    const list = [...new Set(ids)].filter(Boolean);
    const out = new Set<string>();
    for (let i = 0; i < list.length; i += 500) {
      const chunk = list.slice(i, i + 500).map((x) => `'${esc(x)}'`).join(',');
      const rows = await this.db.query<{ external_id: string }>(
        `SELECT DISTINCT external_id FROM ${this.d}.mentions WHERE platform = '${esc(platform)}' AND external_id IN (${chunk})`);
      for (const r of rows) out.add(r.external_id);
    }
    return out;
  }

  /** 一条原文可由多条路径命中。只保存引用与排名，不能用原文的第一出处替代归因。 */
  async recordHits(items: { post: Mention; rank: number; reason?: string }[], request?: string): Promise<void> {
    const at = new Date();
    const hits = items.filter(({ post }) => post.source_id && post.source_run).map(({ post, rank, reason }) => {
      const origin = mentionKey(post);
      const source = post.source_id;
      const run = post.source_run;
      const key = sha1(JSON.stringify([request ?? run, source, rank, origin]));
      return { scope: 'source_hit', key, updated_at: at, value: JSON.stringify({
        origin, source, run, rank, reason, request: request ?? run, at: at.toISOString(),
        published: post.published_at.getTime() > 0 ? post.published_at.toISOString() : null,
      }) };
    });
    if (hits.length) await this.db.insert('state', hits);
  }

  /** 返回 [原始条数, 新入库条数]。同 platform+external_id 已存在则跳过。 */
  async upsertMentions(ms: Mention[], record = true): Promise<[number, number]> {
    if (!ms.length) return [0, 0];
    if (record) await this.recordHits(ms.map((post, i) => ({ post, rank: i + 1 })));
    const byPlatform = new Map<string, Mention[]>();
    for (const m of ms) byPlatform.set(m.platform, [...(byPlatform.get(m.platform) ?? []), m]);
    const rows: Row[] = [];
    const seen = new Set<string>();
    for (const [platform, list] of byPlatform) {
      const have = await this.existingKeys(platform, list.map((m) => m.external_id));
      for (const m of list) {
        if (have.has(m.external_id) || seen.has(mentionKey(m))) continue;
        seen.add(mentionKey(m));
        rows.push(mentionRow(m));
      }
    }
    if (rows.length) await this.db.insert('mentions', rows);
    return [ms.length, rows.length];
  }

  /**
   * 采集与模型记账：provider 是计费方（Monid 采集沿用历史存储值 'glasser'，另有 free / llm），source 是动作名，sourceId 指向策略里的信息源，dataset 是花在哪个数据集上
   * （各数据集的日预算各算各的；'' = 不属于某个数据集的平台级任务）。
   * 'glasser' 是线上已有 usage 行的存储值，预算与费用查询也按它读取；不要改成品牌名，否则历史费用会失配。
   * usage 表排序键是 (dt, provider, source, brand, run_id)，同一轮里多个源要各自带唯一 runId（`${run}:${source_id}`），否则 ReplacingMergeTree 合并后只剩一行、费用静默偏小。
   * dataset 不在排序键里，所以 runId 还必须跨数据集唯一（源 id 全局唯一，采集用 `${run}:${source_id}` 即满足）。
   */
  async recordUsage(u: { provider: string; source: string; brand: string; records: number; newRecords: number; runId: string; costUsd: number; dataset: DatasetId | ''; sourceId?: string; tokens?: [number, number]; occurredAt?: Date }): Promise<void> {
    const tokens = u.tokens ?? [0, 0];
    await this.db.insert('usage', [{ dt: chDate(u.occurredAt ?? new Date()), provider: u.provider, source: u.source, brand: u.brand, records: u.records, new_records: u.newRecords, cost_usd: Math.round(u.costUsd * 1e8) / 1e8,
      run_id: u.runId, source_id: u.sourceId ?? '', tokens_in: tokens[0], tokens_out: tokens[1], dataset: u.dataset }]);
    if (u.provider !== 'llm') this.ctx.addCost(u.costUsd);
  }

  /** 当月花费。月度闸门按数据集各看各的（带 dataset）；不带 dataset 是全平台合计，只用于展示。 */
  async monthSpend(opts: { provider?: string; month?: string; dataset?: DatasetId } = {}): Promise<number> {
    const ym = (opts.month ?? new Date().toISOString().slice(0, 7)).replace('-', '');
    let where = `toYYYYMM(dt) = ${ym}`;
    if (opts.provider) where += ` AND provider = '${esc(opts.provider)}'`;
    if (opts.dataset) where += ` AND dataset = '${esc(opts.dataset)}'`;
    const rows = await this.db.query<{ s: number | string | null }>(`SELECT sum(cost_usd) AS s FROM ${this.d}.usage FINAL WHERE ${where}`);
    return rows.length ? Number(rows[0].s ?? 0) : 0;
  }

  /** 今天（UTC）某个数据集在某个计费方上已经花了多少；exceptBrand 用来把自家产品的花费排除在外（当日预算只约束竞品与领域）。 */
  async daySpend(provider: string, dataset: DatasetId, exceptBrand = ''): Promise<number> {
    const not = exceptBrand ? ` AND brand != '${esc(exceptBrand)}'` : '';
    const by = provider ? ` AND provider = '${esc(provider)}'` : '';   // provider 给空串：这个数据集各计费方合计
    const rows = await this.db.query<{ s: number | string | null }>(`SELECT sum(cost_usd) AS s FROM ${this.d}.usage FINAL WHERE dt = today()${by} AND dataset = '${esc(dataset)}'${not}`);
    return rows.length ? Number(rows[0].s ?? 0) : 0;
  }

  async getState<T = unknown>(scope: string, key: string, fallback: T): Promise<T> {
    // updated_at 只有秒级精度；同秒写入时由 ReplacingMergeTree 取最后写入的版本。
    const rows = await this.db.query<{ value: string }>(
      `SELECT value FROM ${this.d}.state FINAL WHERE scope = '${esc(scope)}' AND key = '${esc(key)}'`);
    return rows.length && rows[0].value ? (JSON.parse(rows[0].value) as T) : fallback;
  }
  async setState(scope: string, key: string, value: unknown): Promise<void> {
    await this.db.insert('state', [{ scope, key, value: JSON.stringify(value), updated_at: new Date() }]);
  }

  async upsertLabels(labels: Label[]): Promise<number> {
    if (!labels.length) return 0;
    const now = new Date();
    return this.db.insert('labels', labels.map((l) => ({ ...labelRow(l), judged_at: now })));
  }

  /**
   * judged_at 精确到秒，重判与旧标签可能同秒写入。用 FINAL 取引擎最终版本，避免并列时 argMax 读到旧值。
   * 待打标的提及：还没有任何标签的；以及标签是旧提示词版本、且发布在近 RELABEL_DAYS 天内的（这就是「重洗」）。
   * 重洗只洗近几天：简报与话题的窗口是 7 天，再早的内容重判一遍只花钱、不改变任何页面上看得到的东西（全量约 2 万条）。
   */
  private pendingSql(promptVersion?: string): string {
    const relabel = promptVersion ? ` OR (l.pv != '${esc(promptVersion)}' AND m.published_at >= now() - INTERVAL ${RELABEL_DAYS} DAY)` : '';
    return `FROM ${this.d}.mentions AS m
      LEFT JOIN (SELECT platform, external_id, prompt_version AS pv FROM ${this.d}.labels FINAL) AS l
        ON l.platform = m.platform AND l.external_id = m.external_id
      WHERE l.pv = ''${relabel}`;
  }
  async unlabeled(limit = 200, promptVersion?: string): Promise<Row[]> {
    return this.db.query(`
      SELECT m.platform AS platform, m.external_id AS external_id, m.kind AS kind, m.brand_hint AS brand_hint, m.keyword AS keyword, m.source_id AS source_id,
             m.author AS author, m.title AS title, m.text AS text, m.url AS url, m.lang AS lang, m.community AS community,
             m.metrics AS metrics, m.published_at AS published_at
      ${this.pendingSql(promptVersion)}
      ORDER BY m.published_at DESC
      LIMIT ${Math.trunc(limit)}`);
  }
  /**
   * 近 days 天、指定平台里已经由**模型**判过（当前提示词版本）的记录的标题与链接：打标前折叠重复用。
   * 规则标签不算：被预筛掉的那一条没让模型看过，拿它当「已经判过」会把后来能过预筛的同标题内容也挡掉。
   */
  async labeledRecent(platforms: string[], days: number, promptVersion: string): Promise<Row[]> {
    if (!platforms.length) return [];
    const ps = platforms.map((x) => `'${esc(x)}'`).join(',');
    return this.db.query(`
      SELECT m.platform AS platform, m.title AS title, m.url AS url
      FROM ${this.d}.mentions AS m
      INNER JOIN (SELECT platform, external_id FROM ${this.d}.labels FINAL WHERE prompt_version = '${esc(promptVersion)}' AND NOT startsWith(model, 'rule/') AND platform IN (${ps})) AS l
        ON l.platform = m.platform AND l.external_id = m.external_id
      WHERE m.platform IN (${ps}) AND m.fetched_at >= now() - INTERVAL ${Math.trunc(days)} DAY
      LIMIT 20000`);
  }
  /** 近 days 天里模型漏判的条目（最新一条标签是占位的「模型未返回该条」）：输出被截断时一批里靠后的几条会这样，手动补判用。 */
  async missedRecent(days = 3, limit = 200): Promise<Row[]> {
    return this.db.query(`
      SELECT m.platform AS platform, m.external_id AS external_id, m.kind AS kind, m.brand_hint AS brand_hint, m.keyword AS keyword, m.source_id AS source_id,
             m.author AS author, m.title AS title, m.text AS text, m.url AS url, m.lang AS lang, m.community AS community,
             m.metrics AS metrics, m.published_at AS published_at
      FROM ${this.d}.mentions AS m
      INNER JOIN (SELECT platform, external_id, model FROM ${this.d}.labels FINAL) AS l
        ON l.platform = m.platform AND l.external_id = m.external_id
      WHERE l.model = 'rule/model-missing' AND m.published_at >= now() - INTERVAL ${Math.trunc(days)} DAY
      ORDER BY m.published_at DESC
      LIMIT ${Math.trunc(limit)}`);
  }
  async unlabeledCount(promptVersion?: string): Promise<number> {
    const r = await this.db.queryOne<{ c: number | string }>(`SELECT count() AS c ${this.pendingSql(promptVersion)}`);
    return Number(r.c);
  }
}
