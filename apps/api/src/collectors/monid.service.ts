// 通用 Monid 端点源的采集：按源上的服务商 + 端点调一次（或翻几页），规整成 Mention 去重入库，按 Run 实收记账。
// 花钱前先过数据集的花费闸门（sources/purse.service）；预算项为 -1 时不限。条数封顶：源上的 cap 与预算分配器给的当日额度取小。
import { Injectable } from '@nestjs/common';
import type { Source } from '@medo-radar/shared';
import { esc, newRunId } from '../common/util';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';
import { PurseService } from '../sources/purse.service';
import { GlasserError, GlasserService, runOk, type GlasserApi } from './glasser';
import { monidEndpoint, monidInput, monidMention, monidNext, monidParams, monidRecords, validateMonidSource, type MonidEndpoint } from './monid';

/** 平时一轮最多翻几页（有 cap 或额度、而一页不够时才翻） */
export const MONID_PAGES = 3;
/** 回灌一个源最多翻几页 */
export const MONID_BACKFILL_PAGES = 10;
/** 回灌时没设 cap 的源最多收几条 */
export const MONID_BACKFILL_CAP = 200;

export type MonidRunOpts = {
  /** 源 id → 当日额度（预算分配器给的） */
  quota?: Record<string, number>;
  /** 回灌：按这么多天的时间窗改写参数（端点支持时），并放大翻页与条数上限 */
  backfillDays?: number;
};

const usageSource = (e: MonidEndpoint) => `monid:${e.provider}${e.endpoint}`;
const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

@Injectable()
export class MonidCollectService {
  constructor(private readonly store: StoreService, private readonly glasser: GlasserService, private readonly purse: PurseService) {}

  /** 本轮最多收几条：cap 与额度取小；回灌时放大到 MONID_BACKFILL_CAP（源设了更大的 cap 按 cap）；都没有时为 Infinity（只抓一页）。 */
  static limitOf(s: Source, quota: number | undefined, backfill: boolean): number {
    const q = quota !== undefined && quota > 0 ? quota : Infinity;
    if (backfill) return Math.max(s.cap || 0, MONID_BACKFILL_CAP);
    return Math.min(s.cap > 0 ? s.cap : Infinity, q);
  }

  /** 抓一个源：翻页直到够数、没有下一页、一页没有新条目或翻到上限。返回规整后的记录（已按 limit 截断）、总费用与调用次数。 */
  async pull(api: GlasserApi, s: Source, limit: number, maxPages: number, windowDays?: number, task?: string): Promise<{ items: Mention[]; fetched: number; charge: number; calls: number; error?: string }> {
    const e = monidEndpoint(String(s.params.provider ?? '').toLowerCase(), String(s.params.endpoint ?? ''))!;
    const base = monidParams(s.params);
    const run = newRunId('mon');
    const keyword = str(base.query ?? base.q ?? base.keyword ?? base.keywords);
    const community = str(s.params.community || base.subreddit || base.company || base.handle || base.product || base.url || base.category || keyword);
    const ctx = { platform: s.params.platform, kind: s.params.official === '1' ? 'official' : s.params.kind || 'mention', brand: s.product, keyword, community, lang: s.language ?? '', sourceId: s.id, run, fallbackUrl: str(base.url) || (s.params.platform === 'app_store' && base.product_id ? `https://apps.apple.com/${str(base.country) || 'us'}/app/id${str(base.product_id)}?see-all=reviews` : s.params.platform === 'google_play' && base.product_id ? `https://play.google.com/store/apps/details?id=${str(base.product_id)}&showAllReviews=true` : '') };
    const seen = new Set<string>();
    const items: Mention[] = [];
    let charge = 0, calls = 0, fetched = 0;
    let cursor: string | number | undefined;
    const pages = Number.isFinite(limit) ? maxPages : 1;
    for (let i = 0; i < pages; i++) {
      const input = monidInput(e, base, { limit: Number.isFinite(limit) ? limit - items.length : undefined, cursor, windowDays });
      let out;
      try { out = await api.run(e.provider, e.endpoint, input); } catch (err) {
        if (!items.length) throw Object.assign(err as Error, { charge });
        return { items, fetched, charge, calls, error: (err as Error).message.slice(0, 200) };
      }
      calls++; charge += out.charge;
      if (!runOk(out)) {
        const msg = `${e.provider}${e.endpoint}: ${out.status} ${out.http} ${out.error}`.trim().slice(0, 200);
        if (!items.length) throw Object.assign(new GlasserError(msg), { charge });
        return { items, fetched, charge, calls, error: msg };
      }
      const recs = monidRecords(out.output, e);
      fetched += recs.length;
      let added = 0;
      const hits: { post: Mention; rank: number }[] = [];
      for (const [index, r] of recs.entries()) {
        const m = monidMention(r, ctx);
        if (m) hits.push({ post: m, rank: index + 1 });
        if (!m || seen.has(m.external_id)) continue;
        seen.add(m.external_id); items.push(m); added++;
      }
      if (task) {
        await this.store.recordHits(hits, out.id);
        await this.store.setState('source_page', task + ':' + s.id + ':' + i, {
          source: s.id, run: out.id, rank: i + 1, via: e.provider, endpoint: e.endpoint, records: recs.length,
          amount: out.charge, kept: Math.min(limit, items.length), truncated: items.length > limit,
        });
      }
      if (items.length >= limit || !added) break;
      const startPage = e.cursor ? base[e.cursor] : undefined;
      cursor = monidNext(e, out.output, cursor ?? (typeof startPage === 'number' ? startPage : undefined));
      if (cursor === undefined) break;
    }
    return { items: items.slice(0, Number.isFinite(limit) ? limit : undefined), fetched, charge, calls };
  }

  /** 端点今天（UTC）已经收了几条：dailyMax 的端点（LinkedIn 资料）按它封顶。 */
  private async usedToday(e: MonidEndpoint): Promise<number> {
    const rows = await this.store.db.query<{ n: number | string | null }>(`SELECT sum(records) AS n FROM ${this.store.d}.usage WHERE dt = today() AND source = '${esc(usageSource(e))}'`);
    return Number(rows[0]?.n ?? 0) || 0;
  }

  async runSources(sources: Source[], api: GlasserApi = this.glasser.client(), opts: MonidRunOpts = {}): Promise<Record<string, unknown>> {
    const run = newRunId('monid');
    const res: Record<string, any> = { run, sources: {} };
    const backfill = Boolean(opts.backfillDays);
    for (const s of sources.filter((x) => x.type === 'monid')) {
      const bad = validateMonidSource(s);
      if (bad) { res.sources[s.id] = { error: bad }; res.failed = (res.failed ?? 0) + 1; continue; }
      const e = monidEndpoint(String(s.params.provider).toLowerCase(), String(s.params.endpoint))!;
      const stop = await this.purse.reason(s.dataset);
      if (stop) { res.sources[s.id] = `skipped: ${stop}`; continue; }
      let limit = MonidCollectService.limitOf(s, opts.quota?.[s.id], backfill);
      if (e.dailyMax) {
        const left = Math.min(e.dailyMax, s.cap) - (await this.usedToday(e));
        if (left <= 0) { res.sources[s.id] = `skipped: ${e.provider}${e.endpoint} 今天已到 ${e.dailyMax} 次上限`; continue; }
        limit = Math.min(limit, left);
      }
      try {
        const got = await this.pull(api, s, limit, backfill ? MONID_BACKFILL_PAGES : MONID_PAGES, opts.backfillDays, run);
        const [, nw] = await this.store.upsertMentions(got.items, false);
        await this.store.recordUsage({ provider: 'glasser', source: usageSource(e), brand: s.product, records: got.items.length, newRecords: nw, runId: `${run}:${s.id}`, costUsd: got.charge, sourceId: s.id, dataset: s.dataset });
        res.sources[s.id] = { got: got.fetched, kept: got.items.length, new: nw, calls: got.calls, cost: Math.round(got.charge * 1e5) / 1e5, ...(got.error ? { partial: got.error } : {}) };
      } catch (err) {
        const charge = Number((err as { charge?: number }).charge ?? 0);
        if (charge > 0) await this.store.recordUsage({ provider: 'glasser', source: usageSource(e), brand: s.product, records: 0, newRecords: 0, runId: `${run}:${s.id}`, costUsd: charge, sourceId: s.id, dataset: s.dataset });
        res.sources[s.id] = { error: (err as Error).message.slice(0, 200) }; res.failed = (res.failed ?? 0) + 1;
      }
    }
    return res;
  }

  /** 试抓：不写库，只翻一页。返回 [记录, 费用]。 */
  async sample(s: Source, cap = 10, api: GlasserApi = this.glasser.client()): Promise<[Mention[], number]> {
    const bad = validateMonidSource(s);
    if (bad) throw new Error(bad);
    const got = await this.pull(api, s, cap, 1);
    return [got.items, got.charge];
  }
}
