// 公开企业资料的解析器。目标、访问授权和调查动作由 BuyerInquiry 逐步核验。
import type { BusinessContact } from '@medo-radar/shared';
import { load } from 'cheerio';
import { normDomain, parseBusinessUrl, sanitizeContacts } from './lead-rules';

export const extractLinkedInCompanySlug = (urls: readonly string[]): string => {
  for (const u of urls) {
    const url = parseBusinessUrl(u);
    if (!url || !/(^|\.)linkedin\.com\.?$/i.test(url.hostname)) continue;
    const m = /^\/company\/([a-zA-Z0-9][a-zA-Z0-9-]{0,99})(\/|$)/i.exec(url.pathname);
    if (m?.[1]) return m[1];
  }
  return '';
};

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

/** 取证和表单验证共用同一组公开部门入口。只识别导航线索，不据此推断联系许可。 */
export function isBusinessSection(value: string) {
  let decoded = value;
  try { decoded = decodeURIComponent(value); } catch { return false; }
  return /contact|kontakt|partner|business|collab|inquir|enquir|cooperat|get[- ]in[- ]touch|let.s[- ]talk|work[- ]with[- ]us|lien-he|liên hệ|hubungi|kerja.sama|contato|parceri|fale.conosco|alianzas|聯絡|洽談|連携|相談|聯繫|合作|联系|商务|協業|提案|お問い合わせ|問合せ|ติดต่อ|พันธมิตร|제휴|문의/iu.test(decoded);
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
    if (!isBusinessSection(target)
      || /(login|sign.?in|sign.?up|register|customer_service|help-helpser)/i.test(target)) continue;
    rawContacts.push({ kind: '合作入口', value: abs, url: abs });
    contactPageUrls.push(abs);
  }

  const linkedinSlug = extractLinkedInCompanySlug(anchors);
  const linkedinUrl = linkedinSlug ? `https://www.linkedin.com/company/${linkedinSlug}` : '';

  return { title, excerpt, contacts: sanitizeContacts(rawContacts), contactPageUrls, linkedinUrl };
}
