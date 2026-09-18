// 话题：把「有用」且带 topic 短句的提及归并成话题（需求 / 卡点 / 产品动作 / 领域事件 / 可学做法）。
// 归并靠模型：给它已有话题标题 + 新条目，让它选「归入哪个」或「新建」。统计列由 refresh 从归属表重算，人工字段（标题覆盖 / 状态 / 合并）永远保留。
import { Injectable } from '@nestjs/common';
import { TOPIC_KINDS, type Mention, type Topic } from '@medo-radar/shared';
import { z } from 'zod';
import { AnalyticsService, type Range } from '../analytics/analytics.service';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { esc, sha1 } from '../common/util';
import { LlmService } from '../llm/llm.service';
import { StrategyService } from '../strategy/strategy.service';

const ClusterSchema = z.object({ items: z.array(z.object({ id: z.string(), topic_id: z.string().catch('new'), title: z.string().catch(''), description: z.string().catch('') })) });
const TOPIC_COLS = ['kind', 'title', 'title_override', 'description', 'status', 'status_reason', 'merged_into', 'mention_count', 'author_count', 'products', 'platforms', 'first_seen', 'last_seen', 'sample_ids', 'daily', 'new_7d', 'prev_7d', 'updated_by'] as const;

export function normTitle(s: string): string {
  return s.toLowerCase().replace(/[\s，。,.!！?？:：;；、「」【】()（）"'“”]/g, '').replace(/^(希望能|希望|想要|想|需要|请|求)/, '');
}
export const topicId = (kind: string, title: string) => sha1(`${kind}|${normTitle(title)}`).slice(0, 16);

@Injectable()
export class TopicsService {
  constructor(private readonly db: ClickHouseService, private readonly analytics: AnalyticsService, private readonly llm: LlmService, private readonly strategy: StrategyService) {}
  private get d() { return this.db.database; }

  private latestSql(where = ''): string {
    return `SELECT topic_id, ${TOPIC_COLS.map((c) => `argMax(${c}, updated_at) AS ${c}`).join(', ')}, max(updated_at) AS updated_last FROM ${this.d}.topics GROUP BY topic_id ${where ? 'HAVING ' + where : ''}`;
  }
  private parse(r: Row): Topic {
    let daily: { dt: string; c: number }[] = [];
    try { daily = JSON.parse(String(r.daily || '[]')); } catch { /* 旧行 */ }
    const { updated_last, ...rest } = r;
    return { ...rest, updated_at: updated_last, mention_count: Number(r.mention_count), author_count: Number(r.author_count), new_7d: Number(r.new_7d), prev_7d: Number(r.prev_7d), daily } as unknown as Topic;
  }

  async list(o: { kind?: string; status?: string; q?: string; product?: string; limit?: number; order?: 'hot' | 'new' | 'count' } = {}): Promise<Topic[]> {
    const where = [`merged_into = ''`, `mention_count > 0`];
    if (o.kind) where.push(`kind = '${esc(o.kind)}'`);
    if (o.status) where.push(`status = '${esc(o.status)}'`);
    if (o.product) where.push(`has(products, '${esc(o.product)}')`);
    if (o.q) where.push(`(positionCaseInsensitive(title, '${esc(o.q)}') > 0 OR positionCaseInsensitive(title_override, '${esc(o.q)}') > 0 OR positionCaseInsensitive(description, '${esc(o.q)}') > 0)`);
    const order = o.order === 'new' ? 'last_seen DESC' : o.order === 'count' ? 'mention_count DESC, last_seen DESC' : 'new_7d DESC, mention_count DESC, last_seen DESC';
    const rows = await this.db.query<Row>(`${this.latestSql(where.join(' AND '))} ORDER BY ${order} LIMIT ${Math.trunc(o.limit ?? 100)}`);
    return rows.map((r) => this.parse(r));
  }
  async get(id: string): Promise<Topic | undefined> {
    const rows = await this.db.query<Row>(this.latestSql(`topic_id = '${esc(id)}'`));
    return rows.length ? this.parse(rows[0]) : undefined;
  }
  async mentions(id: string, limit = 50): Promise<Mention[]> {
    const r: Range = { start: new Date(0), end: new Date(Date.now() + 86400_000) };
    return (await this.analytics.mentionsQuery(r, { topic_id: id, order: 'impact', limit, relevant_only: false })) as unknown as Mention[];
  }

  /** 把还没归属的有用提及归并进话题。返回新建 / 归入数量。 */
  async clusterPending(by = 'agent:cluster', maxBatches = 20): Promise<Record<string, unknown>> {
    const d = this.d;
    const rows = await this.db.query<Row>(`
      SELECT m.platform AS platform, m.external_id AS external_id, v.signal_type AS kind, v.topic AS topic, v.summary_zh AS summary_zh, v.brand AS brand, v.products AS products, v.impact AS impact
      FROM ${d}.mentions AS m INNER JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      LEFT JOIN ${this.analytics.assignmentsSql()} AS ta ON ta.platform = m.platform AND ta.external_id = m.external_id
      WHERE v.useful = 1 AND v.topic != '' AND v.signal_type IN (${TOPIC_KINDS.map((k) => `'${k}'`).join(',')}) AND ta.topic_id = ''
      ORDER BY m.published_at DESC LIMIT ${maxBatches * 40}`);
    const stats = { pending: rows.length, assigned: 0, created: 0, batches: 0, errors: [] as string[] };
    if (!rows.length) return stats;
    const template = await this.strategy.prompt('cluster');
    const byKind = new Map<string, Row[]>();
    for (const r of rows) byKind.set(String(r.kind), [...(byKind.get(String(r.kind)) ?? []), r]);
    const touched = new Set<string>();
    for (const [kind, list] of byKind) {
      for (let i = 0; i < list.length && stats.batches < maxBatches; i += 40) {
        const batch = list.slice(i, i + 40);
        const existing = await this.list({ kind, limit: 300, order: 'count' }); // 按提及数取前 300 个给模型看：热门话题不会因为太久没新提及就掉出候选而被重复新建
        const existingIds = new Set(existing.map((t) => t.topic_id));
        const user = `已有话题：\n${existing.map((t) => `- ${t.topic_id} | ${t.title_override || t.title}`).join('\n') || '（无）'}\n\n新条目：\n${JSON.stringify(batch.map((r) => ({ id: `${r.platform}:${r.external_id}`, topic: r.topic, summary: r.summary_zh, products: [r.brand, ...(r.products as string[] ?? [])].filter((x) => x && x !== 'other') })))}`;
        try {
          const r = await this.llm.object(ClusterSchema, template.replace('{{KIND}}', kind), user, { maxOutputTokens: 160 * batch.length + 800, task: 'cluster', thinking: false });
          const byId = new Map(batch.map((x) => [`${x.platform}:${x.external_id}`, x]));
          const now = new Date();
          const assigns: Row[] = [], newTopics = new Map<string, Row>();
          for (const it of r.value.items) {
            const row = byId.get(it.id);
            if (!row) continue;
            let tid = it.topic_id;
            if (!existingIds.has(tid)) {
              const title = (it.title || String(row.topic)).trim().slice(0, 100);
              if (!title) continue;
              tid = topicId(kind, title);
              if (!existingIds.has(tid) && !newTopics.has(tid)) {
                newTopics.set(tid, { topic_id: tid, kind, title, title_override: '', description: it.description.slice(0, 500), status: '待评估', status_reason: '', merged_into: '', mention_count: 0, author_count: 0, products: [], platforms: [],
                  first_seen: now, last_seen: now, sample_ids: [], daily: '[]', new_7d: 0, prev_7d: 0, updated_by: by, updated_at: now });
              }
            }
            assigns.push({ platform: row.platform, external_id: row.external_id, topic_id: tid, kind, assigned_by: by, assigned_at: now });
            touched.add(tid);
          }
          // 模型「新建」的标题可能撞上候选列表外的已有话题（太久没动的、或被人工合并掉的）：
          // 已存在就不再插行（否则会把 merged_into 清空、复活被合并的话题），被合并的直接归到合并目标
          if (newTopics.size) {
            const known = await this.db.query<Row>(this.latestSql(`topic_id IN (${[...newTopics.keys()].map((x) => `'${esc(x)}'`).join(',')})`));
            const redirect = new Map<string, string>();
            for (const k of known) { const id = String(k.topic_id); redirect.set(id, String(k.merged_into || '') || id); newTopics.delete(id); }
            for (const a of assigns) { const to = redirect.get(String(a.topic_id)); if (to) { touched.delete(String(a.topic_id)); a.topic_id = to; touched.add(to); } }
          }
          const fresh = [...newTopics.values()];
          if (fresh.length) { await this.db.insert('topics', fresh); stats.created += fresh.length; }
          if (assigns.length) { await this.db.insert('topic_assignments', assigns); stats.assigned += assigns.length; }
          stats.batches++;
        } catch (e) { stats.errors.push(`${kind}: ${String((e as Error).message).slice(0, 200)}`); if (stats.errors.length >= 3) break; }
      }
    }
    if (touched.size) await this.refresh([...touched]);
    return stats;
  }

  /** 从归属表重算话题统计列；ids 为空则全量。 */
  async refresh(ids?: string[]): Promise<number> {
    const d = this.d;
    const idSql = ids?.length ? `WHERE ta.topic_id IN (${ids.map((x) => `'${esc(x)}'`).join(',')})` : '';
    const stats = await this.db.query<Row>(`
      SELECT ta.topic_id AS topic_id, count() AS mention_count, uniq(m.author) AS author_count,
             arrayDistinct(arrayFilter(x -> x != '' AND x != 'other', groupArray(v.brand))) AS products, arrayDistinct(groupArray(m.platform)) AS platforms,
             min(m.published_at) AS first_seen, max(m.published_at) AS last_seen,
             arraySlice(arrayMap(x -> x.2, arrayReverseSort(x -> x.1, groupArray((toUInt32(v.impact) * 1000000 + toUInt32(toUnixTimestamp(m.published_at) % 1000000), concat(m.platform, ':', m.external_id))))), 1, 6) AS sample_ids,
             countIf(m.published_at >= now() - INTERVAL 7 DAY) AS new_7d,
             countIf(m.published_at >= now() - INTERVAL 14 DAY AND m.published_at < now() - INTERVAL 7 DAY) AS prev_7d
      FROM ${this.analytics.assignmentsSql()} AS ta
      INNER JOIN ${d}.mentions AS m ON m.platform = ta.platform AND m.external_id = ta.external_id
      LEFT JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      ${idSql} GROUP BY topic_id`);
    const zeroed = await this.zeroOrphans(ids, new Set(stats.map((s) => String(s.topic_id))));
    if (!stats.length) return zeroed;
    const dailyRows = await this.db.query<Row>(`
      SELECT ta.topic_id AS topic_id, toDate(m.published_at) AS dt, count() AS c
      FROM ${this.analytics.assignmentsSql()} AS ta INNER JOIN ${d}.mentions AS m ON m.platform = ta.platform AND m.external_id = ta.external_id
      ${idSql ? idSql + ' AND' : 'WHERE'} m.published_at >= now() - INTERVAL 30 DAY GROUP BY topic_id, dt ORDER BY dt`);
    const daily = new Map<string, { dt: string; c: number }[]>();
    for (const r of dailyRows) daily.set(String(r.topic_id), [...(daily.get(String(r.topic_id)) ?? []), { dt: String(r.dt), c: Number(r.c) }]);
    const existing = new Map((await this.db.query<Row>(this.latestSql(stats.length < 500 ? `topic_id IN (${stats.map((s) => `'${esc(String(s.topic_id))}'`).join(',')})` : ''))).map((r) => [String(r.topic_id), r]));
    const now = new Date();
    const out: Row[] = [];
    for (const s of stats) {
      const ex = existing.get(String(s.topic_id));
      if (!ex) continue; // 归属指向不存在的话题（理论上不会）
      out.push({ ...ex, mention_count: Number(s.mention_count), author_count: Number(s.author_count), products: s.products, platforms: s.platforms,
        first_seen: toDateUtc(s.first_seen), last_seen: toDateUtc(s.last_seen), sample_ids: s.sample_ids, daily: JSON.stringify(daily.get(String(s.topic_id)) ?? []),
        new_7d: Number(s.new_7d), prev_7d: Number(s.prev_7d), updated_at: now });
    }
    if (out.length) await this.db.insert('topics', out);
    return out.length + zeroed;
  }

  /** 提及被删光（比如清理掉日期不明的旧条目）的话题：计数归零，列表里就不再出现。ids 为空时检查全部仍有计数的话题。 */
  private async zeroOrphans(ids: string[] | undefined, alive: Set<string>): Promise<number> {
    const where = ids?.length ? `topic_id IN (${ids.map((x) => `'${esc(x)}'`).join(',')})` : `mention_count > 0`;
    const dead = (await this.db.query<Row>(this.latestSql(where))).filter((r) => !alive.has(String(r.topic_id)) && Number(r.mention_count) > 0);
    if (!dead.length) return 0;
    const now = new Date();
    await this.db.insert('topics', dead.map(({ updated_last: _u, ...r }) => ({ ...r, mention_count: 0, author_count: 0, sample_ids: [], daily: '[]', new_7d: 0, prev_7d: 0, updated_at: now })));
    return dead.length;
  }

  async update(id: string, patch: { title?: string; status?: string; status_reason?: string; description?: string; merge_into?: string }, by: string): Promise<Topic> {
    const t = await this.get(id);
    if (!t) throw new Error('话题不存在');
    const row: Row = { ...t, daily: JSON.stringify(t.daily), first_seen: toDateUtc(t.first_seen), last_seen: toDateUtc(t.last_seen), updated_by: by, updated_at: new Date() };
    delete row.updated_last;
    if (patch.title !== undefined) row.title_override = patch.title.trim();
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.status_reason !== undefined) row.status_reason = patch.status_reason;
    if (patch.description !== undefined) row.description = patch.description;
    if (patch.merge_into) {
      const target = await this.get(patch.merge_into);
      if (!target || target.topic_id === id) throw new Error('合并目标不存在');
      const now = new Date();
      const rows = await this.db.query<Row>(`SELECT platform, external_id FROM ${this.analytics.assignmentsSql()} WHERE topic_id = '${esc(id)}'`);
      if (rows.length) await this.db.insert('topic_assignments', rows.map((r) => ({ ...r, topic_id: target.topic_id, kind: target.kind, assigned_by: by, assigned_at: now })));
      row.merged_into = target.topic_id;
      await this.db.insert('topics', [row]);
      await this.refresh([target.topic_id]);
      return (await this.get(target.topic_id))!;
    }
    await this.db.insert('topics', [row]);
    return (await this.get(id))!;
  }

  /** 时间段内每个话题的新增条数（简报用）。 */
  async countsInRange(r: Range, kinds?: readonly string[]): Promise<Map<string, number>> {
    const kindSql = kinds?.length ? ` AND ta.kind IN (${kinds.map((k) => `'${esc(k)}'`).join(',')})` : '';
    const rows = await this.db.query<Row>(`SELECT ta.topic_id AS topic_id, count() AS c FROM (SELECT platform, external_id, argMax(topic_id, assigned_at) AS topic_id, argMax(kind, assigned_at) AS kind FROM ${this.d}.topic_assignments GROUP BY platform, external_id) AS ta
      INNER JOIN ${this.d}.mentions AS m ON m.platform = ta.platform AND m.external_id = ta.external_id
      WHERE m.published_at >= '${chDt(r.start)}' AND m.published_at < '${chDt(r.end)}'${kindSql} GROUP BY topic_id`);
    return new Map(rows.map((x) => [String(x.topic_id), Number(x.c)]));
  }
}

const chDt = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');
export function toDateUtc(v: unknown): Date {
  if (v instanceof Date) return v;
  const s = String(v).replace(' ', 'T');
  return new Date(/[Z+]/.test(s.slice(10)) ? s : s + 'Z');
}
