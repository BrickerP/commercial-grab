// Wizstar 雷达 前端数据层：所有请求走同源 /api，带 cookie，全部要成员登录。类型与枚举来自 @medo-radar/shared。
import type { ContactExplanation, DailyEdition, OutreachStage, BudgetStatus, Feedback, Strategy } from '@medo-radar/shared';
export type { BudgetStatus, Feedback };
import type { Annotation, ApiKeyView, ApiScope, AuditReport, Budget, Capability, ChangeProposal, Change, DatasetId, EvidenceItem, IntelCard, Profile as Lead, LeadDetailView, LeadEvidence, LeadListView, Member, MeView, Mention, PlatformPolicy, Product, ProductTier, Proposal, Role, Source, SourceHealth, SourceStat, SourceState, StrategyVersion, Suggestion, Task, Topic, Track, WeeklyDoc, WeeklyMeta, FreshnessView, WizBriefItem } from '@medo-radar/shared';
export type { Annotation, AuditReport, Budget, Capability, ChangeProposal, Change, DatasetId, EvidenceItem, IntelCard, Lead, LeadDetailView, LeadEvidence, LeadListView, Member, MeView, Mention, PlatformPolicy, Product, ProductTier, Proposal, Role, Source, SourceHealth, SourceStat, SourceState, StrategyVersion, Suggestion, Task, Topic, Track, WeeklyDoc, WeeklyMeta, WizBriefItem };

export class ApiError extends Error { status: number; constructor(status: number, msg: string) { super(msg); this.status = status; } }

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...init });
  if (!r.ok) {
    let msg = r.statusText;
    try { const j = await r.json(); msg = j.message ? (Array.isArray(j.message) ? j.message.join('；') : String(j.message)) : JSON.stringify(j); } catch { /* 非 JSON */ }
    throw new ApiError(r.status, msg);
  }
  return r.json() as Promise<T>;
}
const qs = (o: Record<string, unknown>) =>
  Object.entries(o).filter(([, v]) => v !== '' && v !== undefined && v !== null).map(([k, v]) => `${k}=${encodeURIComponent(typeof v === 'boolean' ? String(Number(v)) : String(v))}`).join('&');
const post = <T,>(path: string, body?: unknown) => call<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
const id = encodeURIComponent;

export type StrategyView = {
  products: Product[]; sources: Source[]; budget: Budget; prompts: { name: string; text: string; customized: boolean }[]; signal_types: readonly string[]; prompt_version: string;
  versions: StrategyVersion[]; source_stats: Record<string, SourceStat>; month_spend: number;
  /** 每个源的运行状态（健康、质量分、付费源的当日额度），每天早上重算一次 */
  source_states?: Record<string, SourceState>;
  /** 今天竞品与领域在付费方上已经花的钱，只对管理员返回 */
  day_spend?: { glasser: number } | null;
  /** 付费采集账户可用余额（美元），只给管理员；查不到时为 null */
  glasser_balance?: number | null;
  /** 采集步骤级的报错（不属于任何单个源），只对管理员返回 */
  pipeline_errors?: { step: string; failed_runs: number; last_error: string; last_error_at: string; failing_now: boolean }[];
};
export type MetaView = { products: { name: string; label: string; is_own: boolean; website: string; tier: ProductTier; track: Track; tracks: Track[] }[]; signal_types: readonly string[]; datasets: { id: DatasetId; name: string; stream: boolean }[] };
export type UsageView = { month: string; total_cost: number; llm_cost: number; missing_calls: number; by_source: { provider: string; source: string; source_id: string; records: number; new_records: number; cost: number }[]; daily: { dt: string; provider: string; cost: number; records: number }[]; budget: Budget };
export type DiscoveryAudit = {
  complete: { added: number; qualified: number; closedAt: string; trialAt?: string } | null;
  followup: { attempted: number; added: number } | null;
  crossSource: { supported: number; required: number };
  attempts: { followup?: boolean; path: string; pages: string[]; error: string }[];
  requests: { id: string; path: string; amount: number; added: number; outcome: string }[];
  intents: { id: string; type: string }[];
};

export type IntelEvidence = Pick<EvidenceItem,'id'|'url'|'title'|'excerpt'|'source_label'|'observed_at'|'platform'>;
export type CompetitorTier = 'fixed' | 'extended' | 'newcomer';
export type Competitor = { name: string; label: string; tier: CompetitorTier; track: string; tracks: string[]; website: string; note: string; mentions_7d: number; cards: number };
/** 在投广告（Meta / Google），由 cleanup 块挪到产品情报；字段沿用 ugc_ads */
export type AdItem = {
  network: string; ad_id: string; advertiser: string; product?: string; page_id?: string; domain: string; text: string; title: string; cta: string;
  landing_url: string; media_url: string; started_at: string; ended_at: string; active: boolean; fetched_at?: string;
};
export type LeadFilters = Partial<Record<'user_type' | 'track' | 'country' | 'platform' | 'org_type' | 'fit' | 'intent' | 'reachability' | 'queue' | 'status' | 'owner' | 'support' | 'q', string>> & { limit?: number; offset?: number };
export type AnnotationInput = { target_type: Annotation['target_type']; target_id: string; field: string; human_value: string; note?: string };
/** 证据的标注对象 id：线索证据按 (lead_id, url_hash) 唯一 */
export const evidenceKey = (e: Pick<LeadEvidence, 'lead_id' | 'url_hash'>) => `${e.lead_id}:${e.url_hash}`;

export const api = {
  // 账号
  me: () => call<MeView>('/api/admin/me'),
  brief: () => call<DailyEdition>('/api/brief'),
  proof: (key: string) => call<ContactExplanation>(`/api/brief/contacts/${id(key)}/proof`),
  progress: (key: string, revision: string, stage: OutreachStage) =>
    post<{ revision: string; stage: OutreachStage; next: OutreachStage[] }>(`/api/brief/contacts/${id(key)}/stage`, { revision, stage }),
  login: (user: string, password: string) => post<{ ok: boolean; user: string; role: Role }>('/api/admin/login', { user, password }),
  logout: () => post<{ ok: boolean }>('/api/admin/logout'),
  changePassword: (old_password: string, new_password: string) => post<{ ok: boolean }>('/api/admin/password', { old_password, new_password }),
  members: () => call<{ items: Member[] }>('/api/admin/members'),
  upsertMember: (b: { email: string; role: Role; password?: string; enabled: boolean }) => post<{ ok: boolean; item: Member }>('/api/admin/members', b),

  // 线索
  leads: (p: LeadFilters) => call<LeadListView>(`/api/leads?${qs(p)}`),
  lead: (leadId: string) => call<LeadDetailView>(`/api/leads/${id(leadId)}`),
  leadValidity: (leadId: string, b: { invalid: boolean; invalid_reason?: string; invalid_note?: string }) =>
    post<{ ok: boolean; lead: Lead }>(`/api/leads/${id(leadId)}/validity`, b),
  mergeLeads: (keep: string, merge: string[]) => post<{ ok: boolean; lead: Lead }>('/api/leads/merge', { keep, merge }),
  suppressLead: (leadId: string, b: { suppressed: boolean; note: string }) => post<{ ok: boolean }>(`/api/leads/${id(leadId)}/suppress`, b),
  annotate: (b: AnnotationInput) => post<{ ok: boolean; annotation: Annotation }>('/api/annotations', { note: '', ...b }),
  annotations: (target_type: string, target_id: string) => call<{ items: Annotation[] }>(`/api/annotations?${qs({ target_type, target_id })}`),
  evidence: (p: Record<string, unknown>) => call<{ items: EvidenceItem[] }>(`/api/evidence?${qs(p)}`),
  addEvidence: (b: { lead_id: string; url: string; note?: string }) => post<{ ok: boolean; evidence: LeadEvidence; rejudged: boolean; error?: string }>('/api/evidence', { note: '', ...b }),

  // 产品情报
  card: (key: string) => call<{ card: IntelCard; evidence: IntelEvidence[]; unresolved: number }>(`/api/cards/${id(key)}`),
  suggestion: (key: string) => call<{ suggestion: Suggestion; evidence: IntelEvidence[]; unresolved: number; card: IntelCard | null }>(`/api/suggestions/${id(key)}`),
  cards: (p: { offset?: number; kind?: string; track?: string; status?: string; product?: string; limit?: number } = {}) => call<{ items: IntelCard[] }>(`/api/cards?${qs(p)}`),
  cardStatus: (cardId: string, status: string, reason = '') => post<{ ok: boolean; card: IntelCard }>(`/api/cards/${id(cardId)}/status`, { status, reason }),
  suggestions: (p: { offset?: number; track?: string; status?: string; limit?: number } = {}) => call<{ items: Suggestion[] }>(`/api/suggestions?${qs(p)}`),
  reviewSuggestion: (sid: string, status: Suggestion['status'], reason = '') => post<{ ok: boolean; item: Suggestion }>(`/api/suggestions/${id(sid)}/review`, { status, reason }),
  capabilities: () => call<{ items: Capability[] }>('/api/capabilities'),
  upsertCapability: (b: Omit<Capability, 'updated_by' | 'updated_at' | 'confirmed_by'>) => post<{ ok: boolean; item: Capability }>('/api/capabilities', b),
  policies: () => call<{ items: PlatformPolicy[] }>('/api/policies'),
  upsertPolicy: (b: Omit<PlatformPolicy, 'updated_by' | 'updated_at' | 'confirmed_by'>) => post<{ ok: boolean; item: PlatformPolicy }>('/api/policies', b),
  changeProposals: (status = '') => call<{ items: ChangeProposal[] }>(`/api/change-proposals?${qs({ status })}`),
  decideChange: (pid: string, decision: 'accepted' | 'rejected', note = '') => post<{ ok: boolean }>(`/api/change-proposals/${id(pid)}/decide`, { decision, note }),
  competitors: () => call<{ items: Competitor[] }>('/api/competitors'),
  ads: (p: { limit?: number; offset?: number; product?: string; days?: string | number } = {}) => call<{ items: AdItem[] }>(`/api/ads?${qs(p)}`),

  // 简报与周报
  weekly: () => call<{ items: WeeklyMeta[] }>('/api/weekly'),
  weeklyDoc: (docId: string) => call<WeeklyDoc>(`/api/weekly/${id(docId)}`),

  // 内容、话题与策略（沿用）
  mentions: (p: Record<string, unknown>) => call<{ items: Mention[] }>(`/api/mentions?${qs(p)}`),
  topics: (p: Record<string, unknown> = {}) => call<{ items: Topic[]; kinds: string[]; hidden: number }>(`/api/topics?${qs(p)}`),
  topic: (topicId: string) => call<{ topic: Topic; mentions: Mention[] }>(`/api/topics/${id(topicId)}`),
  freshness: () => call<FreshnessView>('/api/freshness'),
  annotationStats: (days = 30) => call<AnnotationStatsView>(`/api/admin/annotation-stats?days=${days}`),
  meta: () => call<MetaView>('/api/meta'),
  usage: () => call<UsageView>('/api/admin/usage'),
  budgetStatus: () => call<BudgetStatus>('/api/admin/budget-status'),
  discoveryAudit: (day: string) => call<DiscoveryAudit>(`/api/admin/discovery?${qs({ day })}`),
  strategyVersion: (version: number) => call<Strategy>(`/api/strategy/versions/${version}`),
  listFeedback: (status = '') => call<{ items: Feedback[]; pending: number }>(`/api/admin/feedback?${qs({ status })}`),
  decideFeedback: (feedback_id: string, status: Feedback['status'], note = '') =>
    post<{ ok: boolean; item: Feedback }>('/api/admin/feedback/decide', { feedback_id, status, note }),
  strategy: () => call<StrategyView>('/api/strategy'),
  proposals: (status = '') => call<{ items: Proposal[]; last_review: { at: string; assessment: string } | null; last_audit?: AuditReport | null }>(`/api/admin/proposals?${qs({ status })}`),
  task: (runId: string) => call<Task>(`/api/admin/tasks/${id(runId)}`),
  previewStrategy: (changes: Change[]) => post<{ next: Strategy; keys: string[] }>('/api/admin/strategy/preview', { changes }),
  tasks: (p: { limit?: number; kind?: string } = {}) => call<{ items: Task[]; running: string[] }>(`/api/admin/tasks?${qs(p)}`),
  putStrategy: (key: string, value: unknown, reason = '') => call<{ ok: boolean; version: number }>('/api/admin/strategy', { method: 'PUT', body: JSON.stringify({ key, value, reason }) }),
  rollback: (version: number, reason = '') => post<{ ok: boolean; version: number }>('/api/admin/strategy/rollback', { version, reason }),
  sourceTest: (source: Pick<Source,'type'|'dataset'|'params'|'cap'|'product'|'language'>) => post<{ items: Partial<Mention>[]; costUsd: number }>('/api/admin/source-test', { source }),
  createProposal: (b: { title: string; reason?: string; evidence?: string; changes: Change[] }) => post<{ ok: boolean; proposal_id: string }>('/api/admin/proposals', b),
  decide: (proposal_id: string, decision: 'approve' | 'reject', note = '') => post<{ ok: boolean; status: string; version?: number }>('/api/admin/proposals/decide', { proposal_id, decision, note }),
  override: (b: { platform: string; external_id: string; field: string; value: string }) => post<{ ok: boolean }>('/api/admin/overrides', b),
  apiKeys: () => call<{ data: ApiKeyView[] }>('/api/admin/api-keys'),
  createApiKey: (b: { name: string; owner: string; scopes: ApiScope[]; expires_days: number; note: string }) => post<{ key: string; data: ApiKeyView }>('/api/admin/api-keys', b),
  revokeApiKey: (keyId: string) => post<{ data: ApiKeyView }>(`/api/admin/api-keys/${id(keyId)}/revoke`),
  updateTopic: (b: { topic_id: string; title?: string; status?: string; status_reason?: string; description?: string; merge_into?: string }) => post<{ ok: boolean; topic: Topic }>('/api/admin/topics', b),
  runTask: (kind: string, params: Record<string, unknown> = {}) => post<{ run_id: string; output: unknown }>('/api/admin/tasks/run', { kind, params }),
};

export { SOURCE_HEALTH, SOURCE_HEALTH_LABEL, SOURCE_PROVIDER, MODULES, TRACKS, TRACK_HINT, TRACK_LABEL, PLATFORM_LABEL, SENTIMENT_LABEL, SOURCE_TYPE_LABEL, SOURCE_TYPES, SIGNAL_TYPES, TOPIC_KINDS, TOPIC_STATUS, TASK_KINDS } from '@medo-radar/shared';
/** 信号色的 CSS 变量名（热力格、要点圆点用 color-mix 调深浅） */
export const SIGNAL_VAR: Record<string, string> = {
  产品动作: '--color-signal-move', 新品发布: '--color-signal-event', 用户卡点: '--color-signal-blocker', 用户正反馈: '--color-signal-learn', 推广叙事: '--color-signal-voice',
  需求求助: '--color-signal-demand', 招聘采购: '--color-signal-demand', 平台政策: '--color-warning', '提及 Wizstar': '--color-accent', 其他: '--color-neutral-300',
};
export const SIGNAL_COLOR: Record<string, string> = {
  产品动作: 'bg-signal-move', 新品发布: 'bg-signal-event', 用户卡点: 'bg-signal-blocker', 用户正反馈: 'bg-signal-learn', 推广叙事: 'bg-signal-voice',
  需求求助: 'bg-signal-demand', 招聘采购: 'bg-signal-demand', 平台政策: 'bg-warning', '提及 Wizstar': 'bg-accent', 其他: 'bg-neutral-300',
};
export const TASK_LABEL: Record<string, string> = {
  collect_daily: '每日采集', collect_community: '社区采集', collect_hourly: '每小时采集', collect_reddit: 'Reddit 采集', label: 'AI 打标', cluster: '归并话题', consolidate: '话题去重',
  outreach: '核验联系需求', discovery_search: '执行商机检索', discovery_review: '复盘检索范围', lead_judge: '历史档案判定', lead_merge: '线索合并去重', cards: '生成卡片', suggest: '生成产品建议', capability_diff: '能力基线对照',
  digest: '生成日报', weekly_digest: '生成近 7 天简报', weekly_report: '生成周报', review: '策略复盘', audit: '热点质检', source_state: '重算信源状态与额度', seed_defaults: '补齐出厂名单', recluster: '重新清洗话题', pipeline: '打标 + 归并',
  backup: '备份', backfill: '补跑',
};

export type AnnotationStatsView = {
  window_days: number;
  min_field_samples: number;
  total: number;
  by_field_total: Record<string, number>;
  eligible_fields: string[];
  slices: { track: string; user_type: string; model_tier: string; field: string; total: number; changed: number; override_rate: number; eligible_for_prompt_change: boolean; confusion: { model_value: string; human_value: string; count: number; samples: string[] }[] }[];
  by_source: { source_id: string; track: string; user_type: string; total_annotations: number; negative_invalid: number; neutral_invalid: number; invalid_breakdown: Record<string, number>; override_count: number }[];
  by_annotator: { annotator_email: string; total: number; by_field: Record<string, number> }[];
  suggestion_rejections: { reason: string; count: number }[];
  lessons_active: number;
  lessons_total: number;
  lessons: { lesson_id: string; prompt: string; scope: Record<string, string | undefined>; triggers: string[]; body: string; annotator_count: number; status: string; approved_at: string }[];
  prefilter_miss_rates: { source_id: string; language: string; sampled: number; relevant: number; miss_rate: number }[];
};
