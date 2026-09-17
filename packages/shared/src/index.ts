// 前后端共用的枚举、类型与校验。后端 zod 校验入参，前端拿类型。
import { z } from 'zod';

export const SIGNAL_TYPES = ['用户诉求', '使用受阻', '定价与额度', '口碑评价', '竞品动作', '赛道事件'] as const;
export type SignalType = (typeof SIGNAL_TYPES)[number];
export const SENTIMENTS = ['positive', 'negative', 'neutral', 'mixed'] as const;
export const DIRECTIONS = ['bull', 'bear', 'neutral'] as const;
export const MODULES = ['生成质量', '部署与域名', '数据库与后端', '集成与接口', '计费与额度', '编辑与协作', '移动端', '模型与能力', '其他'] as const;
export const BRAND_KEYS = ['medo', 'lovable', 'bolt', 'v0', 'replit', 'base44', 'manus', 'emergent', 'other', 'industry'] as const;
export const DEMAND_STATUS = ['待评估', '已确认', '已排期', '已上线', '不做'] as const;
export const LABEL_OVERRIDE_FIELDS = ['relevant', 'brand', 'sentiment', 'signal_type', 'module', 'pain_point'] as const;
export const CONFIG_KEYS = ['brands', 'budget', 'industry_subreddits'] as const;
export const PROMPT_VERSION = 'enrich_v1';

export const BRAND_LABEL: Record<string, string> = {
  medo: 'MeDo', lovable: 'Lovable', bolt: 'Bolt', v0: 'v0', replit: 'Replit', base44: 'Base44', manus: 'Manus', emergent: 'Emergent', industry: '赛道', other: '其他',
};
export const PLATFORM_LABEL: Record<string, string> = {
  x: 'X', reddit: 'Reddit', reddit_comment: 'Reddit 评论', youtube: 'YouTube', hn: 'Hacker News', producthunt: 'Product Hunt', changelog: '更新日志',
};
export const SENTIMENT_LABEL: Record<string, string> = { positive: '正面', negative: '负面', neutral: '中性', mixed: '褒贬不一' };
export const DIRECTION_LABEL: Record<string, string> = { bull: '对我们利多', bear: '对我们利空', neutral: '中性' };

// ---------- API 响应类型 ----------
export type Overview = {
  total: number; authors: number; unlabeled: number; range: [string, string];
  by: Record<'brand' | 'signal_type' | 'sentiment' | 'direction' | 'platform' | 'module', Record<string, number>>;
  daily: { dt: string; brand: string; c: number }[];
};
export type Mention = {
  platform: string; external_id: string; kind: string; author: string; title: string; text: string; url: string;
  community: string; metrics: Record<string, number>; published_at: string; brand_hint: string;
  relevant: number; brand: string; sentiment: string; signal_type: string; direction: string; impact: number;
  module: string; summary_zh: string; pain_point: string; has_comparison: number;
};
export type Demand = {
  demand_id: string; title: string; signal_type: string; module: string; status: string; status_reason: string; icafe_card: string;
  mention_count: number; author_count: number; brands: string[]; first_seen: string; last_seen: string; sample_ids: string[];
};
export type Report = { report_type: 'daily' | 'weekly'; period_start: string; period_end: string; summary_md: string; stats: string; ku_doc_url: string; built_at: string };
export type Usage = {
  month: string; total_cost: number; competitors_stopped: boolean;
  by_source: { provider: string; source: string; records: number; new_records: number; cost: number }[];
  daily: { dt: string; provider: string; cost: number; records: number }[];
  budget: Record<string, number>;
};
export type Brand = {
  name: string; label: string; is_own: boolean; enabled: boolean; x_query: string; x_hourly: boolean; x_daily_cap: number;
  x_official: string[]; reddit_keywords: string[]; reddit_subreddits: string[]; changelog_urls: string[]; hn_query: string;
};
export type Config = { brands: Brand[]; budget: Record<string, number>; industry_subreddits: string[]; prompt_version: string; signal_types: readonly string[] };

// ---------- 入参 schema ----------
export const LoginSchema = z.object({ user: z.string().min(1).max(64), password: z.string().min(1) });
export const ConfigPutSchema = z.object({ key: z.enum(CONFIG_KEYS), value: z.unknown() });
export const OverrideSchema = z.object({ platform: z.string().min(1), external_id: z.string().min(1), field: z.enum(LABEL_OVERRIDE_FIELDS), value: z.string() });
export const DemandUpdateSchema = z.object({
  demand_id: z.string().min(1), status: z.string().optional(), status_reason: z.string().optional(), icafe_card: z.string().optional(), title: z.string().optional(),
});
export const LabelsInSchema = z.object({
  model: z.string().default(''), prompt_version: z.string().default(PROMPT_VERSION),
  raw: z.string().optional(), labels: z.array(z.record(z.string(), z.unknown())).optional(), ids: z.array(z.string()).optional(),
});
export const ReportInSchema = z.object({
  report_type: z.enum(['daily', 'weekly']), period_start: z.string(), period_end: z.string(), summary_md: z.string(),
  stats: z.record(z.string(), z.unknown()).default({}), ku_doc_url: z.string().default(''), sent: z.boolean().default(false),
});
