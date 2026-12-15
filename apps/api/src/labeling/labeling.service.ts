// AI 打标：相关 → 有用 → 赛道 / 出处 / 信号类型 / 能力域 / 话题短句 / 产品 / 中文摘要 / 原话。提示词在策略中心可改（{{PRODUCTS}} 由产品名单渲染）。
// 规则预筛：正文和标题都不含任何产品别名 / 领域词的 Reddit / YouTube / 订阅源记录不送模型，直接记一条 relevant=0 的规则标签，省钱。
// 重复折叠：订阅源之间同一篇文章（同链接或同标题）只让模型判一次，其余记规则标签。
import { Injectable } from '@nestjs/common';
import { BLOGGER_ID_PREFIX, DATASET_MONTHLY_BUDGET_KEY, MODULES, PROMPT_VERSION, SENTIMENTS, SIGNAL_TYPES, SOURCE_ROLES, TOPIC_KINDS, TRACKS, reachScore, trackOf, type Budget, type Track } from '@medo-radar/shared';
import { z } from 'zod';
import type { Row } from '../clickhouse/clickhouse.service';
import { LABEL_EFFORT, LlmService, classifyErr } from '../llm/llm.service';
import { StoreService } from '../mentions/store.service';
import { label, type Label } from '../mentions/types';
import { isReleaseNoise } from '../collectors/free-sources.service';
import { AMBIGUOUS_NAMES, DEFAULT_BUDGET, DOMAIN_TERMS } from '../strategy/defaults';
import { formatLessonsSection, selectLessons } from '../lessons/lessons.rules';
import { AUDIT_SAMPLE_RATE, PREFILTER_V2_PLATFORMS, normalizeForPrefilter, normalizedTermIn, shouldSampleDropped, termHitV2 } from './prefilter-v2';
import { StrategyService } from '../strategy/strategy.service';

export { PROMPT_VERSION };
export const RULE_MODEL = 'rule/no-term';
export const PREFILTER_PLATFORMS = PREFILTER_V2_PLATFORMS;

/**
 * 一个词有没有命中。纯英文数字的词要求前面不是字母数字（dify 不该命中 modify，llm 不该命中 enrollment，cline 不该命中 decline），
 * 后面不限（agent 要能命中 agents，vibecod 要能命中 vibecoding）。带空格、点号或中文的词按子串找。
 */
export function termIn(blob: string, term: string): boolean {
  return normalizedTermIn(normalizeForPrefilter(blob), term);
}
export function termHit(row: Row, terms: readonly string[]): boolean {
  return termHitV2(row, terms);
}

/** 预发布构建、子包版本这类发布噪音的规则标签（采集时已经跳过，这里兜住采集改动之前入库、换提示词版本后又被翻出来重判的存量）。 */
export const RULE_RELEASE_NOISE_MODEL = 'rule/release-noise';
// 每个模型最多等 100 秒。三档各试一次，首轮请求合计最多等约 300 秒。
export const LABEL_TIMEOUT_MS = 100_000;
/** 思考与正文共用输出额度，20 条时是 18,000 token。 */
export const labelTokens = (n: number) => Math.min(32000, 400 * n + 10000);
export const labelBatchSize = (budget: Budget) => Math.max(1, Math.trunc(budget.label_batch || DEFAULT_BUDGET.label_batch));
const RELEASE_PLATFORMS = new Set(['changelog', 'feed']);

/** 拆成 [送模型的行, 直接写规则标签的 Label]。X / 更新日志 / HN 一律送模型（本身就是按词抓的），发布噪音除外。 */
export function rulePrefilter(rows: Row[], terms: readonly string[] = DOMAIN_TERMS, version = PROMPT_VERSION, sampleRate = 0): [Row[], Label[]] {
  const keep: Row[] = [], rules: Label[] = [];
  for (const r of rows) {
    if (RELEASE_PLATFORMS.has(String(r.platform)) && isReleaseNoise(String(r.title ?? ''))) {
      rules.push(label({ platform: String(r.platform), external_id: String(r.external_id), relevant: true, useful: false, brand: String(r.brand_hint ?? '') || 'other', summary_zh: '规则：预发布或子包版本，不进情报', model: RULE_RELEASE_NOISE_MODEL, prompt_version: version }));
      continue;
    }
    // 源本身挂了产品的（某产品的社区、Google News 关键词订阅）不预筛：它就是冲着这个产品抓的，产品名是日常词时正文里未必有别的命中词
    if (PREFILTER_PLATFORMS.has(String(r.platform)) && !String(r.brand_hint ?? '') && !termHit(r, terms)) {
      if (sampleRate > 0 && shouldSampleDropped(`${String(r.platform)}:${String(r.external_id)}`, sampleRate)) {
        keep.push({ ...r, _sampled_audit: 1 });
      } else {
        rules.push(label({ platform: String(r.platform), external_id: String(r.external_id), relevant: false, brand: 'other', summary_zh: '规则：正文不含任何产品或领域词', model: RULE_MODEL, prompt_version: version }));
      }
    } else keep.push(r);
  }
  return [keep, rules];
}

export const RULE_DUP_MODEL = 'rule/duplicate';
/** 模型漏判时写的占位标签。用 rule/ 前缀：它不是模型判过的结果，不能进去重种子，也不能算进信源有用率的分母 */
export const RULE_MISSING_MODEL = 'rule/model-missing';
/** 只折叠订阅源：同一篇文章常被原站、聚合站、新闻搜索各收一次。HN / Reddit 的同链接帖子是另一场讨论，不折叠；更新页的标题（「Bug fixes」）跨产品会撞，也不折叠。 */
export const DEDUP_PLATFORMS = new Set(['feed', 'producthunt']);
/** 跟踪参数：去掉它们不改变指向的文章。其余查询参数保留 —— 不少站点靠它区分文章（YouTube 的 ?v=、论坛的 ?id=）。 */
const TRACKING_PARAM = /^(utm_[a-z_]+|ref|ref_src|source|fbclid|gclid|mc_cid|mc_eid|share|si)$/i;
export function canonicalUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return ''; }
  const q = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAM.test(k)).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('&');
  return `${u.hostname.toLowerCase().replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${q ? '?' + q : ''}`;
}
/** 一条记录的去重键：规范化后的链接、规范化后的标题（太短的标题不算，容易误撞）。 */
export function dupKeys(row: Row): string[] {
  if (!DEDUP_PLATFORMS.has(String(row.platform))) return [];
  const keys: string[] = [];
  const url = canonicalUrl(String(row.url ?? ''));
  if (url.includes('/') && url.length >= 12) keys.push('u:' + url);
  const title = String(row.title ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (title.length >= 24) keys.push('t:' + title);
  return keys;
}
/** 拆成 [送模型的行, 重复项的规则标签]。seen 里是已经判过（或本批已经留下）的键，会被就地补充。 */
export function foldDuplicates(rows: Row[], seen: Set<string>, version = PROMPT_VERSION): [Row[], Label[]] {
  const keep: Row[] = [], rules: Label[] = [];
  for (const r of rows) {
    const keys = dupKeys(r);
    if (keys.some((k) => seen.has(k))) rules.push(label({ platform: String(r.platform), external_id: String(r.external_id), relevant: false, brand: 'other', summary_zh: '规则：与另一条订阅源内容重复（同链接或同标题）', model: RULE_DUP_MODEL, prompt_version: version }));
    else { keep.push(r); for (const k of keys) seen.add(k); }
  }
  return [keep, rules];
}

/** 官方来源由抓取方式决定，不用模型猜：x_account 源抓的是产品官方账号，changelog 源抓的是官方更新页。 */
export function isOfficialSource(row: { platform?: unknown; source_id?: unknown }): boolean {
  const sid = String(row.source_id ?? '');
  return String(row.platform) === 'changelog' || sid.startsWith('x_account') || sid.startsWith('changelog');
}
/** 官方广告同样由抓取方式决定：广告库源抓的是竞品自己投的广告。 */
export function isAdSource(row: { source_id?: unknown }): boolean {
  return String(row.source_id ?? '').startsWith('ugc_ads');
}
function metricsOf(r: Row): Record<string, number> {
  let metrics: any = r.metrics ?? {};
  if (typeof metrics === 'string') { try { metrics = JSON.parse(metrics); } catch { metrics = {}; } }
  return metrics;
}

// 招聘源的外部 ID 可长达 200 字符，模型照抄容易出错。只在本次请求内使用短编号。
const batchLabelId = (index: number) => `m${index + 1}`;

/** 把待打标记录压成模型输入：id + 平台 + 命中品牌词 + 互动量 + 正文（截断）。 */
export function packItems(rows: Row[], maxChars = 1200): string {
  return JSON.stringify(rows.map((r, index) => {
    const metrics = metricsOf(r);
    return {
      id: batchLabelId(index), platform: r.platform, kind: r.kind ?? '', hint_product: r.brand_hint ?? '', community: r.community ?? '', author: String(r.author ?? '').slice(0, 40),
      source: isOfficialSource(r) ? 'official' : isAdSource(r) ? 'ad' : String(r.source_id ?? '').startsWith(BLOGGER_ID_PREFIX) ? 'blogger' : '',
      engagement: Object.fromEntries(Object.entries(metrics).filter(([, v]) => v)), title: String(r.title ?? '').slice(0, 200), text: String(r.text ?? '').slice(0, maxChars),
    };
  }));
}

const str = (n: number) => z.string().catch('').transform((s) => s.slice(0, n));
export const LabelItemSchema = z.object({
  id: z.string(),
  relevant: z.boolean().catch(false), useful: z.boolean().catch(false), why_useful: str(120),
  brand: z.string().catch('other'), products: z.array(z.string()).catch([]),
  sentiment: z.enum(SENTIMENTS).catch('neutral'), signal_type: z.enum(SIGNAL_TYPES).catch('其他'),
  topic: str(120), module: z.enum(MODULES).catch('其他'), impact: z.number().catch(2),
  summary_zh: str(160), quote: str(300), quote_zh: str(300), has_comparison: z.boolean().catch(false),
  source_role: z.enum(SOURCE_ROLES).catch('user'),
  track: z.enum(TRACKS).optional().catch(undefined),
});
export const LabelBatchSchema = z.object({ items: z.array(LabelItemSchema) });
export type LabelItem = z.infer<typeof LabelItemSchema>;

/** 线上与评测按同一批输入还原原文，接受乱序结果，跳过未知和重复编号。 */
export function matchLabelItems(rows: Row[], items: LabelItem[]) {
  const pending = new Map(rows.map((row, index) => [batchLabelId(index), row]));
  const matched: { row: Row; item: LabelItem }[] = [];
  for (const item of items) {
    const row = pending.get(item.id);
    if (!row) continue;
    pending.delete(item.id);
    matched.push({ row, item });
  }
  return matched;
}

/**
 * 单人用户帖的影响力上限：模型容易因为「内容听起来厉害」给高分，但没人看的帖子不该排到前面。
 * 官方、媒体与官方广告不受限（发版、投放本身就是事件，不看互动量）。
 */
export function capImpact(impact: number, role: string, reach: number): number {
  if (role === 'official' || role === 'media' || role === 'ad') return impact;
  return Math.min(impact, reach <= 1 ? 3 : reach === 2 ? 5 : 10);
}

export function toLabel(it: LabelItem, row: { platform: string; external_id: string; source_id?: unknown; metrics?: unknown }, aliases: Map<string, string>, model: string, version: string, tracks: Map<string, readonly Track[]> = new Map()): Label {
  const products = [...new Set(it.products.map((p) => p.toLowerCase().trim()).filter(Boolean))].map((p) => aliases.get(p) ?? p).slice(0, 10);
  let brand = it.brand.toLowerCase().trim();
  if (brand !== 'industry' && brand !== 'other') brand = aliases.get(brand) ?? (products.find((p) => aliases.has(p)) ?? 'other');
  const clusterable = (TOPIC_KINDS as readonly string[]).includes(it.signal_type);
  // 出处：抓取方式能确定是官方或官方广告的以代码为准，模型自称官方的降成用户说法；推广帖不算独立用户反馈，只有推广叙事收
  const role = !it.relevant ? '' : isOfficialSource(row) ? 'official' : isAdSource(row) ? 'ad' : it.source_role === 'official' ? 'user' : it.source_role;
  const useful = it.relevant && it.useful && (role !== 'promo' || it.signal_type === '推广叙事');
  const impact = capImpact(Math.max(1, Math.min(10, Math.trunc(it.impact) || 2)), role, reachScore(row.platform, metricsOf(row as Row)));
  return label({
    platform: row.platform, external_id: row.external_id, relevant: it.relevant, useful, why_useful: useful ? it.why_useful : '',
    brand: it.relevant ? brand : 'other', products, sentiment: it.sentiment, signal_type: it.relevant ? it.signal_type : '',
    impact, source_role: role, module: it.relevant && it.module !== '其他' ? it.module : (it.relevant ? '其他' : ''),
    summary_zh: it.summary_zh, topic: useful && clusterable ? it.topic : '', quote: it.quote, quote_zh: it.quote_zh, has_comparison: it.has_comparison, model, prompt_version: version,
    // 赛道：谈的是名单里的产品时只在该产品的赛道里选（Seedance 永远是视频生成）；名单外的用模型判的
    track: it.relevant ? trackOf(brand, it.track, tracks) : '',
  });
}

@Injectable()
export class LabelingService {
  constructor(private readonly store: StoreService, private readonly llm: LlmService, private readonly strategy: StrategyService) {}
  /** 批间等待，测试里替换成不等。 */
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  async terms(): Promise<string[]> {
    const out = new Set(DOMAIN_TERMS);
    for (const p of await this.strategy.products(false)) { out.add(p.name); out.add(p.label.toLowerCase()); for (const a of p.aliases) out.add(a.toLowerCase()); }
    // 产品名本身是日常词的（today、amp、factory……）不当命中词，只认它们的别名
    return [...out].filter((t) => t.length >= 3 && !AMBIGUOUS_NAMES.has(t));
  }
  async systemPrompt(): Promise<string> {
    return (await this.strategy.prompt('enrich')).replace('{{PRODUCTS}}', await this.strategy.productLines());
  }

  /** 取 limit 条需要模型判定的记录：先规则预筛，不含任何产品 / 领域词的直接写规则标签，最多 maxRounds 轮。 */
  async unlabeledForModel(limit: number, deferred: ReadonlySet<string>, maxRounds = 8): Promise<Row[]> {
    const terms = await this.terms();
    const out: Row[] = [];
    const seen = new Set<string>();
    let dup: Set<string> | undefined;
    for (let i = 0; i < maxRounds; i++) {
      // 失败行仍在待打标集合顶部，多取对应的数量才能继续处理后面的行。
      const pending = await this.store.unlabeled(Math.max(limit * 4, 200) + deferred.size, PROMPT_VERSION);
      const rows = pending.filter((r) => {
        const key = `${r.platform}:${r.external_id}`;
        if (deferred.has(key) || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (!rows.length) break;
      const [hit, rules] = rulePrefilter(rows, terms, PROMPT_VERSION, AUDIT_SAMPLE_RATE);
      // 近 7 天已经判过的订阅源内容的键只查一次；本批留下的会补进同一个集合
      if (hit.some((r) => DEDUP_PLATFORMS.has(String(r.platform)))) dup ??= new Set((await this.store.labeledRecent([...DEDUP_PLATFORMS], 7, PROMPT_VERSION)).flatMap(dupKeys));
      const [keep, dups] = dup ? foldDuplicates(hit, dup) : [hit, []];
      rules.push(...dups);
      // Reddit 帖子历史上有两种 id 写法（带不带 t3_），同一帖两条都在库里时只判带前缀的那条
      const [kept, twins] = await this.legacyRedditTwins(keep);
      rules.push(...twins);
      if (rules.length) await this.store.upsertLabels(rules);
      out.push(...kept);
      if (out.length >= limit || !rules.length) break;
    }
    return out.slice(0, limit);
  }

  /** 不带前缀的 Reddit 帖子如果有带 t3_ 前缀的孪生记录，记规则标签，不送模型。重洗时也走这里，所以这批重复不会被模型标签盖回去。 */
  private async legacyRedditTwins(rows: Row[]): Promise<[Row[], Label[]]> {
    const bare = rows.filter((r) => r.platform === 'reddit' && !String(r.external_id).startsWith('t3_'));
    if (!bare.length) return [rows, []];
    const have = await this.store.existingKeys('reddit', bare.map((r) => `t3_${r.external_id}`));
    const dup = new Set(bare.filter((r) => have.has(`t3_${r.external_id}`)).map((r) => String(r.external_id)));
    if (!dup.size) return [rows, []];
    return [rows.filter((r) => !(r.platform === 'reddit' && dup.has(String(r.external_id)))),
      [...dup].map((id) => label({ platform: 'reddit', external_id: id, relevant: false, brand: 'other', summary_zh: '规则：与另一条 Reddit 帖子重复（同一帖两种 id 写法）', model: RULE_DUP_MODEL, prompt_version: PROMPT_VERSION }))];
  }

  async labelBatch(rows: Row[]): Promise<[Label[], Record<string, unknown>]> {
    if (!rows.length) return [[], {}];
    const aliases = await this.strategy.aliasMap();
    const tracks = await this.strategy.trackMap();
    const [baseSystem, allLessons, stratVer] = await Promise.all([this.systemPrompt(), this.strategy.lessons(), this.strategy.currentVersion()]);
    const first = rows[0];
    const pickedLessons = selectLessons(allLessons, {
      prompt: 'enrich',
      source_id: String(first.source_id ?? ''),
      platform: String(first.platform ?? ''),
      language: String(first.lang ?? ''),
      text: rows.map((x) => `${x.title ?? ''} ${String(x.text ?? '').slice(0, 200)}`).join(' '),
    });
    const system = baseSystem + formatLessonsSection(pickedLessons, stratVer);
    // 空数组、全是未知编号都没有可写入的结果。部分返回仍由 judge 逐条补齐。
    const schema = LabelBatchSchema.refine((v) => matchLabelItems(rows, v.items).length > 0, '未返回任何本批编号');
    const r = await this.llm.object(schema, system, packItems(rows), {
      maxOutputTokens: labelTokens(rows.length), task: 'label', thinking: LABEL_EFFORT, timeoutMs: LABEL_TIMEOUT_MS,
      lessonIds: pickedLessons.map((l) => l.lesson_id),
    });
    const labels: Label[] = [];
    for (const { row, item } of matchLabelItems(rows, r.value.items)) {
      const lb = toLabel(item, row as { platform: string; external_id: string }, aliases, r.usage.model, PROMPT_VERSION, tracks);
      if (row._sampled_audit) lb.sampled_audit = true;
      labels.push(lb);
    }
    return [labels, { ...r.usage, returned: r.value.items.length, matched: labels.length }];
  }

  /**
   * 判一批并把漏掉的补上：模型没返回的条目（输出被截断时一批里靠后的几条会这样）单独再送一次，
   * 第二次仍没返回的才写占位标签，避免死循环重复送。只补一次，所以一批最多多花一次调用。
   */
  async judge(rows: Row[]): Promise<[Label[], Record<string, number>]> {
    const keyOf = (r: { platform?: unknown; external_id?: unknown }) => `${String(r.platform)}:${String(r.external_id)}`;
    const usage = { tokens_in: 0, tokens_out: 0, cost_usd: 0, retried: 0, missed: 0 };
    const add = (u: Record<string, unknown>) => { usage.tokens_in += Number(u.tokens_in ?? 0); usage.tokens_out += Number(u.tokens_out ?? 0); usage.cost_usd += Number(u.cost_usd ?? 0); };
    const [labels, u1] = await this.labelBatch(rows);
    add(u1);
    let got = new Set(labels.map(keyOf));
    const missing = rows.filter((r) => !got.has(keyOf(r)));
    if (missing.length) {
      usage.retried = missing.length;
      try { const [more, u2] = await this.labelBatch(missing); add(u2); labels.push(...more); } catch { /* 补判失败不影响已经拿到的那部分 */ }
      got = new Set(labels.map(keyOf));
    }
    for (const r of rows) {
      if (got.has(keyOf(r))) continue;
      usage.missed++;
      labels.push(label({ platform: String(r.platform), external_id: String(r.external_id), relevant: false, brand: 'other', summary_zh: '模型未返回该条', model: RULE_MISSING_MODEL, prompt_version: PROMPT_VERSION }));
    }
    return [labels, usage];
  }

  /** 把近几天模型漏判的条目（占位标签）重新判一遍。输出上限变小、批次没跟着调小时会留下这类条目，调好之后手动跑一次。 */
  async relabelMissed(days = 3): Promise<Record<string, unknown>> {
    const b = await this.strategy.budget();
    const batch = labelBatchSize(b);
    const rows = await this.store.missedRecent(days, 400);
    const stats = { found: rows.length, labeled: 0, still_missed: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0, errors: [] as string[] };
    for (let i = 0; i < rows.length && stats.errors.length < 3; i += batch) {
      try {
        const [labels, usage] = await this.judge(rows.slice(i, i + batch));
        stats.labeled += await this.store.upsertLabels(labels.filter((l) => l.model !== RULE_MISSING_MODEL));   // 仍然没返回的保留原来的占位，不重复写
        stats.still_missed += usage.missed; stats.tokens_in += usage.tokens_in; stats.tokens_out += usage.tokens_out; stats.cost_usd += usage.cost_usd;
      } catch (e) { stats.errors.push(String((e as Error).message).slice(0, 300)); }
    }
    stats.cost_usd = Math.round(stats.cost_usd * 1e4) / 1e4;
    return stats;
  }

  /**
   * 把积压的全部打完：每轮取 label_batch × label_concurrency 条，切成几批同时调模型，最多 maxBatches 批；轮与轮之间停 label_gap_ms。
   * 失败批次留给下一轮任务。整轮不可用或鉴权异常时停止，避免反复请求。
   */
  async labelPending(maxBatches?: number): Promise<Record<string, unknown>> {
    const b = await this.strategy.budget();
    const batch = labelBatchSize(b);
    const max = Math.trunc(maxBatches ?? b.label_max_batches_per_run ?? DEFAULT_BUDGET.label_max_batches_per_run);
    const fastLimit = Math.trunc(b.llm_fast_concurrency || DEFAULT_BUDGET.llm_fast_concurrency);
    const conc = Math.max(1, Math.min(8, fastLimit - 1, Math.trunc(b.label_concurrency || DEFAULT_BUDGET.label_concurrency)));
    const gap = Math.max(0, b.label_gap_ms ?? DEFAULT_BUDGET.label_gap_ms);
    const stats = { batches: 0, labeled: 0, relevant: 0, useful: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0, retried: 0, missed: 0, errors: [] as string[] };
    // 产品情报打标只看产品情报自己的月上限与当月花费
    const cap = Number(b[DATASET_MONTHLY_BUDGET_KEY.product_intel] || 0);
    if (cap > 0 && (await this.store.monthSpend({ dataset: 'product_intel' })) >= cap) return { ...stats, skipped: 'budget', remaining: await this.store.unlabeledCount(PROMPT_VERSION) };
    const deferred = new Set<string>();
    let attempted = 0;
    while (attempted < max) {
      if (attempted > 0 && gap) await this.sleep(gap);
      const want = Math.min(conc, max - attempted);
      const rows = await this.unlabeledForModel(batch * want, deferred);
      if (!rows.length) break;
      const chunks: Row[][] = [];
      for (let i = 0; i < rows.length; i += batch) chunks.push(rows.slice(i, i + batch));
      attempted += chunks.length;
      const results = await Promise.allSettled(chunks.map((c) => this.judge(c)));
      for (let i = 0; i < chunks.length; i++) {
        const res = results[i];
        if (res.status === 'rejected') {
          stats.errors.push(String((res.reason as Error)?.message ?? res.reason).slice(0, 300));
          for (const r of chunks[i]) deferred.add(`${r.platform}:${r.external_id}`);
          continue;
        }
        const [labels, usage] = res.value;
        stats.labeled += await this.store.upsertLabels(labels);
        stats.relevant += labels.filter((l) => l.relevant).length; stats.useful += labels.filter((l) => l.useful).length;
        stats.tokens_in += usage.tokens_in; stats.tokens_out += usage.tokens_out; stats.cost_usd += usage.cost_usd; stats.retried += usage.retried; stats.missed += usage.missed;
        stats.batches++;
      }
      if (results.every((r) => r.status === 'rejected') ||
          results.some((r) => r.status === 'rejected' && classifyErr(r.reason) === 'auth')) break;
    }
    stats.cost_usd = Math.round(stats.cost_usd * 1e4) / 1e4;
    return { ...stats, attempted, deferred: deferred.size, remaining: await this.store.unlabeledCount(PROMPT_VERSION) };
  }
}
