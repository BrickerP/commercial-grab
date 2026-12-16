// 仅保留历史产品意见的核查、处理和复盘。
// 建议只是线索：复盘 Agent 把待处理的建议当不可信输入读，最多据此提提案；真正改策略仍要管理员批准。
import { Injectable } from '@nestjs/common';
import type { Feedback } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { chDateTime, esc } from '../common/util';

const COLS = ['kind', 'text', 'url', 'contact', 'status', 'note', 'handled_by', 'ip_hash'] as const;

@Injectable()
export class FeedbackService {
  constructor(private readonly db: ClickHouseService) {}
  private get d() { return this.db.database; }

  async list(o: { status?: string; since?: Date; limit?: number } = {}): Promise<Feedback[]> {
    const having: string[] = [];
    if (o.status) having.push(`status = '${esc(o.status)}'`);
    if (o.since) having.push(`created_first >= '${chDateTime(o.since)}'`);
    const rows = await this.db.query<Row>(`SELECT feedback_id, ${COLS.map((c) => `argMax(${c}, updated_at) AS ${c}`).join(', ')}, min(created_at) AS created_first, max(updated_at) AS updated_last
      FROM ${this.d}.feedback GROUP BY feedback_id ${having.length ? 'HAVING ' + having.join(' AND ') : ''} ORDER BY created_first DESC LIMIT ${Math.trunc(o.limit ?? 200)}`);
    return rows.map(({ created_first, updated_last, ip_hash: _ip, ...r }) => ({ ...r, created_at: created_first, updated_at: updated_last })) as unknown as Feedback[];
  }

  async get(id: string): Promise<(Feedback & { ip_hash: string }) | undefined> {
    const rows = await this.db.query<Row>(`SELECT feedback_id, ${COLS.map((c) => `argMax(${c}, updated_at) AS ${c}`).join(', ')}, min(created_at) AS created_at, max(updated_at) AS updated_last FROM ${this.d}.feedback WHERE feedback_id = '${esc(id)}' GROUP BY feedback_id`);
    // 别名不能叫 updated_at：同一层的 argMax(…, updated_at) 会报 ILLEGAL_AGGREGATION
    if (!rows[0]) return undefined;
    const { updated_last, ...r } = rows[0];
    return { ...r, updated_at: updated_last } as unknown as Feedback & { ip_hash: string };
  }

  async decide(id: string, status: 'adopted' | 'dismissed' | 'pending', note: string, by: string): Promise<Feedback> {
    const cur = await this.get(id);
    if (!cur) throw new Error('建议不存在');
    await this.db.insert('feedback', [{ ...cur, status, note, handled_by: by, updated_at: new Date() }]); // created_at 原样带回（ClickHouse 字符串）
    const { ip_hash: _ip, ...next } = (await this.get(id))!;
    return next as Feedback;
  }

  async pendingCount(): Promise<number> {
    const r = await this.db.queryOne<{ c: number | string }>(`SELECT count() AS c FROM (SELECT feedback_id, argMax(status, updated_at) AS status FROM ${this.d}.feedback GROUP BY feedback_id) WHERE status = 'pending'`);
    return Number(r.c);
  }
}
