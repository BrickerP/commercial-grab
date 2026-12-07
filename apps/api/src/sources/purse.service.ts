// 按数据集的花费闸门：营销与机会帖的采集、回抓、打标在每次花钱前先向这里占额度。产品情报的付费采集另有自己的规则（竞品停抓线与月上限），不经这里。
// 每次都重查 usage 里这个数据集当天与当月的实际花费（各计费方合计，含模型费），再加上本进程里同一数据集其他在途调用的占位；
// 占位在查询前同步加上，同时发起的调用互相看得见，不会都按同一个旧余额放行。
//
// 只管本进程：命令行（pnpm cli run …）起的任务和评测的 --fetch 回抓在另一个进程里，看不见这里的在途占位，只按 usage 里已经记下的花费判。
// 它们一次只跑一个、单次花费在美分以下，最坏多花一两次调用的钱，下一次调用就会被已记账的花费拦住。
import { Injectable } from '@nestjs/common';
import { DATASET_DAILY_BUDGET_KEY, DATASET_MONTHLY_BUDGET_KEY, type DatasetId } from '@medo-radar/shared';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';

/** 花费闸门到了：调用方记成「跳过」并停掉这一类后面的调用。 */
export class BudgetStop extends Error {}

/** 一次 Glasser 调用先占多少额度（实测单次最多约 $0.004）：在途的调用还没记账，先按它占上。 */
export const CALL_RESERVE_USD = 0.005;

/** 闸门提示里数据集的叫法 */
const NAME: Record<DatasetId, string> = { product_intel: '产品情报', marketing_ugc: '营销', opportunities: '机会帖' };

@Injectable()
export class PurseService {
  constructor(private readonly store: StoreService, private readonly strategy: StrategyService) {}

  /** 本进程在途调用（已放行、还没记账）按数据集占的额度。服务是单例，同一数据集的各类任务共用这一份。 */
  private readonly reserved = new Map<DatasetId, number>();
  inflight(ds: DatasetId): number { return this.reserved.get(ds) ?? 0; }

  /** 占一份额度，放行时返回释放函数（记完账再调），不放行抛 BudgetStop。 */
  async reserve(ds: DatasetId, usd = CALL_RESERVE_USD): Promise<() => void> {
    this.reserved.set(ds, this.inflight(ds) + usd);
    let held = true;
    const release = () => { if (held) { held = false; this.reserved.set(ds, this.inflight(ds) - usd); } };
    try {
      const why = await this.reason(ds, this.inflight(ds) - usd);
      if (why) throw new BudgetStop(why);
      return release;
    } catch (e) { release(); throw e; }
  }

  /** 现在为什么不能花钱；空串表示还有额度。inflight：要一并算上的在途占位（默认本进程这个数据集的全部占位）。 */
  async reason(ds: DatasetId, inflight = this.inflight(ds)): Promise<string> {
    const b = await this.strategy.budget();
    const dayCap = Number(b[DATASET_DAILY_BUDGET_KEY[ds]] ?? 0), monthCap = Number(b[DATASET_MONTHLY_BUDGET_KEY[ds]] ?? 0);
    const who = NAME[ds];
    if (!(dayCap > 0)) return `${who}日预算为 0`;
    const day = (await this.store.daySpend('', ds)) + inflight;
    if (day >= dayCap) return `${who}今天已花 $${day.toFixed(3)}，到了${who}日预算 $${dayCap}`;
    if (monthCap > 0) {
      const month = (await this.store.monthSpend({ dataset: ds })) + inflight;
      if (month >= monthCap) return `${who}本月已花 $${month.toFixed(2)}，到了${who}月上限 $${monthCap}`;
    }
    return '';
  }
}
