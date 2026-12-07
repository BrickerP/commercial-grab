// 营销爆款采集：主题搜索、领域事件后的突击搜索、引用链溯源、对标账号跟踪、互动快照回抓、竞品广告。全部经 Glasser，按次实收记账到 marketing_ugc。
// 费用闸门：营销当天花到 marketing_ugc_daily_usd、或营销当月花到 marketing_ugc_monthly_usd 就停（只看营销自己的花费，含模型费）；营销没有「自家产品不限量」的源。
import { Injectable } from '@nestjs/common';
import { CREATOR_SLOW_CADENCE_DAYS, DATASET_DAILY_BUDGET_KEY, DATASET_MONTHLY_BUDGET_KEY, effectiveEngagement, isUgcPlatform, medianOf, type Source, type UgcPlatform } from '@medo-radar/shared';
import { AnalyticsService } from '../analytics/analytics.service';
import { ChainError, GlasserService, runChain, type GlasserApi, type Step } from '../collectors/glasser';
import { newRunId } from '../common/util';
import { StoreService } from '../mentions/store.service';
import { SourceStateService } from '../sources/source-state.service';
import { dueToday } from '../sources/source-rules';
import { StrategyService } from '../strategy/strategy.service';
import { CREATOR_PLATFORMS, SNAPSHOT_PLATFORMS, adSteps, creatorSteps, parseAds, parseList, parseSingle, quoteSteps, searchSteps, singleSteps, type UgcPost } from './normalize';
import { UgcStore, isoOf } from './ugc.store';

/** X 主题搜索默认的点赞门槛：低于它的不算起量。源上可用 params.min_faves 改 */
export const X_MIN_FAVES = 200;
/** 不能按热度排的平台，拿回来后本地按互动量筛的默认门槛（源上可用 params.min_engagement 改） */
export const LOCAL_MIN_ENGAGEMENT: Partial<Record<UgcPlatform, number>> = { instagram: 300, threads: 50, linkedin: 50 };
/** 只收这么多天内发布的：再老的已经不是「正在起量」 */
export const FRESH_DAYS = 7;
/** 领域事件突击搜索：每轮最多几个产品，X 门槛 */
export const BURST_MAX = 3;
export const BURST_MIN_FAVES = 300;
/** 引用溯源：点赞达到这个数的 X 帖子查一次谁引用了它，每轮最多几条 */
export const QUOTE_MIN_LIKES = 2000;
export const QUOTE_MAX = 5;
/** 快照时点（发布后多少小时）与每轮最多回抓几条 */
export const SNAPSHOT_HOURS: Record<string, number[]> = { x: [6, 24], tiktok: [24, 72], youtube: [24, 72], instagram: [24, 72] };
export const SNAPSHOT_MAX = 150;
/** 竞品广告每几天查一次 */
export const ADS_EVERY_DAYS = 7;
/**
 * 广告「在投」按最近一次见到算：最近一次抓到时广告库标为在投、且这么多天内（两轮抓取）还见到过。
 * 每次只抓一页（Meta 30 条、Google 40 条），某一轮没出现不一定是停投了，所以连着两轮没见到才算不在投。
 */
export const ADS_STALE_DAYS = ADS_EVERY_DAYS * 2 + 1;

const DAY = 86400_000;

/** 一次 Glasser 调用先占多少额度（实测单次最多约 $0.004）：在途的调用还没记账，先按它占上，并发的调用才看得见彼此。 */
export const CALL_RESERVE_USD = 0.005;

/** stopped：这一轮被花费闸门拦下的原因（有一次就记下，任务输出里给人看）。 */
type Ctx = { api: GlasserApi; run: string; seq: number; stopped: string };

@Injectable()
export class UgcCollectService {
  constructor(private readonly store: StoreService, private readonly ugc: UgcStore, private readonly strategy: StrategyService, private readonly glasser: GlasserService,
    private readonly sourceState: SourceStateService, private readonly analytics: AnalyticsService) {}

  /** 本进程在途调用（已放行、还没记账）占的额度。服务是单例，采集、快照、基线、打标共用这一份。 */
  private reserved = 0;

  /**
   * 营销花费闸门：占一份额度，放行时返回释放函数（记完账再调），不放行抛 BudgetStop。
   * 每次都重查 usage 里营销当天与当月的实际花费（各计费方合计，含模型费），再加上本进程其他在途调用的占位；
   * 占位在查询前同步加上，同时发起的采集、快照、基线互相看得见，不会都按同一个旧余额放行。
   */
  async reserve(usd = CALL_RESERVE_USD): Promise<() => void> {
    this.reserved += usd;
    let held = true;
    const release = () => { if (held) { held = false; this.reserved -= usd; } };
    try {
      const why = await this.budgetReason(this.reserved - usd);
      if (why) throw new BudgetStop(why);
      return release;
    } catch (e) { release(); throw e; }
  }

  /** 现在为什么不能花钱；空串表示还有额度。inflight：要一并算上的在途占位。 */
  async budgetReason(inflight = this.reserved): Promise<string> {
    const b = await this.strategy.budget();
    const dayCap = Number(b[DATASET_DAILY_BUDGET_KEY.marketing_ugc] ?? 0), monthCap = Number(b[DATASET_MONTHLY_BUDGET_KEY.marketing_ugc] ?? 0);
    if (!(dayCap > 0)) return '营销日预算为 0';
    const day = (await this.store.daySpend('', 'marketing_ugc')) + inflight;
    if (day >= dayCap) return `营销今天已花 $${day.toFixed(3)}，到了营销日预算 $${dayCap}`;
    if (monthCap > 0) {
      const month = (await this.store.monthSpend({ dataset: 'marketing_ugc' })) + inflight;
      if (month >= monthCap) return `营销本月已花 $${month.toFixed(2)}，到了营销月上限 $${monthCap}`;
    }
    return '';
  }

  private ctx(api?: GlasserApi): Ctx { return { api: api ?? this.glasser.client(), run: newRunId('ugc'), seq: 0, stopped: '' }; }

  /**
   * 调一次 Glasser 并记一行 usage。handle 处理返回（解析、入库），给出抓回条数与新入库条数一起记账 —— 信源状态按它算每天新增量。
   * 花费闸门到了抛 BudgetStop，调用方记成「跳过」并停掉这一类后面的调用；服务商失败时失败那几次的费用照记。
   */
  private async call(c: Ctx, steps: Step[], action: string, sourceId: string, handle: (out: unknown) => Promise<[number, number]> = async () => [0, 0]): Promise<void> {
    let release: () => void;
    try { release = await this.reserve(); } catch (e) { if (e instanceof BudgetStop) c.stopped ||= e.message; throw e; }
    let charge = 0, counts: [number, number] = [0, 0], err: Error | undefined;
    try {
      try {
        const r = await runChain(c.api, steps);
        charge = r.charge;
        counts = await handle(r.run.output);
      } catch (e) { err = e as Error; charge ||= e instanceof ChainError ? e.charge : 0; }
      await this.store.recordUsage({ provider: 'glasser', source: action, brand: '', records: counts[0], newRecords: counts[1], runId: `${c.run}:${++c.seq}`, costUsd: charge, dataset: 'marketing_ugc', sourceId });
    } finally { release(); }   // 记完账再放掉占位：中间不会有一段既没占位、usage 里也查不到的空档
    if (err) throw err;
  }

  /** 一轮采集：主题搜索 → 突击搜索 → 对标账号 → 引用溯源 → 竞品广告。platforms 给了就只跑这些平台的主题搜索与突击（晚上那一轮只跑 X）。 */
  async collect(opts: { platforms?: UgcPlatform[]; force?: boolean; api?: GlasserApi; now?: Date } = {}): Promise<Record<string, unknown>> {
    const now = opts.now ?? new Date();
    const c = this.ctx(opts.api);
    const all = await this.strategy.sources('marketing_ugc');
    const plan = await this.sourceState.plan(all, now, opts.force);
    const out: Record<string, unknown> = { run: c.run };
    if (Object.keys(plan.skipped).length) out.skipped = plan.skipped;
    const onPlatform = (s: Source) => !opts.platforms || opts.platforms.includes(s.params.platform as UgcPlatform);
    out.themes = await this.themes(c, plan.run.filter((s) => s.type === 'ugc_search' && onPlatform(s)), now);
    out.burst = await safe(() => this.burst(c, opts.platforms ?? ['x', 'tiktok'], now));
    if (!opts.platforms) {
      out.creators = await this.track(c, plan.run.filter((s) => s.type === 'ugc_creator'), now);
      out.ads = await this.ads(c, plan.run.filter((s) => s.type === 'ugc_ads'), now, opts.force);
    }
    out.quotes = await safe(() => this.quotes(c, now));
    out.stopped = c.stopped || undefined;
    return out;
  }

  /** 主题搜索：每个源一个平台一个查询。不能按热度排的平台本地按互动筛；转推与回复不要。 */
  async themes(c: Ctx, sources: Source[], now: Date): Promise<{ sources: Record<string, unknown> }> {
    const res: Record<string, unknown> = {};
    for (const s of sources) {
      const platform = s.params.platform;
      if (!isUgcPlatform(platform) || !s.params.query) { res[s.id] = { error: '缺 platform 或 query' }; continue; }
      try {
        const min = Number(s.params.min_engagement) || LOCAL_MIN_ENGAGEMENT[platform] || 0;
        await this.call(c, searchSteps(platform, s.params.query, { minFaves: Number(s.params.min_faves) || X_MIN_FAVES }), `search_${platform}`, s.id, async (out) => {
          const posts = keepFresh(parseList(platform, out), now).filter((p) => !p.isReply);
          const kept = posts.filter((p) => effectiveEngagement(p.metrics) >= min);
          const fresh = await this.ugc.saveItems(kept, { source_id: s.id, discovery: 'theme_search', query: s.params.query, run: c.run }, now);
          res[s.id] = { got: posts.length, kept: kept.length, new: fresh };
          return [posts.length, fresh];
        });
      } catch (e) { res[s.id] = e instanceof BudgetStop ? `skipped: ${e.message}` : { error: (e as Error).message.slice(0, 200) }; if (e instanceof BudgetStop) break; }
    }
    return { sources: res };
  }

  /**
   * 领域事件突击搜索：产品情报里近 72 小时官方或媒体发的「领域事件 / 产品动作」、赛道是 Agent 底层（模型发布在这里）的产品，
   * 按产品名在 X 与 TikTok 上加搜，赶新模型发布后 0～72 小时的爆款窗口。每轮最多 BURST_MAX 个产品。
   */
  async burst(c: Ctx, platforms: UgcPlatform[], now: Date): Promise<Record<string, unknown>> {
    const names = await this.eventProducts(now);
    const res: Record<string, unknown> = {};
    for (const p of names) {
      for (const platform of platforms.filter((x) => x === 'x' || x === 'tiktok')) {
        const q = platform === 'x' ? `"${p.label}"` : p.label;
        try {
          await this.call(c, searchSteps(platform, q, { minFaves: BURST_MIN_FAVES }), `burst_${platform}`, '', async (out) => {
            const posts = keepFresh(parseList(platform, out), now).filter((x) => !x.isReply);
            const fresh = await this.ugc.saveItems(posts, { source_id: '', discovery: 'event_burst', query: p.label, run: c.run }, now);
            res[`${p.name}:${platform}`] = { got: posts.length, new: fresh };
            return [posts.length, fresh];
          });
        } catch (e) { res[`${p.name}:${platform}`] = { error: (e as Error).message.slice(0, 200) }; if (e instanceof BudgetStop) return res; }
      }
    }
    return res;
  }
  async eventProducts(now: Date): Promise<{ name: string; label: string }[]> {
    const d = this.store.d;
    const since = new Date(now.getTime() - 3 * DAY).toISOString().slice(0, 19).replace('T', ' ');
    const rows = await this.store.db.query<{ brand: string; c: number }>(`
      SELECT v.brand AS brand, count() AS c FROM ${d}.mentions AS m INNER JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE m.published_at >= '${since}' AND v.useful = 1 AND v.signal_type IN ('领域事件', '产品动作') AND v.source_role IN ('official', 'media') AND v.track = 'infra'
        AND v.brand NOT IN ('', 'other', 'industry')
      GROUP BY brand ORDER BY c DESC LIMIT ${BURST_MAX}`);
    const label = new Map((await this.strategy.products(false)).map((p) => [p.name, p.label]));
    return rows.map((r) => ({ name: String(r.brand), label: label.get(String(r.brand)) ?? String(r.brand) })).filter((x) => x.label);
  }

  /** 对标账号跟踪：抓最近一页，新帖入库，顺手按这一页更新作者基线（近 20 条互动量的中位数）与资料。降频的账号每 3 天抓一次。 */
  async track(c: Ctx, sources: Source[], now: Date): Promise<{ sources: Record<string, unknown> }> {
    const res: Record<string, unknown> = {};
    const known = new Map((await this.ugc.creators()).map((x) => [`${x.platform}:${x.handle}`, x]));
    for (const s of sources) {
      const platform = s.params.platform, h = String(s.params.handle ?? '').replace(/^@/, '').toLowerCase();
      if (!isUgcPlatform(platform) || !h || !CREATOR_PLATFORMS.includes(platform)) { res[s.id] = { error: `不支持的账号：${platform} ${h}` }; continue; }
      const prev = known.get(`${platform}:${h}`);
      if (prev?.status === 'slowed' && !dueToday(s.id, CREATOR_SLOW_CADENCE_DAYS, now)) { res[s.id] = `skipped: 降频，每 ${CREATOR_SLOW_CADENCE_DAYS} 天抓一次`; continue; }
      try {
        let posts: UgcPost[] = [], fresh = 0;
        await this.call(c, creatorSteps(platform, h), `creator_${platform}`, s.id, async (out) => {
          // 账号时间线有的不带作者（YouTube 频道列表）：补成这个账号，基线和命中才能对上
          posts = parseList(platform, out).filter((p) => !p.isReply).map((p) => (p.author ? p : { ...p, author: h }));
          fresh = await this.ugc.saveItems(keepFresh(posts, now, 3), { source_id: s.id, discovery: 'creator_track', query: h, run: c.run }, now);
          return [posts.length, fresh];
        });
        const baseline = medianOf(posts.slice(0, 20).map((p) => effectiveEngagement(p.metrics)));
        const any = posts[0];
        // 只更新基线与资料，不改状态：状态（含转为跟踪的时间 tracked_at）只由整理任务按策略里的源同步，
        // 否则人刚启用 / 批准的账号在这里被写成 tracked 却没有 tracked_at，当天就会按旧的时间被降频
        await this.ugc.saveCreator({ platform, handle: h, baseline, baseline_at: now.toISOString(),
          ...(any ? { author_id: any.author_id || prev?.author_id, display_name: any.author_name || prev?.display_name, followers: any.followers || prev?.followers } : {}),
          ...(prev ? {} : { origin: s.params.origin || 'seed', category: s.params.category || '', first_seen: now.toISOString() }) }, prev);
        res[s.id] = { got: posts.length, new: fresh, baseline };
      } catch (e) { res[s.id] = e instanceof BudgetStop ? `skipped: ${e.message}` : { error: (e as Error).message.slice(0, 200) }; if (e instanceof BudgetStop) break; }
    }
    return { sources: res };
  }

  /** 引用溯源：近 24 小时发现的高赞 X 帖子，查谁引用了它；引用帖入库（parent_id 指回原帖），作者在对标账号任务里按命中进候选。 */
  async quotes(c: Ctx, now: Date): Promise<Record<string, unknown>> {
    const done = await this.store.getState<Record<string, string>>('ugc_quote', 'done', {});
    const rows = (await this.ugc.recent(2, `AND platform = 'x' AND fetched_at >= now() - INTERVAL 1 DAY`))
      .filter((r) => (r.metrics.likes ?? 0) >= QUOTE_MIN_LIKES && !done[r.external_id]).sort((a, b) => b.engagement - a.engagement).slice(0, QUOTE_MAX);
    const res: Record<string, unknown> = {};
    for (const r of rows) {
      try {
        await this.call(c, quoteSteps(r.external_id), 'quote_x', '', async (out) => {
          const posts = parseList('x', out).filter((p) => !p.isReply);
          const fresh = await this.ugc.saveItems(posts, { source_id: '', discovery: 'quote_chain', query: r.external_id, parent_id: r.external_id, run: c.run }, now);
          res[r.external_id] = { got: posts.length, new: fresh };
          return [posts.length, fresh];
        });
        done[r.external_id] = now.toISOString().slice(0, 10);
      } catch (e) { res[r.external_id] = { error: (e as Error).message.slice(0, 200) }; if (e instanceof BudgetStop) break; }
    }
    // 只留 7 天内的记录，状态不会越长越大
    const keep = Object.fromEntries(Object.entries(done).filter(([, d]) => now.getTime() - Date.parse(d + 'T00:00:00Z') < 7 * DAY));
    if (rows.length) await this.store.setState('ugc_quote', 'done', keep);
    return res;
  }

  /** 竞品广告：每个源每 ADS_EVERY_DAYS 天查一次（force 时不等）。 */
  async ads(c: Ctx, sources: Source[], now: Date, force = false): Promise<{ sources: Record<string, unknown> }> {
    const res: Record<string, unknown> = {};
    const last = await this.store.getState<Record<string, string>>('ugc_ads', 'last', {});
    for (const s of sources) {
      const network = s.params.network;
      if (network !== 'meta' && network !== 'google') { res[s.id] = { error: `不支持的广告库 ${network}` }; continue; }
      if (!force && last[s.id] && now.getTime() - Date.parse(last[s.id]) < (ADS_EVERY_DAYS - 0.5) * DAY) { res[s.id] = `skipped: 每 ${ADS_EVERY_DAYS} 天查一次`; continue; }
      try {
        await this.call(c, adSteps(network, s.params), `ads_${network}`, s.id, async (out) => {
          const ads = parseAds(network, out, now);
          await this.ugc.saveAds(ads, s.params.advertiser || s.name, s.id);
          res[s.id] = { got: ads.length };
          return [ads.length, ads.length];
        });
        last[s.id] = now.toISOString();
      } catch (e) { res[s.id] = e instanceof BudgetStop ? `skipped: ${e.message}` : { error: (e as Error).message.slice(0, 200) }; if (e instanceof BudgetStop) break; }
    }
    await this.store.setState('ugc_ads', 'last', last);
    return { sources: res };
  }

  /**
   * 互动快照：已经判成爆款（有营销标签）的内容，在发布后的固定时点各回抓一次，用来算增长速度。
   * 时点到了以后 12 小时内补抓（X 6h 的窗口 6～12h），错过窗口就不补：太晚的快照算不出「还在涨」。发布时间缺失的顺手补上。
   */
  async snapshots(opts: { api?: GlasserApi; now?: Date } = {}): Promise<Record<string, unknown>> {
    const now = opts.now ?? new Date();
    const c = this.ctx(opts.api);
    const d = this.ugc.d;
    const rows = await this.ugc.db.query<{ platform: string; external_id: string; url: string; author: string; published_at: string; ages: number[] }>(`
      SELECT i.platform AS platform, i.external_id AS external_id, i.url AS url, i.author AS author, i.published_at AS published_at, s.ages AS ages
      FROM (SELECT platform, external_id, url, author, published_at FROM ${d}.ugc_items FINAL WHERE published_at >= now() - INTERVAL 5 DAY AND platform IN (${SNAPSHOT_PLATFORMS.map((p) => `'${p}'`).join(',')})) AS i
      INNER JOIN (SELECT DISTINCT platform, external_id FROM ${d}.ugc_labels) AS l ON l.platform = i.platform AND l.external_id = i.external_id
      LEFT JOIN (SELECT platform, external_id, groupArray(age_hours) AS ages FROM ${d}.ugc_snapshots GROUP BY platform, external_id) AS s ON s.platform = i.platform AND s.external_id = i.external_id`);
    const due = rows.filter((r) => snapshotDue(r.platform, isoOf(r.published_at), (r.ages ?? []).map(Number), now) !== null).slice(0, SNAPSHOT_MAX);
    let ok = 0, failed = 0;
    for (const r of due) {
      const platform = r.platform as UgcPlatform;
      try {
        let got = false;
        await this.call(c, singleStepsOf(r), `snapshot_${platform}`, '', async (out) => {
          const one = parseSingle(platform, out);
          if (!one) return [0, 0];
          await this.ugc.addSnapshots([{ platform, external_id: r.external_id, metrics: one.metrics as Record<string, number>, published_at: one.published_at ?? new Date(isoOf(r.published_at)) }], c.run, now);
          if (one.published_at && Math.abs(one.published_at.getTime() - Date.parse(isoOf(r.published_at))) > 3600_000) await this.ugc.fixPublishedAt(platform, r.external_id, one.published_at);
          got = true;
          return [1, 0];
        });
        if (got) ok++; else failed++;
      } catch (e) { failed++; if (e instanceof BudgetStop) return { due: due.length, ok, failed, stopped: e.message }; }
    }
    return { due: due.length, ok, failed };
  }

  /** 试抓一个营销信息源（不写库），花费照记。 */
  async sample(s: Source, cap = 10, api?: GlasserApi): Promise<UgcPost[]> {
    const c = this.ctx(api);
    const platform = s.params.platform as UgcPlatform;
    const steps = s.type === 'ugc_search' && isUgcPlatform(platform) ? searchSteps(platform, s.params.query ?? '', { minFaves: Number(s.params.min_faves) || X_MIN_FAVES })
      : s.type === 'ugc_creator' && isUgcPlatform(platform) ? creatorSteps(platform, String(s.params.handle ?? '')) : [];
    if (!steps.length) return [];
    let posts: UgcPost[] = [];
    await this.call(c, steps, 'sample', s.id, async (out) => { posts = parseList(platform, out).slice(0, cap); return [posts.length, 0]; });
    return posts;
  }

  /** 候选作者算基线：抓一次最近一页，取互动量中位数。 */
  async baselineOf(platform: UgcPlatform, handle: string, c?: Ctx): Promise<{ baseline: number; followers: number; name: string; author_id: string } | null> {
    if (!CREATOR_PLATFORMS.includes(platform)) return null;
    const ctx = c ?? this.ctx();
    let posts: UgcPost[] = [];
    await this.call(ctx, creatorSteps(platform, handle), `baseline_${platform}`, '', async (out) => { posts = parseList(platform, out).filter((p) => !p.isReply); return [posts.length, 0]; });
    if (!posts.length) return null;
    return { baseline: medianOf(posts.slice(0, 20).map((p) => effectiveEngagement(p.metrics))), followers: posts[0].followers, name: posts[0].author_name, author_id: posts[0].author_id };
  }
  newCtx(api?: GlasserApi): Ctx { return this.ctx(api); }
}

export class BudgetStop extends Error {}

function singleStepsOf(r: { platform: string; external_id: string; url: string; author: string }): Step[] {
  const steps = singleSteps(r.platform as UgcPlatform, r);
  if (!steps.length) throw new Error(`${r.platform} 没有单条回抓端点`);
  return steps;
}

/** 只收 days 天内发布的；没有发布时间的（YouTube Shorts）先收下，快照时补。 */
export function keepFresh(posts: UgcPost[], now: Date, days = FRESH_DAYS): UgcPost[] {
  return posts.filter((p) => !p.published_at || now.getTime() - p.published_at.getTime() <= days * DAY);
}

/** 现在该补哪一个时点的快照：已到时点、还在补抓窗口（时点后 12 小时）内、且没有不早于该时点的快照。返回时点（小时）或 null。 */
export function snapshotDue(platform: string, publishedAt: string, ages: number[], now: Date): number | null {
  const at = Date.parse(publishedAt);
  if (!Number.isFinite(at)) return null;
  const age = (now.getTime() - at) / 3600_000;
  for (const h of SNAPSHOT_HOURS[platform] ?? []) {
    if (age >= h && age < h + 12 && !ages.some((a) => a >= h)) return h;
  }
  return null;
}

async function safe<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try { return await fn(); } catch (e) { return { error: `${(e as Error).name}: ${String((e as Error).message).slice(0, 300)}` }; }
}

