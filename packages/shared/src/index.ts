// 前后端共用的枚举、类型与校验。后端 zod 校验入参，前端拿类型。
import { z } from 'zod';

// ---------- 枚举 ----------
/** 信号类型：一条内容「是什么」。前五类会归并成话题。 */
export const SIGNAL_TYPES = ['需求', '卡点', '产品动作', '领域事件', '可学做法', '口碑', '其他'] as const;
export type SignalType = (typeof SIGNAL_TYPES)[number];
export const TOPIC_KINDS = ['需求', '卡点', '产品动作', '领域事件', '可学做法'] as const;
export type TopicKind = (typeof TOPIC_KINDS)[number];
/** 来源角色。official / media 的内容可以直接陈述；user 是个人说法，要带「有用户」限定；promo 一律不算情报。 */
export const SOURCE_ROLES = ['official', 'media', 'user', 'promo'] as const;
export type SourceRole = (typeof SOURCE_ROLES)[number];

/**
 * 热度分 0–6：粉丝量级（0–3）+ 互动量级（0–3），全部按数量级分档，不受单个极端值影响。
 * X 有粉丝数；Reddit / HN 没有作者粉丝数，互动量级翻倍代替。用代码算而不是让模型估，
 * 因为模型会把「内容听起来重要」和「真的有人看」混在一起。
 */
export function reachScore(platform: string, metrics: Record<string, number | string | undefined> | null | undefined): number {
  const n = (k: string) => Number(metrics?.[k] ?? 0) || 0;
  const tier = (v: number, cuts: [number, number, number]) => (v >= cuts[2] ? 3 : v >= cuts[1] ? 2 : v >= cuts[0] ? 1 : 0);
  if (platform === 'x') return tier(n('followers'), [1_000, 10_000, 100_000]) + tier(n('likes') + 2 * n('reposts') + n('replies'), [10, 100, 1_000]);
  if (platform === 'reddit' || platform === 'reddit_comment' || platform === 'hn') return 2 * tier(n('upvotes') + n('comments'), [10, 50, 200]);
  return 0;
}
/** 单人、非官方的内容要进「今日热点」，热度分至少要到这个数（例：万粉账号且有十几个互动，或帖子本身上百互动）。 */
export const HOT_MIN_REACH = 3;

/**
 * 情报价值分：决定各板块的排序，以及低于阈值的不进首页与简报（内容流里仍能查到）。
 * impact 是模型按锚点给的，其余都是代码算的硬指标，避免「模型觉得重要」一票定音。
 */
export function valueScore(x: { useful: boolean; impact: number; reach: number; people?: number; source_role?: string; module?: string; tier?: ProductTier }): number {
  if (!x.useful || x.source_role === 'promo') return 0;
  const role = x.source_role === 'official' ? 2 : x.source_role === 'media' ? 1 : 0;
  const people = Math.min(3, Math.max(0, (x.people ?? 1) - 1));
  const ours = x.module && x.module !== '其他' ? 1 : 0; // 落在我们也有的产品模块上，对 MeDo 更有参考价值
  return Math.min(10, x.impact) + x.reach + role + people + ours + tierWeight(x.tier);
}
/** 低于此分的不进首页与简报。单人无传播的用户帖（impact 2 + reach 0）刚好在线下。 */
export const VALUE_MIN = 4;

export const SENTIMENTS = ['positive', 'negative', 'neutral', 'mixed'] as const;
export const MODULES = ['生成质量', '部署与域名', '数据库与后端', '集成与接口', '计费与额度', '编辑与协作', '移动端', '模型与能力', '设计与界面', '其他'] as const;
export const TOPIC_STATUS = ['待评估', '已确认', '已排期', '已上线', '不做'] as const;
export const LABEL_OVERRIDE_FIELDS = ['relevant', 'useful', 'brand', 'sentiment', 'signal_type', 'module', 'topic', 'source_role'] as const;
export const SOURCE_TYPES = ['x_search', 'x_account', 'reddit_subreddit', 'reddit_keyword', 'hn_query', 'feed', 'changelog', 'producthunt'] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];
export const STRATEGY_KEYS = ['products', 'sources', 'budget', 'prompts'] as const;
export type StrategyKey = (typeof STRATEGY_KEYS)[number];
export const PROMPT_NAMES = ['enrich', 'cluster', 'consolidate', 'digest', 'review', 'audit'] as const;
export const TASK_KINDS = ['collect_hourly', 'collect_daily', 'label', 'cluster', 'consolidate', 'digest', 'weekly_digest', 'review', 'audit', 'recluster', 'source_test', 'pipeline'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
/** 提示词文件名（apps/api/prompts/<file>.md）。改版本只改这里：打标的重洗游标 PROMPT_VERSION 由它派生。 */
export const PROMPT_FILES: Record<(typeof PROMPT_NAMES)[number], string> = {
  enrich: 'enrich_v4', cluster: 'cluster_v4', consolidate: 'consolidate_v3', digest: 'digest_v4', review: 'review_v5', audit: 'audit_v1',
};
/** 打标标签上记的版本，同时充当重洗游标：换 enrich 文件即触发全量重新打标。 */
export const PROMPT_VERSION = PROMPT_FILES.enrich;
/** 访客建议：想让雷达多看什么。 */
export const FEEDBACK_KINDS = ['信息源', '领域方向', '产品', '其他'] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
export const FEEDBACK_STATUS = ['pending', 'adopted', 'dismissed'] as const;
/** 首页全景表的列：哪些信号值得按产品横向比 */
export const LANDSCAPE_SIGNALS = ['需求', '卡点', '产品动作', '可学做法'] as const;

export const PLATFORM_LABEL: Record<string, string> = {
  x: 'X', reddit: 'Reddit', reddit_comment: 'Reddit 评论', hn: 'Hacker News', producthunt: 'Product Hunt', changelog: '更新日志', feed: '博客 / 订阅源',
};
export const SENTIMENT_LABEL: Record<string, string> = { positive: '正面', negative: '负面', neutral: '中性', mixed: '褒贬不一' };
export const SOURCE_TYPE_LABEL: Record<SourceType, string> = {
  x_search: 'X 搜索', x_account: 'X 账号', reddit_subreddit: 'Reddit 社区', reddit_keyword: 'Reddit 关键词', hn_query: 'Hacker News 搜索', feed: 'RSS / Atom', changelog: '更新日志页', producthunt: 'Product Hunt',
};
export const SOURCE_PROVIDER: Record<SourceType, 'x_api' | 'brightdata' | 'free'> = {
  x_search: 'x_api', x_account: 'x_api', reddit_subreddit: 'brightdata', reddit_keyword: 'brightdata', hn_query: 'free', feed: 'free', changelog: 'free', producthunt: 'free',
};

// ---------- 策略（白盒配置） ----------
/**
 * 产品分层。MeDo 是「一句话生成应用」，所以同赛道的生成类产品才是竞品，面向开发者的编码 Agent / IDE 只是参考：
 * 它们的用户、场景和我们不同，讨论量却比竞品还大，不分层会淹掉真正该看的东西。
 */
export const PRODUCT_TIERS = ['competitor', 'adjacent', 'reference'] as const;
export type ProductTier = (typeof PRODUCT_TIERS)[number];
export const PRODUCT_TIER_LABEL: Record<ProductTier, string> = { competitor: '竞品', adjacent: '相邻赛道', reference: '参考' };
export const PRODUCT_TIER_HINT: Record<ProductTier, string> = {
  competitor: 'AI 生成应用 / 网站，和我们正面竞争，第一参考源',
  adjacent: '无代码建站等相邻赛道，抢同一批用户但路径不同',
  reference: '面向开发者的编码 Agent / IDE，不是竞品，只在对我们有迁移价值时看',
};
/** 分层在价值分里的加权。参考类不加分，靠内容本身的分量排上来。 */
export function tierWeight(tier?: ProductTier): number { return tier === 'competitor' ? 2 : tier === 'adjacent' ? 1 : 0; }
/** 名单外的产品名怎么算：领域整体按相邻，认不出的按参考（新产品在进名单之前不该挤掉竞品）。 */
export function tierOfBrand(brand: string, byName: Map<string, ProductTier>): ProductTier { return byName.get(brand) ?? (brand === 'industry' ? 'adjacent' : 'reference'); }
/** 首页每个板块里，纯参考类内容最多占几条。话题只要沾一个竞品或领域整体就不受这个限制。 */
export const REFERENCE_MAX = { topics: 2, events: 3, learnables: 2 } as const;

export type Product = { name: string; label: string; is_own: boolean; enabled: boolean; tier: ProductTier; aliases: string[]; website: string; note: string };
export type Source = {
  id: string; type: SourceType; name: string; enabled: boolean;
  /** 类型相关参数：x_search.query / x_account.handle / reddit_subreddit.subreddit / reddit_keyword.keyword / hn_query.query / feed.url / changelog.url */
  params: Record<string, string>;
  product: string;            // 归属产品 slug；'' = 领域
  cap: number;                // 每次最多取多少条（0 = 不限）
  schedule: 'hourly' | 'daily';
  note: string; added_by: string; added_at: string;
};
export type Budget = Record<string, number>;
export type Strategy = { products: Product[]; sources: Source[]; budget: Budget; prompts: Record<string, string> };
export type StrategyVersion = { version: number; created_by: string; reason: string; changed_keys: string[]; created_at: string };
export type Change = { key: StrategyKey; op: 'add' | 'update' | 'remove' | 'set'; id?: string; field?: string; value?: unknown };
export type Proposal = {
  proposal_id: string; created_by: string; status: 'pending' | 'approved' | 'rejected'; title: string; reason: string; evidence: string;
  changes: Change[]; decided_by: string; decision_note: string; applied_version: number; created_at: string; updated_at: string;
};

// ---------- 数据 ----------
export type Mention = {
  platform: string; external_id: string; kind: string; author: string; title: string; text: string; url: string; source_id: string;
  community: string; metrics: Record<string, number>; published_at: string; brand_hint: string;
  relevant: number; useful: number; why_useful: string; brand: string; products: string[]; sentiment: string; signal_type: string; impact: number;
  module: string; summary_zh: string; topic: string; quote: string; quote_zh: string; has_comparison: number; topic_id: string;
  /** 来源角色：official / media / user / promo；重新打标之前的旧标签为空 */
  source_role?: string;
};
export type Topic = {
  topic_id: string; kind: string; title: string; title_override: string; description: string; status: string; status_reason: string; merged_into: string;
  mention_count: number; author_count: number; products: string[]; platforms: string[]; first_seen: string; last_seen: string; sample_ids: string[];
  daily: { dt: string; c: number }[]; new_7d: number; prev_7d: number; updated_by: string; updated_at: string;
};
export type Task = {
  run_id: string; kind: string; status: string; trigger: string; input: string; output: string; error: string;
  cost_usd: number; tokens_in: number; tokens_out: number; started_at: string; finished_at: string | null;
};
export type Report = { report_type: 'daily' | 'weekly'; period_start: string; period_end: string; summary_md: string; stats: string; built_at: string };
/** AI 写的要点：一句结论 + 指向输入里真实存在的话题或原文（不在输入里的引用会被丢弃） */
export type Highlight = { text: string; signal: string; topic_id?: string; url?: string };
/** 简报的结构化部分（reports.stats JSON）。v3 新增的字段都是可选的，旧报告照常显示。 */
export type Brief = {
  headline: string;
  highlights?: Highlight[];
  /** cost_usd 只对管理员返回，访客看到的是 0 */
  counts: { total: number; relevant: number; useful: number; cost_usd: number; sources: number; signals?: Record<string, number> };
  /** 产品 × 信号：本期有用内容按产品分行，每行按 LANDSCAPE_SIGNALS 计数 */
  landscape?: { product: string; total: number; cells: Record<string, number> }[];
  /** 本期「卡点」按产品模块分布 */
  modules?: Record<string, number>;
  topics: { topic_id: string; kind: string; title: string; count: number; /** 本期提到的不同作者数；旧报告没有 */ people?: number; delta: number; products: string[]; why: string; is_new?: boolean }[];
  /** source_role / value 是 v4 加的：前者决定转述口吻，后者是排序用的价值分；旧报告没有 */
  events: { title: string; product: string; dt: string; url: string; summary: string; source_role?: string; value?: number }[];
  learnables: { title: string; why: string; url: string; source_role?: string; value?: number }[];
  medo: { summary: string; url: string; sentiment: string }[];
};
/** 质检结果：热点里「只读标题会误解原文」的疑似条目，管理员可以一键采纳改写。 */
export type AuditSuspect = { id: string; platform: string; external_id: string; url: string; topic: string; problem: string; fix: string; source_role: string };
export type AuditReport = { at: string; checked: number; suspects: AuditSuspect[] };
/** 判断质量的漂移指标：近 N 天对比再往前 N 天。比率都是 0～1。 */
export type QualityWindow = { labeled: number; relevant_rate: number; useful_rate: number; override_rate: number };
export type QualityDrift = { days: number; now: QualityWindow; prev: QualityWindow; pain_topics: number; pain_singleton_rate: number };
export type Feedback = {
  feedback_id: string; kind: FeedbackKind; text: string; url: string; contact: string; status: (typeof FEEDBACK_STATUS)[number];
  note: string; handled_by: string; created_at: string; updated_at: string;
};
export type Usage = {
  month: string; total_cost: number; llm_cost: number;
  by_source: { provider: string; source: string; source_id: string; records: number; new_records: number; cost: number }[];
  daily: { dt: string; provider: string; cost: number; records: number }[];
  budget: Budget;
};
export type SourceStat = {
  source_id: string; records: number; new_records: number; labeled: number; relevant: number; useful: number; cost: number; last_run: string;
  /** 窗口内失败的轮数、最近一次报错与时间；last_error_at 晚于 last_run 表示现在还在失败 */
  failed_runs?: number; last_error?: string; last_error_at?: string;
};
export type Overview = {
  range: [string, string]; total: number; relevant: number; useful: number; unlabeled: number; authors: number;
  by: Record<'brand' | 'signal_type' | 'sentiment' | 'platform' | 'module', Record<string, number>>;
  daily: { dt: string; total: number; useful: number }[];
};

/** 解 HTML 实体（HN 等来源的正文带 &#x27; &quot; 之类）。只处理实体，不处理标签。 */
export function decodeEntities(s: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return named[e.toLowerCase()] ?? m;
  });
}

// ---------- 入参 schema ----------
export const LoginSchema = z.object({ user: z.string().trim().min(1).max(100).refine((u) => !u.includes('|'), '账号不能包含 |'), password: z.string().min(1).max(200) });
/** website 是给机器人的陷阱字段：真人看不到，填了就当垃圾丢掉 */
export const FeedbackSchema = z.object({
  kind: z.enum(FEEDBACK_KINDS),
  text: z.string().trim().min(4, '多写几个字，说说为什么值得看').max(1000),
  url: z.union([z.literal(''), z.string().trim().url('链接格式不对').max(500).refine((u) => /^https?:\/\//i.test(u), '只收 http / https 链接')]).default(''),
  contact: z.string().trim().max(100).default(''),
  website: z.string().max(200).default(''),
});
export const FeedbackDecisionSchema = z.object({ feedback_id: z.string().min(1).max(64), status: z.enum(['adopted', 'dismissed', 'pending']), note: z.string().max(500).default('') });
export const StrategyPutSchema = z.object({ key: z.enum(STRATEGY_KEYS), value: z.unknown(), reason: z.string().max(500).default('') });
export const StrategyRollbackSchema = z.object({ version: z.number().int().positive(), reason: z.string().max(500).default('') });
export const OverrideSchema = z.object({ platform: z.string().min(1), external_id: z.string().min(1), field: z.enum(LABEL_OVERRIDE_FIELDS), value: z.string() });
export const TopicUpdateSchema = z.object({
  topic_id: z.string().min(1), title: z.string().max(200).optional(), status: z.enum(TOPIC_STATUS).optional(), status_reason: z.string().max(500).optional(),
  merge_into: z.string().optional(), description: z.string().max(1000).optional(),
});
export const ProposalDecisionSchema = z.object({ proposal_id: z.string().min(1), decision: z.enum(['approve', 'reject']), note: z.string().max(500).default('') });
export const RunTaskSchema = z.object({ kind: z.enum(TASK_KINDS), params: z.record(z.string(), z.unknown()).default({}) });
export const SourceTestSchema = z.object({ source: z.object({ type: z.enum(SOURCE_TYPES), params: z.record(z.string(), z.string()), cap: z.number().int().min(1).max(50).default(10) }) });
