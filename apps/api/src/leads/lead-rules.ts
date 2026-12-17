// 线索的底线规则与归一化：纯函数，判定、合并、接口都从这里取，测试直接测这里（docs/design/core/wizstar-radar-prd.md「底线规则」「线索档案」）。
import {
  INTENT_SIGNALS, LEVELS, PRIORITY_MARKETS, queueOf,
  type BusinessContact, type Capability, type Lead, type LeadEvidence, type LeadPolicyRisk, type LeadSupport, type LegacyDraftProjection, type Level, type PlatformPolicy, type SupportStatus,
} from '@medo-radar/shared';
import { sha1 } from '../common/util';

/** 五条赛道 id（PRD「赛道与目标用户」；与 shared 的 TRACKS 对齐） */
export const LEAD_TRACKS = ['live_avatar', 'realtime_avatar', 'avatar_video', 'video_gen', 'other_virtual'] as const;
/** 个人资料和主页只能证明画像匹配，不能作为意向证据 */
export const PROFILE_KINDS: readonly string[] = ['LinkedIn 资料', '社媒主页'];
export const DRAFT_CHANNELS = ['公开回复', '商务邮件', '企业公开账号'] as const;

// ---------- 链接、域名、名称 ----------
const TRACKING_PARAMS = /^(utm_|fbclid$|gclid$|igshid$|ref$|ref_src$|si$|s$|mc_)/i;

/** 规范化链接：协议与主机小写、去 www、去锚点和跟踪参数、去结尾斜杠。不合法的原样去空白返回。 */
export function normalizeUrl(raw: string): string {
  const s = String(raw ?? '').trim();
  let u: URL;
  try { u = new URL(s); } catch { return s; }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAMS.test(k)).sort(([a], [b]) => a.localeCompare(b));
  const q = params.length ? `?${new URLSearchParams(params).toString()}` : '';
  const path = u.pathname.replace(/\/+$/, '');
  return `${u.protocol.toLowerCase()}//${host}${u.port ? `:${u.port}` : ''}${path}${q}`;
}
export const urlHash = (url: string): string => sha1(normalizeUrl(url)).slice(0, 16);

/** 平台自己的域名不能当公司官网：拿它当合并键会把同平台上的所有档案并成一个 */
const PLATFORM_DOMAINS = ['linkedin.com', 'facebook.com', 'fb.com', 'instagram.com', 'tiktok.com', 'youtube.com', 'youtu.be', 'x.com', 'twitter.com', 'reddit.com',
  'shopee.', 'lazada.', 'tokopedia.com', 'medium.com', 'substack.com', 'github.com', 'linktr.ee', 'google.com', 'wa.me', 'whatsapp.com', 'line.me', 't.me'];
const DIRECTORY_HOST = /(?:^|\.)(?:companieshouse\.[a-z0-9.-]+|dataforthai\.com|datavaultinsights\.com|ncbi\.nlm\.nih\.gov|hochiminhexport\.com)\.?$/i;
const ASSET_PATH = /\.(?:css|js|mjs|png|jpe?g|svg|webp|gif|ico|woff2?)\/?$/i;
const WORDPRESS_PATH = /(?:^|\/)wp-(?:content|json)(?:\/|$)/i;

/** 目录站和静态资源既不是公司官网，也不是有效建联入口。 */
export function parseBusinessUrl(raw: string, base?: string): URL | undefined {
  try {
    const url = new URL(raw, base);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || DIRECTORY_HOST.test(url.hostname)) return;
    const path = decodeURIComponent(url.pathname);
    if (!ASSET_PATH.test(path) && !WORDPRESS_PATH.test(path)) return url;
  } catch { /* 忽略无效链接。 */ }
}

/** 官网域名：小写、去协议和 www、去路径；平台域名和不像域名的返回空 */
export function normDomain(raw: string): string {
  let s = String(raw ?? '').trim().toLowerCase();
  if (!s) return '';
  if (!/^[a-z]+:\/\//.test(s)) s = `https://${s}`;
  const host = parseBusinessUrl(s)?.hostname.replace(/^www\./, '') ?? '';
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return '';
  if (PLATFORM_DOMAINS.some((p) => (p.endsWith('.') ? host.startsWith(p) || host.includes(`.${p}`) : host === p || host.endsWith(`.${p}`)))) return '';
  return host;
}

/** 公开主页链接：规范化后再去掉查询串、整体小写（LinkedIn、社媒的主页路径不分大小写） */
export function normProfileUrl(raw: string): string {
  const n = normalizeUrl(raw);
  if (!/^https?:\/\//.test(n)) return '';
  return n.replace(/\?.*$/, '').toLowerCase();
}

const NAME_SUFFIXES = /\b(inc|incorporated|ltd|limited|llc|llp|co|corp|corporation|company|pte|pvt|sdn|bhd|pt|tbk|plc|gmbh|group|official|studio)\b\.?/g;
/** 规范化名称：NFKC、小写、去公司后缀和标点空白 */
export function normName(raw: string): string {
  return String(raw ?? '').normalize('NFKC').toLowerCase()
    .replace(/(股份有限公司|有限公司|有限责任公司|集团|公司)$/u, '')
    .replace(NAME_SUFFIXES, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function bigrams(s: string): string[] { const out: string[] = []; for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2)); return out; }
/** 名称相近（疑似重复）：规范化后相同、互相包含或二元组相似度 ≥ 0.8；太短的名字不比 */
export function similarName(a: string, b: string): boolean {
  const x = normName(a), y = normName(b);
  if (x.length < 4 || y.length < 4) return false;
  if (x === y || x.includes(y) || y.includes(x)) return true;
  const bx = bigrams(x), by = bigrams(y);
  const pool = [...by];
  let hit = 0;
  for (const g of bx) { const k = pool.indexOf(g); if (k >= 0) { hit++; pool.splice(k, 1); } }
  return (2 * hit) / (bx.length + by.length) >= 0.8;
}

// ---------- 评分与队列 ----------
/** 能作为高意向证据的一条：信号是需求、痛点、采购或招聘，且不是个人资料和主页，且没被标成无关 */
export function isIntentEvidence(e: Pick<LeadEvidence, 'signal' | 'kind' | 'irrelevant'>): boolean {
  return !e.irrelevant && e.signal !== '招聘' && e.kind !== '招聘' && INTENT_SIGNALS.includes(e.signal) && !PROFILE_KINDS.includes(e.kind);
}

/**
 * 评分底线：意向判高必须至少有一条意向证据，否则降为中（人工锁定的意向不动）；队列按 queueOf 由三项评分算出。
 */
export function applyFloor<T extends Pick<Lead, 'user_type' | 'fit' | 'intent' | 'reachability' | 'locked_fields'>>(l: T, evidence: Pick<LeadEvidence, 'signal' | 'kind' | 'irrelevant'>[]): T & { queue: Lead['queue'] } {
  const intent: Level = l.intent === '高' && !l.locked_fields.includes('intent') && !evidence.some(isIntentEvidence) ? '中' : l.intent;
  const out = { ...l, intent };
  return { ...out, queue: queueOf(out) };
}

export const asLevel = (v: unknown): Level => ((LEVELS as readonly string[]).includes(String(v)) ? (v as Level) : '待定');

/** 人工锁定的字段保留原值，其余用模型的新值 */
export function keepLocked<T extends Record<string, unknown>>(prev: T | undefined, next: T, locked: readonly string[]): T {
  if (!prev) return next;
  const out: Record<string, unknown> = { ...next };
  for (const f of locked) if (f in prev) out[f] = prev[f];
  return out as T;
}

// ---------- 屏蔽与合并 ----------
export type SuppressSet = { domains: Set<string>; urls: Set<string> };
export function suppressSetOf(leads: Pick<Lead, 'domain' | 'profile_urls' | 'suppressed'>[]): SuppressSet {
  const s: SuppressSet = { domains: new Set(), urls: new Set() };
  for (const l of leads) {
    if (!l.suppressed) continue;
    const d = normDomain(l.domain);
    if (d) s.domains.add(d);
    for (const u of l.profile_urls) { const n = normProfileUrl(u); if (n) s.urls.add(n); }
  }
  return s;
}
/** 命中屏蔽档案的同域名或同主页链接：证据直接丢弃，不建档。urls 里可以放证据原文链接，链接所在域名也算 */
export function isSuppressed(c: { domain?: string; profile_urls?: string[]; urls?: string[] }, s: SuppressSet): boolean {
  const d = normDomain(c.domain ?? '');
  if (d && s.domains.has(d)) return true;
  for (const u of [...(c.profile_urls ?? []), ...(c.urls ?? [])]) {
    const n = normProfileUrl(u);
    if (n && s.urls.has(n)) return true;
    const host = normDomain(u);
    if (host && s.domains.has(host)) return true;
  }
  return false;
}

/**
 * 自动合并键：同官网域名（个人档案的域名是所属公司的，不参与）、同公开主页链接、公司的规范化名称加国家。
 */
export function mergeKeys(l: Pick<Lead, 'kind' | 'domain' | 'profile_urls' | 'name' | 'country'>): string[] {
  const keys: string[] = [];
  const d = normDomain(l.domain);
  if (d && l.kind !== 'person') keys.push(`d:${d}`);
  for (const u of l.profile_urls) { const n = normProfileUrl(u); if (n) keys.push(`p:${n}`); }
  const n = normName(l.name);
  if (l.kind === 'company' && n.length >= 2 && l.country) keys.push(`n:${n}|${l.country.toUpperCase()}`);
  return keys;
}

/** 按合并键做并查集，每组保留最早的档案（first_seen 最小，同时刻按 lead_id），返回需要合并的组 */
export function planMerges(leads: Pick<Lead, 'lead_id' | 'kind' | 'domain' | 'profile_urls' | 'name' | 'country' | 'first_seen'>[]): { keep: string; merge: string[] }[] {
  const parent = new Map<string, string>();
  const find = (x: string): string => { let r = x; while (parent.get(r) !== r) r = parent.get(r)!; parent.set(x, r); return r; };
  const owner = new Map<string, string>();
  for (const l of leads) parent.set(l.lead_id, l.lead_id);
  for (const l of leads) {
    for (const k of mergeKeys(l)) {
      const o = owner.get(k);
      if (o) parent.set(find(l.lead_id), find(o)); else owner.set(k, l.lead_id);
    }
  }
  const groups = new Map<string, typeof leads>();
  for (const l of leads) { const r = find(l.lead_id); groups.set(r, [...(groups.get(r) ?? []), l]); }
  const out: { keep: string; merge: string[] }[] = [];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const sorted = [...g].sort((a, b) => a.first_seen.localeCompare(b.first_seen) || a.lead_id.localeCompare(b.lead_id));
    out.push({ keep: sorted[0].lead_id, merge: sorted.slice(1).map((x) => x.lead_id) });
  }
  return out;
}

// ---------- 联系方式与草稿 ----------
const FREE_MAIL = /@(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|gmx|yandex|mail|qq|163|126|sina|sohu|foxmail|naver|hanmail|zoho)\.[a-z.]+$/i;
const PHONE = /(\+?\d[\d\s().-]{6,}\d)/;
const EMAIL_VALUE = /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i;
const LINKEDIN_COMPANY_PATH = /^\/company\/([a-z0-9][a-z0-9-]{0,99})(?:\/|$)/i;
/** 公开页面观察到的商务邮箱只做形态校验，不代表已核验可投递。 */
export function isObservedBusinessEmail(value: string): boolean {
  const s = String(value ?? '').trim();
  if (!EMAIL_VALUE.test(s) || FREE_MAIL.test(s)) return false;
  return !DIRECTORY_HOST.test(s.slice(s.lastIndexOf('@') + 1));
}
/** 企业公开账号只认平台上的企业主页链接，官网、合作表单和个人主页不算。 */
export function isEnterpriseAccountUrl(value: string): boolean {
  const url = parseBusinessUrl(String(value ?? '').trim());
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  if (!(host === 'linkedin.com' || host.endsWith('.linkedin.com'))) return false;
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch { return false; }
  return LINKEDIN_COMPANY_PATH.test(path);
}
/** 从企业主页链接取稳定的 slug，用于和公开材料里的同一链接核对。 */
export function enterpriseAccountSlug(value: string): string {
  if (!isEnterpriseAccountUrl(value)) return '';
  try {
    const url = new URL(normalizeUrl(value));
    const m = LINKEDIN_COMPANY_PATH.exec(decodeURIComponent(url.pathname));
    return m?.[1]?.toLowerCase() ?? '';
  } catch { return ''; }
}
/** 只有 kind 和值形态都成立的联系方式才算真实入口；模型或历史行里错配的 kind 不参与渠道判断。 */
export function isRealBusinessContact(contact: BusinessContact): boolean {
  const kind = String(contact?.kind ?? '').trim(), value = String(contact?.value ?? '').trim(), url = String(contact?.url ?? '').trim();
  if (!value || !/^https?:\/\//i.test(url) || !parseBusinessUrl(url)) return false;
  if (kind === '商务邮箱') return isObservedBusinessEmail(value);
  if (kind === '企业公开账号') return isEnterpriseAccountUrl(value);
  if (kind === '合作入口' || kind === '合作表单') return /^https?:\/\//i.test(value) && Boolean(parseBusinessUrl(value));
  return false;
}
/** 只收公开商务联系方式：要有出处链接；个人邮箱（免费邮箱）和任何电话号码一律不收 */
export function sanitizeContacts(list: BusinessContact[], limit = 10): BusinessContact[] {
  const seen = new Set<string>();
  const out: BusinessContact[] = [];
  for (const c of list) {
    const value = String(c?.value ?? '').trim(), url = String(c?.url ?? '').trim(), kind = String(c?.kind ?? '').trim();
    if (!value || !/^https?:\/\//i.test(url) || !parseBusinessUrl(url)) continue;
    if (/电话|手机|phone|whatsapp|line|微信|wechat/i.test(kind)) continue;
    if (kind === '商务邮箱') {
      if (!isObservedBusinessEmail(value)) continue;
    } else if (kind === '企业公开账号') {
      if (!isEnterpriseAccountUrl(value)) continue;
    } else if (kind === '合作入口' || kind === '合作表单') {
      if (!/^https?:\/\//i.test(value) || !parseBusinessUrl(value)) continue;
    } else if (/^https?:\/\//i.test(value)) {
      if (!parseBusinessUrl(value)) continue;
    } else if (value.includes('@')) {
      if (!isObservedBusinessEmail(value)) continue;
    } else if (PHONE.test(value)) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: kind.slice(0, 40), value: value.slice(0, 300), url: url.slice(0, 500) });
  }
  return out.slice(0, limit);
}

export type BusinessDraftChannel = '商务邮件' | '企业公开账号';
/** 只从真实 business_contacts 的 kind 与值形态推导可用商务渠道，不读取模型给出的 draft_channel。 */
export function observedBusinessChannels(contacts: readonly BusinessContact[] | null | undefined): BusinessDraftChannel[] {
  let email = false, account = false;
  for (const c of contacts ?? []) {
    if (!isRealBusinessContact(c)) continue;
    const kind = String(c.kind ?? '').trim();
    if (kind === '商务邮箱') email = true;
    else if (kind === '企业公开账号') account = true;
  }
  const out: BusinessDraftChannel[] = [];
  if (email) out.push('商务邮件');
  if (account) out.push('企业公开账号');
  return out;
}

/**
 * 草稿渠道必须同时满足 contact_permission 和真实 business_contacts。
 * 公开回复只走公开回复；商务联系只从真实入口里选：模型指定企业公开账号且确有该 kind 时保留，
 * 否则优先商务邮件，再退到真实企业公开账号；只有官网、合作入口、招聘页、空入口或错配 kind 时返回空。
 * 商务邮箱只表示公开页面观察到地址，不代表已核验可投递；实际发送仍由独立投递链核验。
 */
export function draftChannelFor(permission: string, channel: string, contacts: readonly BusinessContact[] = []): string {
  if (permission === '公开回复') return '公开回复';
  if (permission !== '商务联系') return '';
  const observed = observedBusinessChannels(contacts);
  if (channel === '企业公开账号' && observed.includes('企业公开账号')) return '企业公开账号';
  if (observed.includes('商务邮件')) return '商务邮件';
  if (observed.includes('企业公开账号')) return '企业公开账号';
  return '';
}

/** 历史草稿的只读投影：只给状态与渠道标签，不返回草稿正文、证据编号或联系方式原值。 */
export function legacyDraftProjection(lead: Pick<Lead, 'contact_permission' | 'business_contacts' | 'draft' | 'draft_zh' | 'draft_channel' | 'draft_evidence_ids'>): LegacyDraftProjection {
  const contacts = Array.isArray(lead.business_contacts) ? lead.business_contacts : [];
  const observed = observedBusinessChannels(contacts);
  const rawChannel = String(lead.draft_channel ?? '').trim();
  const stored = (DRAFT_CHANNELS as readonly string[]).includes(rawChannel) ? rawChannel : rawChannel ? '未知渠道' : '';
  const allowed = draftChannelFor(lead.contact_permission, rawChannel, contacts);
  const base = { stored_channel: stored, allowed_channel: allowed, observed_channels: [...observed], deliverable: false as const };
  const hasDraft = Boolean(String(lead.draft ?? '').trim() || String(lead.draft_zh ?? '').trim() || rawChannel || (Array.isArray(lead.draft_evidence_ids) && lead.draft_evidence_ids.length));
  if (!hasDraft) return { ...base, state: 'none', reason: 'no_draft' };
  if (rawChannel === '公开回复') {
    return lead.contact_permission === '公开回复'
      ? { ...base, state: 'supported', reason: 'public_reply' }
      : { ...base, state: 'isolated', reason: 'permission_mismatch' };
  }
  if (rawChannel === '商务邮件') {
    if (lead.contact_permission !== '商务联系') return { ...base, state: 'isolated', reason: 'permission_mismatch' };
    return observed.includes('商务邮件')
      ? { ...base, state: 'unverified_email', reason: 'observed_email_unverified' }
      : { ...base, state: 'isolated', reason: 'missing_business_email' };
  }
  if (rawChannel === '企业公开账号') {
    if (lead.contact_permission !== '商务联系') return { ...base, state: 'isolated', reason: 'permission_mismatch' };
    return observed.includes('企业公开账号')
      ? { ...base, state: 'supported', reason: 'enterprise_account_observed' }
      : { ...base, state: 'isolated', reason: 'missing_enterprise_account' };
  }
  return { ...base, state: 'isolated', reason: rawChannel ? 'unsupported_channel' : 'missing_channel' };
}

// ---------- 支持状态与政策风险 ----------
const MARKET_NAMES: Record<string, string[]> = {
  TW: ['台湾', '台灣', 'taiwan'], ID: ['印尼', '印度尼西亚', 'indonesia'], TH: ['泰国', 'thailand'], VN: ['越南', 'vietnam'], MY: ['马来西亚', 'malaysia'],
  PH: ['菲律宾', 'philippines'], SG: ['新加坡', 'singapore'], US: ['美国', 'united states', 'usa'], BR: ['巴西', 'brazil'], MX: ['墨西哥', 'mexico'],
  GB: ['英国', 'united kingdom'], JP: ['日本', 'japan'], KR: ['韩国', 'korea'], CN: ['中国大陆', 'china'], HK: ['香港', 'hong kong'],
};
const SEA = ['ID', 'TH', 'VN', 'MY', 'PH', 'SG'];
const platKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9\p{L}]/gu, '');
function platformMatch(text: string, platform: string): boolean { const p = platKey(platform); return Boolean(p) && platKey(text).includes(p); }
function marketMatch(text: string, market: string): boolean {
  if (!market) return true;
  const t = text.toLowerCase();
  if (new RegExp(`(^|[^a-z])${market.toLowerCase()}([^a-z]|$)`).test(t)) return true;
  if ((MARKET_NAMES[market] ?? []).some((n) => t.includes(n))) return true;
  return SEA.includes(market) && (t.includes('东南亚') || t.includes('southeast asia'));
}
const pairsOf = (platforms: string[], markets: string[]) => platforms.flatMap((p) => (markets.length ? markets : ['']).map((m) => ({ platform: p, market: m })));

/** 按平台 × 市场对照能力基线的「平台与站点」能力域；对不上的记公开资料未观察到。基线为空时返回空数组 */
export function computeSupport(platforms: string[], markets: string[], caps: Pick<Capability, 'capability_id' | 'domain' | 'name' | 'statement' | 'status'>[]): LeadSupport {
  const site = caps.filter((c) => c.domain === '平台与站点');
  if (!site.length) return [];
  const rank: Record<SupportStatus, number> = { 官方确认支持: 3, 内部确认: 2, 公开资料未观察到: 1 };
  return pairsOf(platforms, markets).map(({ platform, market }) => {
    let best: LeadSupport[number] = { platform, market, status: '公开资料未观察到', capability_id: '' };
    for (const c of site) {
      const text = `${c.name} ${c.statement}`;
      if (!platformMatch(text, platform) || !marketMatch(text, market)) continue;
      const status: SupportStatus = c.status === '官方确认' ? '官方确认支持' : c.status === '内部确认' ? '内部确认' : '公开资料未观察到';
      if (rank[status] > rank[best.status] || !best.capability_id) best = { platform, market, status, capability_id: c.capability_id };
    }
    return best;
  });
}

/** 按平台 × 市场找平台政策；只列对得上的条目 */
export function computePolicyRisk(platforms: string[], markets: string[], policies: Pick<PlatformPolicy, 'platform' | 'market' | 'policy_id' | 'risk' | 'statement'>[]): LeadPolicyRisk {
  const out: LeadPolicyRisk = [];
  for (const { platform, market } of pairsOf(platforms, markets)) {
    for (const p of policies) {
      const a = platKey(p.platform), b = platKey(platform);
      if (!a || !b || !(a.startsWith(b) || b.startsWith(a))) continue;
      const pm = p.market.trim();
      if (pm && !['全部', '全球', 'all', 'global'].includes(pm.toLowerCase()) && !marketMatch(pm, market)) continue;
      if (!market && pm && !['全部', '全球', 'all', 'global'].includes(pm.toLowerCase())) continue;
      if (out.some((x) => x.policy_id === p.policy_id && x.platform === platform && x.market === market)) continue;
      out.push({ platform, market, risk: p.risk, policy_id: p.policy_id, statement: p.statement });
    }
  }
  return out;
}

// ---------- 排序 ----------
/** 同为优先队列时排前面：在优先站点（Shopee 台湾、印尼、泰国）或有官方确认支持的平台站点 */
export function preferredPlacement(l: Pick<Lead, 'platforms' | 'markets' | 'wizstar_support'>): boolean {
  if (l.wizstar_support.some((s) => s.status === '官方确认支持')) return true;
  return PRIORITY_MARKETS.some((p) => l.platforms.some((x) => platKey(x) === platKey(p.platform)) && l.markets.includes(p.market));
}
const QUEUE_RANK: Record<string, number> = { priority: 0, nurture: 1, none: 2 };
/** 列表排序：队列（优先 > 培育 > 不推）→ 优先站点或官方确认支持在前 → 最近信号时间降序 */
export function compareLeads(a: Lead, b: Lead): number {
  return (QUEUE_RANK[a.queue] ?? 3) - (QUEUE_RANK[b.queue] ?? 3)
    || Number(preferredPlacement(b)) - Number(preferredPlacement(a))
    || b.last_signal_at.localeCompare(a.last_signal_at);
}

// ---------- 平台名 ----------
const PLATFORM_CANON: Record<string, string> = {
  shopee: 'Shopee', tiktokshop: 'TikTok Shop', tiktok: 'TikTok', lazada: 'Lazada', youtube: 'YouTube', facebook: 'Facebook', instagram: 'Instagram',
  linkedin: 'LinkedIn', tokopedia: 'Tokopedia', amazon: 'Amazon', shopify: 'Shopify', x: 'X', twitter: 'X', reddit: 'Reddit',
};
export function canonPlatform(s: string): string { const k = platKey(s); return PLATFORM_CANON[k] ?? s.trim(); }
export function uniq(list: string[]): string[] {
  const seen = new Set<string>();
  return list.map((s) => String(s ?? '').trim()).filter((s) => { const k = s.toLowerCase(); if (!s || seen.has(k)) return false; seen.add(k); return true; });
}
