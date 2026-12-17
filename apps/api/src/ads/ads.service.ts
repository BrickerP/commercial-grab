// 竞品在投广告采集（产品情报数据集）：随每日采集跑，ugc_ads 类型的源每个查一页在投素材。经 Monid 按次实收，记账到 product_intel。
// 花费闸门和产品情报的 X 采集同一口径：当月花费到了竞品停采线或月上限就停；当天 Monid 花费（不含自家产品）到了日预算就停。
import { Injectable } from '@nestjs/common';
import { DATASET_DAILY_BUDGET_KEY, DATASET_MONTHLY_BUDGET_KEY, type Source } from '@medo-radar/shared';
import { ChainError, isEndpointCooling, MonidService, runChain, type MonidApi } from '../collectors/monid-client';
import { classifyError, failureSummary } from '../sources/endpoint-health';
import { EndpointHealthService } from '../sources/endpoint-health.service';
import { StoreService } from '../mentions/store.service';
import { isUnlimited } from '../sources/source-rules';
import { SourceStateService } from '../sources/source-state.service';
import { StrategyService } from '../strategy/strategy.service';
import { AdsStore } from './ads.store';
import { adSteps, isAdNetwork, parseAds } from './normalize';

@Injectable()
export class AdsService {
  constructor(private readonly store: StoreService, private readonly ads: AdsStore, private readonly strategy: StrategyService, private readonly monid: MonidService,
    private readonly sourceState: SourceStateService, private readonly endpointHealth: EndpointHealthService) {}

  /**
   * 一轮采集。runId 是这一轮 usage 记录的前缀。
   * sources：调用方已按信源状态筛过的一批源（每日采集里传，只取其中的 ugc_ads）；不传就取产品情报全部启用的 ugc_ads 源，按信源状态筛（失效的等每周一试抓）。
   */
  async collect(runId: string, opts: { sources?: Source[]; api?: MonidApi; now?: Date } = {}): Promise<Record<string, unknown>> {
    const now = opts.now ?? new Date();
    const out: Record<string, unknown> = { run: runId };
    let sources = (opts.sources ?? (await this.strategy.sources('product_intel'))).filter((s) => s.type === 'ugc_ads');
    if (!opts.sources) {
      const plan = await this.sourceState.plan(sources, now);
      sources = plan.run;
      if (Object.keys(plan.skipped).length) out.skipped = plan.skipped;
    }
    const b = await this.strategy.budget();
    const own = (await this.strategy.ownProduct())?.name ?? '';
    const spent = await this.store.monthSpend({ dataset: 'product_intel' });
    const cap = Number(b[DATASET_MONTHLY_BUDGET_KEY.product_intel] || 0);
    const compStop = Number(b.competitor_stop_usd ?? 0);
    const stop = (!isUnlimited(compStop) && compStop > 0 && spent >= compStop) || (!isUnlimited(cap) && cap > 0 && spent >= cap);
    const dayCap = Number(b[DATASET_DAILY_BUDGET_KEY.product_intel] || 0);
    let daySpent = !isUnlimited(dayCap) && dayCap > 0 ? await this.store.daySpend('glasser', 'product_intel', own) : 0;
    const api = this.endpointHealth.wrap(opts.api ?? this.monid.client());
    const res: Record<string, unknown> = {};
    for (const s of sources) {
      const network = s.params.network;
      if (!isAdNetwork(network)) { res[s.id] = { error: `不支持的广告库 ${network}` }; continue; }
      if (stop) { res[s.id] = 'skipped: budget'; continue; }
      if (!isUnlimited(dayCap) && dayCap > 0 && daySpent >= dayCap) { res[s.id] = 'skipped: daily budget'; continue; }
      let charge = 0, got = 0, fresh = 0, err: Error | undefined;
      try {
        const r = await runChain(api, adSteps(network, s.params));
        charge = r.charge;
        const ads = parseAds(network, r.run.output, now);
        got = ads.length;
        fresh = await this.ads.save(ads, { product: s.product, advertiser: s.params.advertiser || s.name, sourceId: s.id });
      } catch (e) {
        if (isEndpointCooling(e)) { res[s.id] = 'skipped: ' + e.message; continue; }
        err = e as Error; charge ||= e instanceof ChainError ? e.charge : 0;
      }
      await this.store.recordUsage({ provider: 'glasser', source: `ads_${network}`, brand: s.product, records: got, newRecords: fresh, runId: `${runId}:${s.id}`, costUsd: charge, dataset: 'product_intel', sourceId: s.id });
      if (s.product !== own) daySpent += charge;
      res[s.id] = err ? { error: err.message.slice(0, 200), ...failureSummary(classifyError(err)) } : { got, new: fresh };
    }
    out.sources = res;
    return out;
  }
}
