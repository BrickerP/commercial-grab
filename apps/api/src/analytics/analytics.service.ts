// 查询与聚合：网页、简报、复盘共用。人工覆盖优先于 AI 标签，在 SQL 里合并；话题归属 join 进来。
import { Injectable } from '@nestjs/common';
import type { Overview, QualityDrift, QualityWindow, SourceStat } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { chDateTime, esc } from '../common/util';
import { ugcHitKeysSql } from '../marketing/ugc.store';

export type Range = { start: Date; end: Date };
export type MentionFilter = {
  brand?: string; platform?: string; signal_type?: string; source_id?: string; source_prefix?: string; topic_id?: string; kind?: string; q?: string; product?: string; module?: string;
  relevant_only?: boolean; useful_only?: boolean; limit?: number; offset?: number; order?: string;
};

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
            toUInt8(coalesce(nullIf(o_useful, ''), toString(l.useful)) = '1') AS useful,
            l.why_useful,
            coalesce(nullIf(o_brand, ''), l.brand) AS brand, l.products,
            coalesce(nullIf(o_sentiment, ''), l.sentiment) AS sentiment,
            coalesce(nullIf(o_signal, ''), l.signal_type) AS signal_type,
            l.impact,
            coalesce(nullIf(o_module, ''), l.module) AS module,
            l.summary_zh,
            coalesce(nullIf(o_topic, ''), l.topic) AS topic,
            l.quote, l.quote_zh, l.has_comparison, coalesce(nullIf(o_role, ''), l.source_role) AS source_role, l.judged_last AS judged_at, l.prompt_version, l.model, coalesce(nullIf(o_track, ''), l.track) AS track
     FROM (SELECT platform, external_id, argMax(relevant, judged_at) AS relevant, argMax(useful, judged_at) AS useful, argMax(why_useful, judged_at) AS why_useful,
                  argMax(brand, judged_at) AS brand, argMax(products, judged_at) AS products,
                  argMax(sentiment, judged_at) AS sentiment, argMax(signal_type, judged_at) AS signal_type,
                  argMax(impact, judged_at) AS impact, argMax(module, judged_at) AS module,
                  argMax(summary_zh, judged_at) AS summary_zh, argMax(topic, judged_at) AS topic, argMax(quote, judged_at) AS quote, argMax(quote_zh, judged_at) AS quote_zh,
                  argMax(has_comparison, judged_at) AS has_comparison, argMax(source_role, judged_at) AS source_role, max(judged_at) AS judged_last, argMax(prompt_version, judged_at) AS prompt_version, argMax(model, judged_at) AS model, argMax(track, judged_at) AS track
           FROM ${d}.labels GROUP BY platform, external_id) AS l
     LEFT JOIN (SELECT platform, external_id,
                       argMaxIf(value, updated_at, field = 'relevant') AS o_relevant,
                       argMaxIf(value, updated_at, field = 'useful') AS o_useful,
                       argMaxIf(value, updated_at, field = 'brand') AS o_brand,
                       argMaxIf(value, updated_at, field = 'sentiment') AS o_sentiment,
                       argMaxIf(value, updated_at, field = 'signal_type') AS o_signal,
                       argMaxIf(value, updated_at, field = 'module') AS o_module,
                       argMaxIf(value, updated_at, field = 'topic') AS o_topic,
                       argMaxIf(value, updated_at, field = 'source_role') AS o_role,
                       argMaxIf(value, updated_at, field = 'track') AS o_track
                FROM ${d}.label_overrides GROUP BY platform, external_id) AS o
       ON o.platform = l.platform AND o.external_id = l.external_id)`;
  }
  /** 每条提及最新的话题归属。 */
  assignmentsSql(): string {
    return `(SELECT platform, external_id, argMax(topic_id, assigned_at) AS topic_id FROM ${this.d}.topic_assignments GROUP BY platform, external_id)`;
  }

  async mentionsQuery(r: Range, o: MentionFilter = {}): Promise<Row[]> {
    const relevantOnly = o.relevant_only ?? true;
    const where = [`m.published_at >= '${chDateTime(r.start)}'`, `m.published_at < '${chDateTime(r.end)}'`];
    if (o.kind) where.push(`m.kind = '${esc(o.kind)}'`);
    if (relevantOnly) where.push('v.relevant = 1');
    if (o.useful_only) where.push('v.useful = 1');
    if (o.brand) where.push(`v.brand = '${esc(o.brand)}'`);
    if (o.product) where.push(`(v.brand = '${esc(o.product)}' OR has(v.products, '${esc(o.product)}'))`);
    if (o.platform) where.push(`m.platform = '${esc(o.platform)}'`);
    if (o.source_id) where.push(`m.source_id = '${esc(o.source_id)}'`);
    if (o.source_prefix) where.push(`startsWith(m.source_id, '${esc(o.source_prefix)}')`);
    if (o.signal_type) where.push(`v.signal_type = '${esc(o.signal_type)}'`);
    if (o.module) where.push(`v.module = '${esc(o.module)}'`);
    if (o.topic_id) where.push(`ta.topic_id = '${esc(o.topic_id)}'`);
    if (o.q) where.push(`(positionCaseInsensitive(m.text, '${esc(o.q)}') > 0 OR positionCaseInsensitive(m.title, '${esc(o.q)}') > 0 OR positionCaseInsensitive(v.summary_zh, '${esc(o.q)}') > 0 OR positionCaseInsensitive(v.topic, '${esc(o.q)}') > 0)`);
    const orderSql = o.order === 'impact' ? 'v.impact DESC, m.published_at DESC' : 'm.published_at DESC';
    return this.db.query(`
      SELECT m.platform AS platform, m.external_id AS external_id, m.kind AS kind, m.author AS author, m.title AS title, m.text AS text, m.url AS url, m.source_id AS source_id,
             m.community AS community, m.metrics AS metrics, m.published_at AS published_at, m.brand_hint AS brand_hint,
             v.relevant AS relevant, v.useful AS useful, v.why_useful AS why_useful, v.brand AS brand, v.products AS products, v.sentiment AS sentiment, v.signal_type AS signal_type, v.impact AS impact,
             v.module AS module, v.summary_zh AS summary_zh, v.topic AS topic, v.quote AS quote, v.quote_zh AS quote_zh, v.has_comparison AS has_comparison, v.source_role AS source_role, ta.topic_id AS topic_id
      FROM ${this.d}.mentions AS m
      ${relevantOnly ? 'INNER' : 'LEFT'} JOIN ${this.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      LEFT JOIN ${this.assignmentsSql()} AS ta ON ta.platform = m.platform AND ta.external_id = m.external_id
      WHERE ${where.join(' AND ')}
      ORDER BY ${orderSql}
      LIMIT ${Math.trunc(o.limit ?? 50)} OFFSET ${Math.trunc(o.offset ?? 0)}`);
  }

  /** 几段时间内各自发布的内容条数与其中判为有用的条数，一条 SQL 算完（首页总览卡用，口径同 overview 的 total / useful）。 */
  async volumes(ranges: Range[]): Promise<{ total: number; useful: number }[]> {
    if (!ranges.length) { return []; }
    const inRange = (r: Range) => `m.published_at >= '${chDateTime(r.start)}' AND m.published_at < '${chDateTime(r.end)}'`;
    const cols = ranges.map((r, i) => `countIf(${inRange(r)}) AS t${i}, countIf(${inRange(r)} AND v.useful = 1) AS u${i}`).join(', ');
    const row = await this.db.queryOne<Row>(`SELECT ${cols} FROM ${this.d}.mentions AS m
      LEFT JOIN ${this.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE ${ranges.map((r) => `(${inRange(r)})`).join(' OR ')}`);
    return ranges.map((_, i) => ({ total: Number(row[`t${i}`] ?? 0), useful: Number(row[`u${i}`] ?? 0) }));
  }

  async overview(r: Range, brand = ''): Promise<Overview> {
    const d = this.d;
    const rangeSql = `m.published_at >= '${chDateTime(r.start)}' AND m.published_at < '${chDateTime(r.end)}'`;
    const brandSql = brand ? ` AND v.brand = '${esc(brand)}'` : '';
    const join = `FROM ${d}.mentions AS m LEFT JOIN ${this.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id WHERE ${rangeSql}`;
    const tot = await this.db.queryOne<Row>(`SELECT count() AS total, countIf(v.relevant = 1) AS relevant, countIf(v.useful = 1) AS useful, uniqIf(m.author, v.relevant = 1) AS authors,
      countIf(v.external_id = '') AS unlabeled ${join}${brandSql}`);
    const base = `${join} AND v.relevant = 1${brandSql}`;
    const by: Record<string, Record<string, number>> = {};
    for (const col of ['brand', 'signal_type', 'sentiment', 'platform', 'module']) {
      const expr = col === 'platform' ? 'm.platform' : `v.${col}`;
      by[col] = Object.fromEntries((await this.db.query<{ k: string; c: number }>(`SELECT ${expr} AS k, count() AS c ${base} AND ${expr} != '' GROUP BY k ORDER BY c DESC`)).map((x) => [x.k, Number(x.c)]));
    }
    const daily = (await this.db.query<Row>(`SELECT toDate(m.published_at) AS dt, count() AS total, countIf(v.useful = 1) AS useful ${base} GROUP BY dt ORDER BY dt`))
      .map((x) => ({ dt: String(x.dt), total: Number(x.total), useful: Number(x.useful) }));
    return { range: [isoNaive(r.start), isoNaive(r.end)], total: Number(tot.total), relevant: Number(tot.relevant), useful: Number(tot.useful), authors: Number(tot.authors), unlabeled: Number(tot.unlabeled), by: by as Overview['by'], daily };
  }

  /** 首页全景：本期有用内容按「产品 × 信号」计数，另给卡点按模块的分布。只读已有标签，不调模型。 */
  async landscape(r: Range, signals: readonly string[], maxProducts = 8): Promise<{ rows: { product: string; total: number; cells: Record<string, number> }[]; signals: Record<string, number>; modules: Record<string, number> }> {
    const base = `FROM ${this.d}.mentions AS m INNER JOIN ${this.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE m.published_at >= '${chDateTime(r.start)}' AND m.published_at < '${chDateTime(r.end)}' AND v.useful = 1`;
    const cells = await this.db.query<Row>(`SELECT v.brand AS product, v.signal_type AS signal, count() AS c ${base} AND v.brand NOT IN ('', 'other') GROUP BY product, signal`);
    const byProduct = new Map<string, { product: string; total: number; cells: Record<string, number> }>();
    for (const x of cells) {
      const p = String(x.product), c = Number(x.c);
      const row = byProduct.get(p) ?? { product: p, total: 0, cells: {} };
      row.total += c;
      if (signals.includes(String(x.signal))) row.cells[String(x.signal)] = c;
      byProduct.set(p, row);
    }
    const bySignal = Object.fromEntries((await this.db.query<Row>(`SELECT v.signal_type AS k, count() AS c ${base} AND v.signal_type != '' GROUP BY k ORDER BY c DESC`)).map((x) => [String(x.k), Number(x.c)]));
    const modules = Object.fromEntries((await this.db.query<Row>(`SELECT v.module AS k, count() AS c ${base} AND v.signal_type = '用户卡点' AND v.module NOT IN ('', '其他') GROUP BY k ORDER BY c DESC LIMIT 8`)).map((x) => [String(x.k), Number(x.c)]));
    return { rows: [...byProduct.values()].sort((a, b) => b.total - a.total).slice(0, maxProducts), signals: bySignal, modules };
  }

  async usageSummary(month?: string): Promise<{ month: string; total_cost: number; llm_cost: number; by_source: Row[]; daily: Row[] }> {
    const m = month && /^\d{4}-\d{2}$/.test(month) ? month : new Date().toISOString().slice(0, 7); // 直接拼进 SQL，只认 YYYY-MM
    const ym = m.replace('-', '');
    const rows: Row[] = (await this.db.query<Row>(`SELECT provider, source, source_id, sum(records) AS records, sum(new_records) AS new_records, sum(cost_usd) AS cost FROM ${this.d}.usage WHERE toYYYYMM(dt) = ${ym} GROUP BY provider, source, source_id ORDER BY cost DESC`))
      .map((r) => ({ ...r, records: Number(r.records), new_records: Number(r.new_records), cost: Number(r.cost) }));
    const daily: Row[] = (await this.db.query<Row>(`SELECT dt, provider, sum(cost_usd) AS cost, sum(records) AS records FROM ${this.d}.usage WHERE toYYYYMM(dt) = ${ym} GROUP BY dt, provider ORDER BY dt`))
      .map((r) => ({ ...r, cost: Number(r.cost), records: Number(r.records) }));
    const total = rows.reduce((a, r) => a + Number(r.cost), 0);
    const llm = rows.filter((r) => r.provider === 'llm').reduce((a, r) => a + Number(r.cost), 0);
    return { month: m, by_source: rows, daily, total_cost: Math.round(total * 1000) / 1000, llm_cost: Math.round(llm * 1000) / 1000 };
  }

  /** 每个信息源近 N 天：抓了多少、新入库多少、花了多少、打标后相关 / 有用多少。策略中心与复盘 Agent 用。 */
  async sourceStats(days = 7): Promise<Record<string, SourceStat>> {
    const d = this.d;
    const u = await this.db.query<Row>(`SELECT source_id, sum(records) AS records, sum(new_records) AS new_records, sum(cost_usd) AS cost, max(ran_at) AS last_run
      FROM ${d}.usage WHERE provider != 'llm' AND ran_at >= now() - INTERVAL ${Math.trunc(days)} DAY GROUP BY source_id`);
    const l = await this.db.query<Row>(`SELECT m.source_id AS source_id, count() AS labeled, countIf(v.relevant = 1) AS relevant, countIf(v.useful = 1) AS useful
      FROM ${d}.mentions AS m INNER JOIN ${this.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE m.fetched_at >= now() - INTERVAL ${Math.trunc(days)} DAY GROUP BY source_id`);
    // 营销源：入库的都算「判过」（发现阶段已按热度门槛筛过），进了爆款（打了营销标签、判为相关）的算「有用」—— 预算分配按「每条爆款的成本」给营销源排序
    const g = await this.db.query<Row>(`SELECT i.sid AS source_id, count() AS labeled, countIf(l.external_id != '') AS useful
      FROM (SELECT platform, external_id, any(source_id) AS sid FROM ${d}.ugc_items WHERE fetched_at >= now() - INTERVAL ${Math.trunc(days)} DAY AND source_id != '' GROUP BY platform, external_id) AS i
      LEFT JOIN ${ugcHitKeysSql(d)} AS l ON l.platform = i.platform AND l.external_id = i.external_id
      GROUP BY source_id SETTINGS join_use_nulls = 0`);
    // 机会帖源：模型判过的算「判过」，判成合格（且不是疑似托帖）的算「有用」—— 预算分配器按每条有用的花费给这些源降频、停抓，试采版块转不转正由负责人定
    const o = await this.db.query<Row>(`SELECT i.source_id AS source_id, count() AS labeled, countIf(l.qualified = 1 AND l.suspected_planted = 0) AS useful
      FROM (SELECT external_id, source_id FROM ${d}.opp_items FINAL WHERE first_seen_at >= now() - INTERVAL ${Math.trunc(days)} DAY AND source_id != '') AS i
      INNER JOIN (SELECT external_id, argMax(qualified, judged_at) AS qualified, argMax(suspected_planted, judged_at) AS suspected_planted FROM ${d}.opp_labels GROUP BY external_id) AS l ON l.external_id = i.external_id
      GROUP BY source_id`);
    const out: Record<string, SourceStat> = {};
    const at = (id: string) => (out[id] ??= { source_id: id, records: 0, new_records: 0, labeled: 0, relevant: 0, useful: 0, cost: 0, last_run: '' });
    for (const r of u) { const s = at(String(r.source_id)); s.records = Number(r.records); s.new_records = Number(r.new_records); s.cost = Math.round(Number(r.cost) * 1e4) / 1e4; s.last_run = String(r.last_run); }
    for (const r of l) { const s = at(String(r.source_id)); s.labeled = Number(r.labeled); s.relevant = Number(r.relevant); s.useful = Number(r.useful); }
    for (const r of [...g, ...o]) { const s = at(String(r.source_id)); s.labeled = Number(r.labeled); s.relevant = Number(r.labeled); s.useful = Number(r.useful); }
    for (const s of Object.values(out)) {
      if (s.records > 0) s.new_ratio = Math.round((s.new_records / s.records) * 100) / 100;
      if (s.useful > 0) s.cost_per_useful = Math.round((s.cost / s.useful) * 1e4) / 1e4;
      else if (s.cost === 0) s.cost_per_useful = 0;
    }
    // 失败的源不记用量，只写在采集任务的输出里（{x|pages|…: {sources: {id: {error}}}}）：汇总出来，否则源断了在统计里只是一片空白
    const runs = await this.db.query<Row>(`SELECT argMax(output, updated_at) AS output, min(started_at) AS started FROM ${d}.tasks
      WHERE kind IN (${COLLECT_KINDS}) AND started_at >= now() - INTERVAL ${Math.trunc(days)} DAY GROUP BY run_id ORDER BY started`);
    for (const r of runs) {
      let o: unknown;
      try { o = JSON.parse(String(r.output || '{}')); } catch { continue; }
      for (const [id, e] of sourceErrors(o)) {
        const s = at(id);
        s.failed_runs = (s.failed_runs ?? 0) + 1; s.last_error = e.slice(0, 300); s.last_error_at = String(r.started);
      }
    }
    return out;
  }

  /**
   * 按 OR 子句拆开算 ROI：同一个源里哪个词在贡献噪音。命中多个子句的条目在每个子句里各计一次，
   * 所以各子句之和会大于源的总数；一个子句都没命中的（靠展开链接、引用等命中的）归到「无命中」。
   */
  async clauseStats(days: number, sources: { id: string; clauses: string[] }[]): Promise<Record<string, { clause: string; fetched: number; labeled: number; relevant: number; useful: number }[]>> {
    const usable = sources.filter((x) => x.clauses.length > 1);
    if (!usable.length) return {};
    const arms = usable.map((x) => `m.source_id = '${esc(x.id)}', [${x.clauses.map((c) => `'${esc(c)}'`).join(', ')}]`).join(', ');
    const rows = await this.db.query<Row>(`WITH multiIf(${arms}, []) AS clauses,
        arrayFilter(c -> positionCaseInsensitive(concat(m.title, ' ', m.text), c) > 0, clauses) AS hit
      SELECT m.source_id AS source_id, arrayJoin(if(empty(hit), ['(无命中)'], hit)) AS clause,
        count() AS fetched, countIf(v.external_id != '') AS labeled, countIf(v.relevant = 1) AS relevant, countIf(v.useful = 1) AS useful
      FROM ${this.d}.mentions AS m LEFT JOIN ${this.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE m.fetched_at >= now() - INTERVAL ${Math.trunc(days)} DAY AND m.source_id IN (${usable.map((x) => `'${esc(x.id)}'`).join(', ')})
      GROUP BY source_id, clause ORDER BY source_id, fetched DESC`);
    const out: Record<string, { clause: string; fetched: number; labeled: number; relevant: number; useful: number }[]> = {};
    for (const r of rows) {
      (out[String(r.source_id)] ??= []).push({ clause: String(r.clause), fetched: Number(r.fetched), labeled: Number(r.labeled), relevant: Number(r.relevant), useful: Number(r.useful) });
    }
    return out;
  }

  /** 质检候选：近几天有用、有话题短句、非官方来源、且 topic 没被人工改过的提及。 */
  auditCandidates(days: number, limit: number): Promise<Row[]> {
    return this.db.query<Row>(`SELECT m.platform AS platform, m.external_id AS external_id, m.url AS url, m.title AS title, m.text AS text, m.metrics AS metrics,
        v.topic AS topic, v.brand AS brand, v.impact AS impact, v.source_role AS source_role, v.module AS module
      FROM ${this.d}.mentions AS m INNER JOIN ${this.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE m.published_at >= now() - INTERVAL ${Math.trunc(days)} DAY AND v.useful = 1 AND v.topic != '' AND v.source_role != 'official'
        AND (m.platform, m.external_id) NOT IN (SELECT platform, external_id FROM ${this.d}.label_overrides WHERE field = 'topic')
      ORDER BY v.impact DESC, m.published_at DESC LIMIT ${Math.trunc(limit)}`);
  }

  /**
   * 漂移指标：近 N 天对比再往前 N 天（按发布时间）。人工改得多 = 模型判得不准；相关率 / 有用率骤变 = 信息源或提示词出了问题；
   * 需求与卡点的单条话题占比高 = 归并在碎（产品动作、可学做法天然一事一话题，不算）。
   */
  async qualityDrift(days = 7): Promise<QualityDrift> {
    const d = this.d, n = Math.trunc(days);
    const rows = await this.db.query<Row>(`SELECT if(m.published_at >= now() - INTERVAL ${n} DAY, 'now', 'prev') AS w, count() AS labeled, countIf(v.relevant = 1) AS relevant,
        countIf(v.relevant = 1 AND v.useful = 1) AS useful, countIf((m.platform, m.external_id) IN (SELECT platform, external_id FROM ${d}.label_overrides)) AS overridden
      FROM ${d}.mentions AS m INNER JOIN ${this.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE m.published_at >= now() - INTERVAL ${n * 2} DAY GROUP BY w`);
    const win = (w: string): QualityWindow => {
      const r = rows.find((x) => x.w === w), labeled = Number(r?.labeled ?? 0), relevant = Number(r?.relevant ?? 0);
      return { labeled, relevant_rate: rate(relevant, labeled), useful_rate: rate(Number(r?.useful ?? 0), relevant), override_rate: rate(Number(r?.overridden ?? 0), labeled) };
    };
    const t = (await this.db.query<Row>(`SELECT count() AS topics, countIf(a.c = 1) AS singles
      FROM (SELECT topic_id, count() AS c FROM ${this.assignmentsSql()} WHERE topic_id != '' GROUP BY topic_id) AS a
      INNER JOIN (SELECT topic_id, argMax(kind, updated_at) AS topic_kind, argMax(merged_into, updated_at) AS mi FROM ${d}.topics GROUP BY topic_id) AS t ON t.topic_id = a.topic_id
      WHERE t.mi = '' AND t.topic_kind IN ('需求求助', '用户卡点')`))[0];
    const topics = Number(t?.topics ?? 0);
    return { days: n, now: win('now'), prev: win('prev'), pain_topics: topics, pain_singleton_rate: rate(Number(t?.singles ?? 0), topics) };
  }

  /**
   * 近几天采集步骤级的报错，按步骤汇总；failing_now = 这个步骤最近一次执行还在报。
   * 同一个步骤在不同流水线里跑（例如 x 在每小时和每日都有），按步骤名合并：最近一次执行成功了就不该还挂着报错。
   */
  async pipelineErrors(days = 7): Promise<{ step: string; failed_runs: number; last_error: string; last_error_at: string; failing_now: boolean }[]> {
    const runs = await this.db.query<Row>(`SELECT argMax(output, updated_at) AS output, min(started_at) AS started FROM ${this.d}.tasks
      WHERE kind IN ('collect_hourly', 'collect_daily', 'collect_reddit') AND started_at >= now() - INTERVAL ${Math.trunc(days)} DAY GROUP BY run_id ORDER BY started`);
    const acc = new Map<string, { step: string; failed_runs: number; last_error: string; last_error_at: string }>();
    const lastRan = new Map<string, string>();
    for (const r of runs) {
      let o: unknown;
      try { o = JSON.parse(String(r.output || '{}')); } catch { continue; }
      if (!o || typeof o !== 'object') continue;
      for (const k of Object.keys(o)) lastRan.set(stepName(k), String(r.started));
      for (const [path, e] of stepErrors(o)) {
        const step = stepName(path), a = acc.get(step) ?? { step, failed_runs: 0, last_error: '', last_error_at: '' };
        a.failed_runs++; a.last_error = e.slice(0, 300); a.last_error_at = String(r.started); acc.set(step, a);
      }
    }
    return [...acc.values()].map((a) => ({ ...a, failing_now: a.last_error_at === lastRan.get(a.step.split('.')[0]) }));
  }

  /** 名单外反复出现的产品名与社区名（复盘 Agent 输入）。 */
  async emerging(days = 14, known: Set<string>, knownSubs: Set<string>): Promise<{ products: { name: string; c: number; sources: number }[]; communities: { name: string; c: number; relevant: number }[] }> {
    const d = this.d;
    const p = await this.db.query<Row>(`SELECT arrayJoin(v.products) AS name, count() AS c, uniqExactIf(if(m.source_id = '', m.platform, m.source_id), m.published_at >= now() - INTERVAL 7 DAY) AS sources FROM ${d}.mentions AS m INNER JOIN ${this.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE v.relevant = 1 AND m.published_at >= now() - INTERVAL ${Math.trunc(days)} DAY GROUP BY name ORDER BY c DESC LIMIT 60`);
    const c = await this.db.query<Row>(`SELECT lower(m.community) AS name, count() AS c, countIf(v.relevant = 1) AS relevant FROM ${d}.mentions AS m INNER JOIN ${this.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE m.platform IN ('reddit', 'reddit_comment') AND m.community != '' AND m.published_at >= now() - INTERVAL ${Math.trunc(days)} DAY GROUP BY name ORDER BY c DESC LIMIT 60`);
    return {
      products: p.map((r) => ({ name: String(r.name).toLowerCase(), c: Number(r.c), sources: Number(r.sources) })).filter((x) => x.name && !known.has(x.name)).slice(0, 20),
      communities: c.map((r) => ({ name: String(r.name), c: Number(r.c), relevant: Number(r.relevant) })).filter((x) => !knownSubs.has(x.name)).slice(0, 20),
    };
  }
}

export const isoNaive = (d: Date) => d.toISOString().slice(0, 23).replace(/\.000$/, '');
export function toDate(v: unknown): Date {
  if (v instanceof Date) return v;
  const s = String(v).replace(' ', 'T');
  return new Date(/[Z+]/.test(s.slice(10)) ? s : s + 'Z');
}

/** 从采集任务输出里找出各信息源的报错：任意层级的 {sources: {<id>: {error}}}。 */
/**
 * 采集步骤级的报错：不属于任何一个源的失败（例如整批写库失败）。
 * 它们以前只躺在任务输出里，没有页面会显示 —— 一次写库失败连续 38 小时没人发现就是这么来的。
 */
function stepName(path: string): string { return path; }

export function stepErrors(o: unknown): [string, string][] {
  if (!o || typeof o !== 'object') return [];
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue;
    if (typeof (v as any).error === 'string') out.push([k, (v as any).error]);
    else if (k !== 'sources') for (const [k2, e] of stepErrors(v)) out.push([`${k}.${k2}`, e]);
  }
  return out;
}

/**
 * 采集任务输出里每个源这一轮的成败：[源 id, 报错 | null（成功）]。
 * 因预算或额度被跳过的（值是字符串）不算成功也不算失败。
 */
/** 输出里带每个源成败（{…: {sources: {id: {error?}}}}）的采集任务。 */
export const COLLECT_KINDS = ['collect_hourly', 'collect_daily', 'collect_reddit', 'ugc_collect', 'opp_collect'].map((k) => `'${k}'`).join(', ');

export function sourceOutcomes(o: unknown, out: [string, string | null][] = []): [string, string | null][] {
  if (!o || typeof o !== 'object') return out;
  const srcs = (o as Record<string, unknown>).sources;
  if (srcs && typeof srcs === 'object') for (const [id, v] of Object.entries(srcs as Record<string, unknown>)) if (v && typeof v === 'object') out.push([id, typeof (v as any).error === 'string' ? (v as any).error : null]);
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) if (k !== 'sources' && v && typeof v === 'object') sourceOutcomes(v, out);
  return out;
}

export function sourceErrors(o: unknown, out: [string, string][] = []): [string, string][] {
  if (!o || typeof o !== 'object') return out;
  const srcs = (o as Record<string, unknown>).sources;
  if (srcs && typeof srcs === 'object') for (const [id, v] of Object.entries(srcs as Record<string, unknown>)) if (v && typeof v === 'object' && typeof (v as any).error === 'string') out.push([id, (v as any).error]);
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) if (k !== 'sources' && v && typeof v === 'object') sourceErrors(v, out);
  return out;
}

function rate(a: number, b: number): number { return b ? Math.round((a / b) * 1000) / 1000 : 0; }
