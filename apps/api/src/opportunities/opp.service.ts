// 社区机会帖：采集（Reddit 版块内搜索）与模型判定。全部经 Glasser，按次实收记账到 opportunities。
// 费用闸门（sources/purse.service）：机会帖当天花到 opportunities_daily_usd、或当月花到 opportunities_monthly_usd 就停，采集、回补、判定共用。
// 只读、只出线索：不自动回复、不私信。口径见 docs/design/features/opportunities.md。
import { Injectable } from '@nestjs/common';
import { OPP_REQUESTERS, OPP_SCENARIOS, PROMPT_FILES, isReplyPolicy, oppQueries, type Source } from '@medo-radar/shared';
import { z } from 'zod';
import { ChainError, GlasserService, runChain, type GlasserApi, type Step } from '../collectors/glasser';
import { type Row } from '../clickhouse/clickhouse.service';
import { firstOf, newRunId } from '../common/util';
import { LlmService } from '../llm/llm.service';
import { isoOf } from '../marketing/ugc.store';
import { StoreService } from '../mentions/store.service';
import { BudgetStop, PurseService } from '../sources/purse.service';
import { SourceStateService } from '../sources/source-state.service';
import { StrategyService } from '../strategy/strategy.service';
import { TaskContext } from '../tasks/task-context';
import { OppStore, type OppLabel } from './opp.store';
import { oppPrefilter, oppSearchSteps, parseOppPosts, type OppPost } from './parse';

/** 一批送几条、一轮最多几批：和别的打标一样串行小批，magpie 的订阅额度与其他项目共用 */
export const OPP_JUDGE_BATCH = 10;
export const OPP_JUDGE_MAX_BATCHES = 20;
/**
 * 判定每批先占的预算。兜底模型每次约 $0.002（一批 10 条、输入约 1 万 token、输出约 2 千），一批最坏要试 3 次
 * （schema 不合原样重来、429 / 5xx 退避再试、换兜底），占 $0.01 才盖得住一批的最坏花费，不会在记账前放出超额。
 */
export const OPP_JUDGE_RESERVE_USD = 0.01;

const s = (n: number) => z.string().catch('').transform((x) => x.trim().slice(0, n));
const OppJudgeItemSchema = z.object({
  id: z.string(),
  qualified: z.boolean().catch(false),
  scenario: z.string().catch('other_site').transform((x) => ((OPP_SCENARIOS as readonly string[]).includes(x) ? x : 'other_site')),
  requester_type: z.string().catch('unknown').transform((x) => ((OPP_REQUESTERS as readonly string[]).includes(x) ? x : 'unknown')),
  industry: s(80).transform((x) => x || 'unknown'), region_hint: s(80).transform((x) => x || 'unknown'),
  asks_for_tool: z.boolean().catch(false), suspected_planted: z.boolean().catch(false),
  reply_angle_zh: s(160), summary_zh: s(120),
});
type OppJudgeItem = z.infer<typeof OppJudgeItemSchema>;
const BROKEN: OppJudgeItem = { id: '', qualified: false, scenario: 'other_site', requester_type: 'unknown', industry: 'unknown', region_hint: 'unknown', asks_for_tool: false, suspected_planted: false, reply_angle_zh: '', summary_zh: '' };
/** 坏掉的一条换成空 id 的占位，后面按 id 对不上丢掉；同一批其余的照收。 */
export const OppJudgeSchema = z.object({ items: z.array(OppJudgeItemSchema.catch(BROKEN)).catch([]).transform((xs) => xs.filter((x) => x.id)) });

/** 送模型的一批：线上判定与评测共用，评测比的才是同一份输入。 */
export function packOpps(rows: Row[], now = Date.now()): string {
  return JSON.stringify(rows.map((r) => ({
    id: `reddit:${r.external_id}`, community: String(r.community ?? ''), reply_policy: String(r.reply_policy ?? ''),
    age_days: isoOf(r.published_at) ? Math.max(0, Math.round(((now - Date.parse(isoOf(r.published_at))) / 86400_000) * 10) / 10) : null,
    title: String(r.title ?? '').slice(0, 300), text: String(r.text ?? '').slice(0, 2000),
  })));
}
export const oppJudgeTokens = (n: number) => Math.min(12000, 300 * n + 600);

type Ctx = { api: GlasserApi; run: string; seq: number; stopped: string };

@Injectable()
export class OppService {
  constructor(private readonly opp: OppStore, private readonly store: StoreService, private readonly strategy: StrategyService, private readonly glasser: GlasserService,
    private readonly sourceState: SourceStateService, private readonly purse: PurseService, private readonly llm: LlmService, private readonly tasks: TaskContext) {}
  /** 批间等待，测试里替换成不等。 */
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  /** 判定的写入时间（测试替换） */
  clock = (): Date => new Date();

  /** 调一次 Glasser 并记一行 usage（记完账再放掉占位）。花费闸门到了抛 BudgetStop；服务商失败时失败那几次的费用照记。 */
  private async call(c: Ctx, steps: Step[], action: string, sourceId: string, handle: (out: unknown) => Promise<[number, number]>): Promise<void> {
    let release: () => void;
    try { release = await this.purse.reserve('opportunities'); } catch (e) { if (e instanceof BudgetStop) c.stopped ||= e.message; throw e; }
    let charge = 0, counts: [number, number] = [0, 0], err: Error | undefined;
    try {
      try {
        const r = await runChain(c.api, steps);
        charge = r.charge;
        counts = await handle(r.run.output);
      } catch (e) { err = e as Error; charge ||= e instanceof ChainError ? e.charge : 0; }
      await this.store.recordUsage({ provider: 'glasser', source: action, brand: '', records: counts[0], newRecords: counts[1], runId: `${c.run}:${++c.seq}`, costUsd: charge, dataset: 'opportunities', sourceId });
    } finally { release(); }
    if (err) throw err;
  }

  /**
   * 一轮采集：每个版块 × 每个短语一次版块内搜索（按新排序），按帖子 id 去重、本地锚点粗筛后入库。
   * 回看按源记：一个源还没回看过（上线第一轮、新加的版块），这一轮对它的每个短语取一次 timeframe=month 的最新一页（不翻页），
   * 这个源跑完（没有整体失败、没被闸门拦在半路）才记成回看过；之后每轮看近一周。回看同样过花费闸门。
   */
  async collect(opts: { api?: GlasserApi; now?: Date; force?: boolean; backfill?: boolean } = {}): Promise<Record<string, unknown>> {
    const now = opts.now ?? new Date();
    const c: Ctx = { api: opts.api ?? this.glasser.client(), run: newRunId('opp'), seq: 0, stopped: '' };
    const plan = await this.sourceState.plan(await this.strategy.sources('opportunities'), now, opts.force);
    const state = await this.store.getState<{ at?: string; done?: string[] }>('opp', 'backfill', {});
    const done = new Set(Array.isArray(state.done) ? state.done : []);
    /** 按源记回看：没回看过的源（新加的版块也一样）这一轮用 month，其余用 week */
    const frameOf = (id: string): 'week' | 'month' => (opts.backfill || !done.has(id) ? 'month' : 'week');
    const out: Record<string, unknown> = { run: c.run };
    if (Object.keys(plan.skipped).length) out.skipped = plan.skipped;
    const seen = new Set<string>();
    const res: Record<string, unknown> = {};
    const backfilled: string[] = [];
    for (const src of plan.run) {
      const timeframe = frameOf(src.id);
      const r = await this.collectSource(c, src, timeframe, seen, now);
      res[src.id] = r;
      // 这个源跑完了（没有整体失败、没被闸门拦在半路）才算回看过；只有部分短语失败的也算，失败的那几个短语不再补回看（设计文档「已知限制」）
      if (timeframe === 'month' && r && typeof r === 'object' && !('error' in r) && !('stopped' in r)) backfilled.push(src.id);
      if (c.stopped) break;
    }
    out.sources = res;
    if (backfilled.length) {
      await this.store.setState('opp', 'backfill', { at: now.toISOString(), done: [...new Set([...done, ...backfilled])] });
      out.backfilled = backfilled;
    }
    out.stopped = c.stopped || undefined;
    return out;
  }

  private async collectSource(c: Ctx, s: Source, timeframe: 'week' | 'month', seen: Set<string>, now: Date): Promise<unknown> {
    const sub = String(s.params.subreddit ?? '').replace(/^\/?r\//, '');
    const policy = s.params.reply_policy, queries = oppQueries(s.params.queries);
    if (!sub || !isReplyPolicy(policy) || !queries.length) return { error: '缺 subreddit、queries 或 reply_policy' };
    const r = { got: 0, kept: 0, new: 0, dup: 0, no_anchor: 0, no_must: 0, failed_queries: [] as string[] };
    let ok = 0;
    for (const q of queries) {
      try {
        await this.call(c, oppSearchSteps(sub, q, timeframe), 'opp_search', s.id, async (output) => {
          const posts = parseOppPosts(output, sub);
          const keep: OppPost[] = [];
          for (const p of posts) {
            if (seen.has(p.external_id)) { r.dup++; continue; }
            seen.add(p.external_id);
            const why = oppPrefilter(p, s.params.must);
            if (why) { r[why]++; continue; }
            keep.push(p);
          }
          const fresh = await this.opp.saveItems(keep, { source_id: s.id, reply_policy: policy, query: q, run: c.run }, now);
          r.got += posts.length; r.kept += keep.length; r.new += fresh;
          return [posts.length, fresh];
        });
        ok++;
      } catch (e) {
        if (e instanceof BudgetStop) return ok ? { ...r, stopped: e.message } : `skipped: ${e.message}`;
        r.failed_queries.push(`${q}: ${(e as Error).message.slice(0, 120)}`);
      }
    }
    // 一个短语都没成功才算这个源这一轮失败（信源状态按它记连续失败）
    if (!ok) return { error: r.failed_queries[0] ?? '全部失败' };
    return r.failed_queries.length ? r : { ...r, failed_queries: undefined };
  }

  /**
   * 判定：还没判的（或旧版提示词判的、还在 7 天内的）帖子送模型。每批先向机会帖花费闸门占额度，占位等模型费记进 usage（任务收尾）再放；这批模型费是 0 就马上放。
   * 一批的返回一条都对不上就抛错：任务记失败、这一轮停下，不带着坏掉的提示词或模型把整轮跑空。
   */
  async judge(maxBatches = OPP_JUDGE_MAX_BATCHES, now = new Date()): Promise<Record<string, unknown>> {
    const version = PROMPT_FILES.opp_judge;
    const todo = await this.opp.pending(version, maxBatches * OPP_JUDGE_BATCH);
    const system = await this.strategy.prompt('opp_judge');
    let done = 0, batches = 0, missed = 0, qualified = 0, stopped = '';
    const held: (() => void)[] = [];
    try {
      for (let i = 0; i < todo.length; i += OPP_JUDGE_BATCH, batches++) {
        try { held.push(await this.purse.reserve('opportunities', OPP_JUDGE_RESERVE_USD)); } catch (e) { if (e instanceof BudgetStop) { stopped = e.message; break; } throw e; }
        const batch = todo.slice(i, i + OPP_JUDGE_BATCH);
        const r = await this.llm.object(OppJudgeSchema, system, packOpps(batch, now.getTime()), { maxOutputTokens: oppJudgeTokens(batch.length), task: 'opp_judge', thinking: 'off' });
        // 这一批没花钱（订阅制模型记 0）就马上放占位：没有要等着记进 usage 的费用，留到收尾只会让一轮里占位越积越多，把日预算白白占满
        if (r.usage.cost_usd === 0) held.pop()?.();
        const want = new Set(batch.map((b) => `reddit:${b.external_id}`));
        const rows: OppLabel[] = r.value.items.filter(firstOf(want)).map((x) => ({
          platform: 'reddit', external_id: x.id.slice('reddit:'.length), qualified: x.qualified && x.requester_type !== 'vendor' ? 1 : 0, scenario: x.scenario, requester_type: x.requester_type,
          industry: x.industry, region_hint: x.region_hint, asks_for_tool: x.asks_for_tool ? 1 : 0, suspected_planted: x.suspected_planted ? 1 : 0,
          reply_angle_zh: x.reply_angle_zh, summary_zh: x.summary_zh, model: r.usage.model, prompt_version: version,
        }));
        if (!rows.length) throw new Error(`第 ${batches + 1} 批 ${want.size} 条的返回一条都对不上（已判 ${done} 条），本轮停止`);
        missed += want.size - rows.length;
        // 判定时间按每批的写入时刻记，不用任务开始的 now：增量接口按 (判定时间, id) 翻页，一轮里各批同一个时间会让游标之后写入、id 更小的批次永远翻不到
        await this.opp.upsertLabels(rows, this.clock());
        done += rows.length; qualified += rows.filter((x) => x.qualified).length;
        if (i + OPP_JUDGE_BATCH < todo.length) await this.sleep(2000);
      }
    } finally { for (const h of held) this.tasks.releaseAfterUsage(h); }
    return { todo: todo.length, judged: done, qualified, missed, batches, ...(stopped ? { stopped } : {}) };
  }

  /** 试抓一个机会帖信息源的第一个短语（不写库），花费照记。 */
  async sample(s: Source, cap = 10, api?: GlasserApi): Promise<OppPost[]> {
    const c: Ctx = { api: api ?? this.glasser.client(), run: newRunId('oppsample'), seq: 0, stopped: '' };
    const sub = String(s.params.subreddit ?? '').replace(/^\/?r\//, ''), q = oppQueries(s.params.queries)[0];
    if (!sub || !q) return [];
    let posts: OppPost[] = [];
    await this.call(c, oppSearchSteps(sub, q, 'week'), 'sample', s.id, async (out) => { posts = parseOppPosts(out, sub).slice(0, cap); return [posts.length, 0]; });
    return posts;
  }
}
