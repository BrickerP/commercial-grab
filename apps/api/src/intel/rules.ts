// 卡片、产品建议、变更建议的底线规则：模型的输出先过这里，不合格的丢弃。规则写死在代码里，提示词和人工评审都改不了。
import {
  CAPABILITY_STATUSES, CARD_KINDS, CARD_REASON_REQUIRED, CARD_STATUSES, CapabilityUpsertBody, PolicyUpsertBody, SUGGESTION_CHANGE_TYPES, SUGGESTION_VERDICTS,
  type Capability, type CardKind, type ChangeProposal, type PlatformPolicy, type Suggestion,
} from '@medo-radar/shared';
import { normTitle } from '../topics/topics.service';

/** 卡片和建议引用的一条原文：id 是 platform:external_id；author_id 是原始提及里的稳定账号 ID（可能为空） */
export type EvidenceRef = { id: string; url: string; author: string; author_id?: string; platform?: string; source_role: string };

/** 每类卡片必须写清的字段（PRD「卡片」）。可借鉴功能的「Wizstar 当前进度」就是它对照的当前能力 */
export const CARD_REQUIRED_FIELDS: Record<CardKind, readonly string[]> = {
  gap: ['目标用户', '问题', 'Wizstar 当前能力', '具体差距', '改法', '验收标准'],
  learnable: ['竞品功能', '官方证据', '目标用户', 'Wizstar 当前进度', '具体差距', '可学点', '改法', '验收标准'],
  narrative: ['推广重点'],
  newcomer: ['上线日期', '官方来源', '与 Wizstar 重合的业务', '为什么值得看', '具体早期信号', '目前还不知道什么'],
};
export const CARD_INITIAL_STATUS: Record<CardKind, string> = { gap: '待评估', learnable: '待评估', narrative: '待评估', newcomer: '观察中' };
export const NO_USER_PRAISE = '暂无独立用户正反馈';
/** 新兴竞品只看近 30 天内正式上线的，每天最多出 1 个 */
export const NEWCOMER_WINDOW_DAYS = 30;
export const NEWCOMER_PER_DAY = 1;
/** 建议的七个问题 */
export const SUGGESTION_QUESTIONS = ['q_user_problem', 'q_evidence', 'q_current', 'q_gap', 'q_change', 'q_acceptance', 'q_unknown'] as const;

// 出处标签在打标换版前后有中英两套写法，两套都认
const OFFICIAL_ROLES = new Set(['official', '官方']);
const USER_ROLES = new Set(['user', '用户自述']);
export const isOfficialRole = (role: string): boolean => OFFICIAL_ROLES.has(role);

/** 北京时间的日期（YYYY-MM-DD）：「每天」按北京时间算 */
export function bjDate(d = new Date()): string {
  return new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}

const ANONYMOUS_ACCOUNTS = new Set(['[deleted]', '[removed]', '[object object]', 'unknown', 'anonymous', 'null', 'undefined']);
const ACCOUNT_PLATFORM_ALIAS: Record<string, string> = { reddit_comment: 'reddit' };
const accountPart = (v: unknown): string => {
  const s = String(v ?? '').trim().toLowerCase();
  return s && !ANONYMOUS_ACCOUNTS.has(s) ? s : '';
};
const accountPlatform = (e: Pick<EvidenceRef, 'id' | 'platform'>): string => {
  const raw = String(e.platform ?? '').trim().toLowerCase() || String(e.id.split(':')[0] ?? '').trim().toLowerCase();
  return ACCOUNT_PLATFORM_ALIAS[raw] ?? raw;
};

/**
 * 反馈账号键：只算用户自述（user / 用户自述），按平台 + 稳定账号 ID 去重；
 * 原始证据有 author_id 时优先用它（改名不重复计），没有时退回平台公开 handle（Reddit / HN 等）。
 * 官方、媒体、广告、推广帖都不算用户反馈（底线规则 2、3）；认不出平台或账号的不计。
 */
export function feedbackAccountKeys(ev: readonly EvidenceRef[]): string[] {
  const alias = new Map<string, string>();
  for (const e of ev) {
    if (!USER_ROLES.has(e.source_role)) continue;
    const platform = accountPlatform(e);
    const id = accountPart(e.author_id), handle = accountPart(e.author);
    if (platform && id && handle) alias.set(`${platform}:${handle}`, id);
  }
  const keys = new Set<string>();
  for (const e of ev) {
    if (!USER_ROLES.has(e.source_role)) continue;
    const platform = accountPlatform(e);
    if (!platform) continue;
    const id = accountPart(e.author_id), handle = accountPart(e.author);
    const account = id || (handle ? alias.get(`${platform}:${handle}`) ?? handle : '');
    if (account) keys.add(`${platform}:${account}`);
  }
  return [...keys].sort();
}

/** 反馈账号数：服务端按权威证据确定性重算，同账号只计一次 */
export function feedbackAccounts(ev: readonly EvidenceRef[]): number {
  return feedbackAccountKeys(ev).length;
}

/** 兼容卡片侧的既有调用名；新代码统一用 feedbackAccounts。 */
export const independentUsers = feedbackAccounts;

/** 产品建议只统计它自己引用的证据；缺失的证据 id 不计，不把全库或跨建议的去重结果当成单条人数。 */
export function feedbackAccountStats(evidenceIds: readonly string[], refs: ReadonlyMap<string, EvidenceRef>): { feedback_accounts: number; single_case: boolean } {
  const accounts = feedbackAccounts([...new Set(evidenceIds)].map((id) => refs.get(id)).filter((e): e is EvidenceRef => Boolean(e)));
  return { feedback_accounts: accounts, single_case: accounts < 2 };
}

const bigrams = (s: string): Set<string> => { const out = new Set<string>(); for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2)); return out; };
/** 标题相近：规范化后相同、互相包含（短的至少 6 个字），或二元组重合度不低于 0.6 */
export function titleSimilar(a: string, b: string): boolean {
  const x = normTitle(a), y = normTitle(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  if (s.length >= 6 && l.includes(s)) return true;
  const bx = bigrams(x), by = bigrams(y);
  if (!bx.size || !by.size) return false;
  let inter = 0;
  for (const g of bx) if (by.has(g)) inter++;
  return inter / (bx.size + by.size - inter) >= 0.6;
}

type CardKey = { kind: string; track: string; product: string; title: string };
/** 已有卡片里和它是同一件事的：同类、同赛道、同竞品且标题相近；新兴竞品按产品名认，不看标题 */
export function findDuplicateCard<T extends CardKey>(d: CardKey, existing: T[]): T | undefined {
  const p = d.product.trim().toLowerCase();
  if (d.kind === 'newcomer') return existing.find((c) => c.kind === 'newcomer' && c.product.trim().toLowerCase() === p);
  return existing.find((c) => c.kind === d.kind && c.track === d.track && c.product.trim().toLowerCase() === p && titleSimilar(c.title, d.title));
}

export type CardDraft = { kind: string; track: string; product: string; title: string; evidence_ids: string[]; capability_ids: string[]; fields: Record<string, unknown> };
export type CardCtx = { evidence: Map<string, EvidenceRef>; capabilities: Set<string>; knownProducts: Set<string>; now: Date };
export type Checked<T> = { ok: true; value: T } | { ok: false; reason: string };

function cleanFields(f: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f ?? {})) {
    const key = k.trim();
    if (!key || v === null || v === undefined) continue;
    if (typeof v === 'string') { if (v.trim()) out[key] = v.trim().slice(0, 2000); continue; }
    if (Array.isArray(v)) { const arr = v.map((x) => String(x).trim()).filter(Boolean); if (arr.length) out[key] = arr.join('\n').slice(0, 2000); continue; }
    out[key] = v;
  }
  return out;
}
const filled = (v: unknown): boolean => (typeof v === 'string' ? v.trim().length > 0 : v !== undefined && v !== null && v !== '');
const uniq = (xs: string[]): string[] => [...new Set(xs.map((x) => String(x).trim()).filter(Boolean))];

/** 证据：只留输入里真实存在、带原文链接的（底线规则 1：不编链接） */
export function linkedEvidence(ids: string[], known: Map<string, EvidenceRef>): EvidenceRef[] {
  return uniq(ids).map((id) => known.get(id)).filter((e): e is EvidenceRef => Boolean(e && /^https?:\/\//.test(e.url)));
}

/**
 * 模型出的一张卡片能不能收：至少一条可访问的原文链接；差异点与可借鉴功能写清目标用户、当前能力、具体差距、改法、验收标准；
 * 可借鉴功能必须有官方证据；差异点按去重独立用户数标单案例（代码算，不听模型的）；新兴竞品必须不在名单里、近 30 天内上线。
 */
export function checkCard(d: CardDraft, ctx: CardCtx): Checked<CardDraft> {
  if (!(CARD_KINDS as readonly string[]).includes(d.kind)) return { ok: false, reason: 'bad_kind' };
  const kind = d.kind as CardKind;
  const title = String(d.title ?? '').trim().slice(0, 120);
  const product = String(d.product ?? '').trim().slice(0, 60);
  if (!title) return { ok: false, reason: 'missing:标题' };
  const ev = linkedEvidence(d.evidence_ids ?? [], ctx.evidence);
  if (!ev.length) return { ok: false, reason: 'no_link' };
  const fields = cleanFields(d.fields);
  const missing = CARD_REQUIRED_FIELDS[kind].find((k) => !filled(fields[k]));
  if (missing) return { ok: false, reason: `missing:${missing}` };
  if (kind === 'gap') {
    const users = feedbackAccounts(ev);
    if (!users) return { ok: false, reason: 'no_user_evidence' };
    fields['去重独立用户数'] = users;
    fields['单案例标记'] = users < 2;
  }
  if (kind === 'learnable') {
    if (!ev.some((e) => isOfficialRole(e.source_role))) return { ok: false, reason: 'no_official_evidence' };
    if (!filled(fields['用户正反馈'])) fields['用户正反馈'] = NO_USER_PRAISE;
  }
  if (kind === 'newcomer') {
    if (!product) return { ok: false, reason: 'missing:产品名' };
    if (ctx.knownProducts.has(product.toLowerCase())) return { ok: false, reason: 'known_product' };
    const m = /\d{4}-\d{2}-\d{2}/.exec(String(fields['上线日期']));
    const t = m ? Date.parse(`${m[0]}T00:00:00Z`) : NaN;
    if (!Number.isFinite(t) || t < ctx.now.getTime() - NEWCOMER_WINDOW_DAYS * 86400_000 || t > ctx.now.getTime() + 86400_000) return { ok: false, reason: 'not_recent' };
    fields['上线日期'] = m![0];
    fields['入选日期'] = bjDate(ctx.now);
  }
  return { ok: true, value: { kind, track: d.track, product, title, evidence_ids: ev.map((e) => e.id), capability_ids: uniq(d.capability_ids ?? []).filter((c) => ctx.capabilities.has(c)), fields } };
}

/** 人工改卡片状态：状态必须属于这类卡片的流转，忽略 / 停止关注要写原因。返回错误信息，合法返回 null */
export function cardStatusError(kind: string, status: string, reason: string): string | null {
  const allowed = CARD_STATUSES[kind as CardKind];
  if (!allowed) return `未知卡片类型 ${kind}`;
  if (!allowed.includes(status)) return `「${kind}」卡片的状态只能是 ${allowed.join(' / ')}`;
  if ((CARD_REASON_REQUIRED as readonly string[]).includes(status) && !reason.trim()) return `改为「${status}」必须写原因`;
  return null;
}
/** 哪些处理要同时写一条标注（仅保存人工反馈统计）：卡片忽略、停止关注 */
export const cardDecisionAnnotated = (status: string): boolean => (CARD_REASON_REQUIRED as readonly string[]).includes(status);

export type SuggestionDraft = Pick<Suggestion, 'card_id' | 'track' | 'title' | 'q_user_problem' | 'q_evidence' | 'evidence_ids' | 'q_current' | 'capability_ids' | 'q_gap' | 'q_change' | 'q_acceptance' | 'q_unknown'> & { verdict: string; change_type: string };
export type SuggestionCtx = { evidence: Map<string, EvidenceRef>; capabilities: Map<string, Pick<Capability, 'capability_id' | 'name' | 'status'>>; cards: Set<string> };
export type CheckedSuggestion = SuggestionDraft & Pick<Suggestion, 'verdict' | 'change_type' | 'single_case' | 'feedback_accounts'>;

/**
 * 一条建议能不能收：七个问题都要答；对照结论为「已有」的不能是新增功能；至少 1 个反馈账号的用户自述证据（不足 2 个标单案例）；引用能力基线里真实存在的能力；
 * 引用了「官方宣传」的能力，第七问要写明只有宣传口径（没写就由代码补一句）。
 */
export function checkSuggestion(d: SuggestionDraft, ctx: SuggestionCtx): Checked<CheckedSuggestion> {
  const title = String(d.title ?? '').trim().slice(0, 120);
  if (!title) return { ok: false, reason: 'missing:title' };
  const q = Object.fromEntries(SUGGESTION_QUESTIONS.map((k) => [k, String(d[k] ?? '').trim().slice(0, 2000)])) as Record<(typeof SUGGESTION_QUESTIONS)[number], string>;
  const missing = SUGGESTION_QUESTIONS.find((k) => !q[k]);
  if (missing) return { ok: false, reason: `missing:${missing}` };
  if (!(SUGGESTION_VERDICTS as readonly string[]).includes(d.verdict)) return { ok: false, reason: 'bad_verdict' };
  if (!(SUGGESTION_CHANGE_TYPES as readonly string[]).includes(d.change_type)) return { ok: false, reason: 'bad_change_type' };
  if (d.verdict === '已有' && d.change_type === '新增功能') return { ok: false, reason: 'existing_as_new_feature' };
  const ev = linkedEvidence(d.evidence_ids ?? [], ctx.evidence);
  if (!ev.length) return { ok: false, reason: 'no_link' };
  const accounts = feedbackAccounts(ev);
  if (!accounts) return { ok: false, reason: 'no_user_evidence' };
  const caps = uniq(d.capability_ids ?? []).map((id) => ctx.capabilities.get(id)).filter((c): c is NonNullable<typeof c> => Boolean(c));
  if (!caps.length) return { ok: false, reason: 'no_capability' };
  const promo = caps.filter((c) => c.status === '官方宣传');
  if (promo.length && !q.q_unknown.includes('官方宣传')) q.q_unknown = `${q.q_unknown}\n引用的能力「${promo.map((c) => c.name).join('」「')}」只有官方宣传口径，未经帮助中心等操作级资料核验。`;
  return {
    ok: true,
    value: {
      ...q, title, track: d.track, card_id: ctx.cards.has(d.card_id) ? d.card_id : '', evidence_ids: ev.map((e) => e.id), capability_ids: caps.map((c) => c.capability_id),
      verdict: d.verdict as Suggestion['verdict'], change_type: d.change_type as Suggestion['change_type'], feedback_accounts: accounts, single_case: accounts < 2,
    },
  };
}

export const policyKey = (p: Pick<PlatformPolicy, 'platform' | 'market' | 'policy_id'>): string => `${p.platform}|${p.market}|${p.policy_id}`;
export type ProposalDraft = { target: string; target_key: string; after: Record<string, unknown>; source_url: string; excerpt: string; reason: string };
export type ProposalCtx = { capabilities: Map<string, Capability>; policies: Map<string, PlatformPolicy>; pageUrls: Set<string>; today: string };
export type CheckedProposal = Pick<ChangeProposal, 'target' | 'target_key' | 'before' | 'after' | 'source_url' | 'excerpt' | 'reason'>;

const CAP_COMPARE = ['domain', 'name', 'statement', 'limits', 'languages', 'entry', 'status', 'source_type', 'source_url', 'conflict'] as const;
const POLICY_COMPARE = ['topic', 'statement', 'risk', 'source_url', 'source_type', 'conflict'] as const;
const sameOn = (a: Record<string, unknown>, b: Record<string, unknown>, keys: readonly string[]) => keys.every((k) => JSON.stringify(a[k] ?? '') === JSON.stringify(b[k] ?? ''));

/**
 * 模型出的变更建议能不能收：新值按人工维护的同一份入参校验；只能改公开资料那一条，状态不能是「内部确认」；
 * 出处必须是这轮有变化的页面；要有原文片段和理由；和现状一样的不出。before 是现状快照（新增条目为 null）。
 */
export function checkProposal(d: ProposalDraft, ctx: ProposalCtx): Checked<CheckedProposal> {
  const source_url = String(d.source_url ?? '').trim(), excerpt = String(d.excerpt ?? '').trim().slice(0, 4000), reason = String(d.reason ?? '').trim().slice(0, 2000);
  if (!ctx.pageUrls.has(source_url)) return { ok: false, reason: 'unknown_source' };
  if (!excerpt) return { ok: false, reason: 'missing:excerpt' };
  if (!reason) return { ok: false, reason: 'missing:reason' };
  if (d.target === 'capability') {
    const p = CapabilityUpsertBody.safeParse({ basis: '公开资料', verified_at: ctx.today, ...d.after });
    if (!p.success) return { ok: false, reason: 'bad_after' };
    const after = { ...p.data, verified_at: p.data.verified_at || ctx.today };
    if (after.basis !== '公开资料' || after.status === '内部确认' || !(CAPABILITY_STATUSES as readonly string[]).includes(after.status)) return { ok: false, reason: 'bad_status' };
    const key = String(d.target_key ?? '').trim() || after.capability_id;
    if (key !== after.capability_id) return { ok: false, reason: 'key_mismatch' };
    const before = ctx.capabilities.get(key) ?? null;
    if (before && sameOn(before, after, CAP_COMPARE)) return { ok: false, reason: 'no_change' };
    return { ok: true, value: { target: 'capability', target_key: before ? key : '', before: before as Record<string, unknown> | null, after, source_url, excerpt, reason } };
  }
  if (d.target === 'policy') {
    const p = PolicyUpsertBody.safeParse({ verified_at: ctx.today, ...d.after });
    if (!p.success) return { ok: false, reason: 'bad_after' };
    const after = { ...p.data, verified_at: p.data.verified_at || ctx.today };
    const key = policyKey(after);
    if (d.target_key && d.target_key !== key) return { ok: false, reason: 'key_mismatch' };
    const before = ctx.policies.get(key) ?? null;
    if (before && sameOn(before, after, POLICY_COMPARE)) return { ok: false, reason: 'no_change' };
    return { ok: true, value: { target: 'policy', target_key: before ? key : '', before: before as Record<string, unknown> | null, after, source_url, excerpt, reason } };
  }
  return { ok: false, reason: 'bad_target' };
}
