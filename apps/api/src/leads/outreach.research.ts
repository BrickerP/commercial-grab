import { Injectable } from '@nestjs/common';
import type { LeadEvidence } from '@medo-radar/shared';
import { load } from 'cheerio';
import { GlasserService, runOk, unwrap } from '../collectors/glasser';
import { monidEndpoint, monidInput } from '../collectors/monid';
import { StoreService } from '../mentions/store.service';
import { PurseService } from '../sources/purse.service';
import { readCapped, safeFetch } from '../common/safe-fetch';
import { parseDate, sha1 } from '../common/util';
import { extractDiscoveredCompanyLinks, parseCompanyWebsiteHtml } from './lead-enrich.service';
import { normDomain, normName, normalizeUrl, urlHash } from './lead-rules';
import {
  ACTIVE_DAYS, compactText, directLink, includesQuote, jobOnly, publicUrl, type Approved, type ContactCandidate, type Material, type RouteOption,
} from './outreach.rules';

const BUSINESS_INBOX = /^(?:info|contact|hello|business|biz|partnerships?|partners?|inquir(?:ies|y)|sales|marketing|media|commercial|office|team|cooperation|collab|contato|ventas|comercial|lienhe|kinhdoanh)@/i;
const SITE_SECTION = /(?:case[-_ ]?stud|customer.stor|portfolio|careers?|our-work|partnerships?|clients?|success.stor|projects?|solutions?|casos-de|事例|導入実績|採用|顧客|案例|招聘)/iu;
const contactPage = /(?:contact|inquir|partner|business|lien-he|hubungi|contato|contacto|お問い合わせ|合作|联系|聯絡)/iu;

/** 受控读取公开 HTML；验证实际落地站点，限定体积和时限。 */
async function readPage(url: string) {
  const response = await safeFetch(url, { timeoutMs: 9000, headers: { accept: 'text/html,application/xhtml+xml' } });
  if (!response.ok || !response.headers.get('content-type')?.includes('html')) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}${response.ok ? ' 非网页' : ''}`);
  }
  return { html: await readCapped(response, 1_500_000), url: response.url || url };
}

export type PostCheck = { at: string; run: string; endpoint: string; bodyHash: string; post: Material | null };
export type PostReceipt = Omit<PostCheck, 'post'>;
export const postReceipt = ({ at, run, endpoint, bodyHash }: PostCheck): PostReceipt => ({ at, run, endpoint, bodyHash });
export const needsPostCheck = (m: Material) => m.platform === 'reddit' || m.platform === 'x';

export function postMatches(approved: Approved, check: PostCheck) {
  const current = check.post;
  return current !== null && includesQuote(current, approved.proposal.trigger)
    && approved.proposal.facts.filter((f) => f.ref === current.ref).every((f) => includesQuote(current, f.quote));
}

export type InvestigationSources = { materials: Material[]; routes: RouteOption[]; checks: string[] };

@Injectable()
export class BuyerResearch {
  constructor(private readonly glasser: GlasserService, private readonly purse: PurseService, private readonly store: StoreService) {}
  fetchPage = readPage;

  /** 只对已通过业务审核的原帖做详情查询。评论还在不能证明原文还在。 */
  async checkPost(m: Material): Promise<PostCheck> {
    if (!needsPostCheck(m) || directLink(m) !== 'reply') throw new Error('不能核验这个渠道');
    const reddit = m.platform === 'reddit';
    const endpoint = reddit ? '/reddit.post' : '/twitter.tweet';
    const ceiling = reddit ? 0.0012 : 0.00049;
    const release = await this.purse.reserve('leads', ceiling);
    try {
      const r = await this.glasser.client().run('anyapi', endpoint, { url: m.url, max_cost_usd: ceiling });
      const result = unwrap(r.output);
      const raw = result.post ?? result.tweet ?? result;
      const id = String(raw.id ?? '').replace(/^t3_/, '');
      const same = id && id === m.origin.replace(/^(?:reddit:(?:t3_)?|x:)/, '');
      await this.store.recordUsage({ provider: 'glasser', source: 'monid:anyapi' + endpoint, brand: '',
        records: Number(Boolean(same)), newRecords: 0, runId: 'post:' + r.id, sourceId: m.sourceId, dataset: 'leads', costUsd: r.charge });
      if (!runOk(r) || (!same && result.reason !== 'not_found')) throw new Error('暂时无法核对原帖');
      const title = compactText(String(raw.title ?? ''));
      const text = compactText(String(raw.body ?? raw.selftext ?? raw.text ?? ''));
      const gone = !same || (!text && Boolean(m.text)) || ['[removed]', '[deleted]'].includes(text)
        || ['[deleted]', '[removed]'].includes(raw.author) || raw.removedByCategory || raw.isRemoved
        || raw.isLocked || raw.isArchived || raw.locked || raw.archived || raw.repliesDisabled;
      if (reddit && !gone && (typeof (raw.isLocked ?? raw.locked) !== 'boolean'
        || typeof (raw.isArchived ?? raw.archived) !== 'boolean')) throw new Error('原帖未返回回复状态');
      const at = new Date().toISOString();
      return { at, run: r.id, endpoint, bodyHash: sha1(title + ' ' + text),
        post: gone ? null : { ...m, title, text, fetchedAt: at } };
    } finally { release(); }
  }

  /** 仅补已获商务联系许可的企业，搜索摘要不能成为联系依据。 */
  private async discover(candidate: ContactCandidate, checks: string[]) {
    const lead = candidate.lead;
    const spec = monidEndpoint('anyapi', '/google.search');
    if (!spec || !lead || normName(lead.name).length < 4) return '';
    const q = `"${lead.name.replace(/"/g, '').slice(0, 120)}" ${lead.country} official website`;
    try {
      const api = this.glasser.client();
      const release = await this.purse.reserve('leads', spec.price);
      try {
        const hit = await api.run(spec.provider, spec.endpoint, monidInput(spec, { query: q }));
        const found = runOk(hit) ? extractDiscoveredCompanyLinks(hit.output).domain : '';
        await this.store.recordUsage({ provider: 'glasser', source: 'monid:anyapi/google.search', brand: '', records: Number(Boolean(found)),
          newRecords: 0, runId: 'buyer:' + hit.id, costUsd: hit.charge, sourceId: candidate.primary.sourceId, dataset: 'leads' });
        checks.push(`企业检索 ${q}（${hit.id}）${found || '无可核实域名'}`);
        return found;
      } finally { release(); }
    } catch (e) {
      checks.push('企业检索未完成 ' + (e as Error).name);
      return '';
    }
  }

  async investigate(candidate: ContactCandidate, related: Material[], evidence: LeadEvidence[], now: Date): Promise<InvestigationSources> {
    const { primary, lead } = candidate;
    const result: InvestigationSources = { materials: [primary], routes: [], checks: [] };
    const seen = new Set([urlHash(primary.url)]);
    const verifiedAt = now.toISOString();
    const addMaterial = (m: Material) => {
      if (!publicUrl(m.url) || seen.has(urlHash(m.url)) || result.materials.length >= 10) return;
      seen.add(urlHash(m.url));
      result.materials.push({ ...m, ref: `m${result.materials.length + 1}` });
    };
    const addRoute = (kind: RouteOption['kind'], url: string, source: string, at = verifiedAt) => {
      if (result.routes.some((r) => r.url === url)) return;
      result.routes.push({ ref: `r${result.routes.length + 1}`, kind, url, source, verifiedAt: at });
    };

    const link = directLink(primary);
    if (link && !jobOnly(primary) && (!lead || lead.contact_permission !== '仅观察')) {
      // 以原渠道近期实际返回的原帖作为可回复凭据；搜索引擎的摘要必须回到项目页核实。
      if (primary.platform !== 'web' && link === 'reply') {
        addRoute(link, primary.url, primary.url, primary.fetchedAt);
        result.checks.push('原渠道公开帖子，存在直接回复入口');
      } else {
        try {
          const page = await this.fetchPage(primary.url);
          if (normalizeUrl(page.url) !== normalizeUrl(primary.url)) throw new Error('原帖已跳转');
          const $ = load(page.html);
          $('nav,script,style,header,footer,noscript').remove();
          const text = compactText($('main,article').first().text() || $('body').text());
          if (text.length < 90 || /(?:log in to continue|sign in to continue|only members can|this (?:job|project) is closed|no longer available|募集終了|受付終了|proyecto cerrado|projeto encerrado|已结束|内容不可用)/i.test(text)) {
            throw new Error('受限或已结束');
          }
          if (link === 'project' && !/(?:submit a proposal|apply now|send proposal|bid on|enviar proposta|enviar propuesta|応募する|応募画面|提案する)/i.test(text)) throw new Error('无法确认仍可提案');
          if (link === 'reply' && !/(?:comments?|repl(?:y|ies)|评论|留言|bình luận|komentar|responder|返信)/iu.test(text)) throw new Error('未核实回复入口');
          result.materials[0] = { ...primary, text: text.slice(0, 3600), fetchedAt: verifiedAt };
          addRoute(link, page.url, primary.url);
          result.checks.push('已核实原始需求页');
        } catch {
          result.checks.push('未能核实公开回复或站内提案入口');
        }
      }
    }

    // 相同公开账号或同一企业档案的其他独立事件，保留原渠道、原始时间和查询词。
    const recent = related.filter((m) => Date.parse(m.publishedAt ?? m.fetchedAt) > now.getTime() - ACTIVE_DAYS * 86400000);
    for (const m of recent.filter((m) => m.kind !== '广告').slice(0, 3)) addMaterial(m);
    const ad = recent.find((m) => m.kind === '广告');
    if (ad) addMaterial(ad);
    for (const e of evidence) {
      if (e.irrelevant || !e.excerpt || e.mention_id || e.added_by === 'system:search') continue;
      if (!e.added_by && !e.observed_at) continue;
      addMaterial({
        ref: '', url: e.url, title: e.title, text: e.excerpt, author: '', language: e.language,
        sourceId: '', run: '', query: '', platform: 'company', kind: e.kind,
        origin: e.lead_id + ':' + e.url_hash, independentKey: urlHash(e.url),
        publishedAt: null, fetchedAt: parseDate(e.observed_at || e.updated_at).toISOString(),
      });
    }

    if (!lead || lead.kind !== 'company' || lead.contact_permission !== '商务联系' || link === 'project') return result;
    const known = normDomain(lead.domain);
    const domain = known || await this.discover(candidate, result.checks);
    if (!domain) return result;
    const root = `https://${domain}/`;
    const onSite = (value: string) => {
      const url = publicUrl(value);
      return url && (url.hostname === domain || url.hostname.endsWith('.' + domain)) ? url : undefined;
    };
    const discovered = new Set<string>();
    const paths = new Set<string>();
    let confirmed = Boolean(known);
    const inspect = async (requested: string, kind: string) => {
      if (!onSite(requested) || discovered.has(normalizeUrl(requested))) return;
      discovered.add(normalizeUrl(requested));
      try {
        const { html, url } = await this.fetchPage(requested);
        if (!onSite(url)) throw new Error('非企业域名');
        const $ = load(html);
        if (/^(?:access denied|just a moment|403|forbidden|request blocked)/i.test($('title').text().trim())) throw new Error('无法访问');
        const parsed = parseCompanyWebsiteHtml(html, url);
        $('script,style,nav,header,footer,noscript,svg').remove();
        const text = compactText($('main').first().text() || $('body').text()).slice(0, 1800);
        if (text.length < 25) throw new Error('空页面');
        if (!confirmed) {
          const name = normName(lead.name);
          confirmed = normName(parsed.title).includes(name) && normName(text).includes(name);
          if (!confirmed) throw new Error('站点未证实公司身份');
        }
        result.checks.push(`已读取 ${kind} ${url}`);
        addMaterial({
          ref: '', url, title: parsed.title, text, author: lead.name, language: '', publishedAt: null, fetchedAt: verifiedAt,
          sourceId: '', run: '', platform: 'company', kind, query: requested,
          origin: 'site:' + urlHash(url), independentKey: sha1(text.toLowerCase()),
        });
        for (const contact of parsed.contacts) {
          if (contact.kind === '商务邮箱' && BUSINESS_INBOX.test(contact.value) && contact.value.toLowerCase().endsWith('@' + domain)) {
            addRoute('email', 'mailto:' + contact.value, url);
          }
        }
        if (contactPage.test(new URL(url).pathname) && $('form').filter((_, form) => {
          const f = $(form);
          return f.find('textarea,[name*="message"],[name*="inquiry"]').length > 0 && f.find('input,button').length > 0;
        }).length) addRoute('form', url, url);
        if (parsed.linkedinUrl && lead.profile_urls.some((p) => normalizeUrl(p) === normalizeUrl(parsed.linkedinUrl))) {
          addRoute('account', parsed.linkedinUrl, url);
        }
        for (const u of parsed.contactPageUrls) if (onSite(u)) paths.add(u);
        if (requested === root) {
          // 用原始导航定位案例、招聘和产品页；同一站点的不同页也要逐条核实内容。
          const site = load(html);
          site('a[href]').each((_, a) => {
            const href = site(a).attr('href');
            if (!href || !SITE_SECTION.test(href + ' ' + site(a).text())) return;
            try {
              const candidate = new URL(href, url).href;
              if (onSite(candidate)) paths.add(candidate);
            } catch { /* 忽略损坏的导航链接 */ }
          });
        }
      } catch { result.checks.push(`未核实 ${kind} ${requested}`); }
    };
    await inspect(root, '官网');
    if (!confirmed) return result;
    for (const c of lead.business_contacts) if (onSite(c.url) && contactPage.test(c.url)) paths.add(c.url);
    const targets = [...paths].filter((u) => !discovered.has(normalizeUrl(u)));
    const contacts = targets.filter((u) => contactPage.test(new URL(u).pathname)).slice(0, 2);
    const research = targets.filter((u) => !contacts.includes(u) && SITE_SECTION.test(new URL(u).pathname)).slice(0, 2);
    for (const u of contacts) await inspect(u, '商务联系页');
    for (const u of research) await inspect(u, /career|job|採用|招聘/i.test(u) ? '招聘' : '客户案例');
    return result;
  }
}
