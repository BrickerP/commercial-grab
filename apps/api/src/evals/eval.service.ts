// 提示词评测：改提示词之前之后各跑一次，用数字说话，不靠感觉。
//
// 两个黄金集都只存「提及 / 话题的键 + 期望结果」，正文运行时从库里取 ——
// 生产内容不进仓库，文件也就几十 KB。标注流程见 apps/api/evals/README.md。
//
// provider / model 参数用来钉死一家、一个模型来比：线上是 magpie 的 DeepSeek 在前、ZenMux 的 DeepSeek 兜底，
// 评测时用 --provider magpie|zenmux 分别跑，不会跨家兜底把两家的结果混在一起。黄金集是人工标的；
// 要「用更强的模型当标注员或裁判」时，用 --model 指过去重新标一遍并冻结即可，代码不用改。
import { Inject, Injectable } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SIGNAL_TYPES, isUgcPlatform } from '@medo-radar/shared';
import { ChainError, GlasserService, runChain } from '../collectors/glasser';
import { parseSinglePost, singleSteps } from '../marketing/normalize';
import { UgcLabelSchema, packUgc, ugcLabelTokens, usableLabel } from '../marketing/ugc-curate.service';
import { OppJudgeSchema, oppJudgeTokens, packOpps } from '../opportunities/opp.service';
import { OPP_SOURCES } from '../strategy/defaults';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { esc, newRunId } from '../common/util';
import { StoreService } from '../mentions/store.service';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { ConsolidateSchema, TopicsService } from '../topics/topics.service';
import { LabelBatchSchema, packItems } from '../labeling/labeling.service';
import { LlmService, type LlmEffort, type ProviderName } from '../llm/llm.service';
import { StrategyService } from '../strategy/strategy.service';

export type GoldLabel = { id: string; relevant: boolean; useful: boolean; signal_type: string; note?: string };
export type GoldPair = { a: string; b: string; same: boolean; note?: string };
/** 机会帖判定黄金集：scenario 只对合格的计分；planted 是疑似托帖。 */
export type GoldOpp = { id: string; url: string; qualified: boolean; scenario: string | null; planted: boolean; note?: string };
/** 营销标签黄金集：format 为 null 的不计形式准确率（几种形式都说得过去）。 */
/** relevant：和 MeDo 营销相关；不写按相关算（12-08 之前标的条目都是相关的）。 */
export type GoldUgc = { id: string; url: string; format: string | null; replicable: boolean | null; risk: string | null; relevant?: boolean; note?: string };
type Pred = { relevant: boolean; useful: boolean; signal_type: string; quote: string; topic: string };

/** 二分类的 P / R / F1，只对 relevant 与 useful 这两个布尔维度算。 */
export function prf(pairs: [boolean, boolean][]): { tp: number; fp: number; fn: number; tn: number; precision: number; recall: number; f1: number } {
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (const [gold, pred] of pairs) {
    if (gold && pred) tp++; else if (!gold && pred) fp++; else if (gold && !pred) fn++; else tn++;
  }
  const precision = tp + fp ? tp / (tp + fp) : 1, recall = tp + fn ? tp / (tp + fn) : 1;
  return { tp, fp, fn, tn, precision: r3(precision), recall: r3(recall), f1: r3(precision + recall ? (2 * precision * recall) / (precision + recall) : 0) };
}
const r3 = (n: number) => Math.round(n * 1000) / 1000;

@Injectable()
export class EvalService {
  constructor(
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly db: ClickHouseService,
    private readonly llm: LlmService,
    private readonly strategy: StrategyService,
    private readonly topics: TopicsService,
    private readonly glasser: GlasserService,
    private readonly store: StoreService,
  ) {}

  private get dir(): string { return this.cfg.MEDO_RADAR_EVAL_DIR || join(__dirname, '..', '..', 'evals'); }
  private read<T>(name: string): T[] {
    const p = join(this.dir, 'golden', name);
    if (!existsSync(p)) throw new Error(`黄金集不存在：${p}`);
    return readFileSync(p, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('//')).map((l) => JSON.parse(l) as T);
  }
  private write(name: string, body: string): string {
    const d = join(this.dir, 'out');
    mkdirSync(d, { recursive: true });
    const p = join(d, name);
    writeFileSync(p, body);
    return p;
  }
  /** 提示词按文件名读，而不是走策略里的人工覆盖：评测要比的是文件，不是线上临时改的那版。 */
  private promptFile(file: string): string {
    const p = join(this.cfg.MEDO_RADAR_PROMPT_DIR || join(this.dir, '..', 'prompts'), `${file}.md`);
    if (!existsSync(p)) throw new Error(`提示词文件不存在：${p}`);
    return readFileSync(p, 'utf8');
  }
  private async mentions(ids: string[]): Promise<Map<string, Row>> {
    const keys = ids.map((id) => { const i = id.indexOf(':'); return [id.slice(0, i), id.slice(i + 1)] as const; });
    const where = keys.map(([p, e]) => `(platform = '${esc(p)}' AND external_id = '${esc(e)}')`).join(' OR ');
    const rows = await this.db.query<Row>(`SELECT platform, external_id, kind, brand_hint, keyword, source_id, author, title, text, url, lang, community, metrics, published_at
      FROM ${this.db.database}.mentions WHERE ${where}`);
    return new Map(rows.map((r) => [`${r.platform}:${r.external_id}`, r]));
  }

  /**
   * 跑打标评测。batch 保持与线上一致（默认 40），否则比出来的不是提示词的差别而是批量大小的差别。
   * model / effort 留空时用线上配置；标注模式下可传更强的模型。
   */
  async labels(file: string, opts: { model?: string; provider?: ProviderName; effort?: LlmEffort; batch?: number; limit?: number } = {}) {
    const gold = this.read<GoldLabel>('labels.jsonl').slice(0, opts.limit ?? 10_000);
    const byId = await this.mentions(gold.map((g) => g.id));
    const missing = gold.filter((g) => !byId.has(g.id)).map((g) => g.id);
    const usable = gold.filter((g) => byId.has(g.id));
    const system = this.promptFile(file).replace('{{PRODUCTS}}', await this.strategy.productLines());
    const batch = opts.batch ?? 40;
    const pred = new Map<string, Pred>();
    let cost = 0, calls = 0;
    for (let i = 0; i < usable.length; i += batch) {
      const rows = usable.slice(i, i + batch).map((g) => byId.get(g.id)!);
      const r = await this.llm.object(LabelBatchSchema, system, packItems(rows), {
        maxOutputTokens: Math.min(32000, 400 * rows.length + 4000), task: `eval:${file}`, thinking: opts.effort ?? 'off', model: opts.model, provider: opts.provider,
      });
      cost += r.usage.cost_usd; calls++;
      for (const it of r.value.items) pred.set(it.id, { relevant: it.relevant, useful: it.useful, signal_type: it.signal_type, quote: it.quote, topic: it.topic });
    }
    const scored = usable.filter((g) => pred.has(g.id));
    const rel = prf(scored.map((g) => [g.relevant, pred.get(g.id)!.relevant] as [boolean, boolean]));
    // useful 只在两边都认为相关的条目上算：不相关的条目 useful 恒为 false，混进来会把数字冲淡
    const bothRel = scored.filter((g) => g.relevant && pred.get(g.id)!.relevant);
    const use = prf(bothRel.map((g) => [g.useful, pred.get(g.id)!.useful] as [boolean, boolean]));
    const sigOn = scored.filter((g) => g.relevant && SIGNAL_TYPES.includes(g.signal_type as (typeof SIGNAL_TYPES)[number]));
    const sigHit = sigOn.filter((g) => pred.get(g.id)!.signal_type === g.signal_type).length;
    const predRel = scored.filter((g) => pred.get(g.id)!.relevant);
    const quoteFilled = predRel.filter((g) => pred.get(g.id)!.quote.trim()).length;
    const diffs = scored.filter((g) => { const p = pred.get(g.id)!; return p.relevant !== g.relevant || (g.relevant && p.useful !== g.useful) || (g.relevant && g.signal_type && p.signal_type !== g.signal_type); })
      .map((g) => { const p = pred.get(g.id)!; const m = byId.get(g.id)!; return { id: g.id, gold: { relevant: g.relevant, useful: g.useful, signal_type: g.signal_type }, pred: { relevant: p.relevant, useful: p.useful, signal_type: p.signal_type }, note: g.note ?? '', text: String(m.title || m.text).slice(0, 200) }; });
    const summary = {
      prompt: file, model: this.llm.target(opts), effort: opts.effort ?? 'off', batch,
      n: scored.length, missing_in_db: missing.length, no_prediction: usable.length - scored.length,
      relevant: rel, useful_given_relevant: use,
      signal_accuracy: sigOn.length ? r3(sigHit / sigOn.length) : null, signal_n: sigOn.length,
      quote_filled_rate: predRel.length ? r3(quoteFilled / predRel.length) : null,
      cost_usd: Math.round(cost * 1e5) / 1e5, calls, diffs: diffs.length,
    };
    const path = this.write(`labels-${file}-${Date.now()}.json`, JSON.stringify({ summary, diffs }, null, 2));
    return { ...summary, detail: path };
  }

  /**
   * 机会帖判定评测：合格的 P·R·F1、合格帖的场景准确率、疑似托帖的 P·R。
   * 正文先从 opp_items 取；posts 给了本地 JSON 文件（[{id, sub | community, title, text}]，调研时存下的帖子）就从文件补，不回抓、不花钱。
   * 版规口径按出厂名单里同名版块的 reply_policy，名单外的版块按 advice_only。
   */
  async opps(file: string, opts: { model?: string; provider?: ProviderName; effort?: LlmEffort; batch?: number; limit?: number; posts?: string } = {}) {
    const gold = this.read<GoldOpp>('opp-judge.jsonl').slice(0, opts.limit ?? 10_000);
    const ids = gold.map((g) => g.id.slice('reddit:'.length));
    const rows = await this.db.query<Row>(`SELECT external_id, community, title, text, published_at, reply_policy FROM ${this.db.database}.opp_items FINAL WHERE platform = 'reddit' AND external_id IN (${ids.map((i) => `'${esc(i)}'`).join(',')})`);
    const byId = new Map<string, Row>(rows.map((r) => [String(r.external_id), r]));
    if (opts.posts) {
      const policy = new Map(OPP_SOURCES.map((x) => [x.params.subreddit.toLowerCase(), x.params.reply_policy]));
      for (const p of JSON.parse(readFileSync(opts.posts, 'utf8')) as { id: string; sub?: string; community?: string; title: string; text: string }[]) {
        const community = String(p.community ?? p.sub ?? '');
        if (!byId.has(p.id)) byId.set(p.id, { external_id: p.id, community, title: p.title, text: p.text, published_at: '', reply_policy: policy.get(community.toLowerCase()) ?? 'advice_only' });
      }
    }
    const usable = gold.filter((g) => byId.has(g.id.slice('reddit:'.length)));
    const system = this.promptFile(file);
    const batch = opts.batch ?? 10;
    const pred = new Map<string, { qualified: boolean; scenario: string; requester_type: string; planted: boolean; angle: string; summary: string }>();
    let cost = 0, calls = 0;
    for (let i = 0; i < usable.length; i += batch) {
      const part = usable.slice(i, i + batch).map((g) => byId.get(g.id.slice('reddit:'.length))!);
      const r = await this.llm.object(OppJudgeSchema, system, packOpps(part), { maxOutputTokens: oppJudgeTokens(part.length), task: `eval:${file}`, thinking: opts.effort ?? 'off', model: opts.model, provider: opts.provider });
      cost += r.usage.cost_usd; calls++;
      // 线上入库时 vendor 一律算不合格，评测按同一口径
      for (const it of r.value.items) pred.set(it.id, { qualified: it.qualified && it.requester_type !== 'vendor', scenario: it.scenario, requester_type: it.requester_type, planted: it.suspected_planted, angle: it.reply_angle_zh, summary: it.summary_zh });
    }
    const scored = usable.filter((g) => pred.has(g.id));
    const qual = prf(scored.map((g) => [g.qualified, pred.get(g.id)!.qualified] as [boolean, boolean]));
    const scOn = scored.filter((g) => g.qualified && g.scenario);
    const scHit = scOn.filter((g) => pred.get(g.id)!.scenario === g.scenario).length;
    const planted = prf(scored.map((g) => [g.planted, pred.get(g.id)!.planted] as [boolean, boolean]));
    const diffs = scored.filter((g) => { const p = pred.get(g.id)!; return p.qualified !== g.qualified || p.planted !== g.planted || (g.qualified && g.scenario && p.scenario !== g.scenario); })
      .map((g) => ({ id: g.id, gold: { qualified: g.qualified, scenario: g.scenario, planted: g.planted }, pred: pred.get(g.id), note: g.note ?? '' }));
    const summary = {
      prompt: file, model: this.llm.target(opts), effort: opts.effort ?? 'off', batch, n: scored.length, missing: gold.length - usable.length, no_prediction: usable.length - scored.length,
      qualified: qual, scenario_accuracy: scOn.length ? r3(scHit / scOn.length) : null, scenario_n: scOn.length, planted, cost_usd: Math.round(cost * 1e5) / 1e5, calls, diffs: diffs.length,
    };
    const path = this.write(`opps-${file}-${Date.now()}.json`, JSON.stringify({ summary, diffs, predictions: Object.fromEntries(pred) }, null, 2));
    return { ...summary, detail: path };
  }

  /**
   * 营销标签评测：能不能做同款（replicable）的 P·R·F1、版权风险与内容形式的准确率；
   * 相关性按「判为无关」算 P·R·F1（R = 无关的检出率），另给相关条目被误判为无关的比例（误杀率）。能否同款、风险、形式只在黄金集里相关的条目上算。
   * 正文从 ugc_items 取；fetch 时库里没有的经 Glasser 单条回抓（每条约 $0.0005，只在内存里用，不入库）。
   * 回抓在命令行进程里跑，只按 usage 里已记下的营销花费判闸门（看不见服务进程里在途的占位），也不在这里拦：一遍 27 条约 $0.0065，记账照记。
   */
  async ugc(file: string, opts: { model?: string; provider?: ProviderName; effort?: LlmEffort; batch?: number; limit?: number; fetch?: boolean } = {}) {
    const gold = this.read<GoldUgc>('ugc-labels.jsonl').slice(0, opts.limit ?? 10_000);
    const keys = gold.map((g) => { const i = g.id.indexOf(':'); return [g.id.slice(0, i), g.id.slice(i + 1)] as const; });
    const rows = await this.db.query<Row>(`SELECT platform, external_id, argMax(author, fetched_at) AS author, argMax(title, fetched_at) AS title, argMax(text, fetched_at) AS text, argMax(metrics, fetched_at) AS metrics
      FROM ${this.db.database}.ugc_items WHERE ${keys.map(([p, e]) => `(platform = '${esc(p)}' AND external_id = '${esc(e)}')`).join(' OR ')} GROUP BY platform, external_id`);
    const byId = new Map<string, Row>(rows.map((r) => [`${r.platform}:${r.external_id}`, r]));
    let fetchCost = 0;
    if (opts.fetch) {
      // 回抓是真花钱的：每次记一行 usage（营销数据集、source=eval、不挂信息源），月度与当日花费里看得到
      const api = this.glasser.client();
      const run = newRunId('evalugc');
      let seq = 0;
      for (const g of gold.filter((x) => !byId.has(x.id))) {
        const [platform, external_id] = [g.id.slice(0, g.id.indexOf(':')), g.id.slice(g.id.indexOf(':') + 1)];
        if (!isUgcPlatform(platform)) continue;
        const steps = singleSteps(platform, { external_id, url: g.url, author: '' });
        if (!steps.length) continue;
        let charge = 0, got = 0;
        try {
          const r = await runChain(api, steps);
          charge = r.charge;
          const p = parseSinglePost(platform, r.run.output);
          if (p) { byId.set(g.id, { platform, external_id, author: p.author, title: p.title, text: p.text, metrics: p.metrics }); got = 1; }
        } catch (e) { charge ||= e instanceof ChainError ? e.charge : 0; /* 回抓失败的算 missing，失败那几次的费用照记；解析抛错时 runChain 已经收的费用不能清零 */ }
        fetchCost += charge;
        await this.store.recordUsage({ provider: 'glasser', source: 'eval', brand: '', records: got, newRecords: 0, runId: `${run}:${++seq}`, costUsd: charge, dataset: 'marketing_ugc', sourceId: '' });
      }
    }
    const usable = gold.filter((g) => byId.has(g.id));
    const system = this.promptFile(file);
    const batch = opts.batch ?? 10;
    const pred = new Map<string, { relevant: boolean; format: string; replicable: boolean; risk: string; theme: string; hook_zh: string }>();
    let cost = 0, calls = 0;
    for (let i = 0; i < usable.length; i += batch) {
      const part = usable.slice(i, i + batch).map((g) => byId.get(g.id)!);
      const r = await this.llm.object(UgcLabelSchema, system, packUgc(part), { maxOutputTokens: ugcLabelTokens(part.length), task: `eval:${file}`, thinking: opts.effort ?? 'off', model: opts.model, provider: opts.provider });
      cost += r.usage.cost_usd; calls++;
      for (const it of r.value.items.filter(usableLabel)) pred.set(it.id, { relevant: it.relevant, format: it.format, replicable: it.replicable, risk: it.risk, theme: it.theme, hook_zh: it.hook_zh });
    }
    const judged = usable.filter((g) => pred.has(g.id));
    const rel = (g: GoldUgc) => g.relevant !== false;
    const offtopic = prf(judged.map((g) => [!rel(g), !pred.get(g.id)!.relevant] as [boolean, boolean]));
    const relOnes = judged.filter(rel);
    const falseOfftopic = relOnes.filter((g) => !pred.get(g.id)!.relevant).length;
    // 能否同款与风险只在标过它们的相关条目上算（相关性样本只标了 relevant）
    const scored = relOnes.filter((g) => g.replicable !== null && g.risk !== null);
    const rep = prf(scored.map((g) => [g.replicable!, pred.get(g.id)!.replicable] as [boolean, boolean]));
    const riskHit = scored.filter((g) => pred.get(g.id)!.risk === g.risk).length;
    const fmtOn = scored.filter((g) => g.format);
    const fmtHit = fmtOn.filter((g) => pred.get(g.id)!.format === g.format).length;
    const diffs = judged.filter((g) => { const p = pred.get(g.id)!; return p.relevant !== rel(g) || (rel(g) && g.replicable !== null && (p.replicable !== g.replicable || p.risk !== g.risk || (g.format && p.format !== g.format))); })
      .map((g) => ({ id: g.id, gold: { relevant: rel(g), format: g.format, replicable: g.replicable, risk: g.risk }, pred: pred.get(g.id), note: g.note ?? '' }));
    const summary = {
      prompt: file, model: this.llm.target(opts), effort: opts.effort ?? 'off', batch, n: judged.length, missing: gold.length - usable.length, no_prediction: usable.length - judged.length,
      offtopic, false_offtopic_rate: relOnes.length ? r3(falseOfftopic / relOnes.length) : null, false_offtopic: falseOfftopic, relevant_n: relOnes.length,
      replicable: rep, risk_accuracy: scored.length ? r3(riskHit / scored.length) : null, format_accuracy: fmtOn.length ? r3(fmtHit / fmtOn.length) : null, format_n: fmtOn.length,
      cost_usd: Math.round(cost * 1e5) / 1e5, fetch_cost_usd: Math.round(fetchCost * 1e5) / 1e5, calls, diffs: diffs.length,
    };
    const path = this.write(`ugc-${file}-${Date.now()}.json`, JSON.stringify({ summary, diffs, predictions: Object.fromEntries(pred) }, null, 2));
    return { ...summary, detail: path };
  }

  /**
   * 跑去重评测：每一对话题单独送一次，看提示词会不会把它们并起来。
   * 单独送是为了拿到干净的「该合 / 不该合」判断；线上一次送几百个，那是召回问题，不是判断问题。
   */
  async pairs(file: string, opts: { model?: string; provider?: ProviderName; effort?: LlmEffort; limit?: number } = {}) {
    const gold = this.read<GoldPair>('topic-pairs.jsonl').slice(0, opts.limit ?? 10_000);
    const ids = [...new Set(gold.flatMap((g) => [g.a, g.b]))];
    const rows = await this.db.query<Row>(`SELECT topic_id, kind, if(title_override != '', title_override, title) AS title, description, mention_count
      FROM ${this.db.database}.topics WHERE topic_id IN (${ids.map((i) => `'${esc(i)}'`).join(',')}) AND merged_into = ''`);
    const byId = new Map(rows.map((r) => [String(r.topic_id), r]));
    const template = this.promptFile(file);
    const results: { a: string; b: string; same: boolean; merged: boolean; note: string }[] = [];
    let cost = 0;
    for (const g of gold) {
      const a = byId.get(g.a), b = byId.get(g.b);
      if (!a || !b) continue;
      const items = [a, b].map((t) => ({ id: t.topic_id, title: t.title, description: String(t.description).slice(0, 120), count: Number(t.mention_count), products: [] }));
      const r = await this.llm.object(ConsolidateSchema, template.replace(/\{\{KIND\}\}/g, String(a.kind)), JSON.stringify(items), {
        maxOutputTokens: 8000, task: `eval:${file}`, thinking: opts.effort ?? 'off', model: opts.model, provider: opts.provider,
      });
      cost += r.usage.cost_usd;
      const merged = r.value.groups.some((grp) => grp.title.trim() && [grp.target, ...grp.members].includes(String(a.topic_id)) && [grp.target, ...grp.members].includes(String(b.topic_id)));
      results.push({ a: g.a, b: g.b, same: g.same, merged, note: `${a.title} | ${b.title}` });
    }
    const m = prf(results.map((r) => [r.same, r.merged] as [boolean, boolean]));
    const summary = { prompt: file, model: this.llm.target(opts), effort: opts.effort ?? 'off', n: results.length, pair: m, cost_usd: Math.round(cost * 1e5) / 1e5 };
    const path = this.write(`pairs-${file}-${Date.now()}.json`, JSON.stringify({ summary, results: results.filter((r) => r.same !== r.merged) }, null, 2));
    return { ...summary, detail: path };
  }

  /**
   * 跑去重复核评测：merge-checks.jsonl 里每一对是去重会提上来、代码交给模型复核的两个已成形话题。
   * 只有 same 且不 broader 才算「放行」；拿 same 字段与黄金集比。
   */
  async mergeChecks(opts: { model?: string; provider?: ProviderName; limit?: number } = {}) {
    const gold = this.read<GoldPair & { title?: string }>('merge-checks.jsonl').slice(0, opts.limit ?? 10_000);
    const results: { a: string; b: string; same: boolean; allowed: boolean; reason: string }[] = [];
    for (const g of gold) {
      const a = await this.topics.get(g.a), b = await this.topics.get(g.b);
      if (!a || !b) continue;
      const v = await this.topics.mergeCheck(b, a, g.title || a.title_override || a.title);
      results.push({ a: a.title_override || a.title, b: b.title_override || b.title, same: g.same, allowed: v.same && !v.broader, reason: v.reason });
    }
    const m = prf(results.map((r) => [r.same, r.allowed] as [boolean, boolean]));
    const summary = { model: this.llm.target(opts), n: results.length, missing: gold.length - results.length, pair: m };
    const path = this.write(`merge-checks-${Date.now()}.json`, JSON.stringify({ summary, results }, null, 2));
    return { ...summary, wrong: results.filter((r) => r.same !== r.allowed), detail: path };
  }

  /** 线上话题的碎片化程度：单条话题占比是聚类质量最直接的指标。 */
  async fragmentation(): Promise<{ topics: number; singletons: number; singleton_rate: number; p50: number; max: number }> {
    const r = await this.db.queryOne<Row>(`SELECT count() AS topics, countIf(c = 1) AS singletons, quantileExact(0.5)(c) AS p50, max(c) AS mx
      FROM (SELECT topic_id, count() AS c FROM ${this.db.database}.topic_assignments WHERE topic_id != '' GROUP BY topic_id)`);
    const topics = Number(r?.topics ?? 0), singletons = Number(r?.singletons ?? 0);
    return { topics, singletons, singleton_rate: topics ? r3(singletons / topics) : 0, p50: Number(r?.p50 ?? 0), max: Number(r?.mx ?? 0) };
  }
}
