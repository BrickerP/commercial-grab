// Wizstar 雷达的共享契约：线索、证据、卡片、产品建议、能力基线、平台政策、人工标注、成员与角色、两档模型。
// 口径见 docs/design/core/wizstar-radar-prd.md；前后端与各模块都从这里取枚举和类型，不各写一份。
import { z } from 'zod';
import type { ContactProof } from './outreach';

// ---------- 线索 ----------
export const USER_TYPES = ['b2b', 'individual', 'undetermined'] as const;
export type UserType = (typeof USER_TYPES)[number];
export const USER_TYPE_LABEL: Record<UserType, string> = { b2b: 'B 端线索', individual: '个人用户', undetermined: '待判定' };
export const LEAD_KINDS = ['company', 'person', 'undetermined'] as const;
export type LeadKind = (typeof LEAD_KINDS)[number];
/** 画像匹配度、建联意向度、可建联性共用的四档 */
export const LEVELS = ['高', '中', '低', '待定'] as const;
export type Level = (typeof LEVELS)[number];
export const QUEUES = ['priority', 'nurture', 'none'] as const;
export type LeadQueue = (typeof QUEUES)[number];
export const QUEUE_LABEL: Record<LeadQueue, string> = { priority: '销售优先队列', nurture: '待培育池', none: '不推' };
export const CONTACT_PERMISSIONS = ['公开回复', '商务联系', '仅观察'] as const;
export type ContactPermission = (typeof CONTACT_PERMISSIONS)[number];
export const ORG_TYPES = ['电商机构', 'MCN', '品牌商家', '代理商', '电商服务商', '企业', '内容团队', '创作者', '个人'] as const;
export const LEAD_INVALID = '无效';
export const B2B_STATUSES = ['待评估', '销售待领取', '已建联', '已回复', '已约 Demo', '已体验', LEAD_INVALID] as const;
export const INDIVIDUAL_STATUSES = ['待评估', '已邀请体验', '已使用', '已加入私域', '持续运营', LEAD_INVALID] as const;
export const LEAD_STATUSES = [...new Set([...B2B_STATUSES, ...INDIVIDUAL_STATUSES])] as [string, ...string[]];
export const INVALID_REASONS = ['非目标', '无需求', '无法建联', '重复', '时机不合适', '已是客户', '其他'] as const;
export type InvalidReason = (typeof INVALID_REASONS)[number];
/** 这两种无效原因不算「判错了」，不进负样本 */
export const INVALID_NOT_NEGATIVE: readonly InvalidReason[] = ['时机不合适', '无法建联'];
/** 某类线索可走的状态（待判定按 B 端流转） */
export const statusesFor = (t: UserType): readonly string[] => (t === 'individual' ? INDIVIDUAL_STATUSES : B2B_STATUSES);
/** 同为优先队列时排在前面的平台站点（Wizstar 直播官方确认支持） */
export const PRIORITY_MARKETS = [{ platform: 'Shopee', market: 'TW' }, { platform: 'Shopee', market: 'ID' }, { platform: 'Shopee', market: 'TH' }] as const;
/**
 * 需不需要重活复核并生成建联草稿：B 端进优先队列或待培育池；个人用户可建联性不是「低」。
 * 「仅观察」的档案不写草稿。
 */
export function needsDraft(l: { user_type: string; queue: string; reachability: string; contact_permission: string }): boolean {
  if (l.contact_permission === '仅观察') return false;
  if (l.user_type === 'b2b') return l.queue === 'priority' || l.queue === 'nurture';
  if (l.user_type === 'individual') return l.reachability !== '低';
  return false;
}
/** 评分规则（底线规则）：三项都高进优先队列；画像匹配高但意向不足进待培育池；其余不推 */
export function queueOf(l: { user_type: string; fit: string; intent: string; reachability: string }): LeadQueue {
  if (l.fit === '高' && l.intent === '高' && l.reachability === '高') return 'priority';
  if (l.fit === '高') return 'nurture';
  return 'none';
}

export type SupportStatus = '官方确认支持' | '公开资料未观察到' | '内部确认';
export type LeadSupport = { platform: string; market: string; status: SupportStatus; capability_id: string }[];
export type LeadPolicyRisk = { platform: string; market: string; risk: string; policy_id: string; statement: string }[];
/** 公开观察到的商务入口。商务邮箱只代表公开页面可见，不代表已核验可投递。 */
export type BusinessContact = { kind: string; value: string; url: string };

export type Lead = {
  lead_id: string; kind: LeadKind; company_lead_id: string; user_type: UserType;
  name: string; country: string; language: string; org_type: string; track: string; tracks: string[]; platforms: string[]; markets: string[];
  domain: string; profile_urls: string[];
  wizstar_support: LeadSupport; policy_risk: LeadPolicyRisk;
  scene: string; target_role: string; current_tools: string[]; pain_points: string[];
  fit: Level; intent: Level; reachability: Level; queue: LeadQueue; reason: string;
  contact_permission: ContactPermission; business_contacts: BusinessContact[];
  draft: string; draft_zh: string; draft_channel: string; draft_at: string | null;
  status: string; invalid_reason: string; invalid_note: string; owner_email: string; claimed_at: string | null;
  merged_into: string; suppressed: boolean; locked_fields: string[]; judged_by: string; prompt_version: string; lessons_version?: number;
  first_seen: string; last_signal_at: string; judged_at: string | null; updated_at: string;
  /** 建联草稿引用的证据 id（EvidenceItem.id） */
  draft_evidence_ids: string[];
};
export const EVIDENCE_KINDS = ['帖子', 'LinkedIn 资料', '社媒主页', '官网', '招聘', '采购', '公开合作', '服务商名录', '店铺与直播间'] as const;
export const EVIDENCE_SIGNALS = ['画像匹配', '需求', '痛点', '采购意向', '招聘', '在用竞品'] as const;
/** 出处标签（底线规则）：官方、媒体报道、官方广告、用户自述、推广帖 */
export const SOURCE_LABELS = ['官方', '媒体报道', '官方广告', '用户自述', '推广帖'] as const;
/** 能作为「高意向」证据的信号：个人资料和主页不能 */
export const INTENT_SIGNALS: readonly string[] = ['需求', '痛点', '采购意向', '招聘'];
export type LeadEvidence = {
  lead_id: string; kind: string; signal: string; source_label: string; url: string; url_hash: string; mention_id: string;
  excerpt: string; language: string; observed_at: string | null; added_by: string; irrelevant: boolean; updated_at: string;
  /** 页面标题：人工补充来源时抓到的标题；来自内容表的为空，标题读原文 */
  title: string;
};
/**
 * 共享证据库的一条：origin=mention 是内容表的原文（id = platform:external_id），
 * origin=lead_evidence 是挂在档案上的证据（id = lead_id:url_hash，标注 target_type=evidence 时用它）。
 */
export type ProjectCitation = { who: string; headline: string; facts: ContactProof[] };
/** 内部规则标签的模型前缀；规则理由属于内部审计，不是模型生成的读者摘要。 */
export const INTERNAL_RULE_MODEL_PREFIX = 'rule/';
export const isInternalRuleModel = (model: unknown): boolean => String(model ?? '').startsWith(INTERNAL_RULE_MODEL_PREFIX);
/** 证据摘要口径：只有模型标签的摘要可以作为 reader summary；规则行、模型空结果、未打标和仅原文的档案证据分别标明。 */
export const EVIDENCE_SUMMARY_STATUSES = ['model', 'model_empty', 'rule_internal', 'unlabeled', 'source_only'] as const;
export type EvidenceSummaryStatus = (typeof EVIDENCE_SUMMARY_STATUSES)[number];
export type EvidenceItem = {
  kind: string; citations: ProjectCitation[];
  id: string; origin: 'mention' | 'lead_evidence'; url: string; title: string; excerpt: string; platform: string; source_label: string;
  language: string; observed_at: string | null; lead_id: string; mention_id: string; irrelevant: boolean;
  captured_at: string;
  /** 只有模型标签生成的摘要才会出现在这里；内部规则理由、空结果与无摘要来源一律为空，不伪造摘要。 */
  summary: string; summary_status: EvidenceSummaryStatus; signal: string; role: string;
  judged: boolean; corrected: boolean; relevant: boolean; useful: boolean;
  /** 同一原文只展示一次，每个关联档案都能分别改判。 */
  profiles: { id: string; name: string; evidence_id: string; irrelevant: boolean; manual: boolean }[];
};
export type LeadEvent = { lead_id: string; action: string; from_status: string; to_status: string; invalid_reason: string; note: string; actor: string; at: string };

// ---------- 卡片与产品建议 ----------
export const CARD_KINDS = ['gap', 'learnable', 'narrative', 'newcomer'] as const;
export type CardKind = (typeof CARD_KINDS)[number];
export const CARD_KIND_LABEL: Record<CardKind, string> = { gap: '差异点', learnable: '可借鉴功能', narrative: '竞品叙事', newcomer: '新兴竞品' };
export const CARD_STATUSES: Record<CardKind, readonly string[]> = {
  gap: ['待评估', '已采纳', '忽略'],
  learnable: ['待评估', '已采纳', '忽略'],
  narrative: ['待评估', '已收藏', '已采用', '忽略'],
  newcomer: ['观察中', '转入固定竞品', '转入扩展监控', '继续观察', '停止关注'],
};
/** 处理时原因必填的状态 */
export const CARD_REASON_REQUIRED = ['忽略', '停止关注'] as const;
export type IntelCard = {
  card_id: string; kind: CardKind; track: string; product: string; title: string; evidence_ids: string[]; capability_ids: string[];
  /** 按 kind 的专有字段（PRD「卡片」表），键用中文字段名 */
  fields: Record<string, unknown>;
  status: string; status_reason: string; decided_by: string; decided_at: string | null; judged_by: string; prompt_version: string; created_at: string; updated_at: string;
};
export const SUGGESTION_VERDICTS = ['已有', '部分已有', '未观察到'] as const;
export const SUGGESTION_STATUSES = ['待评审', '采纳', '不采纳'] as const;
/** 建议的性质：对照结论为「已有」的只能是体验问题或认知问题 */
export const SUGGESTION_CHANGE_TYPES = ['新增功能', '体验问题', '认知问题'] as const;
/** 产品建议里引用证据的用户自述账号数，口径由服务端按原始证据重算。 */
export const FEEDBACK_ACCOUNTS_LABEL = '反馈账号数';
/** 这个数只覆盖本条建议引用的证据，不能把多条建议相加当作一个问题族的人数。 */
export const FEEDBACK_ACCOUNTS_SCOPE_NOTE = '按本条建议引用证据去重，跨建议不去重，请勿相加';
export type Suggestion = {
  suggestion_id: string; track: string; card_id: string; title: string; change_type: (typeof SUGGESTION_CHANGE_TYPES)[number];
  q_user_problem: string; q_evidence: string; evidence_ids: string[]; q_current: string; capability_ids: string[];
  q_gap: string; q_change: string; q_acceptance: string; q_unknown: string;
  verdict: (typeof SUGGESTION_VERDICTS)[number];
  /** 服务端从原始证据重算：仅 user / 用户自述，平台 + 稳定账号 ID，同账号只计一次；范围仅限本条引用的证据 */
  feedback_accounts: number;
  /** 反馈账号数不足 2 时为单案例（服务端按证据计算） */
  single_case: boolean;
  status: (typeof SUGGESTION_STATUSES)[number]; status_reason: string; reviewed_by: string; reviewed_at: string | null;
  judged_by: string; prompt_version: string; created_at: string; updated_at: string;
};

// ---------- 能力基线与平台政策 ----------
export const CAPABILITY_STATUSES = ['官方确认', '官方宣传', '公开资料未观察到', '内部确认'] as const;
export const CAPABILITY_BASIS = ['公开资料', '内部确认'] as const;
export const CAPABILITY_SOURCE_TYPES = ['帮助中心', '定价页', 'API 文档', '功能页', '模型页', '企业方案页', '对比页', '新闻稿', '媒体报道', '第三方转述'] as const;
/** 能力域（替换 MeDo 的 MODULES） */
export const CAPABILITY_DOMAINS = ['数字人直播', '实时互动', '数字人视频', '视频生成', '视频翻译与配音', '形象与声音', '多语言', '平台与站点', '企业与 API', '定价与套餐', '其他'] as const;
export type Capability = {
  capability_id: string; basis: string; domain: string; name: string; statement: string; limits: string; languages: string[]; entry: string;
  status: (typeof CAPABILITY_STATUSES)[number]; source_type: string; source_url: string; verified_at: string | null; confirmed_by: string; conflict: boolean; note: string;
  updated_by: string; updated_at: string;
};
/** 后三项是 PRD「平台 AI 直播政策」表里的影响取值 */
export const POLICY_RISKS = ['允许', '有条件', '限制', '禁止', '待确认', '需申请', '需申报', '公开资料未观察到'] as const;
export type PlatformPolicy = {
  platform: string; market: string; policy_id: string; topic: string; statement: string; risk: (typeof POLICY_RISKS)[number];
  source_url: string; source_type: string; verified_at: string | null; confirmed_by: string; conflict: boolean; note: string; updated_by: string; updated_at: string;
};
export type ChangeProposal = {
  proposal_id: string; target: 'capability' | 'policy'; target_key: string; before: Record<string, unknown> | null; after: Record<string, unknown>;
  source_url: string; excerpt: string; reason: string; status: 'pending' | 'accepted' | 'rejected'; decided_by: string; decided_at: string | null; judged_by: string; created_at: string;
};

// ---------- 人工标注 ----------
export const ANNOTATION_TARGETS = ['lead', 'evidence', 'card', 'suggestion', 'capability_diff', 'mention'] as const;
export type AnnotationTarget = (typeof ANNOTATION_TARGETS)[number];
/** 可标注的字段：线索的字段直接用列名，改判后覆盖并锁定；其余是判断类字段 */
export const ANNOTATION_FIELDS = [
  'user_type', 'is_target', 'fit', 'intent', 'reachability', 'org_type', 'track', 'scene', 'duplicate', 'irrelevant',
  'capability_match', 'suggestion_quality', 'invalid_reason', 'relevant', 'useful', 'signal_type',
] as const;
export type AnnotationField = (typeof ANNOTATION_FIELDS)[number];
/** 线索上人工改判即覆盖并永久锁定的字段 */
export const LEAD_LOCKABLE_FIELDS: readonly AnnotationField[] = ['user_type', 'fit', 'intent', 'reachability', 'org_type', 'track', 'scene'];
export type Annotation = {
  target_type: AnnotationTarget; target_id: string; field: string; model_value: string; human_value: string;
  prompt_version: string; lessons_version?: number; model_tier: string; source_id: string; track: string; user_type: string; annotator_email: string; note: string; created_at: string;
};

// ---------- 成员与角色 ----------
export const ROLES = ['admin', 'sales', 'product'] as const;
export type Role = (typeof ROLES)[number];
export const ROLE_LABEL: Record<Role, string> = { admin: '管理员', sales: '销售', product: '产品' };
/** 写操作权限矩阵（PRD「账号与角色」）。看页面不在这里：登录成员都能看 */
export const PERMISSIONS = {
  lead_write: ['admin', 'sales'],
  evidence_add: ['admin', 'sales', 'product'],
  narrative_card: ['admin', 'sales', 'product'],
  product_review: ['admin', 'product'],
  baseline_write: ['admin', 'product'],
  admin: ['admin'],
} as const satisfies Record<string, readonly Role[]>;
export type Permission = keyof typeof PERMISSIONS;
export const can = (role: string | undefined, p: Permission): boolean => (PERMISSIONS[p] as readonly string[]).includes(String(role ?? ''));
export type Member = { email: string; role: Role; enabled: boolean; added_by: string; added_at: string; updated_at: string };

// ---------- 两档模型 ----------
export const MODEL_TIERS = ['fast', 'heavy'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
/**
 * 每个提示词用哪一档（PRD「两档模型」）。lead_judge 首判走 fast、复核（含建联草稿）走 heavy，调用方按场景传 tier 覆盖。
 * 不在表里的提示词走 fast。
 */
export const PROMPT_TIER: Record<string, ModelTier> = {
  search_plan: 'heavy', buyer_action: 'heavy', discovery_review: 'heavy', buyer_scan: 'fast', buyer_review: 'heavy', enrich: 'fast', lead_judge: 'fast', cluster: 'fast', consolidate: 'fast', merge_check: 'fast',
  lead_recheck: 'heavy', cards: 'heavy', suggest: 'heavy', capability_diff: 'heavy', digest: 'heavy', weekly: 'heavy', review: 'heavy', audit: 'heavy', lessons: 'heavy',
};
/**
 * 商机链的思考档位：检索计划、单步动作与每日复盘用 high，最终商业复核用 max；打标关闭思考。
 * 单步选择只返回下一个动作，完整证据和商业判断留给最终复核。不在表里的任务用调用点传的档位（`EFFORT_MID`）。
 */
export const PROMPT_EFFORT: Record<string, 'off' | 'low' | 'high' | 'max'> = { search_plan: 'high', buyer_action: 'high', discovery_review: 'high', buyer_review: 'max', label: 'off' };

// ---------- 接口入参 ----------
export const LeadListQuery = z.object({
  user_type: z.enum(USER_TYPES).optional(), track: z.string().optional(), country: z.string().optional(), platform: z.string().optional(),
  org_type: z.string().optional(), fit: z.string().optional(), intent: z.string().optional(), reachability: z.string().optional(),
  queue: z.string().optional(), status: z.string().optional(), owner: z.string().optional(), support: z.string().optional(),
  q: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100), offset: z.coerce.number().int().min(0).default(0),
});
export const LeadValidityBody = z.object({ invalid: z.boolean(), invalid_reason: z.enum(INVALID_REASONS).optional(), invalid_note: z.string().max(500).default('') })
  .strict().refine((b) => !b.invalid || Boolean(b.invalid_reason), { message: '改为无效时必须选无效原因' })
  .refine((b) => b.invalid_reason !== '其他' || b.invalid_note.trim().length > 0, { message: '无效原因选「其他」时必须写说明' });
export const LeadMergeBody = z.object({ keep: z.string().min(1), merge: z.array(z.string().min(1)).min(1) });
/** 屏蔽是单向禁联。拒绝旧布尔开关，不能把解除请求误当作一次屏蔽。 */
export const LeadSuppressBody = z.object({ note: z.string().trim().min(1, '请填写屏蔽原因').max(500) }).strict();
export const AnnotationBody = z.object({
  target_type: z.enum(ANNOTATION_TARGETS), target_id: z.string().min(1), field: z.enum(ANNOTATION_FIELDS),
  human_value: z.string().max(500), note: z.string().max(1000).default(''),
});
export const EvidenceAddBody = z.object({ lead_id: z.string().min(1), url: z.string().url(), note: z.string().max(500).default('') });
export const CardStatusBody = z.object({ status: z.string().min(1), reason: z.string().max(1000).default('') });
export const SuggestionReviewBody = z.object({ status: z.enum(SUGGESTION_STATUSES), reason: z.string().max(1000).default('') })
  .refine((b) => b.status !== '不采纳' || b.reason.trim().length > 0, { message: '不采纳必须写原因' });
export const CapabilityUpsertBody = z.object({
  capability_id: z.string().min(1), basis: z.enum(CAPABILITY_BASIS), domain: z.string().min(1), name: z.string().min(1), statement: z.string().default(''),
  limits: z.string().default(''), languages: z.array(z.string()).default([]), entry: z.string().default(''), status: z.enum(CAPABILITY_STATUSES),
  source_type: z.string().default(''), source_url: z.string().default(''), verified_at: z.string().nullable().default(null), conflict: z.boolean().default(false), note: z.string().default(''),
});
export const PolicyUpsertBody = z.object({
  platform: z.string().min(1), market: z.string().min(1), policy_id: z.string().min(1), topic: z.string().default(''), statement: z.string().default(''),
  risk: z.enum(POLICY_RISKS), source_url: z.string().default(''), source_type: z.string().default(''), verified_at: z.string().nullable().default(null), conflict: z.boolean().default(false), note: z.string().default(''),
});
export const ProposalDecideBody = z.object({ decision: z.enum(['accepted', 'rejected']), note: z.string().max(1000).default('') });
export const MemberUpsertBody = z.object({ email: z.string().email(), role: z.enum(ROLES), password: z.string().min(8).max(200).optional(), enabled: z.boolean().default(true) });
export const PasswordChangeBody = z.object({ old_password: z.string().min(1), new_password: z.string().min(8).max(200) });

// ---------- 接口出参 ----------
/** 历史线索草稿的只读投影状态：只标渠道是否受真实入口支持，不返回草稿正文或联系方式原值。 */
export const LEGACY_DRAFT_STATES = ['none', 'supported', 'unverified_email', 'isolated'] as const;
export type LegacyDraftState = (typeof LEGACY_DRAFT_STATES)[number];
export type LegacyDraftProjection = {
  state: LegacyDraftState;
  /** 历史落库的渠道标签，仅用于审计，不代表当前可用。 */
  stored_channel: string;
  /** 按当前 contact_permission 与真实 business_contacts 解析出的草稿渠道；无可用渠道为空。 */
  allowed_channel: string;
  /** 从真实入口识别出的商务渠道（只含类别，不含邮箱、链接等原值）。 */
  observed_channels: string[];
  /** 草稿渠道和公开观察邮箱都不构成可投递；实际发送只认独立核验的 outreach 入口。 */
  deliverable: false;
  /** 机器可读的投影原因。 */
  reason: string;
};
export type LegacyDraftAuditItem = LegacyDraftProjection & { lead_id: string; contact_permission: ContactPermission };
export type LegacyDraftAuditView = {
  scanned: number;
  total: number;
  counts: Record<LegacyDraftState, number>;
  items: LegacyDraftAuditItem[];
};
/** 核查页不能提供绕开项目核验的历史商务入口和草稿。历史资料仍保留在原表中。 */
export type Profile = Omit<Lead, 'business_contacts' | 'draft' | 'draft_zh' | 'draft_channel' | 'draft_at' | 'draft_evidence_ids'> & {
  legacy_draft: LegacyDraftProjection;
  citations?: ProjectCitation[];
};
export type LeadListView = { items: Profile[]; total: number; facets: Record<string, { value: string; count: number }[]> };
export type LeadTimelineItem = { at: string; label: string; detail: string; actor: string; source: 'evidence' | 'event' };
export type LeadDetailView = { lead: Profile; evidence: LeadEvidence[]; events: LeadEvent[]; annotations: Annotation[]; people: Profile[]; duplicates: Profile[]; timeline?: LeadTimelineItem[] };
export type MeView = { user: string; role: Role };
/** 每日简报的分区（PRD「网页」「简报与推送」），顺序即页面顺序 */
export const BRIEF_SECTIONS = ['contacts', 'suggestions', 'narratives', 'newcomers', 'wizstar_mentions'] as const;
export const BRIEF_SECTION_LABEL: Record<(typeof BRIEF_SECTIONS)[number], string> = {
  contacts: '今天值得联系', suggestions: '产品建议', narratives: '竞品动向', newcomers: '新产品', wizstar_mentions: '外部提及 Wizstar',
};
export type WizBriefItem = { title: string; body: string; ref_type: 'opportunity' | 'suggestion' | 'card' | 'mention'; ref_id: string; urls: string[] };
export type FreshnessMark = { kind: 'snapshot' | 'rolling'; last_ok_at: string | null; next_at: string; next_label: string; label: string };
export type FreshnessView = Record<string, FreshnessMark>;
export type WizBrief = {
  date: string; highlights: WizBriefItem[]; sections: Record<(typeof BRIEF_SECTIONS)[number], WizBriefItem[]>;
  markdown: string; generated_at: string; judged_by: string;
};
export type DigestLatestView = { date: string; markdown: string; highlights: string[] } | { date: string; markdown: ''; highlights: [] };
