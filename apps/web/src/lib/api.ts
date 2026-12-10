// MeDo 雷达 前端数据层：所有请求走同源 /api，写接口带 cookie。类型与枚举来自 @medo-radar/shared。
import type { BudgetStatus, CreatorWebView, UgcAdView, UgcItemView, UgcPickView } from '@medo-radar/shared';
export type { BudgetStatus };
import type { ApiKeyView, ApiScope, AuditReport, OppItemView, OppScenario, ReplyPolicy, Brief, Budget, Change, DatasetCard, DatasetId, OpenDatasetId, Feedback, FeedbackKind, Highlight, Mention, Product, ProductTier, Proposal, QualityDrift, Report, Source, SourceHealth, SourceStat, SourceState, StrategyVersion, Task, Topic, Track, WeeklyDoc, WeeklyMeta } from '@medo-radar/shared';
export type { CreatorWebView, UgcAdView, UgcItemView, UgcPickView };
export type { OppItemView, OppScenario, ReplyPolicy, Track, SourceHealth, SourceState, Brief, Budget, DatasetCard, DatasetId, OpenDatasetId, Change, Feedback, FeedbackKind, Highlight, Mention, Product, ProductTier, Proposal, Report, Source, SourceStat, StrategyVersion, Task, Topic, WeeklyDoc, WeeklyMeta };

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
  Object.entries(o).filter(([, v]) => v !== '' && v !== undefined && v !== null && v !== false).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
const post = <T,>(path: string, body?: unknown) => call<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

export type StrategyView = {
  products: Product[]; sources: Source[]; budget: Budget; prompts: { name: string; text: string; customized: boolean }[]; signal_types: readonly string[]; prompt_version: string;
  versions: StrategyVersion[]; source_stats: Record<string, SourceStat>; month_spend: number;
  /** 每个源的运行状态（健康、质量分、付费源的当日额度），每天早上重算一次 */
  source_states?: Record<string, SourceState>;
  /** 今天竞品与领域在两个付费方上已经花的钱，只对管理员返回 */
  day_spend?: { glasser: number } | null;
  /** Glasser 账户可用余额（美元），只给管理员；查不到时为 null */
  glasser_balance?: number | null;
  /** 采集步骤级的报错（不属于任何单个源），只对管理员返回 */
  pipeline_errors?: { step: string; failed_runs: number; last_error: string; last_error_at: string; failing_now: boolean }[];
};
export type MetaView = { products: { name: string; label: string; is_own: boolean; website: string; tier: ProductTier; track: Track; tracks: Track[] }[]; signal_types: readonly string[]; /** 已开放的数据集；stream = 内容流能看它 */ datasets: { id: DatasetId; name: string; stream: boolean }[] };
export type BriefView = { report: Report | null; live: Brief; period: { start: string; end: string; label: string }; updated_at: string | null; unlabeled: number };
export type UsageView = { month: string; total_cost: number; llm_cost: number; by_source: { provider: string; source: string; source_id: string; records: number; new_records: number; cost: number }[]; daily: { dt: string; provider: string; cost: number; records: number }[]; budget: Budget };

export const api = {
  mentions: (p: Record<string, unknown>) => call<{ items: Mention[] }>(`/api/mentions?${qs(p)}`),
  topics: (p: Record<string, unknown> = {}) => call<{ items: Topic[]; kinds: string[]; hidden: number }>(`/api/topics?${qs(p)}`),
  meta: () => call<MetaView>('/api/meta'),
  datasets: () => call<{ items: DatasetCard[] }>('/api/datasets'),
  topic: (id: string) => call<{ topic: Topic; mentions: Mention[] }>(`/api/topics/${encodeURIComponent(id)}`),
  brief: (type: 'daily' | 'weekly' = 'daily') => call<BriefView>(`/api/brief?type=${type}`),
  weekly: () => call<{ items: WeeklyMeta[] }>('/api/weekly'),
  weeklyDoc: (docId: string) => call<WeeklyDoc>(`/api/weekly/${encodeURIComponent(docId)}`),
  reports: (report_type = '') => call<{ items: Report[] }>(`/api/reports?${qs({ report_type })}`),
  usage: () => call<UsageView>('/api/admin/usage'),
  budgetStatus: () => call<BudgetStatus>('/api/admin/budget-status'),
  strategy: () => call<StrategyView>('/api/strategy'),
  proposals: (status = '') => call<{ items: Proposal[]; last_review: { at: string; assessment: string } | null; last_audit?: AuditReport | null; quality?: QualityDrift | null }>(`/api/admin/proposals?${qs({ status })}`),
  tasks: (p: { limit?: number; kind?: string } = {}) => call<{ items: Task[]; running: string[] }>(`/api/admin/tasks?${qs(p)}`),
  submitFeedback: (b: { kind: FeedbackKind; text: string; url?: string; contact?: string; website?: string }) => post<{ ok: boolean }>('/api/feedback', b),
  feedback: (status = '') => call<{ items: Feedback[]; pending: number }>(`/api/admin/feedback?${qs({ status })}`),
  decideFeedback: (feedback_id: string, status: 'adopted' | 'dismissed' | 'pending', note = '') => post<{ ok: boolean; item: Feedback }>('/api/admin/feedback/decide', { feedback_id, status, note }),
  me: () => call<{ user: string }>('/api/admin/me'),
  login: (user: string, password: string) => post<{ ok: boolean; user: string }>('/api/admin/login', { user, password }),
  logout: () => post<{ ok: boolean }>('/api/admin/logout'),
  putStrategy: (key: string, value: unknown, reason = '') => call<{ ok: boolean; version: number }>('/api/admin/strategy', { method: 'PUT', body: JSON.stringify({ key, value, reason }) }),
  rollback: (version: number, reason = '') => post<{ ok: boolean; version: number }>('/api/admin/strategy/rollback', { version, reason }),
  sourceTest: (source: { type: string; params: Record<string, string>; cap?: number }) => post<{ items: Partial<Mention>[] }>('/api/admin/source-test', { source }),
  createProposal: (b: { title: string; reason?: string; evidence?: string; changes: Change[] }) => post<{ ok: boolean; proposal_id: string }>('/api/admin/proposals', b),
  decide: (proposal_id: string, decision: 'approve' | 'reject', note = '') => post<{ ok: boolean; status: string; version?: number }>('/api/admin/proposals/decide', { proposal_id, decision, note }),
  override: (b: { platform: string; external_id: string; field: string; value: string }) => post<{ ok: boolean }>('/api/admin/overrides', b),
  apiKeys: () => call<{ data: ApiKeyView[] }>('/api/admin/api-keys'),
  createApiKey: (b: { name: string; owner: string; scopes: ApiScope[]; expires_days: number; note: string }) => post<{ key: string; data: ApiKeyView }>('/api/admin/api-keys', b),
  revokeApiKey: (keyId: string) => post<{ data: ApiKeyView }>(`/api/admin/api-keys/${encodeURIComponent(keyId)}/revoke`),
  updateTopic: (b: { topic_id: string; title?: string; status?: string; status_reason?: string; description?: string; merge_into?: string }) => post<{ ok: boolean; topic: Topic }>('/api/admin/topics', b),
  opportunities: (p: Record<string, unknown>) => call<{ data: OppItemView[]; next_cursor: string | null }>(`/api/opportunities/items?${qs(p)}`),
  oppCommunities: () => call<{ data: { community: string; n: number }[] }>('/api/opportunities/communities'),
  runTask: (kind: string, params: Record<string, unknown> = {}) => post<{ run_id: string; output: unknown }>('/api/admin/tasks/run', { kind, params }),
  // 营销爆款（marketing_ugc）：与 /v1/marketing 同口径，办公网可见
  ugcItems: (p: Record<string, unknown>) => call<{ data: UgcItemView[]; next_cursor: string | null; offtopic?: number }>(`/api/marketing/items?${qs(p)}`),
  ugcPicks: (day = '') => call<{ day: string | null; data: UgcPickView[]; days: string[] }>(`/api/marketing/picks?${qs({ day })}`),
  ugcCreators: (p: Record<string, unknown> = {}) => call<{ data: CreatorWebView[]; counts: Record<string, number>; categories: Record<string, number> }>(`/api/marketing/creators?${qs(p)}`),
  ugcAds: (p: Record<string, unknown> = {}) => call<{ data: UgcAdView[]; advertisers: { advertiser: string; total: number }[] }>(`/api/marketing/ads?${qs(p)}`),
};

export { CREATOR_STATUS, CREATOR_STATUS_LABEL, UGC_DISCOVERY, UGC_PLATFORMS, UGC_PLATFORM_LABEL, UGC_RISKS, ugcAnchor } from '@medo-radar/shared';
export { OPP_REQUESTER_LABEL, OPP_SCENARIO_LABEL, OPP_SCENARIOS, REPLY_POLICY_LABEL } from '@medo-radar/shared';
export { autoHighlights, parseBriefStats, HOME_TOPICS, HOME_TOPIC_MIN_PEOPLE, SOURCE_HEALTH, SOURCE_HEALTH_LABEL, SOURCE_PROVIDER, FEEDBACK_KINDS, LANDSCAPE_SIGNALS, MODULES, TRACKS, TRACK_HINT, TRACK_LABEL, PLATFORM_LABEL, SENTIMENT_LABEL, SOURCE_TYPE_LABEL, SOURCE_TYPES, SIGNAL_TYPES, TOPIC_KINDS, TOPIC_STATUS, TASK_KINDS } from '@medo-radar/shared';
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
  collect_hourly: '每小时采集', collect_daily: '每日采集', collect_reddit: 'Reddit 采集', label: 'AI 打标', cluster: '归并话题', consolidate: '话题去重', digest: '生成日报', weekly_digest: '生成近 7 天简报', review: '策略复盘', audit: '热点质检', source_state: '重算信源状态与额度', seed_defaults: '补齐出厂名单', recluster: '重新清洗话题', source_test: '试抓', pipeline: '打标 + 归并',
  opp_collect: '机会帖采集', opp_judge: '机会帖判定',
};
