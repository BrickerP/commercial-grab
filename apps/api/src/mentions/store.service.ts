// 提及入库（去重）、状态游标、用量记账、标签写入与待打标读取。所有采集器都只通过这里写库。
import { Injectable } from '@nestjs/common';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { chDate, esc } from '../common/util';
import { labelRow, mentionKey, mentionRow, type Label, type Mention } from './types';

@Injectable()
export class StoreService {
  constructor(readonly db: ClickHouseService) {}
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

  /** 返回 [原始条数, 新入库条数]。同 platform+external_id 已存在则跳过。 */
  async upsertMentions(ms: Mention[]): Promise<[number, number]> {
    if (!ms.length) return [0, 0];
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

  async recordUsage(provider: string, source: string, brand: string, records: number, newRecords: number, runId: string, costUsd: number): Promise<void> {
    await this.db.insert('usage', [{ dt: chDate(new Date()), provider, source, brand, records, new_records: newRecords, cost_usd: Math.round(costUsd * 1e4) / 1e4, run_id: runId }]);
  }

  async monthSpend(provider?: string, month?: string): Promise<number> {
    const ym = (month ?? new Date().toISOString().slice(0, 7)).replace('-', '');
    let where = `toYYYYMM(dt) = ${ym}`;
    if (provider) where += ` AND provider = '${esc(provider)}'`;
    const rows = await this.db.query<{ s: number | string | null }>(`SELECT sum(cost_usd) AS s FROM ${this.d}.usage WHERE ${where}`);
    return rows.length ? Number(rows[0].s ?? 0) : 0;
  }

  async getState<T = unknown>(scope: string, key: string, fallback: T): Promise<T> {
    const rows = await this.db.query<{ value: string }>(
      `SELECT argMax(value, updated_at) AS value FROM ${this.d}.state WHERE scope = '${esc(scope)}' AND key = '${esc(key)}'`);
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

  /** 还没有标签的提及。 */
  async unlabeled(limit = 200, promptVersion?: string): Promise<Row[]> {
    const cond = promptVersion ? ` AND l.prompt_version = '${esc(promptVersion)}'` : '';
    return this.db.query(`
      SELECT m.platform AS platform, m.external_id AS external_id, m.kind AS kind, m.brand_hint AS brand_hint, m.keyword AS keyword,
             m.author AS author, m.title AS title, m.text AS text, m.url AS url, m.lang AS lang, m.community AS community,
             m.metrics AS metrics, m.published_at AS published_at
      FROM ${this.d}.mentions AS m
      LEFT JOIN (SELECT platform, external_id, 1 AS has FROM ${this.d}.labels WHERE 1=1${cond} GROUP BY platform, external_id) AS l
        ON l.platform = m.platform AND l.external_id = m.external_id
      WHERE l.has = 0 OR l.has IS NULL
      ORDER BY m.published_at DESC
      LIMIT ${Math.trunc(limit)}`);
  }
}
