// 原始提及账本的平台清单与接口类型。平台顺序固定，零值平台也保留在报表中。

/** 当前采集器与出厂信源会写入 mentions 的 18 个平台；额外出现的平台由服务端追加，不能静默丢行。 */
export const RAW_LEDGER_PLATFORMS = [
  'x', 'reddit', 'reddit_comment', 'hn', 'producthunt', 'changelog', 'feed',
  'linkedin', 'youtube', 'tiktok', 'facebook', 'g2', 'capterra', 'trustpilot',
  'app_store', 'google_play', 'jobs', 'web',
] as const;

export const RAW_LEDGER_PLATFORM_LABEL: Record<string, string> = {
  x: 'X',
  reddit: 'Reddit',
  reddit_comment: 'Reddit 评论',
  hn: 'Hacker News',
  producthunt: 'Product Hunt',
  changelog: '更新日志',
  feed: '博客 / 订阅源',
  linkedin: 'LinkedIn',
  youtube: 'YouTube',
  tiktok: 'TikTok',
  facebook: 'Facebook',
  g2: 'G2',
  capterra: 'Capterra',
  trustpilot: 'Trustpilot',
  app_store: 'App Store',
  google_play: 'Google Play',
  jobs: '招聘信息',
  web: '公开网页',
};

export type RawLedgerOutcome = 'terminal' | 'waiting' | 'technicalFailure' | 'pending';

export type RawLedgerCategory =
  | 'unavailable'
  | 'invalidLead'
  | 'missingSource'
  | 'invalidLink'
  | 'expiredAtFetch'
  | 'expiredInQueue'
  | 'priorityZero'
  | RawLedgerOutcome;

export type RawLedgerBreakdown = {
  /** 采集内容已删除、锁定、归档、转发或 Reddit 原帖已关闭。 */
  unavailable: number;
  /** 证据被人工标为无关，或所属档案已无效、屏蔽。 */
  invalidLead: number;
  /** 缺少 source_id / source_run，无法归因。 */
  missingSource: number;
  /** 链接为空。 */
  missingLink: number;
  /** 链接非空，但不是可用的公网业务地址。 */
  malformedLink: number;
};

export type RawLedgerCounts = {
  raw: number;
  /** 不可用、线索无效/屏蔽、缺少来源标识三者之和，不与后面的分类重叠。 */
  invalidUnavailable: number;
  invalidLink: number;
  expiredAtFetch: number;
  expiredInQueue: number;
  priorityZero: number;
  /** 通过全部静态筛选的记录；等于 terminal + waiting + technicalFailure + pending。 */
  eligible: number;
  /** 已有终局决定：qualified / stop / stopped / exclude / unqualified / evidence。 */
  terminal: number;
  /** 已有明确决定等待复查（wait），尚未终局。 */
  waiting: number;
  /** 模型拒绝、持久化的技术失败或错误状态，尚有恢复可能。 */
  technicalFailure: number;
  /** 已合格但尚无决定、也未记录为技术失败。 */
  pending: number;
  breakdown: RawLedgerBreakdown;
};

export type RawLedgerRow = RawLedgerCounts & {
  platform: string;
  label: string;
};

export type RawLedgerChecks = {
  expectedPlatforms: number;
  returnedPlatforms: number;
  missingPlatforms: string[];
  extraPlatforms: string[];
  rawConserved: boolean;
  eligibleConserved: boolean;
  totalsConserved: boolean;
};

export type RawLedgerReport = {
  asOf: string;
  activeDays: number;
  rows: RawLedgerRow[];
  totals: RawLedgerCounts;
  checks: RawLedgerChecks;
};
