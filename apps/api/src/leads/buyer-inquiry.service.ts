import { Injectable } from '@nestjs/common';
import { type BusinessContact, type Capability, type DiscoveryPolicy, type Lead, type LeadEvidence, type SearchChannel } from '@medo-radar/shared';
import { z } from 'zod';
import { chDateTime, sha1 } from '../common/util';
import { DispatchDeadline, timeLeft } from '../common/dispatch-deadline';
import { DiscoveryRequests, SearchBlocked } from '../discovery/requests.service';
import { parsePath, publicSnippet } from '../discovery/paths';
import { LlmService } from '../llm/llm.service';
import { StrategyService } from '../strategy/strategy.service';
import { StoreService } from '../mentions/store.service';
import { bjDate } from '../tasks/schedule';
import { extractDiscoveredCompanyLinks, isBusinessSection } from './lead-enrich.service';
import { blankLead } from './lead-judge.service';
import { isSuppressed, normDomain, normName, normalizeUrl, suppressSetOf, urlHash } from './lead-rules';
import { LeadStore } from './lead.store';
import { BuyerResearch, canReadOriginal, needsPostCheck, partnerSubdomain, trackSiteFailure, type SiteState, type InvestigationSources, type PostCheck } from './outreach.research';
import { articleText, corroboration, directLink, includesQuote, jobOnly, linkedActivity, sameOrigin, publicUrl, subjectKey, type ContactCandidate, type Material, type Scan } from './outreach.rules';
import type { ActionStep } from './outreach.store';
import type { Intake } from './outreach.queue';

const Action = z.object({
  action: z.enum(['source','identify','search','visit','contact','thread','decide','wait','stop']),
  organization: z.string().max(120).default(''), roleQuote: z.string().max(500).default(''),
  siteOnly: z.boolean().default(false),
  query: z.string().max(110).default(''), ref: z.string().max(14).default(''),
  channel: z.enum(['web','semantic']).optional(), market: z.string().regex(/^[A-Z]{2}$/).optional(),
  language: z.string().regex(/^[a-z]{2,3}(-[a-zA-Z]{2,4})?$/).optional(),
  question: z.string().max(240).default(''), reason: z.string().min(1).max(260),
  hypothesis: z.string().max(260).default(''), against: z.string().max(260).default(''),
  retryDays: z.number().int().min(1).max(30).default(3),
  primaryQuote: z.string().max(500).default(''),
  supportingRef: z.string().max(12).default(''), supportingQuote: z.string().max(500).default(''),
}).strict();
type Directive = z.infer<typeof Action>;
type Target = { ref: string; url: string; label: string; request: string; linkedBy?: string };
type RecordStep = ActionStep & { target?: string; channel?: SearchChannel; query?: string; reused?: boolean;
  hypothesis: string; against: string; reason: string; task: string; primaryCheck?: string };
type Investigation = ContactCandidate & { followup?: boolean };
type Dossier = InvestigationSources & {
  organizations?: string[];
  owners?: string[];
  sourceRoutes?: InvestigationSources['routes'];
  actions: RecordStep[]; pages: Target[]; domain: string; company: string;
  support?: ReturnType<typeof corroboration>;
  outcome: 'decide' | 'wait' | 'stop'; reason: string; retryAt: string; temporary: boolean;
};
export type CaseContext = {
  intake?: Pick<Intake,'scope'>;
  runId: string; version: number; action: string; policy: DiscoveryPolicy; capabilities: Capability[];
  sealedSearch?: boolean;
  deadlineMs?: number;
  beforeRequest?: (fingerprint: string) => void;
  pageReads: Map<string, ReturnType<BuyerResearch['inspect']>>;
  sites: Map<string,SiteState>;
};
const retry = (days = 3) => new Date(Date.now() + days * 86400000).toISOString();

/** 这里仅判断能否提交终审。核实资料、取得独立事实、继续调查和等待不要求已有入口。 */
function decisionGap(d: Dossier) {
  const m = d.materials[0];
  const link = directLink(m);
  if (link === 'project' && !d.routes.some((r) => r.kind === link && r.url === m.url &&
      normalizeUrl(r.source) === normalizeUrl(m.url))) return d.primaryCheck || '尚未核实项目页和站内提案入口';
  if (!publicUrl(m.url) || m.kind === '搜索摘要' || !articleText(m)) return '先核实首发正文';
  if (!m.publishedAt && !needsPostCheck(m)) return '首发时间未核实';
  const available = d.routes.some((r) => {
    const source = publicUrl(r.source);
    if (!source || !Number.isFinite(Date.parse(r.verifiedAt))) return false;
    if (r.kind === 'project' || r.kind === 'reply') return r.kind === link && r.url === m.url;
    return !!d.domain && (normDomain(r.source) === d.domain ||
      partnerSubdomain(d.domain,source) && d.materials.some((v) => v.attributedTo === d.domain && v.url === r.source));
  });
  return available ? '' : d.domain ? '仍需核实用途合宜的公开商务入口' : '仍需核实主体及可用联系入口';
}

function mergeRoutes(d: Dossier, routes: InvestigationSources['routes']) {
  const primary = d.materials[0];
  const original = d.domain && d.owners?.includes(d.company) && normDomain(primary.url) === d.domain ? d.sourceRoutes ?? [] : [];
  for (const route of [...routes,...original]) {
    if (!d.routes.some((r) => r.url === route.url)) d.routes.push({ ...route, ref: 'r' + (d.routes.length + 1) });
  }
}

function linkedDepartment(d: Dossier, t: Target) {
  return !!d.domain && !!t.linkedBy && normDomain(t.linkedBy) === d.domain && partnerSubdomain(d.domain,new URL(t.url));
}
/** 只承认页面直接标注的组织或带法定组织标识的名称。不能按作者姓名称呼企业。 */
export function originalOperator(m: Material, names: string[], name: string, quote: string) {
  const literal = name.trim();
  if (m.kind !== '首发资料' || m.platform !== 'web' || !includesQuote(m, quote) || literal.length < 2 ||
      quote.length <= literal.length + 5 || !quote.includes(literal) || publicSnippet(literal,120) !== literal) return '';
  const legal = /(?:公司|株式会社|合同会社|有限会社|주식회사|บริษัท|有限公司|(?:\b(?:inc|corp|corporation|gmbh|ltd|llc|plc|sarl|ltda|pte|limited|s\.a\.s|b\.v)\.?)$)/iu.test(literal);
  return names.includes(literal) || legal ? literal : '';
}

export function businessName(primary: Material, scan: Scan) {
  const org = publicSnippet(scan.organization, 120);
  if (primary.kind === '搜索摘要') return '';
  const employer = primary.platform === 'jobs' || primary.kind === '广告' ? primary.author : '';
  if (org && normName(org).length >= 3 && normName(articleText(primary) + ' ' + employer).includes(normName(org))) return org;
  return employer && normName(employer).length >= 3 ? publicSnippet(employer, 120) : '';
}

/** 查询只含已核实名称及公开工序。模型有时已把名称写进问题，避免重复前缀。 */
export function organizationQuery(name: string, query: string, language: string, identify: boolean) {
  const words = publicSnippet(query, 70);
  const lang = language.split('-')[0];
  const site: Record<string,string> = { zh:'官网', ja:'公式サイト', ko:'공식 홈페이지', fr:'site officiel', es:'sitio oficial',
    pt:'site oficial', de:'offizielle Website', id:'situs resmi', vi:'trang chính thức', th:'เว็บไซต์ทางการ' };
  if (identify) return name + ' ' + (site[lang] ?? 'official website');
  if (!words || !normName(words)) return '';
  return words.toLowerCase().includes(name.toLowerCase()) ? words : name + ' ' + words;
}

@Injectable()
export class BuyerInquiry {
  constructor(private readonly research: BuyerResearch, private readonly search: DiscoveryRequests, private readonly llm: LlmService,
    private readonly store: StoreService, private readonly leads: LeadStore, private readonly strategy: StrategyService) {}

  private target(d: Dossier, url: string, label: string, request = '', linkedBy = '') {
    const u = publicUrl(url);
    if (!u || !normDomain(url) || u.protocol !== 'https:') return;
    if (/logout|unsubscribe|sign.?up|delete|mailto:|checkout|auth|reset-password|\/admin/i.test(u.pathname)) return;
    u.hash = ''; u.search = '';
    if ((d.materials[0].kind === '首发资料' || directLink(d.materials[0])) &&
        normalizeUrl(d.materials[0].url) === normalizeUrl(u.href)) return;
    const existing = d.pages.find((p) => normalizeUrl(p.url) === normalizeUrl(u.href));
    if (existing) {
      if (linkedBy) existing.linkedBy = linkedBy;
      return;
    }
    d.pages.push({ ref: 'p' + (d.pages.length + 1), url: u.href, label: publicSnippet(label, 100), request, linkedBy });
  }

  private async permitted(c: ContactCandidate, domain: string, url: string, company: string) {
    const all = await this.leads.leads();
    if (isSuppressed({ domain, urls: [url,c.primary.url] }, suppressSetOf(all))) return false;
    if (all.some((l) => (c.lead?.lead_id === l.lead_id || domain && l.domain === domain ||
        company && l.kind === 'company' && normName(l.name) === normName(company)) &&
      (l.status === '无效' || l.suppressed || l.locked_fields.includes('contact_permission') && l.contact_permission === '仅观察'))) return false;
    return true;
  }

  private async propose(d: Dossier, scan: Scan, ctx: CaseContext, primary: Material, left: number) {
    const gap = decisionGap(d);
    const options = gap ? ['wait','stop'] : ['decide','wait','stop'];
    const offered = d.pages.filter((p) => {
      const domain = normDomain(p.url);
      if (ctx.sites.get(domain)?.blocked || ctx.policy.disabled.includes(domain) || d.actions.some((a) => a.target === p.ref)) return false;
      if (d.domain && domain.endsWith('.' + d.domain) &&
          (!linkedDepartment(d,p) || ctx.sites.get(d.domain)?.blocked || ctx.policy.disabled.includes(d.domain))) return false;
      if (!d.domain && p.linkedBy && normDomain(p.linkedBy) !== domain) return false;
      return d.actions.filter((a) => a.site?.domain === domain && a.result === '该页未能证实主体').length < 2;
    }).map((p) => ({
      ref: p.ref, label:p.label, firstParty: Boolean(d.domain && normDomain(p.url) === d.domain),
      sourceSite: d.owners?.includes(d.company) && normDomain(p.url) === normDomain(primary.url),
      contact: linkedDepartment(d,p) || isBusinessSection(new URL(p.url).pathname + ' ' + p.label),
    }));
    // 只限制本次给模型的候选数。之前的搜索命中不能挤掉后来从官网实际找到的合作入口。
    const priority = (p: typeof offered[number]) => Number(p.firstParty || p.sourceSite === true) * 2 + Number(p.contact);
    offered.sort((a,b) => priority(b) - priority(a));
    const readable = ctx.policy.channels.filter((ch) => ['web','semantic'].includes(ch) && !ctx.policy.disabled.includes(ch));
    const searchChannels = ctx.sealedSearch ? [] : readable;
    const usable = ctx.capabilities.map((v) => ({ name: publicSnippet(v.name, 80),
      scope: publicSnippet(v.statement, 140), limits: publicSnippet(v.limits, 100) }));
    if (left > 0 && readable.length && !ctx.sites.get(normDomain(primary.url))?.blocked && !d.actions.some((s) => s.action === 'source') && canReadOriginal(d.materials[0])) {
      options.push('source');
    }
    if (!d.company && left > 0 && readable.length && d.materials[0].kind === '首发资料') options.push('identify');
    if (d.company && left > 0) {
      if (searchChannels.length) {
        if (!d.domain && !d.actions.some((a) => a.action === 'identify')) options.push('identify');
        options.push('search');
      }
      if (readable.length && offered.length) options.push('visit');
      if (readable.length && offered.slice(0,25).some((p) => p.contact)) options.push('contact');
    }
    if (!ctx.sealedSearch && left > 0 && !d.actions.some((a) => a.action === 'thread') &&
        ['reddit','reddit_comment'].includes(primary.platform) && ctx.policy.channels.includes('thread')) options.push('thread');
    const publicData = {
      options, left, searchChannels, capabilities: usable, company: publicSnippet(d.company, 120), source: scan.kind, operation: publicSnippet(scan.operation),
      language: primary.language, constraints: publicSnippet(scan.constraint), current: publicSnippet(scan.current),
      trigger: publicSnippet(scan.trigger), gap: publicSnippet(scan.gap),
      facts: d.materials.map((m) => {
        // 同文转载和联系页已核过用途，不再把整份正文送进每个步骤。原文仍保留用于复核。
        const duplicate = m.ref !== 'm1' && m.kind !== '楼主补充' && sameOrigin(d.materials[0],m);
        const brief = duplicate || m.ref !== 'm1' && ['商务联系页','搜索摘要','目录','资料'].includes(m.kind);
        return { ref: m.ref, title: publicSnippet(m.title,160), text: publicSnippet(m.text,brief ? 180 : 1250),
          kind: m.kind, published: m.publishedAt, self: Boolean(primary.author && primary.author === m.author),
          firstParty: !!d.domain && m.platform === 'company' && normDomain(m.url) === d.domain, linked:linkedActivity(m,d.domain), duplicate };
      }),
      pages: offered.slice(0,25), websiteConfirmed: Boolean(d.domain), organizations: d.organizations ?? [],
      channels: d.routes.map((r) => r.kind),
      verification: { primary:d.primaryCheck, gap },
      history: d.actions.map((s) => ({ action: s.action, target: s.target, channel: s.channel, query: s.query,
        question: publicSnippet(s.question, 150), result: publicSnippet(s.result), refs: s.refs })),
    };
    const response = await this.llm.object(Action, ctx.action, JSON.stringify(publicData),
      { task: 'buyer_action', tier: 'heavy', maxOutputTokens: 3600, timeoutMs: 120000, deadlineMs: ctx.deadlineMs,
        beforeRequest: ctx.beforeRequest });
    const directive = response.value;
    const chosen = offered.slice(0,25).find((p) => p.ref === directive.ref);
    const permittedRef = directive.action === 'contact' ? chosen?.contact === true :
      directive.action !== 'visit' || Boolean(chosen);
    return { directive, model: response.usage.model, seq: response.seq, available: options.includes(directive.action) && permittedRef };
  }

  private async act(c: Investigation, d: Dossier, a: Directive, ctx: CaseContext, now: Date, step: RecordStep, attempt: string) {
    const latest = (await this.strategy.pinned()).strategy.discovery!;
    if (a.action === 'source') {
      const original = c.primary;
      const domain = normDomain(original.url);
      if (!canReadOriginal(original) || latest.disabled.includes(domain) || ctx.sites.get(domain)?.blocked ||
        !ctx.policy.channels.some((ch) => ['web','semantic'].includes(ch) && latest.channels.includes(ch) && !latest.disabled.includes(ch))) {
        return '读取原始业务页面未获准';
      }
      if (!await this.permitted(c, domain, original.url, d.company)) {
        d.outcome = 'stop'; d.reason = '主体已限制联系'; return d.reason;
      }
      step.site = { domain, target: urlHash(original.url), reused: false };
      timeLeft(ctx.deadlineMs);
      const page = await this.research.original(original,new Date());
      step.site.content = page.material.independentKey;
      step.site.fetchedAt = page.material.fetchedAt;
      d.materials[0] = page.material;
      if (page.noPitch) {
        d.routes.length = 0; d.outcome = 'stop'; d.reason = '首发页面明确拒绝推介'; return d.reason;
      }
      d.organizations = page.organizations;
      d.owners = page.owners;
      d.sourceRoutes = page.sourceRoutes;
      d.primaryCheck = page.material.publishedAt ? '已核实首发正文与日期' : '已核实首发正文，日期待核';
      if (page.owners.length) {
        mergeRoutes(d,[]);
        if (d.routes.length) {
          step.site.verified = true;
          step.site.routes = d.routes.map((r) => r.kind);
          step.site.purposeCheck = '首发页与已核官网及经营组织一致，已验证渠道用途';
        }
        this.target(d, 'https://' + domain + '/', '首发站点首页');
        for (const [url,label] of page.links) this.target(d,url,label,'',page.material.url);
      }
      step.refs.push('m1');
      return '已打开首发正文，请核对实际经营方与发布方，不能据此认定采购意图';
    }
    if (a.action === 'visit' || a.action === 'contact') {
      if (!['web','semantic'].some((ch) => ctx.policy.channels.includes(ch as SearchChannel) &&
        latest.channels.includes(ch as SearchChannel) && !latest.disabled.includes(ch))) return '网页访问未获准';
      const t = d.pages.find((p) => p.ref === a.ref);
      step.target = a.ref;
      if (!t || (a.action === 'contact' && !linkedDepartment(d,t) &&
          !isBusinessSection(new URL(t.url).pathname + ' ' + t.label))) return '没有可核对的页面编号';
      const delegated = linkedDepartment(d,t);
      if (latest.disabled.includes(normDomain(t.url)) || ctx.sites.get(normDomain(t.url))?.blocked ||
          delegated && (latest.disabled.includes(d.domain) || ctx.sites.get(d.domain)?.blocked)) return '该站点本轮不允许再访问';
      if (!await this.permitted(c, normDomain(t.url), t.url, d.company)) {
        d.outcome = 'stop'; d.reason = '主体已限制联系'; return d.reason;
      }
      step.request = t.request || 'site:' + urlHash(t.url);
      const key = [normName(d.company), d.domain, normalizeUrl(t.url), delegated ? t.linkedBy : ''].join('|');
      const earlier = ctx.pageReads.get(key);
      step.site = { domain: normDomain(t.url), target: urlHash(t.url), reused: Boolean(earlier) };
      if (!earlier) timeLeft(ctx.deadlineMs);
      const response = earlier ?? this.research.inspect(t.url, d.company, d.domain, new Date(), delegated ? t.linkedBy : '');
      if (!earlier) ctx.pageReads.set(key, response);
      const page = await response.catch((error) => {
        ctx.pageReads.delete(key);
        throw error;
      });
      step.site.content = page.material.independentKey;
      step.site.fetchedAt = page.material.fetchedAt;
      step.site.verified = page.verified;
      step.site.routes = page.routes.map((r) => r.kind);
      step.site.purposeCheck = page.purposeCheck;
      if (page.noPitch && page.verified) {
        d.routes.length = 0; d.outcome = 'stop'; d.reason = '页面明确拒绝推介'; return d.reason;
      }
      const m = { ...page.material };
      m.run = t.request || ctx.runId; m.sourceId = c.primary.sourceId;
      if (normalizeUrl(m.url) === normalizeUrl(c.primary.url)) {
        if (directLink(c.primary) || d.materials[0].kind === '首发资料') return '回到已读原文，不作独立材料';
        d.materials[0] = { ...m, ref: 'm1', origin: c.primary.origin, sourceId: c.primary.sourceId,
          run: c.primary.run, query: c.primary.query,
          publishedAt: m.publishedAt || (c.primary.kind === '搜索摘要' ? null : c.primary.publishedAt) };
        step.refs.push('m1');
      } else if (!d.materials.some((r) => urlHash(r.url) === urlHash(m.url))) {
        m.ref = 'm' + (d.materials.length + 1); d.materials.push(m); step.refs.push(m.ref);
      }
      if (page.verified) {
        d.domain = page.domain;
        for (const [url, label] of page.links) this.target(d, url, label, t.request, page.material.url);
        const before = d.routes.length;
        mergeRoutes(d,page.routes);
        if (d.routes.slice(before).some((r) => r.source === d.materials[0].url)) {
          return '官网与已读首发页的经营组织一致，启用首发页已核实的商务入口';
        }
      }
      return page.verified ? '已核实主体网页，' + page.purposeCheck + '，合宜入口数 ' + page.routes.length : '第三方页面，仅供核实事件';
    }
    if (a.action === 'identify' && !d.company) {
      const candidate = originalOperator(d.materials[0], d.organizations ?? [], a.organization, a.roleQuote);
      if (!candidate) return '经营组织缺少可定位的首发原话，不能反查个人';
      if (!await this.permitted(c, '', c.primary.url, candidate)) {
        d.outcome = 'stop'; d.reason = '组织受到人工限制'; return d.reason;
      }
      d.company = candidate;
      step.refs.push('m1');
      if (d.owners?.includes(candidate) && d.pages.length) {
        return '首发页已声明同域组织并提供站内链接，可直接回访。仍须另页核实主体和独立事实';
      }
    }
    // 断点恢复可能读到上一次的计划。补证的下游只能就地核实，不再派生一轮新搜索。
    if (ctx.sealedSearch) return '本次只核实已知来源，不能发起更多检索';
    const thread = a.action === 'thread';
    const channel: SearchChannel = thread ? 'thread' : a.channel ?? (ctx.policy.channels.includes('web') && !latest.disabled.includes('web') ? 'web' : 'semantic');
    step.channel = channel;
    const target = thread ? new URL(c.primary.url).pathname.match(/\/comments\/([a-z0-9]+)/i)?.[1] :
      channel === 'semantic' && a.siteOnly && d.domain ? d.domain : '';
    if (a.siteOnly && (!target || channel !== 'semantic')) return '站内核实需要已确认官网和获准的语义查询';
    const language = a.language ?? (/^[a-z]{2,3}(-[a-zA-Z]{2,4})?$/.test(c.primary.language) ? c.primary.language : 'en');
    const term = thread ? 'post comments' : organizationQuery(d.company, a.query, language, a.action === 'identify');
    const spec = parsePath({ channel, target, term, language,
      market: a.market ?? (/^[A-Z]{2}$/.test(c.lead?.country ?? '') ? c.lead!.country : 'US'), sort: 'relevance', days: 30, pages: 1,
      question: a.question || '核实业务事实', stop: '没有新事实', parent: c.primary.sourceId });
    if (!spec || !d.company && !thread || !ctx.policy.channels.includes(channel)) return '没有获准的检索操作';
    step.query = spec.term;
    const result = await this.search.page({ spec, version: ctx.version, end: now, day: bjDate(now), page: 1, cursor: '',
      type: 'inquiry', task: ctx.runId, subject: normName(d.company) || c.subject, parentAttempt: attempt,
      parentFollowup: !!c.followup, deadlineMs: ctx.deadlineMs, intakeScope: ctx.intake?.scope });
    step.request = result.id;
    step.reused = !result.issued;
    if (result.outcome === 'unavailable') { d.temporary = true; return '来源暂时不可用'; }
    const found = await this.search.mentions(result);
    if (thread) {
      const owner = c.primary.author;
      const self = found.filter((m) => owner && m.author === owner && m.parent_id === target);
      for (const m of self.slice(0, 4)) {
        if (!publicUrl(m.url) || !m.published_at.getTime() || d.materials.some((v) => v.url === m.url)) continue;
        const ref = 'm' + (d.materials.length + 1);
        d.materials.push({ ref, origin: m.platform + ':' + m.external_id, url: m.url, author: owner, kind: '楼主补充', title: '',
          platform: m.platform, sourceId: m.source_id, run: m.source_run, language: m.lang, text: m.text.slice(0, 1500),
          query: term, publishedAt: m.published_at.toISOString(), fetchedAt: now.toISOString(), independentKey: c.primary.independentKey });
        step.refs.push(ref);
      }
      return '核对同一讨论中的本人补充 ' + step.refs.length + ' 条';
    }
    const key = normName(d.company);
    const before = d.pages.length;
    for (const m of found) {
      const { domain } = extractDiscoveredCompanyLinks({ results: [{ link: m.url, snippet: m.text, title: m.title }] });
      if (!domain || !key || (domain !== d.domain && !normName(m.title + ' ' + m.text + ' ' + domain.split('.')[0]).includes(key))) continue;
      this.target(d, 'https://' + domain + '/', m.title + ' 企业首页', result.id);
      this.target(d, m.url, m.title + ' ' + m.text.slice(0, 45), result.id);
    }
    return d.pages.length === before ? '没有新的可回访入口，已有页面仍可核验' :
      '新取得可回访入口 ' + (d.pages.length - before) + ' 个，搜索摘要不作证据';
  }

  async investigate(c: Investigation, scan: Scan, related: Material[], evidence: LeadEvidence[], ctx: CaseContext, key: string): Promise<Dossier> {
    const now = new Date();
    ctx = { ...ctx, deadlineMs: Math.min(ctx.deadlineMs ?? Infinity, now.getTime() + ctx.policy.maxSeconds * 1000) };
    timeLeft(ctx.deadlineMs);
    const checkpoint = await this.store.getState<{ dossier: Dossier; signatures: string[]; reads: number } | null>('discovery_progress', key, null);
    const d: Dossier = checkpoint?.dossier ?? { ...await this.research.investigate(c, related, evidence, now),
      company: c.lead?.kind === 'company' ? c.lead.name : businessName(c.primary, scan), domain: c.nameMatch ? '' : c.lead?.domain ?? '',
      actions: [], pages: [], reason: '', outcome: 'wait', retryAt: retry(), temporary: false };
    if (d.reason) {
      const gap = d.outcome === 'decide' && decisionGap(d);
      return gap ? { ...d, outcome:'wait', reason:gap, retryAt:retry() } : d;
    }
    if (d.company && !checkpoint) {
      const domain = d.domain || c.primary.companyDomain || c.lead?.domain || '';
      if (domain) this.target(d, 'https://' + domain + '/', '企业首页');
      if (c.primary.platform === 'web' && c.primary.kind !== '搜索摘要' && !directLink(c.primary)) this.target(d, c.primary.url, '初始页面 ' + c.primary.title);
      for (const info of c.lead?.business_contacts ?? []) this.target(d, info.url, '合作入口 ' + info.kind);
    }
    const seen = new Set<string>(checkpoint?.signatures);
    const policy = ctx.policy;
    let reads = checkpoint?.reads ?? 0;
    // 首次模型请求即使遇到限流，仍保留已读项目页结果，恢复时无需再次访问。
    if (!checkpoint && d.primaryCheck) await this.store.setState('discovery_progress',key,{ dossier:d, signatures:[], reads });
    for (let i = d.actions.length; i <= policy.maxActions; i++) {
      timeLeft(ctx.deadlineMs);
      const available = Math.max(0, Math.min(policy.maxActions - i, policy.perCompany - reads));
      const stepKey = key + ':' + i;
      const proposed = await this.store.getState<Awaited<ReturnType<BuyerInquiry['propose']>> | null>('discovery_action_plan', stepKey, null);
      const plan = proposed ?? await this.propose(d, scan, ctx, c.primary, available);
      if (!proposed) await this.store.setState('discovery_action_plan', stepKey, plan);
      timeLeft(ctx.deadlineMs);
      const a = plan.directive;
      const step: RecordStep = { action: a.action, question: a.question, reason: a.reason, result: '', hypothesis: a.hypothesis,
        against: a.against, refs: [], task: ctx.runId, model: plan.model, seq: plan.seq };
      if (!i && d.primaryCheck) step.primaryCheck = d.primaryCheck;
      const signature = a.action === 'contact' || a.action === 'visit' ? 'visit:' + a.ref :
        [a.action, a.channel ?? '', Number(a.siteOnly), a.action === 'search' ? a.query.trim().toLowerCase() : ''].join('|');
      const gap = a.action === 'decide' && decisionGap(d);
      if (gap) {
        d.outcome = 'wait'; d.reason = gap; d.retryAt = retry(); step.result = gap;
      } else if (!plan.available || seen.has(signature) || i === policy.maxActions && !['decide','wait','stop'].includes(a.action)) {
        d.reason = '动作不可执行、重复或超出本次深度'; step.result = d.reason;
      } else if (a.action === 'decide' || a.action === 'wait' || a.action === 'stop') {
        const support = d.materials.find((v) => v.ref === a.supportingRef);
        const primary = d.materials[0];
        const anchor = a.primaryQuote || scan.request;
        if (a.action !== 'stop') d.support = corroboration(primary,anchor,support,a.supportingQuote,d.domain);
        d.outcome = a.action; d.reason = a.reason; d.retryAt = a.action === 'wait' ? retry(a.retryDays) : '';
        step.result = a.reason;
      } else {
        seen.add(signature);
        if (++reads > policy.perCompany || !await this.permitted(c, d.domain, c.primary.url, d.company)) {
          d.reason = '本次取证额度不足或主体受限'; step.result = d.reason;
        } else {
          try {
            step.result = await this.act(c, d, a, ctx, now, step, key);
            if (step.site?.content && !ctx.sites.get(step.site.domain)?.blocked) ctx.sites.delete(step.site.domain);
          }
          catch (err) {
            if (err instanceof DispatchDeadline) throw err;
            step.result = err instanceof SearchBlocked ? err.message : step.site ?
              trackSiteFailure(ctx.sites, step.site.domain, err) : '暂未取得可核实的证据';
            d.temporary = true;
          }
        }
      }
      d.actions.push(step);
      d.checks.push(step.result);
      await this.store.setState('discovery_action', stepKey, step);
      await this.store.setState('discovery_progress', key, { dossier: d, signatures: [...seen], reads });
      if (d.reason) break;
    }
    return d;
  }

  /** 评论只在本人原话仍存在且父帖允许回复时交付。找不到目标楼层先保留待核，不能推断已撤文。 */
  async verifyPost(m: Material, ctx: CaseContext & { day: string }): Promise<PostCheck> {
    if (m.platform !== 'reddit_comment') return this.research.checkPost(m, ctx.day, ctx.deadlineMs);
    const u = publicUrl(m.url);
    const parent = u?.pathname.match(/^\/r\/[a-z0-9_]+\/comments\/([a-z0-9]+)\//i);
    if (!u || !parent || !ctx.policy.channels.includes('thread')) throw new Error('缺少获准的讨论核验路径');
    const spec = parsePath({ channel: 'thread', target: parent[1], term: 'post comments', language: 'en',
      market: 'US', sort: 'relevance', days: 30, pages: 1, question: '原始评论是否仍允许回复', stop: '找不到本人原话' });
    if (!spec) throw new Error('讨论编号无效');
    const page = await this.search.page({ spec, version: ctx.version, end: new Date(), day: ctx.day,
      page: 1, cursor: '', type: 'inquiry', task: ctx.runId, subject: subjectKey(m),
      parentAttempt: 'verify:' + sha1(m.origin), parentFollowup: true, deadlineMs: ctx.deadlineMs, intakeScope: ctx.intake?.scope });
    const item = page.comments?.[m.origin];
    if (!item || item.hash !== sha1(m.text.normalize('NFKC').replace(/\s+/gu,' ').trim())) throw new Error('目标评论暂无法核实');
    const root = await this.research.checkPost({ ...m, platform: 'reddit', origin: 'reddit:t3_' + parent[1],
      title: '', text: '', url: u.origin + parent[0], publishedAt: null }, ctx.day, ctx.deadlineMs);
    return { run: page.run, parentRun: root.run, endpoint: '/reddit.post_comments', at: root.at, bodyHash: item.hash,
      post: root.post && { ...m, publishedAt: item.published ?? m.publishedAt, fetchedAt: root.at } };
  }

  /** 已有档案仅追加从未见过的证据，不把自动推断写入人工字段。 */
  async attach(c: ContactCandidate, d: Dossier, task: string): Promise<boolean> {
    if (!d.domain || !d.company || !d.routes.some((r) => r.kind === 'form' || r.kind === 'email')) return false;
    const all = await this.leads.leads();
    if (isSuppressed({ domain: d.domain, urls: d.materials.map((m) => m.url) }, suppressSetOf(all))) return false;
    const matches = all.filter((l) => !l.merged_into && l.kind === 'company' && l.domain === d.domain);
    if (matches.length > 1 || c.lead && matches.some((v) => v.lead_id !== c.lead?.lead_id)) return false;
    const stamp = chDateTime(new Date());
    const contacts: BusinessContact[] = d.routes.filter((r) => r.kind === 'email' || r.kind === 'form')
      .map((r) => ({ kind: r.kind === 'email' ? '商务邮箱' : '合作表单', value: r.url.replace(/^mailto:/,''), url: r.source }));
    let lead: Lead | undefined = matches[0] ?? (c.lead && all.find((v) => v.lead_id === c.lead!.lead_id));
    if (c.lead && !lead) return false;
    if (lead && (!lead.domain || lead.contact_permission !== '商务联系')) {
      if (normName(lead.name) !== normName(d.company) || lead.contact_permission === '公开回复') return false;
      lead = await this.leads.verifyBusiness(lead, d.domain, contacts);
      if (!lead) return false;
    }
    if (!lead) {
      const id = 'ld_' + sha1(d.domain).slice(0, 24);
      if (all.some((l) => l.lead_id === id || l.kind === 'company' && normName(l.name) === normName(d.company))) return false;
      lead = { ...blankLead(id, stamp), name: d.company, domain: d.domain, kind: 'company', user_type: 'b2b',
        contact_permission: '商务联系', language: c.primary.language, business_contacts: contacts };
      await this.leads.saveLeads([lead]);
      await this.leads.addEvents([{ lead_id: id, action: 'created', from_status: '', to_status: lead.status, invalid_reason: '',
        note: '公开企业身份和合作渠道核验', actor: task }]);
    }
    if (lead.merged_into || lead.suppressed || lead.status === '无效' || lead.contact_permission !== '商务联系') return false;
    const existing = new Set((await this.leads.evidence([lead.lead_id])).map((m) => m.url_hash));
    const fresh = d.materials.filter((m) => m.ref === 'm1' || m.platform === 'company').filter((m) => !existing.has(urlHash(m.url)));
    if (fresh.length) {
      const leadId = lead.lead_id;
      await this.leads.saveEvidence(fresh.map((m) => ({ lead_id: leadId, kind: m.kind, signal: jobOnly(m) ? '招聘' : '画像匹配',
        source_label: m.platform === 'company' ? '官方' : m.kind === '广告' ? '官方广告' : '用户自述',
        url: m.url, url_hash: urlHash(m.url), mention_id: m.ref === 'm1' ? m.origin : '', excerpt: m.ref === 'm1' ? '' : m.text,
        language: m.language, observed_at: m.publishedAt ? chDateTime(new Date(m.publishedAt)) : null, title: m.title,
        added_by: '', irrelevant: false, updated_at: stamp })));
      await this.leads.addEvents([{ lead_id: lead.lead_id, action: 'evidence', from_status: lead.status, to_status: lead.status,
        invalid_reason: '', note: '新增调查证据 ' + fresh.length, actor: task }]);
    }
    c.lead = lead; c.subject = subjectKey(c.primary, lead);
    return true;
  }
}
