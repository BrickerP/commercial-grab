// 话题：把「有用」且带 topic 短句的提及归并成话题（种类见 TOPIC_KINDS）。
// 归并靠模型：给它已有话题标题 + 新条目，让它选「归入哪个」或「新建」。统计列由 refresh 从归属表重算，人工字段（标题覆盖 / 状态 / 合并）永远保留。
import { Injectable } from '@nestjs/common';
import { TOPIC_KINDS, type Mention, type Topic } from '@medo-radar/shared';
import { z } from 'zod';
import { AnalyticsService, type Range } from '../analytics/analytics.service';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { esc, sha1 } from '../common/util';
import { EFFORT_MID, LlmService } from '../llm/llm.service';
import { StoreService } from '../mentions/store.service';
import { AMBIGUOUS_NAMES } from '../strategy/defaults';
import { StrategyService } from '../strategy/strategy.service';

const ClusterSchema = z.object({ items: z.array(z.object({ id: z.string(), topic_id: z.string().catch('new'), title: z.string().catch(''), description: z.string().catch('') })) });
/**
 * 并发跑各类型，但要等全部分支结束才返回或抛错。用 Promise.all 的话，一个分支先抛错会让外层的互斥锁提前放开，
 * 其余分支还在后台写话题，下一步的去重就会和它们撞在一起。
 */
async function allDone(tasks: Promise<unknown>[]): Promise<void> {
  const bad = (await Promise.allSettled(tasks)).find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (bad) throw bad.reason;
}

export const ConsolidateSchema = z.object({ groups: z.array(z.object({ title: z.string().catch(''), target: z.string(), members: z.array(z.string()).catch([]) })).catch([]) });
/** 归一化后的字符二元组：中文没有空格分词，二元组对「自定义域名绑定」「绑定自己的域名」这类换序改写也有不错的重合。 */
export function bigrams(text: string): Set<string> {
  const t = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const out = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}
/** Dice 系数，0–1。 */
export function similarity(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const x of a) if (b.has(x)) hit++;
  return (2 * hit) / (a.size + b.size);
}
/**
 * 给每条新条目挑最像的 k 个已有话题。目的不是替模型做判断，而是把「在 300 个标题里找」变成「在 8 个里选」：
 * 候选一长，模型的注意力就散了，宁可新建也不去翻 —— 这是话题碎片化的主要来源。产品有交集的加一点分。
 */
export function recallCandidates<T extends { topic_id: string; products: string[] }>(item: { topic: string; summary: string; products: string[] }, topics: T[], grams: Map<string, Set<string>>, k = 8): T[] {
  const q = bigrams(`${item.topic} ${item.summary}`), prod = new Set(item.products);
  return topics.map((t) => ({ t, s: similarity(q, grams.get(t.topic_id) ?? new Set()) + (t.products.some((p) => prod.has(p)) ? 0.08 : 0) }))
    .filter((x) => x.s >= 0.12).sort((x, y) => y.s - x.s).slice(0, k).map((x) => x.t);
}

/**
 * 归并每批几条。开思考后模型会逐条推理，40 条一批时思考就能写满 16000 token、把 JSON 挤得一个字不剩（线上 26 次调用失败 15 次）；
 * 减到 20 条，思考量减半，输出额度另外给足。
 */
const CLUSTER_BATCH = 20;
/** 每组最多并几个：模型偶尔会把「同一产品的各种抱怨」糊成一组，硬上限把错合的代价压小。 */
const MAX_MEMBERS = 6;
/** 人动过的话题（改过标题 / 状态 / 说明 / 合并）只能当合并目标，不会被 Agent 并掉。 */
const humanTouched = (t: Topic) => Boolean(t.title_override) || t.status !== '待评估' || !/^(agent:|system)/.test(t.updated_by || 'agent:');
/** 提及达到这个数的话题算「已成形」：自动去重时只能与涉及产品完全相同的话题合并，不会被并进跨产品的泛称话题。 */
export const ESTABLISHED_MIN = 3;
const sameProducts = (a: Topic, b: Topic) => a.products.length === b.products.length && a.products.every((p) => b.products.includes(p));
/** 一轮去重最多复核几对：每对一次模型调用。候选通常每天只有几对，上限只防模型某天把一大批都提上来。 */
export const MERGE_CHECK_MAX = 20;
/** 判过「不合」的话题对，7 天内不再复核；记在 state 表。 */
export const MERGE_CHECK_SCOPE = 'merge_check';
export const MERGE_CHECK_TTL_MS = 7 * 86400_000;
/** 跨产品泛称话题单独拼的那一窗最多放多少个。 */
export const GENERIC_WINDOW = 150;
export const MergeCheckSchema = z.object({ same: z.boolean().catch(false), broader: z.boolean().catch(true), reason: z.string().catch('') });
export type MergeGate = 'allow' | 'keep' | 'check';
/**
 * 已成形的话题能不能并进 target，代码只守方向，内容交给模型复核：
 * - 小话题（不到 ESTABLISHED_MIN 条）、或两边产品完全相同：直接放行（同一产品的同一件事）；
 * - 有一边是某个产品的专属话题：保持独立 —— 「Codex 额度消耗过快」并进「额度消耗过快」就是 9 月出过的事故，专属话题按产品看的信号比泛称有用。
 *   专属看两处：只涉及一个产品，或者标题点了产品名而另一边没点（「Codex 额度消耗过快」的提及里混着 ChatGPT、OpenAI，products 有 4 个）；
 * - 两边都是跨产品的泛称话题：交给 merge_check 看原文判（「AI 工具额度消耗过快」与「额度消耗过快」这种）。
 * named：标题里点到的名单产品，由调用方按名单算。
 */
export function mergeGate(member: Topic, target: Topic, named: (t: Topic) => Set<string> = () => new Set()): MergeGate {
  if (member.mention_count < ESTABLISHED_MIN || sameProducts(member, target)) return 'allow';
  if (member.products.length < 2 || target.products.length < 2) return 'keep';
  const nm = named(member), nt = named(target);
  if (nm.size !== nt.size || [...nm].some((p) => !nt.has(p))) return 'keep';
  return 'check';
}
/**
 * 每个产品拿来认标题的词：name、显示名、别名。name 不能少 —— Codex 的显示名是「OpenAI Codex」、别名都带前后缀，
 * 只认它们的话「Codex 额度消耗过快」会被当成泛称，2026-10-19 线上一轮去重就把它并进了「AI 工具额度消耗过快」。
 */
export function productTerms(products: { name: string; label: string; aliases: string[] }[]): { name: string; terms: string[] }[] {
  return products.map((p) => ({ name: p.name, terms: [...new Set([p.name, p.label, ...p.aliases].map((x) => x.toLowerCase().trim()))].filter((x) => !AMBIGUOUS_NAMES.has(x)) }));
}
/** 标题里点到了名单上哪些产品：产品显示名与别名都认；日常词当名字的（Amp、Factory）与两个字母以内的名字不认，免得误命中。 */
export function namedProducts(title: string, names: { name: string; terms: string[] }[]): Set<string> {
  const t = title.toLowerCase();
  const hit = (term: string) => (/^[a-z0-9.\- ]+$/.test(term) ? new RegExp(`(?<![a-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`).test(t) : t.includes(term));
  return new Set(names.filter((p) => p.terms.some((x) => x.length >= 3 && hit(x))).map((p) => p.name));
}
const TOPIC_COLS = ['kind', 'title', 'title_override', 'description', 'status', 'status_reason', 'merged_into', 'mention_count', 'author_count', 'products', 'platforms', 'first_seen', 'last_seen', 'sample_ids', 'daily', 'new_7d', 'prev_7d', 'updated_by'] as const;

export function normTitle(s: string): string {
  return s.toLowerCase().replace(/[\s，。,.!！?？:：;；、「」【】()（）"'“”]/g, '').replace(/^(希望能|希望|想要|想|需要|请|求)/, '');
}
export const topicId = (kind: string, title: string) => sha1(`${kind}|${normTitle(title)}`).slice(0, 16);
type ListOpts = { products?: string[]; offset?: number; kind?: string; status?: string; q?: string; product?: string; limit?: number; order?: 'hot' | 'new' | 'count'; min_count?: number };

@Injectable()
export class TopicsService {
  constructor(private readonly db: ClickHouseService, private readonly analytics: AnalyticsService, private readonly llm: LlmService, private readonly strategy: StrategyService, private readonly store: StoreService) {}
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

  private listWhere(o: ListOpts): string[] {
    const where = [`merged_into = ''`, `mention_count >= ${Math.max(1, Math.trunc(o.min_count ?? 1))}`];
    if (o.kind) where.push(`kind = '${esc(o.kind)}'`);
    if (o.status) where.push(`status = '${esc(o.status)}'`);
    if (o.product) where.push(`has(products, '${esc(o.product)}')`);
    if (o.products) where.push(o.products.length ? `hasAny(products,[${o.products.map((p) => "'"+esc(p)+"'").join(',')}])` : '0');
    if (o.q) where.push(`(positionCaseInsensitive(title, '${esc(o.q)}') > 0 OR positionCaseInsensitive(title_override, '${esc(o.q)}') > 0 OR positionCaseInsensitive(description, '${esc(o.q)}') > 0)`);
    return where;
  }
  async list(o: ListOpts = {}): Promise<Topic[]> {
    const where = this.listWhere(o);
    const order = o.order === 'new' ? 'last_seen DESC' : o.order === 'count' ? 'mention_count DESC, last_seen DESC' : 'new_7d DESC, mention_count DESC, last_seen DESC';
    const rows = await this.db.query<Row>(`${this.latestSql(where.join(' AND '))} ORDER BY ${order}, topic_id LIMIT ${Math.trunc(o.limit ?? 100)} OFFSET ${Math.trunc(o.offset ?? 0)}`);
    return rows.map((r) => this.parse(r));
  }
  /** 同样条件下、条数不到 min_count 的话题有多少个（页面提示「还有 N 个单条话题」）。 */
  async countBelow(o: ListOpts & { min_count: number }): Promise<number> {
    const where = this.listWhere({ ...o, min_count: 1 });
    where.push(`mention_count < ${Math.trunc(o.min_count)}`);
    return Number((await this.db.queryOne<{ c: number | string }>(`SELECT count() AS c FROM (${this.latestSql(where.join(' AND '))})`)).c);
  }
  async get(id: string): Promise<Topic | undefined> {
    const rows = await this.db.query<Row>(this.latestSql(`topic_id = '${esc(id)}'`));
    return rows.length ? this.parse(rows[0]) : undefined;
  }
  /** 顺着 merged_into 找到最终仍在用的话题（合并可能是链式的：A→B 之后 B 又并入 C）。 */
  async root(id: string): Promise<Topic | undefined> {
    let t = await this.get(id);
    for (let hop = 0; t?.merged_into && hop < 10; hop++) t = await this.get(t.merged_into);
    return t && !t.merged_into ? t : undefined;
  }
  async mentions(id: string, limit = 50): Promise<Mention[]> {
    const r: Range = { start: new Date(0), end: new Date(Date.now() + 86400_000) };
    return (await this.analytics.mentionsQuery(r, { topic_id: id, order: 'impact', limit, relevant_only: false })) as unknown as Mention[];
  }

  // 归并与去重互斥：归并先读候选话题再写归属，若中途候选被去重并掉，提及会落进已隐藏的话题
  private topicLock: Promise<unknown> = Promise.resolve();
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.topicLock.then(fn, fn);
    this.topicLock = p.catch(() => undefined);
    return p;
  }

  /** 把还没归属的有用提及归并进话题。返回新建 / 归入数量。 */
  clusterPending(by = 'agent:cluster', maxBatches = 40): Promise<Record<string, unknown>> {
    return this.exclusive(() => this.clusterPendingOnce(by, maxBatches));
  }
  private async clusterPendingOnce(by: string, maxBatches: number): Promise<Record<string, unknown>> {
    const d = this.d;
    const rows = await this.db.query<Row>(`
      SELECT m.platform AS platform, m.external_id AS external_id, v.signal_type AS kind, v.topic AS topic, v.summary_zh AS summary_zh, v.brand AS brand, v.products AS products, v.impact AS impact
      FROM ${d}.mentions AS m INNER JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      LEFT JOIN ${this.analytics.assignmentsSql()} AS ta ON ta.platform = m.platform AND ta.external_id = m.external_id
      WHERE v.useful = 1 AND v.topic != '' AND v.signal_type IN (${TOPIC_KINDS.map((k) => `'${k}'`).join(',')}) AND ta.topic_id = ''
      ORDER BY m.published_at DESC LIMIT ${maxBatches * CLUSTER_BATCH}`);
    const stats = { pending: rows.length, assigned: 0, created: 0, batches: 0, errors: [] as string[] };
    if (!rows.length) return stats;
    const template = await this.strategy.prompt('cluster');
    const byKind = new Map<string, Row[]>();
    for (const r of rows) byKind.set(String(r.kind), [...(byKind.get(String(r.kind)) ?? []), r]);
    const touched = new Set<string>();
    // 类型之间互不影响（候选与新话题都按类型隔离），并发跑；同一类型内必须串行，前一批新建的话题要成为后一批的候选
    await allDone([...byKind].map(async ([kind, unsorted]) => {
      // 相近的新条目排在一起，才会落进同一批、被模型用同一个标题归到一处
      const list = [...unsorted].sort((x, y) => String(x.topic).localeCompare(String(y.topic), 'zh'));
      for (let i = 0; i < list.length && stats.batches < maxBatches; i += CLUSTER_BATCH) {
        const batch = list.slice(i, i + CLUSTER_BATCH);
        const pool = (await this.list({ kind, limit: 2000, order: 'count' })).map((t) => ({ ...t, title: t.title_override || t.title }));
        const grams = new Map(pool.map((t) => [t.topic_id, bigrams(`${t.title} ${t.description}`)]));
        const productsOf = (r: Row) => [r.brand, ...((r.products as string[]) ?? [])].filter((x) => x && x !== 'other') as string[];
        const hints = new Map<string, string[]>();
        const shown = new Map(pool.slice(0, 30).map((t) => [t.topic_id, t])); // 最热的 30 个始终可见：热门话题不会因为措辞差得远就漏掉
        for (const r of batch) {
          const c = recallCandidates({ topic: String(r.topic), summary: String(r.summary_zh), products: productsOf(r) }, pool, grams);
          hints.set(`${r.platform}:${r.external_id}`, c.map((t) => t.topic_id));
          for (const t of c) shown.set(t.topic_id, t);
        }
        const existing = [...shown.values()];
        const existingIds = new Set(existing.map((t) => t.topic_id));
        const user = `已有话题：\n${existing.map((t) => `- ${t.topic_id} | ${t.title}`).join('\n') || '（无）'}\n\n新条目（candidates 是按字面相似度挑出的最像的已有话题，先看它们）：\n${JSON.stringify(batch.map((r) => ({ id: `${r.platform}:${r.external_id}`, topic: r.topic, summary: r.summary_zh, products: productsOf(r), candidates: hints.get(`${r.platform}:${r.external_id}`) ?? [] })))}`;
        try {
          const r = await this.llm.object(ClusterSchema, template.replace('{{KIND}}', kind), user, { maxOutputTokens: 48000, task: 'cluster', thinking: EFFORT_MID });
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
            for (const k of known) {
              const id = String(k.topic_id);
              newTopics.delete(id);
              redirect.set(id, k.merged_into ? (await this.root(id))?.topic_id ?? id : id);
            }
            for (const a of assigns) { const to = redirect.get(String(a.topic_id)); if (to) { touched.delete(String(a.topic_id)); a.topic_id = to; touched.add(to); } }
          }
          const fresh = [...newTopics.values()];
          if (fresh.length) { await this.db.insert('topics', fresh); stats.created += fresh.length; }
          if (assigns.length) { await this.db.insert('topic_assignments', assigns); stats.assigned += assigns.length; }
          stats.batches++;
        } catch (e) { stats.errors.push(`${kind}: ${String((e as Error).message).slice(0, 200)}`); if (stats.errors.length >= 3) break; }
      }
    }));
    if (touched.size) await this.refresh([...touched]);
    return stats;
  }

  /**
   * 话题去重：归并是一批一批做的，同一个意思常被拆成几个话题（首轮 740 条归出 693 个）。
   * 这里把一类话题（按最近活跃取前 perKind 个）整体给模型看，让它挑出「说的是同一件事」的组，组内并到目标话题。
   * 模型只能引用输入里的 id；人工动过的话题不会被并掉；每组最多并 20 个，防止模型把整类糊成一团。
   */
  /**
   * 重新清洗：把没被人动过的话题的归属全部放掉，让提及按最新的标签、提示词与候选召回重新归并。
   * 人动过的话题（改过标题 / 状态 / 合并）原样保留，并作为候选参与新一轮归并。放掉归属后话题提及数归零，列表自然不再显示。
   * 前提是打标已经按新提示词重洗完，否则重新归并用的还是旧的话题短句。
   */
  recluster(by = 'agent:recluster'): Promise<{ released: number; kept_human_topics: number; unmerged: number }> {
    return this.exclusive(async () => {
      const rawRows = await this.db.query<Row>(this.latestSql('1 = 1'));
      const topics = rawRows.map((r) => this.parse(r));
      const human = new Set(topics.filter((t) => humanTouched(t)).map((t) => t.topic_id));
      const rows = await this.db.query<Row>(`SELECT platform, external_id, topic_id FROM ${this.analytics.assignmentsSql()} WHERE topic_id != ''`);
      const release = rows.filter((r) => !human.has(String(r.topic_id)));
      const now = new Date();
      for (let i = 0; i < release.length; i += 2000) {
        await this.db.insert('topic_assignments', release.slice(i, i + 2000).map((r) => ({ platform: r.platform, external_id: r.external_id, topic_id: '', kind: '', assigned_by: by, assigned_at: now })));
      }
      // Agent 做的合并一并解除：归属都放掉了，留着它只会让同名的新话题被重定向进旧的合并目标（旧提示词合错的也跟着继承）。人做的合并保留
      const unmerge = topics.filter((t) => t.merged_into && (t.updated_by || '').startsWith('agent:'));
      const raw = new Map(rawRows.map((r) => [String(r.topic_id), r]));
      for (let i = 0; i < unmerge.length; i += 500) {
        await this.db.insert('topics', unmerge.slice(i, i + 500).map((t) => { const { updated_last: _u, ...r } = raw.get(t.topic_id)!; return { ...r, first_seen: toDateUtc(r.first_seen), last_seen: toDateUtc(r.last_seen), merged_into: '', updated_by: by, updated_at: now }; }));
      }
      const touched = [...new Set([...release.map((r) => String(r.topic_id)), ...unmerge.map((t) => t.topic_id)])];
      if (touched.length) await this.refresh(touched);
      return { released: release.length, kept_human_topics: human.size, unmerged: unmerge.length };
    });
  }

  consolidate(by = 'agent:consolidate', perKind = 350, kinds: readonly string[] = TOPIC_KINDS): Promise<Record<string, unknown>> {
    return this.exclusive(() => this.consolidateOnce(by, perKind, kinds));
  }
  private async consolidateOnce(by: string, perKind: number, kinds: readonly string[]): Promise<Record<string, unknown>> {
    const template = await this.strategy.prompt('consolidate');
    const stats = { kinds: 0, groups: 0, merged: 0, skipped_human: 0, kept_established: 0, checked: [] as { a: string; b: string; same: boolean; broader: boolean; reason: string }[], check_cached: 0, errors: [] as string[] };
    let checks = 0;
    const names = productTerms(await this.strategy.products(false));
    const named = (t: Topic) => namedProducts(t.title_override || t.title, names);
    // 各类型互不影响，并发去重
    await allDone(kinds.map(async (kind) => {
      // 覆盖全量而不是只看最近的 perKind 个：话题多于一窗时按标题排序切窗（同一产品、同一件事的标题会挨在一起），相邻两窗重叠 50 个
      const everything = (await this.list({ kind, limit: 2000, order: 'new' })).sort((a, b) => (a.title_override || a.title).localeCompare(b.title_override || b.title, 'zh'));
      const windows: (typeof everything)[] = [];
      if (everything.length <= perKind) windows.push(everything);
      else {
        for (let i = 0; i < everything.length; i += perKind - 50) { windows.push(everything.slice(i, i + perKind)); if (i + perKind >= everything.length) break; }
        // 泛称话题的标题开头各不相同（「AI 工具额度不足…」「额度消耗过快」），按标题切窗会落在不同窗里、永远碰不到一起。
        // 跨产品的已成形话题再单独拼一窗，按条数取前 GENERIC_WINDOW 个
        windows.push(everything.filter((t) => t.products.length >= 2 && t.mention_count >= ESTABLISHED_MIN).sort((a, b) => b.mention_count - a.mention_count).slice(0, GENERIC_WINDOW));
      }
      const gone = new Set<string>();   // 前面的窗里已经并走的话题，后面的窗不再出现
     for (const all of windows) {
      // 人动过的话题不参与自动去重：既不被并走，也不当目标。当目标时它的标题不能改，只讲一个产品的人工标题会把泛称话题吸进来
      const topics = all.filter((t) => !humanTouched(t) && !gone.has(t.topic_id));
      stats.skipped_human += all.length - topics.length;
      if (topics.length < 2) continue;
      const byId = new Map(topics.map((t) => [t.topic_id, t]));
      const user = JSON.stringify(topics.map((t) => ({ id: t.topic_id, title: t.title_override || t.title, description: t.description.slice(0, 120), count: t.mention_count, products: t.products.slice(0, 4) })));
      try {
        const r = await this.llm.object(ConsolidateSchema, template.replace(/\{\{KIND\}\}/g, kind), user, { maxOutputTokens: 64000, task: 'consolidate', thinking: EFFORT_MID });
        stats.kinds++;
        const used = new Set<string>();
        const plan: { target: string; members: string[]; title: string }[] = [];
        for (const g of r.value.groups) {
          if (!g.title.trim()) continue; // 写不出共同标题的组，按提示词约定视为不是重复
          const ids = [g.target, ...g.members].filter((id, i, a) => byId.has(id) && !used.has(id) && a.indexOf(id) === i);
          if (ids.length < 2) continue;
          // 目标取提及最多的；已成形的话题按 mergeGate：专属话题保持独立，两个跨产品的已成形话题看原文复核后才并
          const target = [...ids].sort((a, b) => byId.get(b)!.mention_count - byId.get(a)!.mention_count)[0];
          const members: string[] = [];
          for (const id of ids) {
            if (id === target || members.length >= MAX_MEMBERS) continue;
            const gate = mergeGate(byId.get(id)!, byId.get(target)!, named);
            if (gate === 'allow') { members.push(id); continue; }
            if (gate === 'check') {
              // 7 天内判过「不合」的同一对不再问：同一对话题曾被连着复核 17 天，结论每次都一样
              const pair = [id, target].sort().join('|');
              const seen = await this.store.getState<{ at?: string }>(MERGE_CHECK_SCOPE, pair, {});
              if (seen.at && Date.now() - Date.parse(seen.at) < MERGE_CHECK_TTL_MS) { stats.kept_established++; stats.check_cached++; continue; }
              if (checks < MERGE_CHECK_MAX) {
                checks++;
                const v = await this.mergeCheck(byId.get(id)!, byId.get(target)!, g.title.trim());
                stats.checked.push({ a: byId.get(target)!.title_override || byId.get(target)!.title, b: byId.get(id)!.title_override || byId.get(id)!.title, ...v });
                if (v.same && !v.broader) { members.push(id); continue; }
                if (!v.reason.startsWith('复核失败')) await this.store.setState(MERGE_CHECK_SCOPE, pair, { at: new Date().toISOString(), same: v.same, broader: v.broader });
              }
            }
            stats.kept_established++;
          }
          if (!members.length) continue;
          [target, ...members].forEach((id) => used.add(id));
          members.forEach((id) => gone.add(id));
          // 目标标题换成组的共同标题（跨产品合并后原标题往往只说了一个产品）；人改过的标题不动
          plan.push({ target, members, title: g.title.trim().slice(0, 60) });
        }
        if (plan.length) { stats.merged += await this.mergeMany(plan, by); stats.groups += plan.length; }
      } catch (e) { stats.errors.push(`${kind}: ${String((e as Error).message).slice(0, 200)}`); }
     }
    }));
    return stats;
  }

  /** 复核两个已成形的跨产品话题是不是同一件事：给模型两边的标题、描述和几条原文摘要。出错按「不合」处理。 */
  async mergeCheck(a: Topic, b: Topic, proposedTitle: string): Promise<z.infer<typeof MergeCheckSchema>> {
    const keys = [...a.sample_ids.slice(0, 4), ...b.sample_ids.slice(0, 4)].map((k) => { const i = k.indexOf(':'); return [k.slice(0, i), k.slice(i + 1)]; }).filter(([p, e]) => p && e);
    const rows = keys.length ? await this.db.query<Row>(`SELECT concat(platform, ':', external_id) AS k, multiIf(startsWith(model, 'rule/'), '', quote_zh != '', quote_zh, summary_zh) AS s
      FROM ${this.d}.labels FINAL WHERE (platform, external_id) IN (${keys.map(([p, e]) => `('${esc(p)}', '${esc(e)}')`).join(',')})`) : [];
    const text = new Map(rows.map((r) => [String(r.k), String(r.s).slice(0, 200)]));
    const view = (t: Topic) => ({ title: t.title_override || t.title, description: t.description.slice(0, 200), count: t.mention_count, products: t.products.slice(0, 8),
      samples: t.sample_ids.slice(0, 4).map((k) => text.get(k)).filter(Boolean) });
    try {
      const r = await this.llm.object(MergeCheckSchema, await this.strategy.prompt('merge_check'), JSON.stringify({ a: view(b), b: view(a), proposed_title: proposedTitle }),
        { maxOutputTokens: 16000, task: 'merge_check', thinking: EFFORT_MID });
      return { ...r.value, reason: r.value.reason.slice(0, 200) };
    } catch (e) { return { same: false, broader: true, reason: `复核失败：${String((e as Error).message).slice(0, 120)}` }; }
  }

  /** 批量合并：一次搬归属、一次写被并话题、一次重算目标。 */
  async mergeMany(plan: { target: string; members: string[]; title?: string }[], by: string): Promise<number> {
    const memberTo = new Map<string, string>();
    for (const g of plan) for (const m of g.members) memberTo.set(m, g.target);
    if (!memberTo.size) return 0;
    const ids = [...memberTo.keys()];
    const inList = ids.map((x) => `'${esc(x)}'`).join(',');
    const targets = new Map((await this.db.query<Row>(this.latestSql(`topic_id IN (${plan.map((g) => `'${esc(g.target)}'`).join(',')})`))).map((r) => [String(r.topic_id), r]));
    const now = new Date();
    const moved = (await this.db.query<Row>(`SELECT platform, external_id, topic_id FROM ${this.analytics.assignmentsSql()} WHERE topic_id IN (${inList})`))
      .map((r) => ({ platform: r.platform, external_id: r.external_id, topic_id: memberTo.get(String(r.topic_id))!, kind: targets.get(memberTo.get(String(r.topic_id))!)?.kind ?? '', assigned_by: by, assigned_at: now }));
    if (moved.length) await this.db.insert('topic_assignments', moved);
    const members = await this.db.query<Row>(this.latestSql(`topic_id IN (${inList})`));
    const retitled: Row[] = plan.filter((g) => g.title && targets.has(g.target)).map((g) => ({ ...targets.get(g.target)!, title: g.title! }));
    await this.db.insert('topics', [
      ...members.map(({ updated_last: _u, ...r }) => ({ ...r, first_seen: toDateUtc(r.first_seen), last_seen: toDateUtc(r.last_seen), merged_into: memberTo.get(String(r.topic_id))!, updated_by: by, updated_at: now })),
      ...retitled.map(({ updated_last: _u, ...r }) => ({ ...r, first_seen: toDateUtc(r.first_seen), last_seen: toDateUtc(r.last_seen), updated_at: now })), // updated_by 保持原样：改标题的是 Agent，不算人工
    ]);
    await this.refresh(plan.map((g) => g.target));
    return members.length;
  }

  /** 把一批提及从话题里放出来（写一行空归属）并重算受影响话题的统计：内容被判成重复之后用，否则话题计数里还留着它。 */
  async releaseMentions(platform: string, externalIds: string[], by: string): Promise<number> {
    if (!externalIds.length) return 0;
    // 和归并、去重排队：它们的 refresh 都是读出统计再整行重写，并发会互相盖掉
    return this.exclusive(() => this.releaseMentionsOnce(platform, externalIds, by));
  }
  private async releaseMentionsOnce(platform: string, externalIds: string[], by: string): Promise<number> {
    const inList = externalIds.map((x) => `'${esc(x)}'`).join(',');
    const rows = await this.db.query<Row>(`SELECT platform, external_id, topic_id FROM ${this.analytics.assignmentsSql()} WHERE platform = '${esc(platform)}' AND external_id IN (${inList}) AND topic_id != ''`);
    if (!rows.length) return 0;
    const now = new Date();
    await this.db.insert('topic_assignments', rows.map((r) => ({ platform: r.platform, external_id: r.external_id, topic_id: '', kind: '', assigned_by: by, assigned_at: now })));
    await this.refresh([...new Set(rows.map((r) => String(r.topic_id)))]);
    return rows.length;
  }

  /** 从归属表重算话题统计列；ids 为空则全量。 */
  async refresh(ids?: string[]): Promise<number> {
    const d = this.d;
    const idSql = ids?.length ? `WHERE ta.topic_id IN (${ids.map((x) => `'${esc(x)}'`).join(',')})` : '';
    const stats = await this.db.query<Row>(`
      SELECT ta.topic_id AS topic_id, count() AS mention_count, uniqExact(if(m.author = '', concat(m.platform, ':', m.external_id), m.author)) AS author_count,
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
      const target = await this.root(patch.merge_into);
      if (!target || target.topic_id === id) throw new Error('合并目标不存在或已被合并回本话题');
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

  /** 区间内每个话题有几位不同作者（同一人发多条只算一人；没有作者的条目如更新页各算一人），简报用它判断是个例还是普遍。 */
  async peopleInRange(r: Range): Promise<Map<string, number>> {
    const rows = await this.db.query<Row>(`SELECT ta.topic_id AS topic_id, uniqExact(if(m.author = '', concat(m.platform, ':', m.external_id), m.author)) AS c FROM (SELECT platform, external_id, argMax(topic_id, assigned_at) AS topic_id FROM ${this.d}.topic_assignments GROUP BY platform, external_id) AS ta
      INNER JOIN ${this.d}.mentions AS m ON m.platform = ta.platform AND m.external_id = ta.external_id
      WHERE m.published_at >= '${chDt(r.start)}' AND m.published_at < '${chDt(r.end)}' GROUP BY topic_id`);
    return new Map(rows.map((x) => [String(x.topic_id), Number(x.c)]));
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
