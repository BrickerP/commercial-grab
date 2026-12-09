// 营销爆款的判定与整理：挑爆款送模型打营销标签、对标账号升降级与提案、主题词收紧与扩张提案、每日精选。
// 扩张（加对标账号、加主题词）要花钱，写成提案等人批；收紧（降频、移除、停零产出的主题词）自己做，可在策略版本里回滚。
import { Injectable, Logger } from '@nestjs/common';
import {
  CREATOR_PROPOSALS_PER_DAY, PROMPT_FILES, UGC_FORMATS, UGC_PLATFORM_LABEL, UGC_RISKS, UGC_THEME_IDLE_DAYS, isCandidate, isUgcPlatform, nextCreatorStatus, selectHits, ugcScore, velocityOf,
  type Change, type CreatorStatus, type UgcPlatform,
} from '@medo-radar/shared';
import { z } from 'zod';
import { firstOf } from '../common/util';
import { EFFORT_MID, LlmService } from '../llm/llm.service';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';
import { TaskContext } from '../tasks/task-context';
import { BudgetStop, UgcCollectService } from './ugc-collect.service';
import { CREATOR_PLATFORMS } from './normalize';
import { UgcStore, isoOf, metricsOf } from './ugc.store';

/** 算爆款时看近几天发布的内容 */
export const HIT_WINDOW_DAYS = 7;
/** 一批送几条、一轮最多几批：和产品情报打标一样串行小批 */
export const UGC_LABEL_BATCH = 10;
export const UGC_LABEL_MAX_BATCHES = 30;
/** 候选作者每天最多抓几个算基线（每个一次请求）；抓过的（不管成败）几天内不重抓 */
export const BASELINE_PER_DAY = 30;
export const BASELINE_RETRY_DAYS = 7;
/** 每日精选：前多少条、每个平台最多几条、每个作者最多几条，只看近多少小时发布的 */
export const PICKS_TOP = 20;
export const PICKS_PER_PLATFORM = 6;
export const PICKS_PER_AUTHOR = 2;
export const PICKS_WINDOW_HOURS = 48;
/** 一个主题短语近 7 天出现这么多次、又不在任何主题词里，就提议加成主题词；每天最多提几个 */
export const THEME_PROPOSE_MIN = 3;
export const THEME_PROPOSE_PER_DAY = 3;
/** 同一个提案被驳回或过期后，多少天内不再提 */
export const REPROPOSE_DAYS = 14;
/** 自动停过的主题词多少天内不再自动停 */
export const THEME_MUTE_COOLDOWN_DAYS = 30;

const s = (n: number) => z.string().catch('').transform((x) => x.slice(0, n));
const UgcLabelItemSchema = z.object({
  id: z.string(),
  // 没给或给错的不收（见 usableLabel），下一轮重打；不默认成相关，否则坏掉的返回会把无关内容放回榜单
  relevant: z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]).optional().catch(undefined),
  format: z.string().catch('其他').transform((x) => ((UGC_FORMATS as readonly string[]).includes(x) ? x : '其他')),
  hook: s(200), hook_zh: s(80), theme: s(60).transform((x) => x.toLowerCase().trim()),
  replicable: z.boolean().catch(false), replicate_how: s(200),
  risk: z.string().catch('none').transform((x) => ((UGC_RISKS as readonly string[]).includes(x) ? x : 'none')),
  fit_platforms: z.array(z.string()).catch([]).transform((xs) => xs.filter((x) => isUgcPlatform(x) || x === 'reddit').slice(0, 3)),
  summary_zh: s(120),
});
type UgcLabelItem = z.infer<typeof UgcLabelItemSchema>;
/** 坏掉的一条（不是对象、没有 id）换成空 id 的占位，后面按 id 对不上丢掉；同一批其余的照收，不会因为一条坏了整批作废。 */
const BROKEN_ITEM: UgcLabelItem = { id: '', relevant: undefined, format: '其他', hook: '', hook_zh: '', theme: '', replicable: false, replicate_how: '', risk: 'none', fit_platforms: [], summary_zh: '' };
export const UgcLabelSchema = z.object({
  items: z.array(UgcLabelItemSchema.catch(BROKEN_ITEM)).catch([]).transform((xs) => xs.filter((x) => x.id)),
});
/**
 * 一条返回能不能用：要判了相关性，钩子、概括、主题至少有一项。模型偶尔整批只回 id 或字段名写错，
 * 解析出来全是默认值（2026-12-08 线上一批 10 条坏了 9 条）；这种不写库，算漏打，下一轮再打。
 */
export const usableLabel = (x: UgcLabelItem): x is UgcLabelItem & { relevant: boolean } => x.relevant !== undefined && !!(x.hook_zh || x.summary_zh || x.theme);
/** 营销打标每批先占的预算（模型兜底时每批约 $0.002）：和采集共用营销的日预算与月上限。 */
export const UGC_LABEL_RESERVE_USD = 0.003;

const DAY = 86400_000;

/** 送模型的一批：线上打标与评测共用，评测比的才是同一份输入。 */
export function packUgc(items: Record<string, unknown>[]): string {
  return JSON.stringify(items.map((it) => ({
    id: `${it.platform}:${it.external_id}`, platform: it.platform, author: String(it.author ?? '').slice(0, 40), title: String(it.title ?? '').slice(0, 200), text: String(it.text ?? '').slice(0, 1000),
    engagement: Object.fromEntries(Object.entries(metricsOf(it.metrics)).filter(([, v]) => v)),
  })));
}
/** 营销打标开中档思考，思考与正文共用输出额度：每条约 400 token 正文，另留 4000 给思考。 */
export const ugcLabelTokens = (n: number) => Math.min(32000, 400 * n + 4000);

/** 每日精选按北京日期存：UTC 23:50 生成的是北京第二天早上那一份。 */
export const picksDay = (now: Date): string => new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);

@Injectable()
export class UgcCurateService {
  private readonly log = new Logger('ugc');
  constructor(private readonly ugc: UgcStore, private readonly store: StoreService, private readonly llm: LlmService, private readonly strategy: StrategyService, private readonly collect: UgcCollectService,
    private readonly tasks: TaskContext) {}
  /** 批间等待，测试里替换成不等。 */
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  /** 近 7 天里哪些算爆款：平台内互动前 30% 或达到作者基线 3 倍（规则在 shared 的 selectHits）。 */
  async hits(): Promise<{ hits: Set<string>; rows: Awaited<ReturnType<UgcStore['recent']>> }> {
    const rows = await this.ugc.recent(HIT_WINDOW_DAYS);
    return { hits: selectHits(rows.map((r) => ({ key: `${r.platform}:${r.external_id}`, platform: r.platform, engagement: r.engagement, baseline: r.baseline }))), rows };
  }

  /**
   * 待打标：算爆款了、但还没打营销标签，或者标签是旧版提示词打的，互动高的在前。
   * 打过标的不管现在还在不在前 30% 都按新版重打：榜单按「有标签」显示，掉出前 30% 的旧标签不重打就一直按旧口径（比如没判相关性）出现。
   */
  async pending() {
    const { hits, rows } = await this.hits();
    return { hits, todo: rows.filter((r) => (hits.has(`${r.platform}:${r.external_id}`) || r.labeled) && (r.prompt_version !== PROMPT_FILES.ugc_label || r.empty_label)).sort((a, b) => b.engagement - a.engagement) };
  }

  /**
   * 给还没打营销标签（或标签是旧版提示词打的、或是解析出来什么都没有的空标签）的爆款打标。模型费记在 marketing_ugc（任务种类属于营销），
   * 每批先向营销花费闸门占额度，到了日预算或月上限就停、输出写明原因。
   * 一批的返回一条都对不上（id 全错、或整批解析不出来）就抛错：任务记失败、这一轮停下，不带着坏掉的提示词或模型把整轮跑空。
   */
  async label(maxBatches = UGC_LABEL_MAX_BATCHES): Promise<Record<string, unknown>> {
    const version = PROMPT_FILES.ugc_label;
    const { hits, todo } = await this.pending();
    const system = await this.strategy.prompt('ugc_label');
    let done = 0, batches = 0, missed = 0, stopped = '';
    const held: (() => void)[] = [];   // 占位留到模型费记进 usage 之后（任务收尾时）再放，见 TaskContext.releaseAfterUsage
    try {
      for (let i = 0; i < todo.length && batches < maxBatches; i += UGC_LABEL_BATCH, batches++) {
        try { held.push(await this.collect.reserve(UGC_LABEL_RESERVE_USD)); } catch (e) { if (e instanceof BudgetStop) { stopped = e.message; break; } throw e; }
        const batch = todo.slice(i, i + UGC_LABEL_BATCH);
        const items = await this.ugc.items(batch);
        const r = await this.llm.object(UgcLabelSchema, system, packUgc(items), { maxOutputTokens: ugcLabelTokens(batch.length), task: 'ugc_label', thinking: EFFORT_MID });
        if (r.usage.cost_usd === 0) held.pop()?.();   // 没花钱就马上放占位，见 OppService.judge
        const want = new Set(batch.map((b) => `${b.platform}:${b.external_id}`));
        const out = r.value.items.filter(usableLabel).filter(firstOf(want)).map((x) => {
          const [platform, ...rest] = x.id.split(':');
          const { id: _id, ...fields } = x;
          return { platform, external_id: rest.join(':'), ...fields, relevant: x.relevant ? 1 : 0, replicable: x.replicable ? 1 : 0, model: r.usage.model, prompt_version: version };
        });
        if (!out.length) throw new Error(`第 ${batches + 1} 批 ${want.size} 条的返回一条都对不上（已打 ${done} 条），本轮停止`);
        missed += want.size - out.length;
        await this.ugc.upsertLabels(out);
        done += out.length;
        if (i + UGC_LABEL_BATCH < todo.length) await this.sleep(2000);
      }
    } finally { for (const r of held) this.tasks.releaseAfterUsage(r); }
    return { hits: hits.size, todo: todo.length, labeled: done, missed, batches, ...(stopped ? { stopped } : {}) };
  }

  /**
   * 对标账号：
   * 1. 按近 30 天的爆款给作者计数，够条件的进候选（isCandidate）；
   * 2. 候选抓一次最近一页算基线（每天最多 BASELINE_PER_DAY 个）；
   * 3. 策略里 ugc_creator 信息源的启用状态同步到账号状态（人批了提案就是跟踪，人停了就是移除）；
   * 4. 跟踪 / 降频账号按 nextCreatorStatus 收紧，移除的顺手停掉信息源；
   * 5. 有基线的候选按「命中次数、最佳一条相对基线的倍数」排序，每天最多提 CREATOR_PROPOSALS_PER_DAY 个「开始跟踪」的提案，等人批。
   */
  async creators(now = new Date()): Promise<Record<string, unknown>> {
    const authors = hitAuthors(await this.ugc.recent(30));
    const all = await this.ugc.creators();
    const byKey = new Map(all.map((c) => [`${c.platform}:${c.handle}`, c]));
    const out = { new_candidates: 0, baselines: 0, synced: 0, slowed: 0, removed: 0, restored: 0, proposals: 0, stopped: '' };

    // 1. 命中计数与新候选
    for (const a of authors) {
      const key = `${a.platform}:${a.author}`;
      const prev = byKey.get(key);
      const patch = { platform: a.platform, handle: a.author, hits_30d: Number(a.hits), last_hit_at: isoOf(a.last_hit), author_id: a.author_id || prev?.author_id, display_name: a.author_name || prev?.display_name, followers: Number(a.followers) || prev?.followers || 0 };
      if (prev) { if (prev.hits_30d !== patch.hits_30d || prev.last_hit_at !== patch.last_hit_at) await this.ugc.saveCreator(patch, prev); continue; }
      if (!isCandidate({ hits30d: Number(a.hits), bestEngagement: Number(a.best), baseline: undefined })) continue;
      await this.ugc.saveCreator({ ...patch, status: 'candidate', origin: Number(a.via_quote) ? 'quote_chain' : 'discovered', first_seen: now.toISOString() });
      out.new_candidates++;
    }

    // 近 30 天没再进爆款的作者：命中数清零（否则只会涨不会落，过期的候选会被反复提案）
    const seen = new Set(authors.map((a) => `${a.platform}:${a.author}`));
    for (const c of all) if (c.hits_30d > 0 && !seen.has(`${c.platform}:${c.handle}`)) await this.ugc.saveCreator({ platform: c.platform, handle: c.handle, hits_30d: 0 }, c);

    // 2. 候选算基线：只给近 30 天还有命中的候选抓（命中清零的不会再被提案，抓了白花）；
    //    抓过的不管成败都记 baseline_at，BASELINE_RETRY_DAYS 天内不重抓，抓不到或抓回空页的账号不会每天重复花钱
    const fresh = new Map((await this.ugc.creators()).map((c) => [`${c.platform}:${c.handle}`, c]));
    const needBase = [...fresh.values()].filter((c) => c.status === 'candidate' && c.hits_30d > 0 && !(c.baseline > 0) && isUgcPlatform(c.platform) && CREATOR_PLATFORMS.includes(c.platform as UgcPlatform)
      && !(c.baseline_at && now.getTime() - Date.parse(c.baseline_at) < BASELINE_RETRY_DAYS * DAY)).slice(0, BASELINE_PER_DAY);
    if (needBase.length) {
      const ctx = this.collect.newCtx();
      for (const c of needBase) {
        try {
          const b = await this.collect.baselineOf(c.platform as UgcPlatform, c.handle, ctx);
          if (b) { await this.ugc.saveCreator({ platform: c.platform, handle: c.handle, baseline: b.baseline, baseline_at: now.toISOString(), followers: b.followers || c.followers, display_name: b.name || c.display_name, author_id: b.author_id || c.author_id }, c); out.baselines++; }
          else await this.ugc.saveCreator({ platform: c.platform, handle: c.handle, baseline_at: now.toISOString() }, c);
        } catch (e) {
          if (e instanceof BudgetStop) { out.stopped = e.message; break; }
          await this.ugc.saveCreator({ platform: c.platform, handle: c.handle, baseline_at: now.toISOString() }, c);
        }
      }
    }

    // 3. 策略里的 ugc_creator 源 ↔ 账号状态
    const strat = await this.strategy.get();
    const srcOf = new Map(strat.sources.filter((x) => x.type === 'ugc_creator').map((x) => [`${x.params.platform}:${String(x.params.handle ?? '').toLowerCase().replace(/^@/, '')}`, x]));
    const cur = new Map((await this.ugc.creators()).map((c) => [`${c.platform}:${c.handle}`, c]));
    for (const [key, src] of srcOf) {
      const c = cur.get(key);
      const [platform, handle] = key.split(':');
      if (src.enabled && (!c || c.status === 'candidate' || c.status === 'removed')) {
        // 第一次建档时带上名单里审过的资料（显示名、粉丝），页面不用等第一轮采集
        const seeded = c ? {} : { display_name: src.params.display || '', followers: Number(src.params.followers) || 0 };
        await this.ugc.saveCreator({ platform, handle, status: 'tracked', first_seen: c?.first_seen || now.toISOString(), tracked_at: now.toISOString(), slowed_at: '', origin: c?.origin || src.params.origin || 'seed', category: c?.category || src.params.category || '', ...seeded }, c);
        out.synced++;
      } else if (!src.enabled && c && (c.status === 'tracked' || c.status === 'slowed')) {
        await this.ugc.saveCreator({ platform, handle, status: 'removed' }, c); out.synced++;
      }
    }

    // 4. 收紧
    const toDisable: Change[] = [];
    for (const c of await this.ugc.creators(`status_ IN ('tracked', 'slowed')`)) {
      const since = c.tracked_at || c.first_seen;
      const next: CreatorStatus = nextCreatorStatus({ status: c.status, lastHitAt: c.last_hit_at || undefined, since, slowedAt: c.slowed_at || undefined }, now);
      if (next === c.status) continue;
      await this.ugc.saveCreator({ platform: c.platform, handle: c.handle, status: next, slowed_at: next === 'slowed' ? now.toISOString() : c.slowed_at, ...(next === 'tracked' ? { tracked_at: now.toISOString() } : {}) }, c);
      if (next === 'slowed') out.slowed++;
      if (next === 'tracked') out.restored++;
      if (next === 'removed') {
        out.removed++;
        const src = srcOf.get(`${c.platform}:${c.handle}`);
        if (src?.enabled) toDisable.push({ key: 'sources', op: 'update', id: src.id, field: 'enabled', value: false });
      }
    }
    if (toDisable.length) await this.strategy.applyChanges(toDisable, 'system:ugc-creators', `对标账号降频后 30 天仍没有爆款，停止跟踪 ${toDisable.length} 个`).catch((e) => this.log.warn(`停用对标账号失败: ${(e as Error).message}`));

    // 5. 提案：候选 → 跟踪
    out.proposals = await this.proposeCreators(srcOf, now);
    return out;
  }

  private async proposeCreators(srcOf: Map<string, unknown>, now: Date): Promise<number> {
    const proposed = await this.store.getState<Record<string, string>>('ugc_proposed', 'creators', {});
    const recent = (k: string) => proposed[k] && now.getTime() - Date.parse(proposed[k]) < REPROPOSE_DAYS * DAY;
    const cands = (await this.ugc.creators(`status_ = 'candidate'`)).filter((c) => c.baseline > 0 && c.hits_30d > 0 && !srcOf.has(`${c.platform}:${c.handle}`) && !recent(`${c.platform}:${c.handle}`))
      .sort((a, b) => b.hits_30d - a.hits_30d || b.followers - a.followers).slice(0, CREATOR_PROPOSALS_PER_DAY);
    let n = 0;
    for (const c of cands) {
      const label = UGC_PLATFORM_LABEL[c.platform as UgcPlatform] ?? c.platform;
      try {
        await this.strategy.createProposal({
          title: `开始跟踪对标账号 ${label} @${c.handle}`,
          reason: `近 30 天有 ${c.hits_30d} 条内容进了爆款，平时（近 20 条中位数）互动约 ${Math.round(c.baseline)}。跟踪后每天抓一次主页，按次计费。`,
          evidence: `- 平台：${label}\n- 账号：@${c.handle}（${c.display_name || '无显示名'}），粉丝 ${c.followers}\n- 来源：${c.origin}\n- 最近一次爆款：${c.last_hit_at.slice(0, 10)}`,
          changes: [{ key: 'sources', op: 'add', value: { type: 'ugc_creator', dataset: 'marketing_ugc', name: `营销对标 ${label} @${c.handle}`, params: { platform: c.platform, handle: c.handle, origin: c.origin }, schedule: 'daily', note: c.display_name } }],
        }, 'agent:ugc-review');
        proposed[`${c.platform}:${c.handle}`] = now.toISOString();
        n++;
      } catch (e) { this.log.warn(`对标账号提案失败 @${c.handle}: ${(e as Error).message}`); }
    }
    if (n) await this.store.setState('ugc_proposed', 'creators', proposed);
    return n;
  }

  /**
   * 主题词：加了满 14 天、近 14 天一条爆款都没有的主题搜索源自动停（一次策略版本，可回滚）；
   * 近 7 天爆款里出现 THEME_PROPOSE_MIN 次以上、却不在任何主题词里的主题短语，提议加成 X 主题搜索，等人批。
   */
  async themes(now = new Date()): Promise<Record<string, unknown>> {
    const d = this.ugc.d;
    const strat = await this.strategy.get();
    const themeSrc = strat.sources.filter((x) => x.dataset === 'marketing_ugc' && x.type === 'ugc_search');
    const hitBySrc = new Map((await this.ugc.db.query<{ source_id: string; n: number }>(`
      SELECT i.source_id AS source_id, count() AS n FROM (SELECT source_id, platform, external_id FROM ${d}.ugc_items FINAL WHERE fetched_at >= now() - INTERVAL ${UGC_THEME_IDLE_DAYS} DAY AND source_id != '') AS i
      INNER JOIN ${this.ugc.hitKeysSql()} AS l ON l.platform = i.platform AND l.external_id = i.external_id GROUP BY source_id`)).map((r) => [String(r.source_id), Number(r.n)]));
    // 「跑满 14 天」按这个源第一次真正采集（usage 里最早一行）算，不按 added_at：出厂源的 added_at 是写死的日期，上线晚于它时会还没攒数据就被停。
    // 试抓（sample）与评测（eval）不算采集：加源前试抓过一次，不能让它提前开始计时
    const firstRun = new Map((await this.ugc.db.query<{ source_id: string; first: string }>(`
      SELECT source_id, min(ran_at) AS first FROM ${d}.usage WHERE dataset = 'marketing_ugc' AND source_id != '' AND source NOT IN ('sample', 'eval') GROUP BY source_id`)).map((r) => [String(r.source_id), Date.parse(isoOf(r.first))]));
    // 停过的源 30 天内不再自动停：人重新启用就是裁决（同产品情报的 MUTE_COOLDOWN_DAYS）
    const muted = await this.store.getState<Record<string, string>>('ugc_theme_mute', 'log', {});
    const cooling = (id: string) => muted[id] && now.getTime() - Date.parse(muted[id]) < THEME_MUTE_COOLDOWN_DAYS * DAY;
    const idle = themeSrc.filter((x) => x.enabled && !cooling(x.id) && (firstRun.get(x.id) ?? Infinity) <= now.getTime() - UGC_THEME_IDLE_DAYS * DAY && !hitBySrc.get(x.id)).slice(0, 3);
    if (idle.length) {
      try {
        await this.strategy.applyChanges(idle.map((x) => ({ key: 'sources', op: 'update', id: x.id, field: 'enabled', value: false })), 'system:ugc-themes',
          `近 ${UGC_THEME_IDLE_DAYS} 天没有爆款，停掉主题搜索：${idle.map((x) => x.name).join('；')}`.slice(0, 480));
        const keep = Object.fromEntries(Object.entries(muted).filter(([id]) => cooling(id)));
        await this.store.setState('ugc_theme_mute', 'log', { ...keep, ...Object.fromEntries(idle.map((x) => [x.id, now.toISOString()])) });
      } catch (e) { this.log.warn(`停主题词失败: ${(e as Error).message}`); }
    }

    const proposed = await this.store.getState<Record<string, string>>('ugc_proposed', 'themes', {});
    const covered = themeSrc.map((x) => String(x.params.query ?? '').toLowerCase());
    const top = await this.ugc.db.query<{ theme: string; n: number }>(`SELECT theme, count() AS n FROM ${this.ugc.labelsSql()} AS l WHERE theme != '' AND relevant = 1 AND labeled_last >= now() - INTERVAL 7 DAY GROUP BY theme HAVING n >= ${THEME_PROPOSE_MIN} ORDER BY n DESC LIMIT 20`);
    let n = 0;
    for (const t of top) {
      const theme = String(t.theme);
      if (n >= THEME_PROPOSE_PER_DAY || covered.some((q) => q.includes(theme)) || (proposed[theme] && now.getTime() - Date.parse(proposed[theme]) < REPROPOSE_DAYS * DAY)) continue;
      try {
        await this.strategy.createProposal({
          title: `加营销主题词「${theme}」`, reason: `近 7 天的爆款里有 ${t.n} 条主题是「${theme}」，现有主题词都没覆盖。先在 X 上按点赞门槛搜，每天两轮，按次计费。`,
          evidence: `模型给爆款打的主题短语，近 7 天出现 ${t.n} 次。`,
          changes: [{ key: 'sources', op: 'add', value: { type: 'ugc_search', dataset: 'marketing_ugc', name: `营销主题 X · ${theme}`, params: { platform: 'x', query: `"${theme}"` }, schedule: 'daily' } }],
        }, 'agent:ugc-review');
        proposed[theme] = now.toISOString();
        n++;
      } catch (e) { this.log.warn(`主题词提案失败 ${theme}: ${(e as Error).message}`); }
    }
    if (n) await this.store.setState('ugc_proposed', 'themes', proposed);
    return { idle_disabled: idle.map((x) => x.id), proposals: n };
  }

  /** 每日精选：近 48 小时发布的爆款（打过营销标签、判为相关）按 UGC 分排序，每个平台、每个作者有上限，取前 20 条，按北京时间的日期存档。 */
  /** 这一刻对应的精选日期（北京日期）已经出过精选就返回它，没出过返回 null（出过但 0 条也算出过）。 */
  async picksBuilt(now = new Date()): Promise<string | null> {
    const day = picksDay(now);
    return (await this.ugc.hasPicks(day)) ? day : null;
  }

  async picks(now = new Date()): Promise<Record<string, unknown>> {
    const day = picksDay(now);
    const d = this.ugc.d;
    const rows = (await this.ugc.recent(3, `AND published_at >= now() - INTERVAL ${PICKS_WINDOW_HOURS} HOUR`)).filter((r) => r.hit);
    if (!rows.length) { await this.ugc.savePicks(day, []); return { day, picks: 0 }; }
    const snaps = await this.ugc.db.query<{ platform: string; external_id: string; ats: string[]; ms: Record<string, number>[] }>(`
      SELECT platform, external_id, groupArray(taken_at) AS ats, groupArray(metrics) AS ms FROM (SELECT * FROM ${d}.ugc_snapshots WHERE taken_at >= now() - INTERVAL 4 DAY ORDER BY taken_at) GROUP BY platform, external_id`);
    // groupArray 不保证顺序：在这里按时间排好再算增速
    const velOf = new Map(snaps.map((x) => [`${x.platform}:${x.external_id}`, velocityOf(x.ats.map((at, i) => ({ at: isoOf(at), metrics: metricsOf(x.ms[i]) })).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)))]));
    const scored = rows.map((r) => {
      const v = velOf.get(`${r.platform}:${r.external_id}`) ?? 0;
      return { ...r, velocity: v, score: ugcScore({ metrics: r.metrics, followers: r.author_followers, baseline: r.baseline, velocity: v }) };
    }).sort((a, b) => b.score - a.score);
    const perPlatform = new Map<string, number>(), perAuthor = new Map<string, number>();
    const picked: typeof scored = [];
    for (const r of scored) {
      if (picked.length >= PICKS_TOP) break;
      const ak = `${r.platform}:${r.author}`;
      if ((perPlatform.get(r.platform) ?? 0) >= PICKS_PER_PLATFORM || (perAuthor.get(ak) ?? 0) >= PICKS_PER_AUTHOR) continue;
      perPlatform.set(r.platform, (perPlatform.get(r.platform) ?? 0) + 1); perAuthor.set(ak, (perAuthor.get(ak) ?? 0) + 1);
      picked.push(r);
    }
    await this.ugc.savePicks(day, picked.map((r) => ({ platform: r.platform, external_id: r.external_id, score: r.score, reason: pickReason(r) })));
    return { day, candidates: rows.length, picks: picked.length };
  }
}

/** 近 30 天的爆款（打过营销标签、判为相关）按作者聚合：命中次数、最佳一条的互动量、最近一次命中、是否经引用溯源发现。 */
export function hitAuthors(rows: { platform: string; author: string; author_id: string; author_name: string; author_followers: number; published_at: string; discovery: string; engagement: number; hit: boolean }[]) {
  const m = new Map<string, { platform: string; author: string; author_id: string; author_name: string; followers: number; hits: number; best: number; last_hit: string; via_quote: number }>();
  for (const r of rows) {
    if (!r.hit || !r.author) continue;
    const k = `${r.platform}:${r.author}`;
    const a = m.get(k) ?? { platform: r.platform, author: r.author, author_id: r.author_id, author_name: r.author_name, followers: 0, hits: 0, best: 0, last_hit: '', via_quote: 0 };
    a.hits++; a.best = Math.max(a.best, r.engagement); a.followers = Math.max(a.followers, r.author_followers);
    if (r.published_at > a.last_hit) a.last_hit = r.published_at;
    if (r.discovery === 'quote_chain') a.via_quote = 1;
    m.set(k, a);
  }
  return [...m.values()];
}

/** 精选理由：平台、互动量，有基线时写相对倍数，有增速时写每小时增量。 */
export function pickReason(r: { platform: string; engagement: number; baseline: number; velocity: number }): string {
  const parts = [`${UGC_PLATFORM_LABEL[r.platform as UgcPlatform] ?? r.platform} 互动 ${r.engagement}`];
  if (r.baseline > 0) parts.push(`是作者平时的 ${Math.round((r.engagement / r.baseline) * 10) / 10} 倍`);
  if (r.velocity > 0) parts.push(`每小时 +${Math.round(r.velocity)}`);
  return parts.join('，');
}
