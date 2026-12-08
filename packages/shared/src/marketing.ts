// 营销爆款数据集（marketing_ugc）的枚举、类型与纯规则：什么算爆款、哪些送模型、UGC 分、对标账号怎么升降级。
// 规则都是纯函数，api 侧的采集、打标、对标账号任务和网页共用；阈值改了要同步 docs/design/features/marketing-ugc.md。

/** 营销采集的平台。Reddit 不在这里：营销选题看的是起量的内容，Reddit 的起量内容留给机会帖数据集。 */
export const UGC_PLATFORMS = ['x', 'tiktok', 'youtube', 'instagram', 'threads', 'linkedin'] as const;
export type UgcPlatform = (typeof UGC_PLATFORMS)[number];
export const UGC_PLATFORM_LABEL: Record<UgcPlatform, string> = { x: 'X', tiktok: 'TikTok', youtube: 'YouTube', instagram: 'Instagram', threads: 'Threads', linkedin: 'LinkedIn' };
export const isUgcPlatform = (x: unknown): x is UgcPlatform => (UGC_PLATFORMS as readonly unknown[]).includes(x);

/**
 * 一条内容是怎么被发现的：主题搜索、领域事件后的突击搜索、引用链溯源、对标账号跟踪、对标账号转发（顺着转推找回的原帖，作者是原作者）。
 */
export const UGC_DISCOVERY = ['theme_search', 'event_burst', 'quote_chain', 'creator_track', 'creator_repost'] as const;
export type UgcDiscovery = (typeof UGC_DISCOVERY)[number];

/** 能按账号抓时间线的平台（对标账号只在这几个平台）。 */
export const UGC_CREATOR_PLATFORMS = ['x', 'tiktok', 'youtube'] as const;
/** 对标账号的状态：候选（命中过爆款，等人批成跟踪）→ 跟踪（定时抓主页）→ 降频（30 天没爆款，每 3 天抓一次）→ 移除（再 30 天没爆款，停抓）。 */
export const CREATOR_STATUS = ['candidate', 'tracked', 'slowed', 'removed'] as const;
export type CreatorStatus = (typeof CREATOR_STATUS)[number];
export const CREATOR_STATUS_LABEL: Record<CreatorStatus, string> = { candidate: '候选', tracked: '跟踪', slowed: '降频', removed: '移除' };

/** 营销标签：内容形式。 */
export const UGC_FORMATS = ['互动网页', '小游戏', '工具演示', '教程', '对比测评', '梗与段子', '作品展示', '观点', '新闻', '其他'] as const;
/** 版权与肖像风险：none 没有；ip 用了游戏 / 影视 / 品牌 IP；real_person 用了真人肖像；brand 冒用别家品牌。 */
export const UGC_RISKS = ['none', 'ip', 'real_person', 'brand'] as const;
export type UgcRisk = (typeof UGC_RISKS)[number];

/** 互动数统一键：各端点字段名不同（likeCount / likes / like_count），入库前归一成这几个。 */
export const UGC_METRIC_KEYS = ['views', 'likes', 'comments', 'reposts', 'quotes', 'shares', 'saves', 'bookmarks'] as const;
export type UgcMetrics = Partial<Record<(typeof UGC_METRIC_KEYS)[number], number>>;

const n = (v: unknown) => Math.max(0, Number(v ?? 0) || 0);

/**
 * 互动量：点赞 + 评论 + 收藏，转发 / 引用 / 分享算两倍（它们把内容带给新的人）。播放量不算进去，它只用来算互动率。
 * 各平台口径不完全一致（YouTube 搜索结果只有播放数，要单条回抓才有点赞），所以只在同一平台内比较。
 */
export function engagementOf(m: UgcMetrics | Record<string, number> | null | undefined): number {
  const x = (m ?? {}) as Record<string, number>;
  return n(x.likes) + n(x.comments) + n(x.saves) + n(x.bookmarks) + 2 * (n(x.reposts) + n(x.quotes) + n(x.shares));
}
/** 只有播放数的条目（YouTube 搜索、Shorts）按播放的 1% 估互动量，回抓到点赞后以实数为准。 */
export function effectiveEngagement(m: UgcMetrics | Record<string, number> | null | undefined): number {
  const e = engagementOf(m);
  return e > 0 ? e : Math.round(n((m as Record<string, number> | undefined)?.views) * 0.01);
}

/** 平台内互动量排在前这么多比例的条目送模型打标、算爆款 */
export const UGC_TOP_SHARE = 0.3;
/** 互动量达到作者平时（近 20 条的中位数）的这么多倍也算爆款，不管它在平台内排第几 */
export const UGC_HIT_MULTIPLE = 3;
/** 平台内样本太少时百分位没意义：少于这么多条时全部送标 */
export const UGC_MIN_SAMPLE = 5;

/** 同一平台一批条目里排在前 share 比例的互动量门槛（含）。 */
export function topShareCut(values: number[], share = UGC_TOP_SHARE): number {
  if (!values.length) return Infinity;
  const s = [...values].sort((a, b) => b - a);
  return s[Math.max(0, Math.ceil(s.length * share) - 1)];
}

export type UgcCandidate = { key: string; platform: string; engagement: number; baseline?: number };
/**
 * 哪些条目算爆款、送模型打标：平台内互动量前 30%，或互动量达到作者平时 3 倍以上。
 * 百分位按传入的这一批算（调用方传近 7 天同平台的条目），一个平台样本不足 UGC_MIN_SAMPLE 条时全部算。
 */
export function selectHits(items: UgcCandidate[], share = UGC_TOP_SHARE): Set<string> {
  const out = new Set<string>();
  const byPlatform = new Map<string, UgcCandidate[]>();
  for (const it of items) byPlatform.set(it.platform, [...(byPlatform.get(it.platform) ?? []), it]);
  for (const list of byPlatform.values()) {
    const cut = list.length < UGC_MIN_SAMPLE ? 0 : topShareCut(list.map((x) => x.engagement), share);
    for (const it of list) {
      if (it.engagement > 0 && it.engagement >= cut) out.add(it.key);
      else if (it.baseline && it.baseline > 0 && it.engagement >= UGC_HIT_MULTIPLE * it.baseline) out.add(it.key);
    }
  }
  return out;
}

/** 增长速度：最近两次快照之间每小时多出来的互动量。快照按时间升序传入，不足两次时为 0。 */
export function velocityOf(snaps: { at: Date | string; metrics: Record<string, number> }[]): number {
  if (snaps.length < 2) return 0;
  const a = snaps[snaps.length - 2], b = snaps[snaps.length - 1];
  const hours = (new Date(b.at).getTime() - new Date(a.at).getTime()) / 3600_000;
  if (!(hours > 0)) return 0;
  return Math.max(0, (effectiveEngagement(b.metrics) - effectiveEngagement(a.metrics)) / hours);
}

/**
 * UGC 分（0～约 15）：互动量的数量级 + 互动率 + 相对作者平时的倍数 + 增长速度。用来给爆款榜、每日精选排序。
 * 互动量按数量级算，单个超级大号不会一票定音；相对倍数让小号的出圈内容也能排上来；增长速度让还在涨的排在已经到顶的前面。
 */
export function ugcScore(x: { metrics: Record<string, number>; followers?: number; baseline?: number; velocity?: number }): number {
  const e = effectiveEngagement(x.metrics);
  const volume = Math.log10(1 + e);                                                         // 0～约 7
  const denom = n(x.metrics.views) || n(x.followers);
  const rate = denom > 0 ? Math.min(2, (engagementOf(x.metrics) / denom) / 0.05) : 0;       // 互动率 5% 封顶 2 分
  const multiple = x.baseline && x.baseline > 0 ? Math.min(4, Math.max(0, Math.log2(e / x.baseline))) : 0;
  const speed = Math.min(3, Math.log10(1 + n(x.velocity)));
  return Math.round((volume + rate + multiple + speed) * 100) / 100;
}

/** 一组数的中位数（作者基线用） */
export function medianOf(xs: number[]): number {
  const s = xs.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return 0;
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/** 30 天内命中这么多次爆款的作者进候选 */
export const CREATOR_CANDIDATE_HITS = 2;
/** 跟踪中的账号这么多天没出爆款就降频，降频后再这么多天没出就移除 */
export const CREATOR_IDLE_DAYS = 30;
/** 降频后每几天抓一次主页 */
export const CREATOR_SLOW_CADENCE_DAYS = 3;
/** 每天最多提几个「候选 → 跟踪」的提案：跟踪要花钱，由人批 */
export const CREATOR_PROPOSALS_PER_DAY = 5;

/** 作者该不该进候选：30 天内命中 2 次爆款，或已知基线时单帖达到基线 3 倍。 */
export function isCandidate(x: { hits30d: number; bestEngagement: number; baseline?: number }): boolean {
  if (x.hits30d >= CREATOR_CANDIDATE_HITS) return true;
  return Boolean(x.baseline && x.baseline > 0 && x.bestEngagement >= UGC_HIT_MULTIPLE * x.baseline);
}

/**
 * 跟踪账号的收紧：跟踪中 30 天没出爆款降频；降频后又 30 天没出移除；降频期间出了爆款回到跟踪。
 * 「没出爆款」从最近一次命中与开始跟踪（since）里较晚的一个算。只收紧不扩张，扩张（候选 → 跟踪）要人批。
 */
export function nextCreatorStatus(x: { status: CreatorStatus; lastHitAt?: string; since: string; slowedAt?: string }, now = new Date()): CreatorStatus {
  const days = (d?: string) => (d ? (now.getTime() - Date.parse(d)) / 86400_000 : Infinity);
  // 从最近命中与开始跟踪里较晚的一个算：人重新启用、或批准了上次命中较早的候选，不会同一天又被降频
  const idle = Math.min(days(x.lastHitAt), days(x.since));
  if (x.status === 'tracked') return idle >= CREATOR_IDLE_DAYS ? 'slowed' : 'tracked';
  if (x.status === 'slowed') {
    if (x.lastHitAt && x.slowedAt && Date.parse(x.lastHitAt) > Date.parse(x.slowedAt)) return 'tracked';
    return days(x.slowedAt || x.since) >= CREATOR_IDLE_DAYS ? 'removed' : 'slowed';
  }
  return x.status;
}

/** 主题词连续这么多天零爆款就自动停（收紧，可回滚）；加新主题词等人批 */
export const UGC_THEME_IDLE_DAYS = 14;

// ---------- 接口返回的形状 ----------
export type UgcItemView = {
  id: string; dataset: 'marketing_ugc'; platform: string; external_id: string; url: string;
  author: string; author_name: string; author_followers: number; title: string; text: string; lang: string; published_at: string;
  discovery: UgcDiscovery; query: string; source_id: string; parent_id: string;
  /** 最新一次快照的互动数 */
  metrics: Record<string, number>; engagement: number; velocity: number; score: number; fetched_at: string;
  /** 列表按 UGC 分或增速排序时带上：最近两次快照的互动量（与 velocity 同一口径）；不足两次快照为 null。其余情况不带这个字段 */
  trend?: UgcTrend | null;
  /** 转发过这条的对标账号（小写账号名）；没有为空数组 */
  reposted_by: string[];
  /** relevant：和 MeDo 营销相关（false = 判为无关，列表与增量默认不给，见 offtopic 参数） */
  label: null | { relevant: boolean; format: string; hook: string; hook_zh: string; theme: string; replicable: boolean; replicate_how: string; risk: string; fit_platforms: string[]; summary_zh: string; labeled_at: string };
};
/** 列表怎么处理判为无关的爆款：hide 不给（默认）、include 一起给、only 只给无关的（抽查误杀用）。 */
export const UGC_OFFTOPIC = ['hide', 'include', 'only'] as const;
export type UgcOfftopic = (typeof UGC_OFFTOPIC)[number];
export type UgcSnapshotView = { at: string; age_hours: number; metrics: Record<string, number> };
/** 单条详情：字段白名单，不返回平台原始 JSON（里面可能有作者的邮箱、电话、外链等联系方式）；媒体只给图片 / 视频 / 封面链接。 */
export type UgcItemDetailView = UgcItemView & { snapshots: UgcSnapshotView[]; media: string[] };
/** 最近两次快照的互动量（与 velocity 同一口径），给「上升最快」看前后对比；不足两次快照时为 null。 */
export type UgcTrend = { from: { at: string; engagement: number }; to: { at: string; engagement: number } };
/** 网页里一条营销内容的锚点 id（总览亮点、精选定位用）。 */
export const ugcAnchor = (platform: string, externalId: string) => `ugc-${platform}-${externalId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
export type CreatorView = {
  platform: string; handle: string; display_name: string; followers: number; category: string; status: CreatorStatus; origin: string;
  baseline: number; hits_30d: number; last_hit_at: string; first_seen: string; note: string; updated_at: string;
};
/** 网页的对标账号：候选有待审批的「开始跟踪」提案时带提案 id，否则为空串。 */
export type CreatorWebView = CreatorView & { pending_proposal_id: string };
export type UgcAdView = {
  network: string; ad_id: string; advertiser: string; page_id: string; domain: string; text: string; title: string; cta: string;
  landing_url: string; media_url: string; started_at: string; ended_at: string; active: boolean; fetched_at: string;
};
export type UgcPickView = { day: string; rank: number; reason: string; item: UgcItemView };
