// 数据集：雷达提供的一类数据的口径（抓什么、怎么判、给谁用）。信息源、预算、任务、对外接口的授权都按数据集分开。
// 同一条帖子可以同时属于几个数据集（一条讲 Lovable 的爆款视频既是产品情报也是营销素材），各自的判断互不影响。

/**
 * open = 已经在 /v1 开放、有采集在跑；没开放的数据集只是先占好 id，Key 可以预先授权，/v1/datasets 不列出。
 * 新数据集开放前要有自己的原始内容表、标签与接口（见 docs/design/core/architecture.md「数据集」）。
 */
export const DATASETS = [
  {
    id: 'product_intel', name: 'Agent 领域产品情报', open: true,
    description: 'X、Reddit、Hacker News、Product Hunt、官方更新页、博客与媒体上关于 Agent 产品（五条赛道）的内容，模型判过相关、有用、信号类型、产品与赛道，并归并成话题。',
  },
  {
    id: 'marketing_ugc', name: '营销爆款内容', open: false,
    description: 'X、Reddit、TikTok、Instagram、YouTube、LinkedIn 等平台上起量的内容、对标账号与竞品内容和广告，给营销选题用。',
  },
  {
    id: 'opportunities', name: '社区需求帖', open: false,
    description: '社区里有人在找预约、询盘、客户门户这类应用的讨论帖，给增长运营回复用。',
  },
] as const;
export type DatasetId = (typeof DATASETS)[number]['id'];
/** 已开放的数据集：把某个数据集的 open 改成 true 后，按它做键的映射（总览的构建函数、网页入口）缺了就编译不过 */
export type OpenDatasetId = Extract<(typeof DATASETS)[number], { open: true }>['id'];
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
};
