// 数据集：雷达提供的一类数据的口径（抓什么、怎么判、给谁用）。信息源、预算、任务、对外接口的授权都按数据集分开。
// 同一条帖子可以同时属于几个数据集（一条讲 Lovable 的爆款视频既是产品情报也是营销素材），各自的判断互不影响。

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
    id: 'marketing_ugc', name: '营销爆款内容', open: true,
    description: 'X、TikTok、YouTube、Instagram、Threads、LinkedIn 上正在起量的内容（主题搜索、领域事件、引用链、对标账号）、互动快照、营销标签（形式、钩子、能否用 MeDo 做同款、版权风险）、对标账号名单、竞品在 Meta 与 Google 的在投广告和每日精选，给营销选题用。',
  },
  {
    id: 'opportunities', name: '社区机会帖', open: true,
    description: 'Reddit 小商家与无代码版块里，店主或经营者在找预约 / 询盘页、客户门户、CRM 或一般建站做法的求助帖：模型判过是否合格、场景、发帖人、行业、地区、是否在问工具、是否疑似托帖，附回复切入点；每条带版规口径（reply_policy），给增长运营人工回复用。'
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
/** 有网页内容流（/api/mentions、内容流页的数据集筛选）的数据集。营销爆款的原文走 /v1/marketing 与 /api/marketing，不进内容流 */
export const STREAM_DATASETS: readonly OpenDatasetId[] = ['product_intel'];
/** 元组类型，可以直接交给 z.enum */
export const DATASET_IDS = DATASETS.map((d) => d.id) as [DatasetId, ...DatasetId[]];
export const isDatasetId = (x: unknown): x is DatasetId => (DATASET_IDS as readonly unknown[]).includes(x);

/**
 * 每个数据集付费采集的日预算是策略预算里的哪一项。各数据集的额度各算各的，互不挤占。
 * product_intel 沿用最早的 glasser_daily_usd；出厂预算里还没有的键读出来是 0，该数据集的付费源分不到额度。
 */
export const DATASET_DAILY_BUDGET_KEY: Record<DatasetId, string> = {
  product_intel: 'glasser_daily_usd',
  marketing_ugc: 'marketing_ugc_daily_usd',
  opportunities: 'opportunities_daily_usd',
  leads: 'leads_daily_usd',
  product_suggestions: 'product_suggestions_daily_usd',
};

/**
 * 每个数据集的月上限是策略预算里的哪一项：各数据集各算各的当月花费（usage.dataset，含模型费），到了只停这个数据集，
 * 不用全平台合计，免得一个数据集花多了挤掉另一个。product_intel 沿用最早的 monthly_cap_usd；预算里没有这一项（读出来是 0）表示不设月上限。
 */
export const DATASET_MONTHLY_BUDGET_KEY: Record<DatasetId, string> = {
  product_intel: 'monthly_cap_usd',
  marketing_ugc: 'marketing_ugc_monthly_usd',
  opportunities: 'opportunities_monthly_usd',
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
