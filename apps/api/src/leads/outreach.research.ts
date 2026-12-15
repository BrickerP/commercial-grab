import { Injectable } from '@nestjs/common';
import type { LeadEvidence } from '@medo-radar/shared';
import { load } from 'cheerio';
import { GlasserService, runOk, unwrap, type GlasserRun } from '../collectors/glasser';
import { parseWhen, redactText } from '../collectors/monid';
import { StoreService } from '../mentions/store.service';
import { PurseService } from '../sources/purse.service';
import { readCapped, safeFetch } from '../common/safe-fetch';
import { parseDate, sha1 } from '../common/util';
import { DispatchDeadline, timeLeft } from '../common/dispatch-deadline';
import { isBusinessSection, parseCompanyWebsiteHtml } from './lead-enrich.service';
import { normDomain, normName, normalizeUrl, urlHash } from './lead-rules';
import {
  ACTIVE_DAYS, compactText, directLink, includesQuote, jobOnly, publicUrl, type Approved, type ContactCandidate, type Material, type RouteOption,
} from './outreach.rules';

const BUSINESS_INBOX = /^(?:info|contact|hello|business|biz|bizdev|businessdevelopment|partnerships?|partners?|inquir(?:ies|y)|sales|marketing|media|commercial|office|team|cooperation|collab|contato|ventas|comercial|lienhe|kinhdoanh)@/i;
const NO_PITCH = /no solicit|not accept.{0,35}(?:proposal|sales)|do not (?:send|contact).{0,40}(?:sales|proposal)|営業.{0,25}(?:ご遠慮|お断り|勧誘)|禁止推销|谢绝推销|ไม่รับ.{0,24}(?:โฆษณา|เสนอขาย)|não (?:aceitamos|envie).{0,30}(?:publicidade|propostas)|no (?:aceptamos|enviar).{0,30}(?:comerciales|publicidad)|영업.{0,12}금지/iu;
const SITE_SECTION = /(?:integration|developers?|releases?|services?|about|news|products?|case[-_ ]?stud|customer.stor|portfolio|careers?|serviços|servicios|estudos.de.caso|บริการ|ผลงาน|layanan|ソリューション|제작|서비스|our-work|partnerships?|clients?|success.stor|projects?|solutions?|casos-de|事例|導入実績|採用|顧客|案例|招聘|pricing|features?|examples?|\bdocs?\b|\bapi\b|changelog|workflow|precios|funciones|preços|recursos|funções|fitur|料金|価格|機能|連携|功能|套餐|解决方案|交付|開発|機台|요금|기능)/iu;

/** 只取页面确实给出的同站链接。导航与页脚共享名额，避免大量产品子页挤掉其他用途的入口。 */
function siteLinks($: ReturnType<typeof load>, url: string) {
  const domain = normDomain(url);
  const links = new Map<string, string>();
  $('a[href]').each((_, a) => {
    const label = compactText($(a).text() || $(a).attr('aria-label') || '').slice(0, 100);
    try {
      const to = new URL($(a).attr('href') ?? '', url);
      to.hash = ''; to.search = '';
      const caption = decodeURIComponent(to.pathname) + ' ' + label;
      if (!domain || normDomain(to.href) !== domain || publicUrl(to.href)?.protocol !== 'https:' ||
          normalizeUrl(to.href) === normalizeUrl(url) || !SITE_SECTION.test(caption) && !isBusinessSection(caption) ||
          /unsubscribe|logout|delete|checkout|sign[-_]?up|auth|login|register|download/i.test(to.pathname)) return;
      links.set(to.href, label || to.pathname);
    } catch { /* 不采用无效的导航地址。 */ }
  });
  const offered = [...links];
  const contact = offered.filter(([href, label]) => isBusinessSection(new URL(href).pathname + ' ' + label));
  const content = offered.filter((row) => !contact.includes(row));
  return [...contact.slice(0,8), ...content.slice(0,8), ...contact.slice(8), ...content.slice(8)].slice(0,16);
}

export type SiteState = { blocked: boolean; failures: number };

/** 只记录稳定的诊断类型，不保存响应、签名链接或第三方异常正文。 */
export function trackSiteFailure(sites: Map<string, SiteState>, domain: string, error: unknown) {
  const msg = error instanceof Error ? error.message : '';
  const code = Number(/^HTTP (\d{3})/.exec(msg)?.[1] ?? 0);
  const denial = [401,403,407,429,451].includes(code) || /地址指向内网|页面拒绝访问|登录后访问/.test(msg);
  const unavailable = code >= 500 || /timeout|timed out|fetch failed|ECONN|ENOTFOUND/i.test(msg) ||
    error instanceof Error && ['TimeoutError','AbortError'].includes(error.name);
  if (denial || unavailable) {
    const failures = 1 + (sites.get(domain)?.failures ?? 0);
    sites.set(domain,{ failures, blocked: denial || failures >= 2 });
    if (denial) return '站点限制访问，本轮停止请求该站点';
    if (failures >= 2) return '站点连续不可达，本轮停止请求该站点';
    return '连接失败或服务暂时不可用';
  }
  if (msg.includes('没有主体证据')) return '该页未能证实主体';
  if (msg.includes('跳转') || msg.includes('首发地址')) return '跳转后地址或主体不一致';
  if (code === 404 || code === 410) return '此页已失效，可检查其他公开页面';
  return '未取得足够的公开正文';
}

/** 受控读取公开 HTML；验证实际落地站点，限定体积和时限。 */
async function readPage(url: string) {
  const response = await safeFetch(url, { timeoutMs: 9000, headers: { accept: 'text/html,application/xhtml+xml' } });
  if (!response.ok || !response.headers.get('content-type')?.includes('html')) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}${response.ok ? ' 非网页' : ''}`);
  }
  return { html: await readCapped(response, 1_500_000), url: response.url || url };
}

export type PostCheck = { parentRun?: string; at: string; run: string; endpoint: string; bodyHash: string; post: Material | null };
export type PostReceipt = Omit<PostCheck, 'post'>;
export const postReceipt = ({ at, run, endpoint, bodyHash, parentRun }: PostCheck): PostReceipt => ({ at, run, endpoint, bodyHash, parentRun });
export const needsPostCheck = (m: Material) => m.platform === 'reddit' || m.platform === 'reddit_comment' || m.platform === 'x';

export function postMatches(approved: Approved, check: PostCheck) {
  const current = check.post;
  return current !== null && includesQuote(current, approved.proposal.trigger)
    && approved.proposal.facts.filter((f) => f.ref === current.ref).every((f) => includesQuote(current, f.quote));
}

/** 索引可以带我们到首发业务页面，但不能让模型提供另一个 URL 或反查个人资料。 */
export function canReadOriginal(m: Material) {
  const u = publicUrl(m.url);
  return m.kind === '搜索摘要' && m.platform === 'web' && !!u && u.protocol === 'https:' &&
    Boolean(normDomain(m.url)) && !directLink(m) && !/\/(?:auth|logout|login|profile|users?|account|editor|checkout|register|admin)(?:\/|$)/i.test(u.pathname) &&
    ![...u.searchParams.keys()].some((k) => /token|signature|auth|session|password|credential|secret|api[-_]?key/i.test(k));
}

export type InvestigationSources = { materials: Material[]; routes: RouteOption[]; checks: string[] };

@Injectable()
export class BuyerResearch {
  constructor(private readonly glasser: GlasserService, private readonly purse: PurseService, private readonly store: StoreService) {}
  fetchPage = readPage;

  /** 无企业档案时先核实原文。仅取公开正文、发布时间和页面明确标记的组织，不读取个人简介。 */
  async original(m: Material, now: Date) {
    if (!canReadOriginal(m)) throw new Error('首发页面不可访问');
    const { html, url } = await this.fetchPage(m.url);
    if (!canReadOriginal({ ...m, url }) || normalizeUrl(url) !== normalizeUrl(m.url)) throw new Error('无法核实首发地址');
    const $ = load(html);
    const names = new Set<string>(), owners = new Set<string>(), dates = new Set<string>();
    const domain = normDomain(url);
    const title = redactText(compactText($('title').first().text())).slice(0,300);
    const organization = (v: unknown, depth: number) => {
      if (depth > 5 || !v || typeof v !== 'object') return;
      if (Array.isArray(v)) { for (const item of v.slice(0,40)) organization(item,depth+1); return; }
      const node = v as Record<string,unknown>;
      const type = String(node['@type'] ?? '');
      if (/^(?:Organization|Corporation|LocalBusiness|EducationalOrganization|GovernmentOrganization)$/i.test(type) &&
          typeof node.name === 'string' && node.name.length < 120 && !/@|:\/\/|\d{8}/.test(node.name)) {
        const name = node.name.trim();
        names.add(name);
        const literal = normName(name);
        // 转载页里的组织声明不能证明它是经营方。只有同域、名称与域名一致且标题也署名才可复用原站入口。
        if (typeof node.url === 'string' && publicUrl(node.url)?.protocol === 'https:' &&
          normDomain(node.url) === domain && literal.length >= 3 && normName(domain.split('.')[0]) === literal &&
          normName(title).includes(literal)) owners.add(name);
      }
      // 只认同一篇文章的首发时间，不采纳聚合页里的其他文章、页尾年份和修改时间。
      if (/^(?:Article|NewsArticle|BlogPosting|TechArticle)$/i.test(type) && typeof node.datePublished === 'string' &&
          typeof node.url === 'string' && normalizeUrl(node.url) === normalizeUrl(url)) {
        const at = parseWhen(node.datePublished,now);
        if (at) dates.add(at.toISOString());
      }
      for (const k of ['@graph','hiringOrganization','provider','sourceOrganization','organizer','publisher','about','brand']) {
        organization(node[k],depth+1);
      }
    };
    for (const tag of $('script[type="application/ld+json"]').toArray().slice(0,8)) {
      try { organization(JSON.parse($(tag).text()),0); } catch { /* 缺少结构化标注仍可读取正文。 */ }
    }
    const published = parseWhen($('meta[property="article:published_time"],meta[itemprop="datePublished"]').first().attr('content') ||
      $('article time[datetime]:not([itemprop="dateModified"]),time[itemprop="datePublished"]').first().attr('datetime') ||
      (dates.size === 1 ? [...dates][0] : undefined),now);
    const noPitch = NO_PITCH.test(compactText($('body').text()));
    const links = owners.size ? siteLinks($,url) : [];
    $('nav,header,footer,form,aside,script,style,template,noscript,svg,.comments,.author-bio,[itemprop="comment"]').remove();
    const text = redactText(compactText($('article').first().text() || $('main').first().text() || $('body').text())).slice(0,4000);
    if (/log in to continue|only members can|sign in to (?:view|read)|^access denied|just a moment|captcha|请先登录|会員限定/i.test(title + ' ' + text.slice(0,600))) throw new Error('登录后访问');
    if (text.length < 90) throw new Error('首发原文不足');
    return {
      material: { ...m, url, title, text, kind: '首发资料', publishedAt: published && published <= now ? published.toISOString() : null,
        fetchedAt: now.toISOString(), independentKey: sha1(text.toLowerCase()) },
      organizations: [...names].filter((n) => n && (text.includes(n) || title.includes(n))).slice(0,8),
      owners: [...owners].filter((n) => text.includes(n)), links, noPitch,
    };
  }

  /** 详情用于查证缺失日期和核对待交付原帖。恢复时只读同一回执。 */
  async checkPost(m: Material, window?: string, deadlineMs?: number): Promise<PostCheck> {
    if (m.platform === 'reddit_comment' || !needsPostCheck(m) || directLink(m) !== 'reply') throw new Error('不能核验这个渠道');
    const reddit = m.platform === 'reddit';
    const endpoint = reddit ? '/reddit.post' : '/twitter.tweet';
    const ceiling = reddit ? 0.0012 : 0.00049;
    const key = window ? window + ':' + sha1(m.origin + '|' + normalizeUrl(m.url)) : '';
    const saved = key ? await this.store.getState<{ at: string; notSent?: boolean } | null>('post_intent', key, null) : null;
    const opened = saved?.notSent ? null : saved;
    const receipt = key ? await this.store.getState('post_run', key, '') : '';
    if (opened && !receipt) throw new Error('原帖核验等待回执');
    if (!receipt) timeLeft(deadlineMs);
    const release = receipt ? () => {} : await this.purse.reserve('leads', ceiling);
    const at = opened?.at ?? new Date().toISOString();
    try {
      const client = this.glasser.client();
      let r: GlasserRun;
      if (receipt) {
        if (!client.receipt) throw new Error('无法回读原帖凭据');
        r = await client.receipt(receipt);
      } else {
        timeLeft(deadlineMs);
        const intent = { at, source: m.sourceId, endpoint, ceiling };
        if (key) await this.store.setState('post_intent', key, intent);
        if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
          if (key) await this.store.setState('post_intent', key, { ...intent, notSent: true });
          throw new DispatchDeadline();
        }
        r = await client.run('anyapi', endpoint, { url: m.url, max_cost_usd: ceiling }, key ? {
          idempotencyKey: key, onAccepted: (id) => this.store.setState('post_run', key, id),
        } : undefined);
        if (key && r.id && !await this.store.getState('post_run', key, '')) await this.store.setState('post_run', key, r.id);
      }
      if (!r.id || receipt && r.id !== receipt || r.provider !== 'anyapi' || r.endpoint !== endpoint ||
        r.billing === 'pending' || !Number.isFinite(r.charge) || !['COMPLETED','FAILED'].includes(r.status)) throw new Error('原帖核验费用待核对');
      const result = unwrap(r.output);
      const raw = result.post ?? result.tweet ?? result;
      const id = String(raw.id ?? '').replace(/^t3_/, '');
      const same = id && id === m.origin.replace(/^(?:reddit:(?:t3_)?|x:)/, '');
      if (!key || !await this.store.getState('post_accounted', key, false)) {
        await this.store.recordUsage({ provider: 'glasser', occurredAt: new Date(at), source: 'monid:anyapi' + endpoint, brand: '',
          records: Number(Boolean(same)), newRecords: 0, runId: 'post:' + r.id, sourceId: m.sourceId, dataset: 'leads', costUsd: r.charge });
        if (key) await this.store.setState('post_accounted', key, { run: r.id, amount: r.charge });
      }
      if (!runOk(r) || (!same && result.reason !== 'not_found')) throw new Error('暂时无法核对原帖');
      const title = compactText(String(raw.title ?? ''));
      const text = compactText(String(raw.body ?? raw.selftext ?? raw.text ?? ''));
      const gone = !same || (!text && Boolean(m.text)) || ['[removed]', '[deleted]'].includes(text)
        || ['[deleted]', '[removed]'].includes(raw.author) || raw.removedByCategory || raw.isRemoved
        || raw.isLocked || raw.isArchived || raw.locked || raw.archived || raw.repliesDisabled;
      if (reddit && !gone && (typeof (raw.isLocked ?? raw.locked) !== 'boolean'
        || typeof (raw.isArchived ?? raw.archived) !== 'boolean')) throw new Error('原帖未返回回复状态');
      const publishedAt = parseWhen(raw.createdUtc ?? raw.created_at ?? raw.created_utc, new Date(at))?.toISOString() ?? m.publishedAt;
      return { at, run: r.id, endpoint, bodyHash: sha1(title + ' ' + text),
        post: gone ? null : { ...m, title: redactText(title), text: redactText(text), publishedAt, fetchedAt: at } };
    } finally { release(); }
  }

  async investigate(candidate: ContactCandidate, related: Material[], evidence: LeadEvidence[], now: Date): Promise<InvestigationSources> {
    const { primary, lead } = candidate;
    const result: InvestigationSources = { materials: [primary], routes: [], checks: [] };
    const seen = new Set([urlHash(primary.url)]);
    const verifiedAt = now.toISOString();
    const addMaterial = (m: Material) => {
      if (m.kind === '搜索摘要' || !publicUrl(m.url) || seen.has(urlHash(m.url)) || result.materials.length >= 10) return;
      seen.add(urlHash(m.url));
      result.materials.push({ ...m, ref: `m${result.materials.length + 1}` });
    };
    const addRoute = (kind: RouteOption['kind'], url: string, source: string, at = verifiedAt) => {
      if (result.routes.some((r) => r.url === url)) return;
      result.routes.push({ ref: `r${result.routes.length + 1}`, kind, url, source, verifiedAt: at });
    };

    const link = directLink(primary);
    if (link && !['广告','引用','官方广告','official','ad','目录'].includes(primary.kind) && !jobOnly(primary) && (!lead || lead.contact_permission !== '仅观察')) {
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
          const first = $('article,.topic-post,.message--post,[itemprop="articleBody"]').first();
          const date = parseWhen($('meta[property="article:published_time"]').attr('content')
            || first.find('time[datetime]').first().attr('datetime'), now);
          let body = text;
          if (link === 'reply' && primary.kind === '搜索摘要') {
            const reply = $('button:not([disabled]),a[href],form').toArray().some((node) => {
              const el = $(node);
              const label = compactText(el.text() + ' ' + (el.attr('aria-label') ?? '') + ' ' + (el.attr('href') ?? ''));
              if (/login|sign.in|register|subscribe/i.test(label)) return false;
              return el.is('form') ? el.find('textarea:not([disabled])').length > 0 : /(?:reply|respond|回复|回覆|返信|responder|répondre)/iu.test(label);
            });
            if (!reply || !date || !first.length || /(?:thread|topic|discussion).{0,40}(?:closed|locked)|replies disabled|禁止回复/i.test(text)) {
              throw new Error('尚未核实主题、日期或可回复状态');
            }
            first.find('form,blockquote,aside,.replies,.comments,[itemprop="comment"]').remove();
            body = compactText(first.text());
            if (body.length < 30) throw new Error('原帖正文不足');
          }
          result.materials[0] = { ...primary, kind: link === 'project' ? '采购' : '原帖',
            title: redactText(compactText($('title').text())).slice(0, 350), text: redactText(body).slice(0, 3600), fetchedAt: verifiedAt,
            publishedAt: date?.toISOString() ?? primary.publishedAt };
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

    return result;
  }

  /** 每次只读一页。页面上出现的链接作为下一步候选，模型只能选编号。 */
  async inspect(target: string, name: string, known: string, now: Date) {
    const requested = publicUrl(target);
    const candidate = normDomain(target);
    if (!requested || !candidate || requested.protocol !== 'https:' || !name) throw new Error('缺少公开主体或安全网址');
    const { html, url } = await this.fetchPage(target);
    const domain = normDomain(url);
    if (!publicUrl(url) || !domain || domain !== candidate) throw new Error('页面跳转到未知主体');
    const $ = load(html);
    const parsed = parseCompanyWebsiteHtml(html, url);
    const published = parseWhen($('meta[property="article:published_time"]').attr('content') ||
      $('article time[datetime]').first().attr('datetime'), now);
    $('script,style,noscript,svg').remove();
    const full = compactText($('body').text());
    if (/^(?:access denied|just a moment|403|forbidden|request blocked|attention required|sign in to continue)/i.test(parsed.title) ||
      /verify you are human|checking your browser|log in to continue|only members can/i.test(full.slice(0,800))) throw new Error('页面拒绝访问');
    if (full.length < 25) throw new Error('页面不可用');
    const company = normName(name);
    const textMatch = normName(parsed.title + ' ' + full.slice(0, 4500)).includes(company);
    // 报道标题和正文都可能反复提及客户，不能因此把媒体的商务表单归给客户。
    const brand = normName(domain.split('.')[0]);
    const siteName = normName($('meta[property="og:site_name"]').first().attr('content') ?? '');
    const homepage = $('header a[href="/"], a[rel="home"]').toArray()
      .map((node) => normName($(node).attr('aria-label') || $(node).find('img[alt]').first().attr('alt') || $(node).text()));
    const sameName = brand === company || brand === 'get' + company || brand === company + 'app';
    const signed = siteName === company && homepage.includes(company);
    const verified = domain === known || (!known && company.length >= 3 && textMatch && (sameName || signed));
    const links = verified ? siteLinks($,url) : [];
    const noPitch = NO_PITCH.test(full);
    const purpose = /business (?:inquir|enquir)|partnership|technology partner|business development|collaborat|general (?:contact|inquir|enquir)|向けのご提案|当社へのご提案|協業|パートナーシップ|商务|合作|業務提携|liên hệ hợp tác|parcerias|propostas comerciais|alianzas|propuestas comerciales|合作伙伴|提案受付|พันธมิตร|ความร่วมมือ|kerja.sama|kemitraan|제휴|상담 제안/iu;
    const restricted = /customer (?:support|care)|order (?:number|status)|returns? and refunds|monthly ad spend|apply for|submit (?:your )?resume|track your order|careers only|注文番号|ご購入金額|採用応募|求职|售后|退换货|order_id|résumé|job.?application|request (?:a )?quote|project budget|ad spend|book (?:a )?demo|start (?:a )?project|เลขที่คำสั่งซื้อ|สมัครงาน|ลูกค้าสัมพันธ์|número do pedido|vaga de emprego|nomor pesanan|lamaran kerja|주문번호|채용 지원/iu;
    const routes: RouteOption[] = [];
    const add = (kind: RouteOption['kind'], href: string) => routes.push({ ref: '', kind, url: href, source: url, verifiedAt: now.toISOString() });
    let restrictedChannel = false, unclear = false;
    const contextOf = (node: ReturnType<typeof $>) => {
      const block = node.closest('section,article,fieldset,address,li');
      return compactText((block.length ? block : node.parent()).text()).slice(0,1500);
    };
    if (verified && !noPitch) {
      for (const c of parsed.contacts) {
        if (c.kind !== '商务邮箱' || !BUSINESS_INBOX.test(c.value) || !c.value.toLowerCase().endsWith('@' + domain)) continue;
        const address = c.value.toLowerCase();
        const anchors = $('a[href]').filter((_,el) => ($(el).attr('href') ?? '').split('?')[0].trim().toLowerCase() === 'mailto:' + address);
        const local = anchors.toArray().map((el) => contextOf($(el)));
        const role = /^(?:business|biz|bizdev|businessdevelopment|partnerships?|partners?|commercial|cooperation|collab)@/i.test(address);
        if (local.length && local.every((s) => restricted.test(s))) {
          restrictedChannel = true;
        } else if (local.some((s) => purpose.test(s) && !restricted.test(s)) ||
          !restricted.test(full) && (role || purpose.test(full))) add('email', 'mailto:' + c.value);
        else unclear = true;
      }
      if (isBusinessSection(new URL(url).pathname)) {
        for (const node of $('form').toArray()) {
          const f = $(node);
          const shape = compactText(f.text() + ' ' + f.find('input,select,textarea').map((_, el) =>
            $(el).attr('name') + ' ' + $(el).attr('placeholder')).get().join(' '));
          const local = contextOf(f);
          if (restricted.test(shape) || restricted.test(local) && !purpose.test(shape)) { restrictedChannel = true; continue; }
          if (f.find('textarea:not([disabled]),[name*="message"]:not([disabled]),[name*="inquiry"]:not([disabled])').length &&
            f.find('input:not([disabled]),button:not([disabled])').length &&
            (purpose.test(shape) || purpose.test(local) || purpose.test(full) && !restricted.test(full))) add('form', url);
          else unclear = true;
        }
      }
    }
    $('nav,header,footer,form').remove();
    const text = redactText(compactText($('main').first().text() || $('body').text() || full)).slice(0, 2600);
    if (!verified && !textMatch) throw new Error('页面没有主体证据');
    const kind = isBusinessSection(new URL(url).pathname) ? '商务联系页' :
      /career|job|採用|招聘/i.test(url) ? '招聘' : requested.pathname === '/' ? '官网' : '业务资料';
    const material: Material = { ref: '', url, title: redactText(parsed.title), text, author: name, language: '',
      publishedAt: published?.toISOString() ?? null, fetchedAt: now.toISOString(), sourceId: '', run: '', platform: 'company',
      kind, query: '', origin: 'site:' + urlHash(url), independentKey: sha1(text.toLowerCase()) };
    // 导航栏可能有几十个案例，联系页常在页脚。先区分用途再取样，保留两类入口。
    const purposeCheck = !verified ? '不是已核实的官网' : noPitch ? '明确拒绝推介' : routes.length ? '已验证渠道用途' :
      restrictedChannel ? '渠道只适用于其他用途' : unclear ? '渠道用途未确认' : '页面未见合宜的公开商务渠道';
    return { domain, verified, noPitch, purposeCheck, material, routes, links };
  }
}
