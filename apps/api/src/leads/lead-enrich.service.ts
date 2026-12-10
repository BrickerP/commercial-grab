// 新档案当轮补资料服务（PRD「判定流水线与模型」第 4 步、「信源」「目标用户与线索」）：
// 建档或新增证据后，在同一轮里自动补查：
// 1) 官网直抓（免费，safe-fetch 抓首页和合作页，提炼公开商务邮箱与合作表单链接，拒绝免费个人邮箱和手机号）；
// 2) LinkedIn 公司页（litescrape /linkedin/company，单价 $0.00015）；
// 3) Shopee 店铺信息（everyinfra /shopee/shop_info，单价 $0.00056）；
// 4) TikTok 账号直播状态（litescrape /tiktok/user-live，单价 $0.00015）；
// 5) 即将进优先队列的 B 端公司基础信息（datalegion /company/enrich/base，单价 $0.01，仅在公司名/域名有效且未查过时查一次）。
// 防循环约束：同一档案 7 天内只自动补一次（记在 lead_events.action='enrich' 或外部冷却映射）；
// 每次付费调用都只走白名单端点并受单轮 cap 约束；绝不采集个人邮箱与手机号。
import { Injectable } from '@nestjs/common';
import type { BusinessContact, Lead, LeadEvent, LeadEvidence } from '@medo-radar/shared';
import { monidEndpoint, monidInput } from '../collectors/monid';
import { runOk, type GlasserApi } from '../collectors/glasser';
import { readCapped, safeFetch } from '../common/safe-fetch';
import { normDomain, sanitizeContacts, urlHash } from './lead-rules';

/** 同一档案自动补资料的冷却期（7 天，防「补资料 → 重判 → 再补资料」循环）。 */
export const ENRICH_COOLDOWN_MS = 7 * 86400_000;
/** 单轮最多补资料的档案数（硬帽，防止新库初次建档时把单轮拖垮）。 */
export const ENRICH_DEFAULT_CAP = 30;

export type EnrichStepKind = 'company_search' | 'website' | 'linkedin_company' | 'shopee_shop' | 'tiktok_live' | 'company_base';

export type EnrichTarget = {
  step: EnrichStepKind;
  url: string;
  provider?: string;
  endpoint?: string;
  input?: Record<string, unknown>;
};

const extractLinkedInCompanySlug = (urls: readonly string[]): string => {
  for (const u of urls) {
    const m = /linkedin\.com\/company\/([^/?#]+)/i.exec(u);
    if (m?.[1]) return m[1];
  }
  return '';
};

const extractTikTokHandle = (urls: readonly string[]): string => {
  for (const u of urls) {
    const m = /tiktok\.com\/@([^/?#]+)/i.exec(u);
    if (m?.[1]) return m[1];
  }
  return '';
};

const extractShopeeShop = (urls: readonly string[]): { url: string; username: string; region: string } | null => {
  for (const u of urls) {
    const m = /shopee\.(co\.id|co\.th|vn|tw|com\.my|ph|sg)\/(?:shop\/)?([^/?#]+)/i.exec(u);
    if (m?.[1] && m?.[2] && !['product', 'search', 'mall', 'flash_sale'].includes(m[2].toLowerCase())) {
      const regionMap: Record<string, string> = { 'co.id': 'id', 'co.th': 'th', vn: 'vn', tw: 'tw', 'com.my': 'my', ph: 'ph', sg: 'sg' };
      return { url: u, username: m[2], region: regionMap[m[1].toLowerCase()] ?? 'id' };
    }
  }
  return null;
};

/** 判断该档案是否仍在 7 天补资料冷却期内。 */
export function inEnrichCooldown(events: readonly Pick<LeadEvent, 'action' | 'at'>[], nowMs = Date.now(), cooldownMs = ENRICH_COOLDOWN_MS): boolean {
  for (const e of events) {
    if (e.action !== 'enrich') continue;
    const t = Date.parse(e.at);
    if (Number.isFinite(t) && nowMs - t < cooldownMs) return true;
  }
  return false;
}

/** 根据档案已有域名、公开主页和已采集证据的 url_hash，规划本次需要补查的步骤（已查过的 URL 跳过）。 */
export function planEnrichSteps(lead: Pick<Lead, 'kind' | 'user_type' | 'name' | 'country' | 'domain' | 'profile_urls' | 'queue' | 'fit' | 'intent' | 'suppressed' | 'merged_into'>, existingUrlHashes: ReadonlySet<string>): EnrichTarget[] {
  if (lead.suppressed || lead.merged_into) return [];
  const steps: EnrichTarget[] = [];
  const domain = normDomain(lead.domain);
  const name = String(lead.name ?? '').trim();

  // B 端/高意向线索缺域名且缺公开主页时，先用公司名走 Google 搜索反查官网与 LinkedIn 公司页（$0.00015/次）
  if (!domain && !lead.profile_urls.length && name.length >= 2 && lead.kind !== 'person' && (lead.user_type === 'b2b' || lead.intent === '高')) {
    const q = [name, lead.country, 'official website OR linkedin'].filter(Boolean).join(' ');
    const searchUrl = `https://google.enrich/${encodeURIComponent(name.toLowerCase())}`;
    if (!existingUrlHashes.has(urlHash(searchUrl))) {
      steps.push({ step: 'company_search', url: searchUrl, provider: 'litescrape', endpoint: '/google/search', input: { q } });
    }
  }

  if (domain && lead.kind !== 'person') {
    const siteUrl = `https://${domain}`;
    if (!existingUrlHashes.has(urlHash(siteUrl))) {
      steps.push({ step: 'website', url: siteUrl });
    }
  }

  const liSlug = extractLinkedInCompanySlug(lead.profile_urls);
  if (liSlug) {
    const liUrl = `https://www.linkedin.com/company/${liSlug}`;
    if (!existingUrlHashes.has(urlHash(liUrl))) {
      steps.push({ step: 'linkedin_company', url: liUrl, provider: 'litescrape', endpoint: '/linkedin/company', input: { url: liUrl } });
    }
  }

  const shopee = extractShopeeShop(lead.profile_urls);
  if (shopee && !existingUrlHashes.has(urlHash(shopee.url))) {
    steps.push({ step: 'shopee_shop', url: shopee.url, provider: 'everyinfra', endpoint: '/shopee/shop_info', input: { username: shopee.username, region: shopee.region } });
  }

  const tt = extractTikTokHandle(lead.profile_urls);
  if (tt) {
    const ttUrl = `https://www.tiktok.com/@${tt}/live`;
    if (!existingUrlHashes.has(urlHash(ttUrl))) {
      steps.push({ step: 'tiktok_live', url: ttUrl, provider: 'litescrape', endpoint: '/tiktok/user-live', input: { unique_id: tt } });
    }
  }

  // 公司基础信息（$0.01/次）：只对有域名且即将/已进入优先队列或高意向的 B 端公司查一次
  if (domain && lead.user_type === 'b2b' && (lead.queue === 'priority' || lead.intent === '高')) {
    const baseUrl = `https://datalegion.enrich/${domain}`;
    if (!existingUrlHashes.has(urlHash(baseUrl))) {
      steps.push({ step: 'company_base', url: baseUrl, provider: 'datalegion', endpoint: '/company/enrich/base', input: { domain } });
    }
  }

  return steps;
}

/** 从企业官网 HTML 里抽取页面标题、摘要片段和公开商务邮箱（经 sanitizeContacts 过滤个人邮箱与电话）。 */
export function parseCompanyWebsiteHtml(html: string, siteUrl: string): { title: string; excerpt: string; contacts: BusinessContact[] } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = (titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const excerpt = stripped.slice(0, 600);

  const rawContacts: BusinessContact[] = [];
  const emails = stripped.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? [];
  for (const em of [...new Set(emails)].slice(0, 5)) {
    rawContacts.push({ kind: '商务邮箱', value: em, url: siteUrl });
  }
  const contactLinks = html.match(/href=["']([^"']*(?:contact|partner|business|collab|inquiry|cooperation)[^"']*)["']/gi) ?? [];
  for (const m of contactLinks.slice(0, 3)) {
    const href = /href=["']([^"']+)["']/i.exec(m)?.[1];
    if (!href) continue;
    try {
      const abs = new URL(href, siteUrl).toString();
      if (/^https?:\/\//i.test(abs)) rawContacts.push({ kind: '合作入口', value: abs, url: abs });
    } catch { /* ignore invalid relative URL */ }
  }
  return { title, excerpt, contacts: sanitizeContacts(rawContacts) };
}

function summarizeMonidPayload(step: EnrichStepKind, output: unknown): string {
  if (!output || typeof output !== 'object') return '';
  const o = output as Record<string, unknown>;
  const data = (o.data && typeof o.data === 'object' ? o.data : o) as Record<string, unknown>;
  if (step === 'linkedin_company') {
    const parts = [data.name, data.industry, data.company_size ?? data.employee_count, data.headquarters ?? data.location, data.description ?? data.tagline]
      .filter(Boolean).map((v) => String(v).trim());
    return parts.join(' | ').slice(0, 700);
  }
  if (step === 'shopee_shop') {
    const parts = [data.name ?? data.shop_name, data.country, data.item_count != null ? `商品数:${data.item_count}` : '', data.follower_count != null ? `粉丝:${data.follower_count}` : '', data.rating_star != null ? `评分:${data.rating_star}` : '']
      .filter(Boolean).map((v) => String(v).trim());
    return parts.join(' | ').slice(0, 700);
  }
  if (step === 'tiktok_live') {
    const live = data.is_live ?? data.live ?? (data.room_id ? true : undefined);
    const parts = [live != null ? `直播状态:${live ? '直播中' : '未开播'}` : '', data.title, data.viewer_count != null ? `观看:${data.viewer_count}` : '']
      .filter(Boolean).map((v) => String(v).trim());
    return parts.join(' | ').slice(0, 700);
  }
  if (step === 'company_base') {
    const parts = [data.name, data.industry, data.employees ?? data.employee_count, data.founded_year, data.country, data.description]
      .filter(Boolean).map((v) => String(v).trim());
    return parts.join(' | ').slice(0, 700);
  }
  return JSON.stringify(data).slice(0, 500);
}

/** 从 Google 搜索返回里挑出公司官网域名和 LinkedIn 公司主页（自动跳过招聘聚合站与社媒非公司页）。 */
const SEARCH_SKIP_DOMAINS = /(google\.|facebook\.com|instagram\.com|tiktok\.com|youtube\.com|linkedin\.com|jobstreet|indeed|glassdoor|glints|kalibrr|karir|jobsdb|wikipedia|crunchbase|dnb\.com|zoominfo|opencorporates|bloomberg|reuters|shopee\.|lazada\.|tokopedia\.|amazon\.|x\.com|twitter\.com|reddit\.com)/i;
export function extractDiscoveredCompanyLinks(output: unknown): { domain: string; websiteUrl: string; linkedinUrl: string; snippet: string } {
  const o = (output && typeof output === 'object' ? output : {}) as Record<string, unknown>;
  const data = (o.data && typeof o.data === 'object' ? o.data : o) as Record<string, unknown>;
  const arr = (Array.isArray(data.organic_results) ? data.organic_results : Array.isArray(data.results) ? data.results : Array.isArray(data.items) ? data.items : []) as Record<string, unknown>[];
  let domain = '', websiteUrl = '', linkedinUrl = '';
  const snippets: string[] = [];
  for (const r of arr.slice(0, 8)) {
    const link = String(r.link ?? r.url ?? '').trim();
    const disp = String(r.displayed_link ?? r.domain ?? r.source ?? '').trim();
    const title = String(r.title ?? '').trim();
    const snip = String(r.snippet ?? r.description ?? '').trim();
    if (title || snip) snippets.push(`${title}: ${snip}`.slice(0, 180));
    const candidates = [link, disp].filter(Boolean);
    for (const c of candidates) {
      const liM = /https?:\/\/(?:[a-z]+\.)?linkedin\.com\/company\/([a-z0-9_.-]+)/i.exec(c);
      if (liM && !linkedinUrl) { linkedinUrl = `https://www.linkedin.com/company/${liM[1]}`; continue; }
      if (!domain) {
        // displayed_link 形如 "https://example.co.id › contact" 或 "example.com"
        const hostToken = c.replace(/^https?:\/\//i, '').split(/[\s/›>]/)[0];
        const d = normDomain(hostToken);
        if (d && !SEARCH_SKIP_DOMAINS.test(d)) {
          domain = d;
          websiteUrl = `https://${d}`;
        }
      }
    }
  }
  return { domain, websiteUrl, linkedinUrl, snippet: snippets.slice(0, 3).join(' | ').slice(0, 600) };
}

const kindForStep = (s: EnrichStepKind): string => {
  if (s === 'website') return '官网';
  if (s === 'linkedin_company' || s === 'company_base') return 'LinkedIn 资料';
  return '店铺与直播间';
};

export type EnrichLeadResult = {
  lead_id: string;
  skipped_cooldown: boolean;
  steps_attempted: EnrichStepKind[];
  evidence_added: LeadEvidence[];
  contacts_found: BusinessContact[];
  discovered_domain: string;
  discovered_profile_urls: string[];
  charge_usd: number;
  errors: string[];
};

@Injectable()
export class LeadEnrichService {
  /**
   * 为单个档案执行一次补资料（由调用方把返回的 evidence_added / contacts_found 写库并追加 lead_events(action='enrich')）。
   * 支持注入 fetchHtml 和 glasserApi，方便单测完全离线运行。
   */
  async enrichLead(params: {
    lead: Lead;
    existingEvidence: readonly LeadEvidence[];
    events: readonly Pick<LeadEvent, 'action' | 'at'>[];
    api?: GlasserApi;
    fetchHtml?: (url: string) => Promise<string>;
    now?: Date;
    cooldownMs?: number;
  }): Promise<EnrichLeadResult> {
    const now = params.now ?? new Date();
    const out: EnrichLeadResult = {
      lead_id: params.lead.lead_id,
      skipped_cooldown: false,
      steps_attempted: [],
      evidence_added: [],
      contacts_found: [],
      discovered_domain: '',
      discovered_profile_urls: [],
      charge_usd: 0,
      errors: [],
    };
    if (inEnrichCooldown(params.events, now.getTime(), params.cooldownMs)) {
      out.skipped_cooldown = true;
      return out;
    }

    const existingHashes = new Set(params.existingEvidence.map((e) => e.url_hash));
    const steps = planEnrichSteps(params.lead, existingHashes);
    const nowIso = now.toISOString().slice(0, 23).replace('T', ' ');

    const defaultFetchHtml = async (url: string): Promise<string> => {
      const res = await safeFetch(url, { timeoutMs: 12_000 });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return readCapped(res, 512_000);
    };
    const fetchHtml = params.fetchHtml ?? defaultFetchHtml;

    const queue = [...steps];
    while (queue.length) {
      const st = queue.shift()!;
      out.steps_attempted.push(st.step);
      if (st.step === 'website') {
        try {
          const html = await fetchHtml(st.url);
          const parsed = parseCompanyWebsiteHtml(html, st.url);
          if (parsed.contacts.length) out.contacts_found.push(...parsed.contacts);
          if (parsed.excerpt) {
            out.evidence_added.push({
              lead_id: params.lead.lead_id,
              kind: '官网',
              signal: '画像匹配',
              source_label: '官方',
              url: st.url,
              url_hash: urlHash(st.url),
              mention_id: '',
              excerpt: parsed.excerpt,
              language: params.lead.language || 'en',
              observed_at: nowIso,
              added_by: '',
              irrelevant: false,
              updated_at: nowIso,
              title: parsed.title,
            });
          }
        } catch (e) {
          out.errors.push(`website(${st.url}): ${(e as Error).message.slice(0, 120)}`);
        }
        continue;
      }

      if (!params.api || !st.provider || !st.endpoint) continue;
      const spec = monidEndpoint(st.provider, st.endpoint);
      if (!spec) {
        out.errors.push(`${st.provider}${st.endpoint} 不在白名单内，跳过`);
        continue;
      }
      try {
        const input = monidInput(spec, st.input ?? {});
        const r = await params.api.run(spec.provider, spec.endpoint, input);
        out.charge_usd += r.charge;
        if (!runOk(r)) {
          out.errors.push(`${st.step}: ${r.status} ${r.http} ${r.error}`.trim().slice(0, 140));
          continue;
        }
        if (st.step === 'company_search') {
          const found = extractDiscoveredCompanyLinks(r.output);
          if (found.domain) {
            out.discovered_domain = found.domain;
            if (!existingHashes.has(urlHash(found.websiteUrl))) {
              queue.push({ step: 'website', url: found.websiteUrl });
            }
          }
          if (found.linkedinUrl) {
            out.discovered_profile_urls.push(found.linkedinUrl);
            if (!existingHashes.has(urlHash(found.linkedinUrl))) {
              queue.push({ step: 'linkedin_company', url: found.linkedinUrl, provider: 'litescrape', endpoint: '/linkedin/company', input: { url: found.linkedinUrl } });
            }
          }
          if (found.snippet) {
            out.evidence_added.push({
              lead_id: params.lead.lead_id,
              kind: '公开合作',
              signal: '画像匹配',
              source_label: '官方',
              url: found.websiteUrl || found.linkedinUrl || st.url,
              url_hash: urlHash(found.websiteUrl || found.linkedinUrl || st.url),
              mention_id: '',
              excerpt: found.snippet,
              language: params.lead.language || 'en',
              observed_at: nowIso,
              added_by: '',
              irrelevant: false,
              updated_at: nowIso,
              title: `${params.lead.name} · 公开检索`,
            });
          }
          continue;
        }
        const excerpt = summarizeMonidPayload(st.step, r.output);
        if (!excerpt) continue;
        out.evidence_added.push({
          lead_id: params.lead.lead_id,
          kind: kindForStep(st.step),
          signal: '画像匹配',
          source_label: '官方',
          url: st.url,
          url_hash: urlHash(st.url),
          mention_id: '',
          excerpt,
          language: params.lead.language || 'en',
          observed_at: nowIso,
          added_by: '',
          irrelevant: false,
          updated_at: nowIso,
          title: `${params.lead.name || params.lead.domain} · ${st.step}`,
        });
      } catch (e) {
        out.errors.push(`${st.step}: ${(e as Error).message.slice(0, 140)}`);
      }
    }

    out.charge_usd = Math.round(out.charge_usd * 1e5) / 1e5;
    out.contacts_found = sanitizeContacts(out.contacts_found);
    return out;
  }
}
