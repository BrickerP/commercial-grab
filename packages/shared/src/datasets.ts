// 数据集：雷达提供的一类数据的口径（抓什么、怎么判、给谁用）。信息源、预算、任务、对外接口的授权都按数据集分开。

/**
 * open = 已经在 /v1 开放、有采集在跑；没开放的数据集只是先占好 id，Key 可以预先授权，/v1/datasets 不列出。
 * 新数据集开放前要有自己的原始内容表、标签与接口（见 docs/design/core/architecture.md「数据集」）。
 */
export const DATASETS = [
  {
    id: 'product_intel', name: 'Wizstar 竞品情报', open: true,
    description: '社媒、社区、官方更新页、在投广告与媒体上关于数字人直播、实时数字人、数字人视频与 AI 视频生成产品（Wizstar 与竞品）的多语种内容，模型判过相关、有用、信号类型、来源、产品与赛道，并归并成话题。',
  },
  {
    id: 'leads', name: 'Wizstar 线索', open: false,
    description: '目标公司与个人用户的线索档案：画像、证据、三项评分、队列、建联草稿与销售状态。',
  },
  {
    id: 'product_suggestions', name: 'Wizstar 产品建议', open: false,
    description: '从差异点与可借鉴功能卡片产出的产品建议，对照 Wizstar 能力基线回答七个问题。',
  },
] as const;
export type DatasetId = (typeof DATASETS)[number]['id'];
/** 已开放的数据集：把某个数据集的 open 改成 true 后，按它做键的映射（总览的构建函数、网页入口）缺了就编译不过 */
export type OpenDatasetId = Extract<(typeof DATASETS)[number], { open: true }>['id'];
/** 有网页内容流（/api/mentions、内容流页的数据集筛选）的数据集 */
export const STREAM_DATASETS: readonly OpenDatasetId[] = ['product_intel'];
/** 元组类型，可以直接交给 z.enum */
export const DATASET_IDS = DATASETS.map((d) => d.id) as [DatasetId, ...DatasetId[]];
export const isDatasetId = (x: unknown): x is DatasetId => (DATASET_IDS as readonly unknown[]).includes(x);

/**
 * 每个数据集付费采集的日预算是策略预算里的哪一项。各数据集的额度各算各的，互不挤占。
 * product_intel 沿用最早的 glasser_daily_usd（历史策略键，线上已存快照与费用查询都依赖它，不能随品牌改名）；出厂预算里还没有的键读出来是 0，该数据集的付费源分不到额度。
 */
export const DATASET_DAILY_BUDGET_KEY: Record<DatasetId, string> = {
  product_intel: 'glasser_daily_usd',
  leads: 'leads_daily_usd',
  product_suggestions: 'product_suggestions_daily_usd',
};

/**
 * 每个数据集的月上限是策略预算里的哪一项：各数据集各算各的当月花费（usage.dataset，含模型费），到了只停这个数据集，
 * 不用全平台合计，免得一个数据集花多了挤掉另一个。product_intel 沿用最早的 monthly_cap_usd；预算里没有这一项（读出来是 0）表示不设月上限。
 */
export const DATASET_MONTHLY_BUDGET_KEY: Record<DatasetId, string> = {
  product_intel: 'monthly_cap_usd',
  leads: 'leads_monthly_usd',
  product_suggestions: 'product_suggestions_monthly_usd',
};

/** 本月花到月上限的这个比例就提醒（黄色）；到了日预算、月上限或产品情报的竞品停采线算「已停」（红色）。 */
export const BUDGET_WARN_RATIO = 0.8;
export type BudgetLevel = 'ok' | 'warn' | 'stopped';
/** 一个数据集的预算状态。stops 是已经触发的闸门：day 日预算、month 月上限、competitor 产品情报的竞品停采线。 */
export interface BudgetDatasetStatus {
  dataset: DatasetId; name: string; level: BudgetLevel; stops: ('day' | 'month' | 'competitor')[];
  day_spend: number; day_cap: number; month_spend: number; month_cap: number; competitor_stop: number | null;
  /** 一句话说明：花了多少、到了哪道闸门、停了什么、什么时候恢复。ok 时为空串 */
  message: string;
}
/** 全部数据集的预算状态：页面横幅与开发机上的如流提醒都读它，口径一致。level 取最严重的一个。 */
export interface BudgetStatus { at: string; month: string; level: BudgetLevel; warn_ratio: number; items: BudgetDatasetStatus[] }
