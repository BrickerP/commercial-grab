// 按数据集的花费闸门。产品情报的 X、Reddit 采集按自家产品豁免、竞品停抓线和采集日预算另算。
// 预算项为 -1 表示不限（UNLIMITED）；日预算为 0 表示这个数据集分不到付费额度。
// 每次都重查 usage 里这个数据集当天与当月的实际花费（各计费方合计，含模型费），再加上本进程里同一数据集其他在途调用的占位；
// 占位在查询前同步加上，同时发起的调用互相看得见，不会都按同一个旧余额放行。
//
// 只管本进程：命令行（pnpm cli run …）起的任务在另一个进程里，看不见这里的在途占位，只按 usage 里已经记下的花费判。
// 它们一次只跑一个、单次花费在美分以下，最坏多花一两次调用的钱，下一次调用就会被已记账的花费拦住。
// 记账与查询里的 'glasser' 是 usage.provider 的历史存储值（对应 Monid 采集费用），glasser_* 预算键也是历史策略键；
// 保留原名才能读到线上历史账目与已保存的预算快照。
import { Injectable } from '@nestjs/common';
import { BUDGET_WARN_RATIO, DATASET_DAILY_BUDGET_KEY, DATASET_IDS, DATASET_MONTHLY_BUDGET_KEY, type BudgetDatasetStatus, type BudgetLevel, type BudgetStatus, type DatasetId } from '@medo-radar/shared';
import { StoreService } from '../mentions/store.service';
import { esc } from '../common/util';
import { StrategyService } from '../strategy/strategy.service';
import { isUnlimited } from './source-rules';

/** 花费闸门到了：调用方记成「跳过」并停掉这一类后面的调用。 */
export class BudgetStop extends Error {}

/** 一次 Monid 调用先占多少额度（实测单次最多约 $0.004）：在途的调用还没记账，先按它占上。 */
export const CALL_RESERVE_USD = 0.005;

/** 闸门提示里数据集的叫法 */
const NAME: Record<DatasetId, string> = { product_intel: '产品情报', leads: '线索', product_suggestions: '产品建议' };

@Injectable()
export class PurseService {
  constructor(private readonly store: StoreService, private readonly strategy: StrategyService) {}

  /** 本进程在途调用（已放行、还没记账）按数据集占的额度。服务是单例，同一数据集的各类任务共用这一份。 */
  private readonly reserved = new Map<DatasetId, number>();
  inflight(ds: DatasetId): number { return this.reserved.get(ds) ?? 0; }

  /** 每日按调用计数的端点将常规采集与试抓算在一起，午夜后自动使用新账期。 */
  private readonly dailyHolds = new Map<string, number>();
  async reserveEndpoint(name: string, cap: number): Promise<() => void> {
    const held = (this.dailyHolds.get(name) ?? 0) + 1;
    this.dailyHolds.set(name, held);
    const release = () => { this.dailyHolds.set(name, (this.dailyHolds.get(name) ?? 1) - 1); };
    try {
      const rows = await this.store.db.query<{ used: number }>(`SELECT
        (SELECT count() FROM ${this.store.d}.usage FINAL WHERE dt=today() AND provider='glasser'
          AND (source='${esc(name)}' OR (source='sample' AND source_id='${esc(name)}'))) +
        (SELECT count() FROM ${this.store.d}.state FINAL WHERE scope='sample_pending' AND JSONExtractString(value,'source')='${esc(name)}'
          AND startsWith(JSONExtractString(value,'at'),toString(today()))) AS used`);
      if (Number(rows[0]?.used ?? 0) + held > cap) throw new BudgetStop('该端点今日请求次数已到上限');
      return release;
    } catch (error) { release(); throw error; }
  }

  /** 占一份额度，放行时返回释放函数（记完账再调），不放行抛 BudgetStop。 */
  async reserve(ds: DatasetId, usd = CALL_RESERVE_USD, socialOwner?: string): Promise<() => void> {
    this.reserved.set(ds, this.inflight(ds) + usd);
    let held = true;
    const release = () => { if (held) { held = false; this.reserved.set(ds, this.inflight(ds) - usd); } };
    try {
      const why = await this.reason(ds, this.inflight(ds) - usd, usd, socialOwner);
      if (why) throw new BudgetStop(why);
      return release;
    } catch (e) { release(); throw e; }
  }

  /** 现在为什么不能花钱；空串表示还有额度。inflight：要一并算上的在途占位（默认本进程这个数据集的全部占位）。 */
  async reason(ds: DatasetId, inflight = this.inflight(ds), requested = 0, socialOwner?: string): Promise<string> {
    const b = await this.strategy.budget();
    const dayCap = Number(b[DATASET_DAILY_BUDGET_KEY[ds]] ?? 0), monthCap = Number(b[DATASET_MONTHLY_BUDGET_KEY[ds]] ?? 0);
    const who = NAME[ds];
    if (ds === 'product_intel' && socialOwner !== undefined) {
      if (dayCap > 0) {
        const paid = await this.store.daySpend('glasser', ds, socialOwner) + inflight;
        if (paid >= dayCap || paid + requested > dayCap + 1e-9) return 'daily budget';
      }
      const threshold = Number(b.competitor_stop_usd);
      if (monthCap > 0 || threshold >= 0) {
        const month = await this.store.monthSpend({ dataset: ds }) + inflight;
        if ([monthCap > 0 ? monthCap : -1, threshold].some((cap) => cap >= 0 && (month >= cap || month + requested > cap + 1e-9))) return 'budget';
      }
      return '';
    }
    if (!isUnlimited(dayCap)) {
      if (!(dayCap > 0)) return `${who}日预算为 0`;
      const day = (await this.store.daySpend('', ds)) + inflight;
      if (day >= dayCap || day + requested > dayCap + 1e-9) return `${who}今天已花 $${day.toFixed(3)}，到了${who}日预算 $${dayCap}`;
    }
    // 月上限：-1 不限；0 沿用「不设月上限」
    if (monthCap > 0) {
      const month = (await this.store.monthSpend({ dataset: ds })) + inflight;
      if (month >= monthCap || month + requested > monthCap + 1e-9) return `${who}本月已花 $${month.toFixed(2)}，到了${who}月上限 $${monthCap}`;
    }
    return '';
  }

  /**
   * 各数据集的预算状态，给页面横幅和开发机上的如流提醒用。口径和真正拦花费的闸门一致：
   * - 产品情报：日预算只看 Monid、不算自家产品（x / reddit 采集里的判法）；月上限与竞品停采线看当月全部花费（含模型费），到了月上限打标也停。
   * - 其他数据集：日预算与月上限都看这个数据集的全部花费（含模型费），同 reason()。
   * 日预算按 UTC 的「今天」算，北京时间早上 8 点换天；月上限按 UTC 的月份，北京时间 1 日早上 8 点换月。
   */
  async status(now = new Date()): Promise<BudgetStatus> {
    const b = await this.strategy.budget();
    const own = (await this.strategy.ownProduct())?.name ?? '';
    const items: BudgetDatasetStatus[] = [];
    for (const ds of DATASET_IDS) {
      const pi = ds === 'product_intel';
      const dayCap = Number(b[DATASET_DAILY_BUDGET_KEY[ds]] ?? 0), monthCap = Number(b[DATASET_MONTHLY_BUDGET_KEY[ds]] ?? 0);
      const competitor = pi ? Number(b.competitor_stop_usd ?? 0) : 0;
      const day = pi ? await this.store.daySpend('glasser', ds, own) : await this.store.daySpend('', ds);
      const month = await this.store.monthSpend({ dataset: ds });
      const who = NAME[ds], usd = (n: number) => `$${n.toFixed(2)}`;
      const stops: BudgetDatasetStatus['stops'] = [];
      const lines: string[] = [];
      if (monthCap > 0 && month >= monthCap) {
        stops.push('month');
        lines.push(`${who}本月已花 ${usd(month)}，到了月上限 ${usd(monthCap)}：${pi ? '只留自家产品的采集，打标也停' : '付费采集与打标都停'}。下月 1 日（北京时间 8 点）恢复，或在策略中心调高月上限。`);
      } else if (pi && competitor > 0 && month >= competitor) {
        stops.push('competitor');
        lines.push(`产品情报本月已花 ${usd(month)}，到了竞品停采线 ${usd(competitor)}：竞品与领域的付费采集已停，只留自家产品。下月 1 日恢复，或在策略中心调高。`);
      }
      // 产品情报的日预算给 0 表示不设；其他数据集给 0 等于不让花（同 reason()）；-1 都是不限
      if (!isUnlimited(dayCap) && (pi ? dayCap > 0 && day >= dayCap : !(dayCap > 0) || day >= dayCap)) {
        stops.push('day');
        lines.push(dayCap > 0
          ? `${who}今天已花 ${usd(day)}${pi ? '（Monid，不含自家产品）' : ''}，到了日预算 ${usd(dayCap)}：今天的付费采集已停${pi ? '（自家产品照抓）' : ''}，北京时间明早 8 点自动恢复。`
          : `${who}日预算为 0，付费采集不会运行。`);
      }
      let level: BudgetLevel = stops.length ? 'stopped' : 'ok';
      if (level === 'ok' && monthCap > 0 && month >= monthCap * BUDGET_WARN_RATIO) {
        level = 'warn';
        lines.push(`${who}本月已花 ${usd(month)}，到了月上限 ${usd(monthCap)} 的 ${Math.floor((month / monthCap) * 100)}%。`);
      }
      const r = (n: number) => Math.round(n * 1e4) / 1e4;
      items.push({ dataset: ds, name: who, level, stops, day_spend: r(day), day_cap: dayCap, month_spend: r(month), month_cap: monthCap, competitor_stop: pi ? competitor : null, message: lines.join(' ') });
    }
    const level: BudgetLevel = items.some((x) => x.level === 'stopped') ? 'stopped' : items.some((x) => x.level === 'warn') ? 'warn' : 'ok';
    return { at: now.toISOString(), month: now.toISOString().slice(0, 7), level, warn_ratio: BUDGET_WARN_RATIO, items };
  }
}
