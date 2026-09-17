// 查询与聚合：网页与日报共用。人工覆盖优先于 AI 标签，在 SQL 里合并。
import { Injectable } from '@nestjs/common';
import type { Demand } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { chDateTime, daysAgo, esc, sha1 } from '../common/util';

export type Range = { start: Date; end: Date };

@Injectable()
export class AnalyticsService {
  constructor(private readonly db: ClickHouseService) {}
  private get d() { return this.db.database; }

  /** 最新标签 + 人工覆盖合并后的视图 SQL（子查询）。 */
  labeledViewSql(): string {
    const d = this.d;
    return `
    (SELECT l.platform, l.external_id,
            toUInt8(coalesce(nullIf(o_relevant, ''), toString(l.relevant)) = '1') AS relevant,
            coalesce(nullIf(o_brand, ''), l.brand) AS brand,
            coalesce(nullIf(o_sentiment, ''), l.sentiment) AS sentiment,
            coalesce(nullIf(o_signal, ''), l.signal_type) AS signal_type,
            l.direction, l.impact,
            coalesce(nullIf(o_module, ''), l.module) AS module,
            l.summary_zh,
            coalesce(nullIf(o_pain, ''), l.pain_point) AS pain_point,
            l.has_comparison, l.judged_last AS judged_at
     FROM (SELECT platform, external_id, argMax(relevant, judged_at) AS relevant, argMax(brand, judged_at) AS brand,
                  argMax(sentiment, judged_at) AS sentiment, argMax(signal_type, judged_at) AS signal_type,
                  argMax(direction, judged_at) AS direction, argMax(impact, judged_at) AS impact, argMax(module, judged_at) AS module,
                  argMax(summary_zh, judged_at) AS summary_zh, argMax(pain_point, judged_at) AS pain_point,
                  argMax(has_comparison, judged_at) AS has_comparison, max(judged_at) AS judged_last
           FROM ${d}.labels GROUP BY platform, external_id) AS l
     LEFT JOIN (SELECT platform, external_id,
                       argMaxIf(value, updated_at, field = 'relevant') AS o_relevant,
                       argMaxIf(value, updated_at, field = 'brand') AS o_brand,
                       argMaxIf(value, updated_at, field = 'sentiment') AS o_sentiment,
                       argMaxIf(value, updated_at, field = 'signal_type') AS o_signal,
                       argMaxIf(value, updated_at, field = 'module') AS o_module,
                       argMaxIf(value, updated_at, field = 'pain_point') AS o_pain
                FROM ${d}.label_overrides GROUP BY platform, external_id) AS o
       ON o.platform = l.platform AND o.external_id = l.external_id)`;
  }

  async mentionsQuery(r: Range, o: { brand?: string; platform?: string; signal_type?: string; relevant_only?: boolean; q?: string; limit?: number; offset?: number; order?: string; kind?: string } = {}): Promise<Row[]> {
    const relevantOnly = o.relevant_only ?? true;
    const where = [`m.published_at >= '${chDateTime(r.start)}'`, `m.published_at < '${chDateTime(r.end)}'`];
    if (o.kind) where.push(`m.kind = '${esc(o.kind)}'`);
    if (relevantOnly) where.push('v.relevant = 1');
    if (o.brand) where.push(`v.brand = '${esc(o.brand)}'`);
    if (o.platform) where.push(`m.platform = '${esc(o.platform)}'`);
    if (o.signal_type) where.push(`v.signal_type = '${esc(o.signal_type)}'`);
    if (o.q) where.push(`(positionCaseInsensitive(m.text, '${esc(o.q)}') > 0 OR positionCaseInsensitive(m.title, '${esc(o.q)}') > 0 OR positionCaseInsensitive(v.summary_zh, '${esc(o.q)}') > 0)`);
    const orderSql = o.order === 'impact' ? 'v.impact DESC, m.published_at DESC' : 'm.published_at DESC';
    return this.db.query(`
      SELECT m.platform AS platform, m.external_id AS external_id, m.kind AS kind, m.author AS author, m.title AS title, m.text AS text, m.url AS url,
             m.community AS community, m.metrics AS metrics, m.published_at AS published_at, m.brand_hint AS brand_hint,
             v.relevant AS relevant, v.brand AS brand, v.sentiment AS sentiment, v.signal_type AS signal_type, v.direction AS direction, v.impact AS impact,
             v.module AS module, v.summary_zh AS summary_zh, v.pain_point AS pain_point, v.has_comparison AS has_comparison
      FROM ${this.d}.mentions AS m
      ${relevantOnly ? 'INNER' : 'LEFT'} JOIN ${this.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE ${where.join(' AND ')}
      ORDER BY ${orderSql}
      LIMIT ${Math.trunc(o.limit ?? 50)} OFFSET ${Math.trunc(o.offset ?? 0)}`);
  }

  async overview(r: Range, brand = ''): Promise<Record<string, any>> {
    const d = this.d;
    const base = `FROM ${d}.mentions AS m INNER JOIN ${this.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
                  WHERE v.relevant = 1 AND m.published_at >= '${chDateTime(r.start)}' AND m.published_at < '${chDateTime(r.end)}'
                  ${brand ? `AND v.brand = '${esc(brand)}'` : ''}`;
    const total = await this.db.queryOne<{ c: number; authors: number }>(`SELECT count() AS c, uniq(m.author) AS authors ${base}`);
    const by: Record<string, Record<string, number>> = {};
    for (const col of ['brand', 'signal_type', 'sentiment', 'direction', 'platform']) {
      const expr = col === 'platform' ? 'm.platform' : `v.${col}`;
      by[col] = Object.fromEntries((await this.db.query<{ k: string; c: number }>(`SELECT ${expr} AS k, count() AS c ${base} GROUP BY k ORDER BY c DESC`)).map((x) => [x.k, Number(x.c)]));
    }
    const daily = (await this.db.query<{ dt: string; brand: string; c: number }>(`SELECT toDate(m.published_at) AS dt, v.brand AS brand, count() AS c ${base} GROUP BY dt, brand ORDER BY dt`)).map((x) => ({ ...x, c: Number(x.c) }));
    by.module = Object.fromEntries((await this.db.query<{ k: string; c: number }>(`SELECT v.module AS k, count() AS c ${base} AND v.module != '' GROUP BY k ORDER BY c DESC`)).map((x) => [x.k, Number(x.c)]));
    const unl = await this.db.queryOne<{ c: number }>(`SELECT count() AS c FROM ${d}.mentions AS m LEFT JOIN (SELECT DISTINCT platform, external_id, 1 AS h FROM ${d}.labels) AS l
                                                       ON l.platform = m.platform AND l.external_id = m.external_id WHERE l.h = 0 OR l.h IS NULL`);
    return { total: Number(total.c), authors: Number(total.authors), by, daily, unlabeled: Number(unl.c), range: [isoNaive(r.start), isoNaive(r.end)] };
  }

  // ---------- 需求池归并 ----------
  async rebuildDemands(days = 90, by = 'system'): Promise<{ clusters: number; mentions: number }> {
    const d = this.d;
    const rows = await this.db.query<{ p: string; s: string; mo: string; b: string; a: string; t: string; id: string; i: number }>(`
      SELECT v.pain_point AS p, v.signal_type AS s, v.module AS mo, v.brand AS b, m.author AS a, m.published_at AS t,
             concat(m.platform, ':', m.external_id) AS id, v.impact AS i
      FROM ${d}.mentions AS m INNER JOIN ${this.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE v.relevant = 1 AND v.pain_point != '' AND v.signal_type IN ('用户诉求', '使用受阻', '定价与额度')
        AND m.published_at >= '${chDateTime(daysAgo(days))}'`);
    type C = { key: string; title: string; signal: string; rows: typeof rows };
    const clusters: C[] = [];
    for (const r of rows) {
      const k = normKey(r.p);
      if (!k) continue;
      const c = clusters.find((c) => c.signal === r.s && similar(c.key, k));
      if (c) c.rows.push(r); else clusters.push({ key: k, title: r.p, signal: r.s, rows: [r] });
    }
    const existing = new Map((await this.db.query<Row>(`SELECT demand_id, argMax(status, updated_at) AS status, argMax(status_reason, updated_at) AS status_reason,
        argMax(icafe_card, updated_at) AS icafe_card, argMax(title, updated_at) AS title FROM ${d}.demands GROUP BY demand_id`)).map((r) => [String(r.demand_id), r]));
    const out: Row[] = [];
    const now = new Date();
    for (const c of clusters) {
      const did = sha1(`${c.signal}|${c.key}`).slice(0, 16);
      const rs = [...c.rows].sort((x, y) => (Number(y.i) || 0) - (Number(x.i) || 0) || String(x.t).localeCompare(String(y.t)));
      const ex = existing.get(did) ?? {};
      const modules: Record<string, number> = {};
      for (const r of rs) modules[r.mo] = (modules[r.mo] ?? 0) + 1;
      const times = rs.map((r) => toDate(r.t).getTime());
      out.push({
        demand_id: did, title: (ex.title as string) || c.title, signal_type: c.signal,
        module: Object.keys(modules).length ? Object.entries(modules).sort((a, b) => b[1] - a[1])[0][0] : '',
        status: (ex.status as string) || '待评估', status_reason: (ex.status_reason as string) || '', icafe_card: (ex.icafe_card as string) || '',
        mention_count: rs.length, author_count: new Set(rs.map((r) => r.a).filter(Boolean)).size, brands: [...new Set(rs.map((r) => r.b).filter(Boolean))].sort(),
        first_seen: new Date(Math.min(...times)), last_seen: new Date(Math.max(...times)), sample_ids: rs.slice(0, 5).map((r) => r.id),
        updated_by: by, updated_at: now,
      });
    }
    if (out.length) await this.db.insert('demands', out);
    return { clusters: out.length, mentions: rows.length };
  }

  async demandsList(status = '', signalType = '', limit = 100): Promise<Demand[]> {
    const where = ['1=1'];
    if (status) where.push(`status = '${esc(status)}'`);
    if (signalType) where.push(`signal_type = '${esc(signalType)}'`);
    const rows = await this.db.query<Row>(`
      SELECT demand_id, argMax(title, updated_at) AS title, argMax(signal_type, updated_at) AS signal_type, argMax(module, updated_at) AS module,
             argMax(status, updated_at) AS status, argMax(status_reason, updated_at) AS status_reason, argMax(icafe_card, updated_at) AS icafe_card,
             argMax(mention_count, updated_at) AS mention_count, argMax(author_count, updated_at) AS author_count, argMax(brands, updated_at) AS brands,
             argMax(first_seen, updated_at) AS first_seen, argMax(last_seen, updated_at) AS last_seen, argMax(sample_ids, updated_at) AS sample_ids
      FROM ${this.d}.demands GROUP BY demand_id HAVING ${where.join(' AND ')}
      ORDER BY mention_count DESC, last_seen DESC LIMIT ${Math.trunc(limit)}`);
    return rows.map((r) => ({ ...r, mention_count: Number(r.mention_count), author_count: Number(r.author_count) })) as unknown as Demand[];
  }

  async usageSummary(month?: string): Promise<Record<string, any>> {
    const m = month ?? new Date().toISOString().slice(0, 7);
    const ym = m.replace('-', '');
    const rows = (await this.db.query<Row>(`SELECT provider, source, sum(records) AS records, sum(new_records) AS new_records, sum(cost_usd) AS cost FROM ${this.d}.usage WHERE toYYYYMM(dt) = ${ym} GROUP BY provider, source ORDER BY cost DESC`))
      .map((r) => ({ ...r, records: Number(r.records), new_records: Number(r.new_records), cost: Number(r.cost) }));
    const daily = (await this.db.query<Row>(`SELECT dt, provider, sum(cost_usd) AS cost, sum(records) AS records FROM ${this.d}.usage WHERE toYYYYMM(dt) = ${ym} GROUP BY dt, provider ORDER BY dt`))
      .map((r) => ({ ...r, cost: Number(r.cost), records: Number(r.records) }));
    return { month: m, by_source: rows, daily, total_cost: Math.round(rows.reduce((a, r) => a + r.cost, 0) * 1000) / 1000 };
  }

  /** 日报 / 周报的结构化输入：给工作流的大模型节点写摘要用。 */
  async reportInput(reportType: string, day: Date): Promise<Record<string, any>> {
    const d0 = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()));
    let start: Date, end: Date;
    if (reportType === 'weekly') {
      const weekday = (d0.getUTCDay() + 6) % 7; // Monday=0
      start = new Date(d0.getTime() - (weekday + 7) * 86400_000); end = new Date(start.getTime() + 7 * 86400_000);
    } else { start = new Date(d0.getTime() - 86400_000); end = new Date(start.getTime() + 86400_000); }
    const ov = await this.overview({ start, end });
    const top = await this.mentionsQuery({ start, end }, { limit: 60, order: 'impact' });
    const bySignal: Record<string, Row[]> = {};
    for (const r of top) {
      const k = String(r.signal_type || '其他');
      (bySignal[k] ??= []).push(Object.fromEntries(['platform', 'brand', 'author', 'url', 'summary_zh', 'impact', 'sentiment', 'direction', 'pain_point'].map((k) => [k, r[k]])));
    }
    const demands = await this.demandsList('', '', 15);
    return { report_type: reportType, period_start: start.toISOString().slice(0, 10), period_end: new Date(end.getTime() - 86400_000).toISOString().slice(0, 10),
      overview: { total: ov.total, authors: ov.authors, by: ov.by }, top_by_signal: Object.fromEntries(Object.entries(bySignal).map(([k, v]) => [k, v.slice(0, 8)])), top_demands: demands };
  }
}

export const isoNaive = (d: Date) => d.toISOString().slice(0, 23).replace(/\.000$/, '');
export function toDate(v: unknown): Date {
  if (v instanceof Date) return v;
  const s = String(v).replace(' ', 'T');
  return new Date(/[Z+]/.test(s.slice(10)) ? s : s + 'Z');
}
function normKey(s: string): string {
  return s.toLowerCase().replace(/[\s，。,.!！?？:：;；、「」【】()（）"'“”]/g, '').replace(/^(希望能|希望|想要|想|需要|请|求)/, '');
}
function bigrams(s: string): Set<string> {
  if (s.length <= 1) return new Set([s]);
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}
function similar(a: string, b: string): boolean {
  if (a === b) return true;
  const ba = bigrams(a), bb = bigrams(b);
  let inter = 0;
  for (const x of ba) if (bb.has(x)) inter++;
  return inter / Math.max(1, Math.min(ba.size, bb.size)) >= 0.6;
}
