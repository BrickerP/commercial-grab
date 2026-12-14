// 新档案当轮补资料服务（PRD「判定流水线与模型」第 4 步、「信源」「目标用户与线索」）：
// 建档或新增证据后，在同一轮里自动补查：
// 1) 公司名反查官网与 LinkedIn 公司页（AnyAPI /google.search，最高 $0.00049）：B 端/高意向档案缺域名或 LinkedIn 主页时，
//    先搜 `"公司名" <国家> official website OR linkedin`，优先精准抽 LinkedIn 公司页与官网域名，支持识别 knowledge_graph.website；
// 2) LinkedIn 公司页（litescrape /linkedin/company，参数 company=<slug>，单价 $0.00015）：
//    2026-12-10 实测直接返回官方 website、industry、company_size、employee_count、specialties、headquarters！
//    拿到 website 后立即追加抓取官网；同时把 LinkedIn 企业公开账号记作合法的 business_contact（企业公开账号）；
// 3) 官网直抓（免费，safe-fetch 抓首页 + 自动探测 /contact、/contact-us、/about、/partnership 等合作页）：
//    提炼公开商务邮箱（过滤免费个人邮箱与手机号）与合作入口链接；
// 4) Shopee 店铺信息（everyinfra /shopee/shop_info，参数 { shop, country }，单价 $0.00056）；
// 5) TikTok 账号直播状态（litescrape /tiktok/user-live，参数 { handle }，单价 $0.00015）；
// 6) 即将进优先队列的 B 端公司基础信息（datalegion /company/enrich/base，单价 $0.01）。
// 防循环约束：同一档案 7 天内只自动补一次（记在 lead_events.action='enrich'）；绝不采集个人邮箱与手机号。
import { Injectable } from '@nestjs/common';
import type { BusinessContact, Lead, LeadEvent, LeadEvidence } from '@medo-radar/shared';
import { load } from 'cheerio';
import { monidEndpoint, monidInput } from '../collectors/monid';
import { runOk, type GlasserApi } from '../collectors/glasser';
import { readCapped, safeFetch } from '../common/safe-fetch';
import { normDomain, parseBusinessUrl, sanitizeContacts, urlHash } from './lead-rules';

export const ENRICH_COOLDOWN_MS = 7 * 86400_000;
export const ENRICH_DEFAULT_CAP = 40;

export type EnrichStepKind = 'company_search' | 'website' | 'linkedin_company' | 'shopee_shop' | 'tiktok_live' | 'company_base';

export type EnrichTarget = {
  step: EnrichStepKind;
  url: string;
  provider?: string;
  endpoint?: string;
  input?: Record<string, unknown>;
};

const COUNTRY_NAME: Record<string, string> = {
  ID: 'Indonesia', TH: 'Thailand', VN: 'Vietnam', MY: 'Malaysia', PH: 'Philippines', SG: 'Singapore', TW: 'Taiwan',
};

export const extractLinkedInCompanySlug = (urls: readonly string[]): string => {
  for (const u of urls) {
    const url = parseBusinessUrl(u);
    if (!url || !/(^|\.)linkedin\.com\.?$/i.test(url.hostname)) continue;
    const m = /^\/company\/([a-zA-Z0-9][a-zA-Z0-9-]{0,99})(\/|$)/i.exec(url.pathname);
    if (m?.[1]) return m[1];
  }
  return '';
};

const extractTikTokHandle = (urls: readonly string[]): string => {
  for (const u of urls) {
    const m = /tiktok\.com\/@([A-Za-z0-9_.]{1,24})/i.exec(u);
    if (m?.[1]) return m[1];
  }
  return '';
};

const extractShopeeShop = (urls: readonly string[]): { url: string; shop: string; country: string } | null => {
  for (const u of urls) {
    const m = /shopee\.(co\.id|co\.th|vn|tw|com\.my|ph|sg)\/(?:shop\/)?([^/?#]+)/i.exec(u);
    if (m?.[1] && m?.[2] && !['product', 'search', 'mall', 'flash_sale'].includes(m[2].toLowerCase())) {
      const regionMap: Record<string, string> = { 'co.id': 'id', 'co.th': 'th', vn: 'vn', tw: 'tw', 'com.my': 'my', ph: 'ph', sg: 'sg' };
      return { url: u, shop: m[2], country: regionMap[m[1].toLowerCase()] ?? 'id' };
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

/** 根据档案已有公司名、域名、公开主页和已采集证据的 url_hash，规划本次需要补查的步骤（已查过的 URL 跳过）。 */
export function planEnrichSteps(
  lead: Pick<Lead, 'kind' | 'user_type' | 'name' | 'country' | 'domain' | 'profile_urls' | 'queue' | 'fit' | 'intent' | 'suppressed' | 'merged_into'>,
  existingUrlHashes: ReadonlySet<string>,
): EnrichTarget[] {
  if (lead.suppressed || lead.merged_into) return [];
  const steps: EnrichTarget[] = [];
  const domain = normDomain(lead.domain);
  const name = String(lead.name ?? '').trim();
  const liSlug = extractLinkedInCompanySlug(lead.profile_urls);

  // 1) B 端或高意向公司档案缺官网域名或 LinkedIn 公司页时，先走 Google 反查（最高 $0.00049/次）
  if ((!domain || !liSlug) && name.length >= 2 && lead.kind !== 'person' && (lead.user_type === 'b2b' || lead.intent === '高')) {
    const countryText = COUNTRY_NAME[String(lead.country ?? '').toUpperCase()] ?? lead.country ?? '';
    const q = `"${name}" ${countryText} linkedin OR official website -maukerja -jobstreet -indeed -glints -ricebowl -518 -104`.replace(/\s+/g, ' ').trim();
    const searchUrl = `https://google.enrich/${encodeURIComponent(name.toLowerCase())}`;
    if (!existingUrlHashes.has(urlHash(searchUrl))) {
      steps.push({ step: 'company_search', url: searchUrl, provider: 'anyapi', endpoint: '/google.search', input: { query: q } });
    }
  }

  // 2) 官网直抓（免费）
  if (domain && lead.kind !== 'person') {
    const siteUrl = `https://${domain}`;
    if (!existingUrlHashes.has(urlHash(siteUrl))) {
      steps.push({ step: 'website', url: siteUrl });
    }
  }

  // 3) LinkedIn 公司页（litescrape /linkedin/company 严格要求参数 company=<slug>）
  if (liSlug) {
    const liUrl = `https://www.linkedin.com/company/${liSlug}`;
    if (!existingUrlHashes.has(urlHash(liUrl))) {
      steps.push({ step: 'linkedin_company', url: liUrl, provider: 'litescrape', endpoint: '/linkedin/company', input: { company: liSlug } });
    }
  }

  // 4) Shopee 店铺资料（everyinfra /shopee/shop_info 严格要求参数 shop + country）
  const shopee = extractShopeeShop(lead.profile_urls);
  if (shopee && !existingUrlHashes.has(urlHash(shopee.url))) {
    steps.push({ step: 'shopee_shop', url: shopee.url, provider: 'everyinfra', endpoint: '/shopee/shop_info', input: { shop: shopee.shop, country: shopee.country } });
  }

  // 5) TikTok 直播状态（litescrape /tiktok/user-live 严格要求参数 handle）
  const tt = extractTikTokHandle(lead.profile_urls);
  if (tt) {
    const ttUrl = `https://www.tiktok.com/@${tt}/live`;
    if (!existingUrlHashes.has(urlHash(ttUrl))) {
      steps.push({ step: 'tiktok_live', url: ttUrl, provider: 'litescrape', endpoint: '/tiktok/user-live', input: { handle: tt } });
    }
  }

  // 6) 公司基础信息（datalegion /company/enrich/base，$0.01/次，支持 domain 或 name）
  if (domain && lead.user_type === 'b2b' && (lead.queue === 'priority' || lead.intent === '高')) {
    const baseUrl = `https://datalegion.enrich/${domain}`;
    if (!existingUrlHashes.has(urlHash(baseUrl))) {
      steps.push({ step: 'company_base', url: baseUrl, provider: 'datalegion', endpoint: '/company/enrich/base', input: { domain } });
    }
  }

  return steps;
}

/** 过滤明显不是公司官网的第三方目录/招聘站/聚合站/社媒域名。 */
const SEARCH_SKIP_DOMAINS = /(google\.|gstatic\.|facebook\.com|instagram\.com|tiktok\.com|youtube\.com|linkedin\.com|jobstreet|indeed|glassdoor|glints|kalibrr|karir|jobsdb|vietnamworks|topcv|jobthai|jobsid|518\.com\.tw|104\.com\.tw|1111\.com\.tw|yes123\.com|yourator\.co|cakeresume|cake\.me|seek\.com|careerbuilder|monster\.com|bosszhipin|liepin|zhipin|archify\.com|wikipedia|crunchbase|dnb\.com|zoominfo|opencorporates|rocketreach|seedtable|pitchbook|bloomberg|reuters|shopee\.|lazada\.|tokopedia\.|amazon\.|x\.com|twitter\.com|reddit\.com|medium\.com|tracxn|cbinsights|apollo\.io|signalhire|lusha|leadiq|kompass|yellowpages|yelp|trustpilot|g2\.com|capterra|scribd|slideshare|issuu|pinterest|quora|ctos|mysme|ssm\.com\.my|dbd\.go\.th|masothue\.com|hosocongty\.vn|tratencongty\.com|findcompany\.com\.tw|twincn\.com|opentax\.com|maukerja\.my|ricebowl\.my|fastjobs|hiredly\.com|myfuturejobs|jobstore\.com|wobbjobs|workabroad|kalibrr|loker\.id|karir\.com|dealls\.com|pintarnya\.com|cakap\.com|joblum|grabjobs|jooble|talent\.com|simplyhired|ziprecruiter|foundit|naukri|bayt|trovit|mitula|neuvoo|adzuna|whatjobs|jora\.com|bestjobs|jobsrepublic|topdev\.vn|itviec\.com|careerviet|careerbuilder|timviec|vieclam|joboko|jobsgo|thailandjobs|jobbkk|jobsug|workventure|companieshouse\.ph|companieshouse\.gov|sec\.gov\.ph|companylisting|emis\.com|bizfile|dataforthai\.com|datavaultinsights\.com|ncbi\.nlm\.nih\.gov|hochiminhexport\.com|yellowpages\.vn|trangvangvietnam\.com|yp\.com\.my|crediblenepal|thecompaniesapi|kompass\.com|dnb\.com|importyeti|panjiva|volza|zauba|trademo|exportgenius|signalhire)/i;

/**
 * 从 AnyAPI /google.search 的 results 和官网公开信息里提取官网域名和 LinkedIn 公司页：
 * 1) 优先读 knowledge_graph.website；
 * 2) 遍历 organic_results：既识别 link 里的 linkedin.com/company/<slug>（含 ph./vn./th./id. 子域），
 *    也识别 displayed_link 里的真实站点域名（部分结果把 link 包装成 google.com/goto?url=...）。
 */
export function extractDiscoveredCompanyLinks(output: unknown): { domain: string; websiteUrl: string; linkedinUrl: string; linkedinSlug: string; snippet: string } {
  const o = (output && typeof output === 'object' ? output : {}) as Record<string, unknown>;
  const data = (o.data && typeof o.data === 'object' ? o.data : o) as Record<string, unknown>;
  let domain = '', websiteUrl = '', linkedinUrl = '', linkedinSlug = '';

  const kg = data.knowledge_graph as Record<string, unknown> | undefined;
  if (kg && typeof kg.website === 'string') {
    const d = normDomain(kg.website);
    if (d && !SEARCH_SKIP_DOMAINS.test(d)) {
      domain = d;
      websiteUrl = `https://${d}`;
    }
  }

  const arr = (Array.isArray(data.organic_results) ? data.organic_results : Array.isArray(data.results) ? data.results : Array.isArray(data.items) ? data.items : []) as Record<string, unknown>[];
  const snippets: string[] = [];
  for (const r of arr.slice(0, 10)) {
    const link = String(r.link ?? r.url ?? '').trim();
    const disp = String(r.displayed_link ?? r.domain ?? '').trim();
    const title = String(r.title ?? '').trim();
    const snip = String(r.snippet ?? r.description ?? '').trim();
    if (title || snip) snippets.push(`${title}: ${snip}`.slice(0, 200));

    const srcText = String(r.source ?? '').trim();
    for (const c of [link, disp, snip, srcText]) {
      if (!c) continue;
      const liM = /linkedin\.com\/company\/([a-zA-Z0-9][a-zA-Z0-9-]{0,99})/i.exec(c);
      if (liM && !linkedinSlug) {
        linkedinSlug = liM[1];
        linkedinUrl = `https://www.linkedin.com/company/${liM[1]}`;
        continue;
      }
      if (!domain && (c === link || c === disp)) {
        if (/google\.com\/goto/i.test(c) || !/\.[a-z]{2,}/i.test(c)) continue;
        const hostToken = c.replace(/^https?:\/\//i, '').split(/[\s/›>]/)[0];
        const d = normDomain(hostToken);
        if (d && !SEARCH_SKIP_DOMAINS.test(d)) {
          domain = d;
          websiteUrl = `https://${d}`;
        }
      }
    }
  }
  return { domain, websiteUrl, linkedinUrl, linkedinSlug, snippet: snippets.slice(0, 3).join(' | ').slice(0, 600) };
}

/** 从企业官网 HTML 里抽取页面标题、摘要片段、公开商务邮箱、合作页面链接与官网附带的 LinkedIn 公司链接。 */
export function parseCompanyWebsiteHtml(html: string, siteUrl: string): {
  title: string;
  excerpt: string;
  contacts: BusinessContact[];
  contactPageUrls: string[];
  linkedinUrl: string;
} {
  const $ = load(html);
  const title = $('title').first().text().replace(/\s+/g, ' ').trim().slice(0, 160);
  $('script, style, template').remove();
  const body = $('body');
  const hrefs = body.find('a[href]').toArray().map((a) => ($(a).attr('href') ?? '').trim());
  const stripped = (body.html() ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const excerpt = [title, stripped].filter(Boolean).join(' ').slice(0, 600);

  const rawContacts: BusinessContact[] = [];
  // 抓页面文本和 mailto: 链接中的邮箱（自动经 sanitizeContacts 过滤个人免费邮箱与无效格式）
  const mailtos = hrefs.flatMap((href) => /^mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i.exec(href)?.[1] ?? []);
  const textEmails = stripped.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? [];
  for (const em of [...new Set([...mailtos, ...textEmails])].slice(0, 6)) {
    // 跳过图片/静态资源后缀误匹配（如 logo@2x.png）
    if (/\.(png|jpg|jpeg|svg|webp|gif|css|js)$/i.test(em)) continue;
    rawContacts.push({ kind: '商务邮箱', value: em, url: siteUrl });
  }

  const contactPageUrls: string[] = [];
  const anchors: string[] = [];
  for (const href of hrefs) {
    if (!href || href.startsWith('#')) continue;
    const url = parseBusinessUrl(href, siteUrl);
    if (!url) continue;
    const abs = url.toString();
    anchors.push(abs);
    const target = `${decodeURIComponent(url.pathname)}${url.search}`;
    if (contactPageUrls.length >= 4 || contactPageUrls.includes(abs)) continue;
    if (!/(contact|partner|business|collab|inquiry|cooperation|lien-he|hubungi|ติดต่อ)/i.test(target)
      || /(login|sign.?in|sign.?up|register|customer_service|help-helpser)/i.test(target)) continue;
    rawContacts.push({ kind: '合作入口', value: abs, url: abs });
    contactPageUrls.push(abs);
  }

  const linkedinSlug = extractLinkedInCompanySlug(anchors);
  const linkedinUrl = linkedinSlug ? `https://www.linkedin.com/company/${linkedinSlug}` : '';

  return { title, excerpt, contacts: sanitizeContacts(rawContacts), contactPageUrls, linkedinUrl };
}

function summarizeMonidPayload(step: EnrichStepKind, output: unknown): { excerpt: string; discoveredWebsite: string } {
  if (!output || typeof output !== 'object') return { excerpt: '', discoveredWebsite: '' };
  const o = output as Record<string, unknown>;
  const data = (o.data && typeof o.data === 'object' ? o.data : o) as Record<string, unknown>;
  if (step === 'linkedin_company') {
    const website = typeof data.website === 'string' ? data.website.trim() : '';
    const parts = [
      data.name,
      data.industry,
      data.company_size ?? (data.employee_count ? `${data.employee_count} employees` : ''),
      data.followers ? `${data.followers} followers` : '',
      data.headquarters ?? data.location,
      website ? `官网: ${website}` : '',
      data.specialties ? `专长: ${data.specialties}` : '',
      data.tagline ?? data.description,
    ].filter(Boolean).map((v) => String(v).trim());
    return { excerpt: parts.join(' | ').slice(0, 750), discoveredWebsite: website };
  }
  if (step === 'shopee_shop') {
    const parts = [
      data.shop_name ?? data.name,
      data.country,
      data.is_official_shop ? '官方商城' : '',
      data.item_count != null ? `商品数:${data.item_count}` : '',
      data.follower_count != null ? `粉丝:${data.follower_count}` : '',
      data.rating != null ? `评分:${data.rating}` : '',
    ].filter(Boolean).map((v) => String(v).trim());
    return { excerpt: parts.join(' | ').slice(0, 700), discoveredWebsite: '' };
  }
  if (step === 'tiktok_live') {
    const room = (data.room && typeof data.room === 'object' ? data.room : data) as Record<string, unknown>;
    const user = (data.user && typeof data.user === 'object' ? data.user : {}) as Record<string, unknown>;
    const live = room.status != null ? Number(room.status) === 2 : Boolean(room.room_id ?? data.is_live ?? data.live);
    const parts = [
      user.nickname || user.uniqueId,
      `直播状态:${live ? '直播中' : '未开播'}`,
      room.title,
    ].filter(Boolean).map((v) => String(v).trim());
    return { excerpt: parts.join(' | ').slice(0, 700), discoveredWebsite: '' };
  }
  if (step === 'company_base') {
    const domains = Array.isArray(data.domains) ? data.domains.map(String) : [];
    const primaryDomain = typeof data.domain === 'string' ? data.domain : domains[0] ?? '';
    const parts = [
      data.name,
      data.industry,
      data.company_size ?? data.employees ?? data.employee_count,
      data.company_type,
      data.founding_year ?? data.founded_year,
      data.country,
      primaryDomain ? `域名:${primaryDomain}` : '',
      data.headline ?? data.description,
    ].filter(Boolean).map((v) => String(v).trim());
    return { excerpt: parts.join(' | ').slice(0, 700), discoveredWebsite: primaryDomain ? `https://${primaryDomain}` : '' };
  }
  return { excerpt: JSON.stringify(data).slice(0, 500), discoveredWebsite: '' };
}

const kindForStep = (s: EnrichStepKind): string => {
  if (s === 'website') return '官网';
  if (s === 'linkedin_company' || s === 'company_base') return 'LinkedIn 资料';
  if (s === 'company_search') return '公开合作';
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
   * 为单个档案执行一次串联补资料：
   * company_search → 自动发现 LinkedIn 公司页与官网域名 → 查 LinkedIn 公司页（能再反推出官网 website）
   * → 抓官网首页 + /contact 合作页抽取公开商务邮箱与合作入口 → 记账并返回全部新证据与发现字段。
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
    const scheduledKeys = new Set<string>();
    const enqueue = (t: EnrichTarget) => {
      const k = `${t.step}:${urlHash(t.url)}`;
      if (scheduledKeys.has(k) || existingHashes.has(urlHash(t.url))) return;
      scheduledKeys.add(k);
      queue.push(t);
    };

    const queue: EnrichTarget[] = [];
    for (const s of planEnrichSteps(params.lead, existingHashes)) enqueue(s);

    const nowIso = now.toISOString().slice(0, 23).replace('T', ' ');
    const defaultFetchHtml = async (url: string): Promise<string> => {
      const res = await safeFetch(url, {
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; WizstarRadar/1.0)', accept: 'text/html,application/xhtml+xml' },
        timeoutMs: 12_000,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return readCapped(res, 512_000);
    };
    const fetchHtml = params.fetchHtml ?? defaultFetchHtml;

    while (queue.length) {
      const st = queue.shift()!;
      out.steps_attempted.push(st.step);

      if (st.step === 'website') {
        try {
          const html = await fetchHtml(st.url);
          const parsed = parseCompanyWebsiteHtml(html, st.url);
          if (parsed.contacts.length) out.contacts_found.push(...parsed.contacts);
          // 若首页没找到邮箱，再顺手抓最多 1 个合作/联系页面（如 /contact、/contact-us）抽公开商务邮箱
          if (!parsed.contacts.some((c) => c.kind === '商务邮箱')) {
            const subCandidates = parsed.contactPageUrls.length
              ? parsed.contactPageUrls.slice(0, 1)
              : [`${st.url.replace(/\/$/, '')}/contact`];
            for (const subUrl of subCandidates) {
              try {
                const subHtml = await fetchHtml(subUrl);
                const subParsed = parseCompanyWebsiteHtml(subHtml, subUrl);
                if (subParsed.contacts.length) out.contacts_found.push(...subParsed.contacts);
              } catch { /* 子页 404/超时忽略 */ }
            }
          }
          // 即使没抽到邮箱，企业官网本身也是合法的公开官网入口
          out.contacts_found.push({ kind: '企业官网', value: st.url, url: st.url });
          if (parsed.linkedinUrl) {
            out.discovered_profile_urls.push(parsed.linkedinUrl);
            const slug = extractLinkedInCompanySlug([parsed.linkedinUrl]);
            if (slug) {
              enqueue({ step: 'linkedin_company', url: parsed.linkedinUrl, provider: 'litescrape', endpoint: '/linkedin/company', input: { company: slug } });
            }
          }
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
              title: parsed.title || st.url,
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
            out.discovered_domain = out.discovered_domain || found.domain;
            enqueue({ step: 'website', url: found.websiteUrl });
          }
          if (found.linkedinUrl && found.linkedinSlug) {
            out.discovered_profile_urls.push(found.linkedinUrl);
            enqueue({ step: 'linkedin_company', url: found.linkedinUrl, provider: 'litescrape', endpoint: '/linkedin/company', input: { company: found.linkedinSlug } });
          }
          if (found.snippet) {
            const evUrl = found.websiteUrl || found.linkedinUrl || st.url;
            out.evidence_added.push({
              lead_id: params.lead.lead_id,
              kind: '公开合作',
              signal: '画像匹配',
              source_label: '官方',
              url: evUrl,
              url_hash: urlHash(evUrl),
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

        const { excerpt, discoveredWebsite } = summarizeMonidPayload(st.step, r.output);
        // LinkedIn 公司页返回官方 website 时，自动回填域名并顺手抓官网拿商务邮箱！
        if (discoveredWebsite) {
          const d = normDomain(discoveredWebsite);
          if (d) {
            out.discovered_domain = out.discovered_domain || d;
            enqueue({ step: 'website', url: `https://${d}` });
          }
        }
        // LinkedIn 企业主页本身就是合规的公开企业建联入口（PRD「线索评分规则」：企业公开账号）
        if (st.step === 'linkedin_company') {
          out.contacts_found.push({ kind: '企业公开账号', value: st.url, url: st.url });
        }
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
    out.discovered_profile_urls = [...new Set(out.discovered_profile_urls)];
    out.contacts_found = sanitizeContacts(out.contacts_found);
    return out;
  }
}
