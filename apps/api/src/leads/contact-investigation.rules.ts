// 公开主体与官方商务入口调查的纯规则：查询计划、同名消歧评分、官网归属核验与入口候选抽取。
// 不访问网络、不读写存储、不调用模型或付费接口；所有输入输出均可序列化，便于单测和后续接入现有调查链。
import { load } from 'cheerio';
import { isBusinessSection } from './lead-enrich.service';
import { normDomain, normName, normalizeUrl } from './lead-rules';
import { compactText, publicUrl } from './outreach.rules';

export const CONTACT_INVESTIGATION_STATUSES = ['未调查', '调查中', '候选待确认', '查到官方入口', '未找到', '失败'] as const;
export type ContactInvestigationStatus = (typeof CONTACT_INVESTIGATION_STATUSES)[number];

export type ContactEntryKind = 'email' | 'form' | 'account';

export type ContactInvestigationInput = {
  companyName: string;
  businessContext: string;
  authorUrl: string;
};

export type ContactQueryPurpose = 'candidate' | 'official' | 'contact';

export type ContactQuery = {
  id: string;
  purpose: ContactQueryPurpose;
  text: string;
  qualifier: string;
  company: string;
};

export type ContactQueryPlan = {
  companyName: string;
  businessContext: string;
  authorUrl: string;
  qualifiers: string[];
  queries: ContactQuery[];
};

export type ContactSearchResult = {
  url: string;
  title?: string;
  snippet?: string;
  rank?: number;
};

export type ContactSearchHit = {
  queryId: string;
  query: string;
  url: string;
  title: string;
  snippet: string;
  rank: number;
  observedAt: string;
};

export type ContactSearchReceipt = {
  queryId: string;
  query: string;
  status: 'ok' | 'failed';
  resultCount: number;
  error?: string;
  observedAt: string;
};

export type CandidateScore = {
  score: number;
  nameMatch: boolean;
  businessMatch: boolean;
  domainAligned: boolean;
  matchedQualifiers: string[];
  matchedTokens: string[];
  reasons: string[];
};

export type ContactPageEvidence = {
  url: string;
  finalUrl: string;
  status: 'ok' | 'failed';
  httpStatus?: number;
  title?: string;
  observedAt: string;
  error?: string;
};

export type ContactCandidateVerification = {
  verified: boolean;
  reasons: string[];
  observedAt: string;
  pages: ContactPageEvidence[];
  matchedQualifiers: string[];
  matchedTokens: string[];
};

export type ContactCandidateEvidence = {
  domain: string;
  homepageUrl: string;
  score: CandidateScore;
  evidence: ContactSearchHit[];
  disposition: 'verified' | 'unverified' | 'low-score' | 'fetch-failed';
  verification?: ContactCandidateVerification;
};

export type OfficialDomainEvidence = {
  domain: string;
  verifiedAt: string;
  matchedQualifiers: string[];
  matchedTokens: string[];
  pages: ContactPageEvidence[];
};

export type ContactEntryCandidate = {
  kind: ContactEntryKind;
  value: string;
  sourceUrl: string;
  officialDomain: string;
  observedAt: string;
  /** 仅表示在已确认官方同域页面上观察到的公开入口，尚未核验可投递性或联系许可。 */
  unverified: true;
};

export type ContactInvestigationRecord = {
  id: string;
  input: ContactInvestigationInput;
  status: ContactInvestigationStatus;
  reason: string;
  createdAt: string;
  updatedAt: string;
  queryPlan: ContactQueryPlan;
  searches: ContactSearchReceipt[];
  candidates: ContactCandidateEvidence[];
  officialDomains: OfficialDomainEvidence[];
  entries: ContactEntryCandidate[];
  error?: string;
};

const stripControls = (value: string): string => Array.from(value).map((ch) => {
  const code = ch.codePointAt(0) ?? 0;
  return code < 32 || code === 127 ? ' ' : ch;
}).join('');

const cleanText = (value: unknown, max: number): string =>
  stripControls(String(value ?? '').normalize('NFKC')).replace(/\s+/g, ' ').trim().slice(0, max);

const sanitizeQueryTerm = (value: unknown, max: number): string =>
  cleanText(value, max).replace(/["“”\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** 校验并规范化输入；作者链接只保留公开 http(s) 地址，不接受内网、凭据或本地地址。 */
export function normalizeContactInput(raw: ContactInvestigationInput): ContactInvestigationInput {
  const companyName = cleanText(raw?.companyName, 120);
  const businessContext = cleanText(raw?.businessContext, 240);
  if (companyName.length < 2) throw new Error('需要公司名称');
  if (!businessContext) throw new Error('需要业务上下文');
  const rawAuthor = cleanText(raw?.authorUrl, 500);
  const parsed = rawAuthor ? publicUrl(rawAuthor) : undefined;
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) throw new Error('需要公开的作者链接');
  return { companyName, businessContext, authorUrl: normalizeUrl(parsed.href) };
}

/** 业务上下文拆成可检索的限定短语：支持斜杠、逗号、顿号、and/& 与连字符分词。 */
export function extractBusinessQualifiers(context: string): string[] {
  const parts = String(context ?? '').normalize('NFKC')
    .replace(/([\p{L}\p{N}])[-–—](?=[\p{L}\p{N}])/gu, '$1 ')
    .split(/\s*(?:[/|,;，、；·•\n\r]+|\s+(?:and|&|or)\s+)\s*/iu)
    .map((part) => cleanText(part, 80))
    .filter((part) => part.length >= 2);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part);
    if (out.length >= 4) break;
  }
  if (!out.length) {
    const fallback = cleanText(context, 80);
    if (fallback) out.push(fallback);
  }
  return out;
}

/** 生成带业务限定词的查询计划；组合查询用于消歧，单词查询保留召回，官网与合作查询补入口。 */
export function planContactQueries(raw: ContactInvestigationInput): ContactQueryPlan {
  const input = normalizeContactInput(raw);
  const company = sanitizeQueryTerm(input.companyName, 80);
  const qualifiers = extractBusinessQualifiers(input.businessContext).map((q) => sanitizeQueryTerm(q, 60)).filter(Boolean);
  if (!company || !qualifiers.length) throw new Error('需要可用于检索的公司名称与业务限定词');
  const queries: ContactQuery[] = [];
  const add = (purpose: ContactQueryPurpose, qualifier: string, text: string) => {
    if (queries.length >= 6) return;
    const cleaned = cleanText(text, 220);
    if (!cleaned || queries.some((q) => q.text.toLowerCase() === cleaned.toLowerCase())) return;
    queries.push({ id: 'q' + (queries.length + 1), purpose, qualifier, company, text: cleaned });
  };
  const primary = qualifiers[0];
  if (qualifiers.length > 1) add('candidate', primary, `"${company}" "${primary}" "${qualifiers[1]}"`);
  for (const qualifier of qualifiers.slice(0, 3)) add('candidate', qualifier, `"${company}" "${qualifier}"`);
  add('official', primary, `"${company}" "${primary}" official website`);
  add('contact', primary, `"${company}" "${primary}" contact OR partnership`);
  return { ...input, qualifiers, queries };
}

export function normalizeMatchText(value: string): string {
  return String(value ?? '').normalize('NFKC').toLowerCase()
    .replace(/[\u2018\u2019\u201c\u201d]/g, '')
    .replace(/[^\p{L}\p{N}+#]+/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}

const CONTEXT_STOPWORDS = new Set([
  'a', 'an', 'and', 'or', 'the', 'of', 'for', 'to', 'in', 'on', 'with', 'by', 'at', 'from', 'as', 'is', 'are', 'be',
  'service', 'services', 'solution', 'solutions', 'company', 'business', 'provider', 'providers', 'agency', 'agencies',
  'studio', 'studios', 'platform', 'platforms', 'tools', 'tool', 'using', 'based', 'etc', 'our', 'your', 'their',
]);

export function contextTokens(qualifiers: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const qualifier of qualifiers) {
    for (const token of normalizeMatchText(qualifier).split(' ')) {
      if (!token || seen.has(token)) continue;
      const cjk = /\p{Script=Han}/u.test(token);
      if (token.length < 2 && !cjk) continue;
      if (CONTEXT_STOPWORDS.has(token)) continue;
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

export type BusinessContextMatch = { matchedQualifiers: string[]; matchedTokens: string[] };

const stemWord = (word: string): string =>
  word.length > 3 && word.endsWith('s') && !word.endsWith('ss')
    ? word.replace(/(?:ies|es|s)$/, (suffix) => suffix === 'ies' ? 'y' : '')
    : word;

export function matchBusinessContext(qualifiers: readonly string[], text: string): BusinessContextMatch {
  const normalized = normalizeMatchText(text);
  const words = new Set(normalized.split(' ').filter(Boolean));
  const stems = new Set([...words].map(stemWord));
  const matchedQualifiers = qualifiers.filter((qualifier) => {
    const needle = normalizeMatchText(qualifier);
    return needle.length > 0 && normalized.includes(needle);
  });
  const matchedTokens = contextTokens(qualifiers).filter((token) =>
    /\p{Script=Han}/u.test(token) ? normalized.includes(token) : words.has(token) || stems.has(stemWord(token)));
  return { matchedQualifiers, matchedTokens };
}

const GENERIC_BRAND_LABELS = new Set([
  'agency', 'agencies', 'digital', 'media', 'group', 'studio', 'studios', 'tech', 'technology', 'technologies',
  'solutions', 'solution', 'services', 'service', 'consulting', 'creative', 'marketing', 'video', 'videos',
  'production', 'productions', 'official', 'global', 'company', 'team', 'the', 'online', 'labs', 'lab',
  'international', 'worldwide', 'ai',
]);

/** 域名首段是否与公司名相符；过滤纯行业通用词，避免 agency.com 这类撞名。 */
export function brandMatchesCompany(domain: string, companyName: string): boolean {
  const label = normName(domain.split('.')[0] ?? '');
  const company = normName(companyName);
  if (label.length < 3 || company.length < 3 || GENERIC_BRAND_LABELS.has(label)) return false;
  if (label === company) return true;
  if (label.length >= 4 && company.includes(label)) return true;
  return company.length >= 4 && label.includes(company);
}

/** 搜索结果的标题或摘要是否出现公司全称/可辨识简称。 */
export function nameMention(companyName: string, text: string): { full: boolean; partial: boolean } {
  const company = normName(companyName);
  const target = normName(text);
  if (!company || company.length < 2 || !target) return { full: false, partial: false };
  const full = target.includes(company);
  const prefixLen = Math.min(8, company.length - 1);
  const partial = !full && company.length >= 5 && prefixLen >= 4 && target.includes(company.slice(0, prefixLen));
  return { full, partial };
}

export const CONTACT_VERIFY_THRESHOLD = 50;

export type CandidateScoreHit = { title: string; snippet: string; queryId: string };

/** 同名消歧评分：域名、公司名与业务限定词分别计分，保留低分同名候选而不是直接丢弃。 */
export function scoreContactCandidate(
  domain: string,
  companyName: string,
  qualifiers: readonly string[],
  hits: readonly CandidateScoreHit[],
): CandidateScore {
  const reasons: string[] = [];
  let score = 0;
  const domainAligned = brandMatchesCompany(domain, companyName);
  if (domainAligned) {
    score += 20;
    reasons.push('域名与公司名一致');
  }
  let fullName = false;
  let partialName = false;
  for (const hit of hits) {
    const mention = nameMention(companyName, `${hit.title} ${hit.snippet}`);
    fullName = fullName || mention.full;
    partialName = partialName || mention.partial;
  }
  if (fullName) {
    score += 20;
    reasons.push('搜索结果出现完整公司名');
  } else if (partialName) {
    score += 10;
    reasons.push('搜索结果出现公司名简称');
  }
  const phrases = new Set<string>();
  const tokens = new Set<string>();
  const matchedQueryIds = new Set<string>();
  for (const hit of hits) {
    const match = matchBusinessContext(qualifiers, `${hit.title} ${hit.snippet}`);
    if (match.matchedQualifiers.length || match.matchedTokens.length) matchedQueryIds.add(hit.queryId);
    for (const qualifier of match.matchedQualifiers) phrases.add(qualifier);
    for (const token of match.matchedTokens) tokens.add(token);
  }
  const matchedQualifiers = [...phrases];
  const matchedTokens = [...tokens];
  if (matchedQualifiers.length) {
    score += Math.min(3, matchedQualifiers.length) * 15;
    reasons.push(`业务短语命中：${matchedQualifiers.slice(0, 3).join('、')}`);
  }
  if (matchedTokens.length) {
    score += Math.min(6, matchedTokens.length) * 3;
    reasons.push(`业务限定词命中：${matchedTokens.slice(0, 6).join('、')}`);
  }
  if (matchedQueryIds.size >= 2) {
    score += 5;
    reasons.push('多个查询相互印证');
  }
  const nameMatch = domainAligned || fullName || partialName;
  const businessMatch = matchedQualifiers.length > 0 || matchedTokens.length > 0;
  return { score: Math.min(100, score), nameMatch, businessMatch, domainAligned, matchedQualifiers, matchedTokens, reasons };
}

export function shouldVerifyCandidate(score: CandidateScore): boolean {
  return score.nameMatch && score.businessMatch && score.score >= CONTACT_VERIFY_THRESHOLD;
}

type OrganizationRecord = { name: string; url: string };

function collectOrganizations(value: unknown, depth: number, out: OrganizationRecord[]): void {
  if (depth > 5 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 40)) collectOrganizations(item, depth + 1, out);
    return;
  }
  const node = value as Record<string, unknown>;
  const types = Array.isArray(node['@type']) ? node['@type'].map(String) : [String(node['@type'] ?? '')];
  const isOrganization = types.some((type) =>
    /^(?:Organization|Corporation|LocalBusiness|EducationalOrganization|GovernmentOrganization)$/i.test(type));
  if (isOrganization && typeof node.name === 'string') {
    out.push({ name: node.name.slice(0, 160), url: typeof node.url === 'string' ? node.url.slice(0, 300) : '' });
  }
  for (const key of ['@graph', 'publisher', 'provider', 'parentOrganization', 'subOrganization']) {
    collectOrganizations(node[key], depth + 1, out);
  }
}

const HIDDEN = '[hidden],[aria-hidden="true"],[inert],[style*="display:none"],[style*="display: none"],[style*="visibility:hidden"],[style*="visibility: hidden"]';

type PageSignals = {
  title: string;
  bodyText: string;
  nameConfirmed: boolean;
  signals: string[];
};

function readPageSignals(html: string, pageUrl: string, domain: string, companyName: string): PageSignals {
  const $ = load(html);
  const title = compactText($('title').first().text()).slice(0, 200);
  const siteName = compactText($('meta[property="og:site_name"]').first().attr('content') ?? '').slice(0, 160);
  const body = $('body').clone();
  body.find('script,style,template,noscript,svg').remove();
  const bodyText = compactText(body.text()).slice(0, 20000);
  const organizations: OrganizationRecord[] = [];
  for (const tag of $('script[type="application/ld+json"]').toArray().slice(0, 8)) {
    try {
      collectOrganizations(JSON.parse($(tag).text()), 0, organizations);
    } catch {
      // 损坏的结构化标注不影响读取页面其余公开内容。
    }
  }
  const domainAligned = brandMatchesCompany(domain, companyName);
  const titleMention = nameMention(companyName, title);
  const siteMention = nameMention(companyName, siteName);
  const bodyMention = nameMention(companyName, bodyText);
  let structuredMatch = false;
  let structuredSameDomain = false;
  for (const org of organizations) {
    const mention = nameMention(companyName, org.name);
    if (!mention.full && !mention.partial) continue;
    let orgDomain = '';
    if (org.url) {
      try {
        const parsed = new URL(org.url, pageUrl);
        const pub = publicUrl(parsed.href);
        orgDomain = pub ? normDomain(pub.href) : '';
      } catch {
        orgDomain = '';
      }
    }
    if (!org.url || orgDomain === domain) structuredMatch = true;
    if (org.url && orgDomain === domain) structuredSameDomain = true;
  }
  const brandLabel = normName(domain.split('.')[0] ?? '');
  const companyNorm = normName(companyName);
  const homeLabels = $('header a[href], a[rel~="home"][href]').toArray().map((el) => {
    const anchor = $(el);
    const href = anchor.attr('href') ?? '';
    let isHome = (anchor.attr('rel') ?? '').split(/\s+/).includes('home');
    try {
      const target = new URL(href, pageUrl);
      isHome = isHome || (normDomain(target.href) === domain && (target.pathname === '/' || target.pathname === ''));
    } catch {
      // 无效的页头链接不作为首页品牌证据。
    }
    if (!isHome) return '';
    return normName(anchor.attr('aria-label') || anchor.find('img[alt]').first().attr('alt') || anchor.text());
  }).filter(Boolean);
  const homeBrand = homeLabels.some((label) =>
    label === brandLabel || (label.length >= 3 && (companyNorm.includes(label) || label.includes(brandLabel))));
  const signals: string[] = [];
  let nameConfirmed = false;
  if (domainAligned) {
    if (titleMention.full || titleMention.partial || siteMention.full || siteMention.partial || structuredMatch ||
        bodyMention.full || bodyMention.partial) {
      nameConfirmed = true;
      signals.push('域名与公司名一致');
      if (titleMention.full || titleMention.partial) signals.push('标题包含公司名');
      if (siteMention.full || siteMention.partial) signals.push('站点名包含公司名');
      if (structuredMatch) signals.push('结构化组织声明匹配');
      if (bodyMention.full || bodyMention.partial) signals.push('正文提及公司名');
    }
  }
  if (!nameConfirmed) {
    if (structuredSameDomain && (titleMention.full || titleMention.partial || siteMention.full || bodyMention.full)) {
      nameConfirmed = true;
      signals.push('结构化组织声明指向同域', '页面出现公司名');
    } else if (titleMention.full && siteMention.full && homeBrand) {
      nameConfirmed = true;
      signals.push('标题、站点名与页头品牌一致');
    } else if (structuredMatch && titleMention.full && siteMention.full) {
      nameConfirmed = true;
      signals.push('结构化组织声明与标题、站点名一致');
    }
  }
  return { title, bodyText, nameConfirmed, signals };
}

export type OfficialPageInput = { url: string; html: string };
export type OfficialVerification = {
  verified: boolean;
  reasons: string[];
  matchedQualifiers: string[];
  matchedTokens: string[];
};

/** 归属核实：只有同域页面同时给出公司归属信号与业务上下文命中，才确认官方站。 */
export function verifyOfficialCandidate(
  plan: Pick<ContactQueryPlan, 'companyName' | 'qualifiers'>,
  domain: string,
  pages: readonly OfficialPageInput[],
): OfficialVerification {
  if (!pages.length) return { verified: false, reasons: ['没有读取到同域官网页面'], matchedQualifiers: [], matchedTokens: [] };
  let nameConfirmed = false;
  const signals = new Set<string>();
  const qualifiers = new Set<string>();
  const tokens = new Set<string>();
  for (const page of pages) {
    const parsedUrl = publicUrl(page.url);
    if (!parsedUrl || parsedUrl.protocol !== 'https:' || normDomain(parsedUrl.href) !== domain) continue;
    const parsed = readPageSignals(page.html, page.url, domain, plan.companyName);
    if (parsed.nameConfirmed) {
      nameConfirmed = true;
      for (const signal of parsed.signals) signals.add(signal);
    }
    const business = matchBusinessContext(plan.qualifiers, `${parsed.title} ${parsed.bodyText}`);
    for (const qualifier of business.matchedQualifiers) qualifiers.add(qualifier);
    for (const token of business.matchedTokens) tokens.add(token);
  }
  const matchedQualifiers = [...qualifiers];
  const matchedTokens = [...tokens];
  const businessConfirmed = matchedQualifiers.length > 0 || matchedTokens.length > 0;
  if (nameConfirmed && businessConfirmed) {
    const reasons = [...signals];
    if (matchedQualifiers.length) reasons.push(`业务短语命中：${matchedQualifiers.slice(0, 4).join('、')}`);
    if (matchedTokens.length) reasons.push(`业务限定词命中：${matchedTokens.slice(0, 6).join('、')}`);
    return { verified: true, reasons, matchedQualifiers, matchedTokens };
  }
  const reasons: string[] = [];
  if (!nameConfirmed) reasons.push('页面未能确认公司归属');
  if (!businessConfirmed) reasons.push('页面未出现业务上下文限定词');
  return { verified: false, reasons, matchedQualifiers, matchedTokens };
}

export function extractPageTitle(html: string): string {
  try {
    const $ = load(html);
    return compactText($('title').first().text()).slice(0, 200);
  } catch {
    return '';
  }
}

export function looksBlockedHtml(html: string, title: string): boolean {
  if (/^(?:access denied|just a moment|403|forbidden|request blocked|attention required|sign in to continue)$/i.test(title.trim())) return true;
  try {
    const $ = load(html);
    const body = $('body').clone();
    body.find('script,style,noscript,svg,template').remove();
    const text = compactText(body.text()).slice(0, 800);
    return /verify you are human|checking your browser|log in to continue|only members can/i.test(text);
  } catch {
    return true;
  }
}

export const BUSINESS_PURPOSE = /business|inquir|enquir|partnership|partner|collab|cooperat|contact|get[- ]in[- ]touch|work[- ]with[- ]us|let.s[- ]talk|商务|合作|联系|聯繫|洽談|問い合わせ|お問い合わせ|相談|제휴|문의|liên hệ|hợp tác|contato|parceria|alianza|propuesta|kontakt/iu;

export function looksLikeOfficialContactPath(path: string): boolean {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // 保留原始路径继续判断。
  }
  return isBusinessSection(decoded) || /\/(?:about(?:-us)?|services?|solutions?|what-we-do|company|team)(?:\/|$)/iu.test(decoded);
}

/** 只取同域、公开 HTTPS、用途像联系/合作/关于页面的链接，供有界读取。 */
export function discoverOfficialContactLinks(html: string, pageUrl: string, domain: string): string[] {
  const $ = load(html);
  const out: string[] = [];
  const seen = new Set<string>();
  const pageKey = normalizeUrl(pageUrl);
  $('a[href]').each((_, el) => {
    if (out.length >= 4) return;
    const anchor = $(el);
    if (anchor.closest(HIDDEN).length) return;
    const href = (anchor.attr('href') ?? '').trim();
    if (!href || /^(?:#|mailto:|tel:|javascript:)/i.test(href)) return;
    let target: URL;
    try {
      target = new URL(href, pageUrl);
    } catch {
      return;
    }
    const pub = publicUrl(target.href);
    if (!pub || pub.protocol !== 'https:' || normDomain(pub.href) !== domain) return;
    if (/\/(?:auth|login|logout|sign-?in|sign-?up|register|unsubscribe|checkout|cart|admin|careers?|jobs?|apply)(?:\/|$)/i.test(pub.pathname)) return;
    if (/\.(?:css|js|mjs|png|jpe?g|svg|webp|gif|ico|pdf|zip)$/i.test(pub.pathname)) return;
    let path = pub.pathname;
    try {
      path = decodeURIComponent(pub.pathname);
    } catch {
      // 保留原始路径。
    }
    const label = compactText(anchor.text() || anchor.attr('aria-label') || '').slice(0, 100);
    if (!looksLikeOfficialContactPath(path) && !BUSINESS_PURPOSE.test(label) && !BUSINESS_PURPOSE.test(path)) return;
    pub.hash = '';
    const key = normalizeUrl(pub.href);
    if (key === pageKey || seen.has(key)) return;
    seen.add(key);
    out.push(pub.href);
  });
  return out;
}

const BUSINESS_INBOX = /^(?:info|contact|hello|business|biz|bizdev|businessdevelopment|partnerships?|partners?|inquir(?:ies|y)|sales|marketing|media|commercial|office|team|cooperation|collab|contato|ventas|comercial|lienhe|kinhdoanh|pr|press)@/i;
const FREE_MAIL_DOMAIN = /^(?:gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|gmx|yandex|qq|163|126|sina|sohu|foxmail|naver|zoho)\.[a-z.]+$/i;
const EMAIL = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const NO_SOLICITATION = /no solicit|no (?:sales|partnership) (?:pitches|requests|inquir|enquir)|(?:not|no longer) accept.{0,35}(?:proposal|sales|partnership)|do not (?:send|contact).{0,40}(?:sales|proposal)|禁止推销|谢绝推销|営業.{0,25}(?:ご遠慮|お断り|勧誘)/iu;
const RESTRICTED_FORM = /customer (?:support|service|care)|support (?:ticket|request|form)|technical support|help ?desk|order (?:id|number|status)|returns? and refunds|unsubscribe|opt out|apply for (?:work|a job|a position)|submit (?:your )?resume|track your order|careers? only|job application|request (?:a )?quote|book (?:a )?demo|sales demo|buy now|checkout|place (?:your )?order|purchase order|login|sign in|register|求职|招聘|售后|退订|退换货|订单|訂單|注文番号|ご購入金額|採用応募|見積|报价/iu;
const RESTRICTED_FIELD = /password|customer[-_ ]?id|invoice|account[-_ ]?number|payment|credit[-_ ]?card|card[-_ ]?number|order(?:[-_ ]?(?:id|number|status))?|support|billing|resume|\bcv\b|job[-_ ]?application|passport/i;

/**
 * 从已确认的官方同域页面抽取公开商务入口候选：商务角色邮箱、同域商务表单、官网链接的企业 LinkedIn 账号。
 * 不识别个人邮箱、不提交表单、不解码反爬混淆；调用方必须先确认页面归属与域名。
 */
export function extractOfficialEntries(
  html: string,
  pageUrl: string,
  officialDomain: string,
  observedAt: string,
): ContactEntryCandidate[] {
  const parsedUrl = publicUrl(pageUrl);
  if (!parsedUrl || parsedUrl.protocol !== 'https:' || !officialDomain || normDomain(parsedUrl.href) !== officialDomain) return [];
  const $ = load(html);
  const title = compactText($('title').first().text()).slice(0, 200);
  const bodyClone = $('body').clone();
  bodyClone.find('script,style,template,noscript,svg,' + HIDDEN).remove();
  const visible = compactText(bodyClone.text());
  if (NO_SOLICITATION.test(visible)) return [];
  const entries: ContactEntryCandidate[] = [];
  const seen = new Set<string>();
  const add = (kind: ContactEntryKind, value: string) => {
    const cleanValue = value.trim().slice(0, 500);
    if (!cleanValue) return;
    const key = kind + ':' + cleanValue.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ kind, value: cleanValue, sourceUrl: pageUrl, officialDomain, observedAt, unverified: true });
  };

  const hrefs: string[] = [];
  $('a[href]').each((_, el) => {
    const anchor = $(el);
    if (anchor.closest(HIDDEN).length) return;
    hrefs.push((anchor.attr('href') ?? '').trim());
  });
  const emails: string[] = [];
  for (const href of hrefs) {
    const match = /^mailto:([^?&#\s]+)/i.exec(href);
    if (!match) continue;
    let address = match[1];
    try {
      address = decodeURIComponent(address);
    } catch {
      // 保留原始地址，后续按邮箱格式校验。
    }
    emails.push(address.trim().toLowerCase());
  }
  for (const email of visible.match(EMAIL) ?? []) emails.push(email.toLowerCase());
  for (const email of emails) {
    if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email) || /\.(?:png|jpe?g|svg|webp|gif|css|js)$/i.test(email)) continue;
    if (!BUSINESS_INBOX.test(email)) continue;
    const domainPart = email.slice(email.lastIndexOf('@') + 1).replace(/^www\./, '');
    if (domainPart !== officialDomain || FREE_MAIL_DOMAIN.test(domainPart)) continue;
    add('email', email);
  }

  const pageBusiness = BUSINESS_PURPOSE.test(title + ' ' + parsedUrl.pathname) || isBusinessSection(parsedUrl.pathname);
  $('form').each((_, node) => {
    const form = $(node);
    if (form.closest(HIDDEN).length) return;
    const actionAttrs = [form.attr('action'), ...form.find('[formaction]').toArray().map((el) => $(el).attr('formaction'))]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
    for (const action of actionAttrs) {
      try {
        const target = new URL(action, pageUrl);
        const pub = publicUrl(target.href);
        if (!pub || pub.protocol !== 'https:' || normDomain(pub.href) !== officialDomain ||
            /\/(?:login|sign-?in|sign-?up|register|unsubscribe|checkout|cart|careers?|jobs?|apply)(?:\/|$)/i.test(pub.pathname)) return;
      } catch {
        return;
      }
    }
    const controls = form.find('input,select,textarea,button').toArray().map((el) => $(el))
      .filter((field) => !field.closest(HIDDEN).length && field.attr('type') !== 'hidden');
    if (!controls.length) return;
    const submits = form.find('button,input[type="submit"]').toArray().map((el) => $(el))
      .filter((button) => !button.closest(HIDDEN).length && !button.is('[disabled]') &&
        !button.is('[type="button"]') && !button.is('[type="reset"]'));
    if (!submits.length) return;
    const clone = form.clone();
    clone.find('script,style,' + HIDDEN).remove();
    const formText = compactText(clone.text() + ' ' + (form.attr('aria-label') ?? '')).slice(0, 1200);
    const block = form.closest('section,article,fieldset,address,li');
    const host = block.length ? block.clone() : form.parent().clone();
    host.find('form,nav,footer,header,script,style,' + HIDDEN).remove();
    const nearby = compactText(host.text()).slice(0, 800);
    const context = `${title} ${formText} ${nearby}`;
    if (RESTRICTED_FORM.test(context)) return;
    if (!pageBusiness && !BUSINESS_PURPOSE.test(context)) return;
    const fields = controls.map((field) => {
      const id = field.attr('id') ?? '';
      const label = field.closest('label').text() ||
        form.find('label').filter((_, el) => $(el).attr('for') === id).text();
      return [field.attr('name'), field.attr('id'), field.attr('placeholder'), field.attr('aria-label'), field.attr('autocomplete'), field.attr('type'), label]
        .filter(Boolean).join(' ');
    }).join(' ');
    if (RESTRICTED_FIELD.test(fields)) return;
    const messageField = controls.some((field) => {
      if (field.is('textarea') && !field.is('[readonly]')) return true;
      if (field.is('input') && !field.is('[readonly]') &&
          !['submit', 'button', 'reset', 'hidden', 'password', 'email', 'tel', 'search'].includes((field.attr('type') ?? 'text').toLowerCase())) {
        const hint = [field.attr('name'), field.attr('id'), field.attr('placeholder'), field.attr('aria-label')].filter(Boolean).join(' ');
        return /message|inquir|enquir|project|details|brief|需求|留言|咨询|詢問/i.test(hint);
      }
      return false;
    });
    if (!messageField) return;
    add('form', pageUrl);
  });

  for (const href of hrefs) {
    if (!href || /^(?:#|mailto:|tel:|javascript:)/i.test(href)) continue;
    let target: URL;
    try {
      target = new URL(href, pageUrl);
    } catch {
      continue;
    }
    const host = target.hostname.toLowerCase().replace(/^www\./, '');
    if (!/(?:^|\.)linkedin\.com$/.test(host)) continue;
    const match = /^\/company\/([a-zA-Z0-9][a-zA-Z0-9-]{0,99})(?:\/|$)/.exec(target.pathname);
    if (!match) continue;
    add('account', `https://www.linkedin.com/company/${match[1]}`);
  }
  return entries;
}
