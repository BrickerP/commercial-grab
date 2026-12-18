import type { Capability, ContactProof, ContactRoute, Lead, RequestStrength } from '@medo-radar/shared';
import { z } from 'zod';
import { isIP } from 'node:net';
import { isPrivateAddress } from '../common/safe-fetch';
import { sha1 } from '../common/util';
import { REDDIT_CLOSED } from '../mentions/normalize';
import { normalizeForPrefilter } from '../labeling/prefilter-v2';
import { publicText } from '../discovery/paths';
import { normalizeUrl, normName, normDomain, parseBusinessUrl } from './lead-rules';

export const OPPORTUNITY_KINDS = ['software', 'pain', 'partner', 'service', 'watch', 'exclude'] as const;
export const TOPICS = ['ads', 'catalog', 'localization', 'presenter', 'live', 'interactive', 'api'] as const;
export type ProjectKind = (typeof OPPORTUNITY_KINDS)[number];
const string = (n: number) => z.string().trim().max(n);
export const ScanBatch = z.object({
  items: z.array(z.object({
    id: string(12), kind: z.enum(OPPORTUNITY_KINDS), organization: string(180).default(''),
    request: string(600).default(''), reason: string(320),
    operation: string(300).default(''), constraint: string(220).default(''), scale: string(180).default(''),
    current: string(220).default(''), gap: string(220).default(''), trigger: string(220).default(''),
    evidenceOnly: z.boolean().optional(),
  }).catch({ id: '', kind: 'exclude', organization: '', request: '', reason: '', operation: '', constraint: '', scale: '', current: '', gap: '', trigger: '' })),
});
export type Scan = z.infer<typeof ScanBatch>['items'][number];
export const ReviewBatch = z.object({
  decision: string(500),
  opportunities: z.array(z.object({
    kind: z.enum(OPPORTUNITY_KINDS), topic: z.enum(TOPICS), project: string(100),
    existingId: string(80).default(''), direct: z.boolean(), blocked: string(300).default(''),
    who: string(140), region: string(60).default(''), headline: string(130), context: string(450),
    angle: string(240), unknown: string(240), deadline: string(10).default(''), trigger: string(600),
    hypothesis: string(300).optional(), experiment: string(250).optional(), exit: string(200).optional(),
    intentQuote: string(300).optional(),
    route: string(12), opening: string(1250), openingZh: string(900), capabilityIds: z.array(string(120)).max(6),
    facts: z.array(z.object({
      ref: string(12), quote: string(600), fact: string(260),
      role: z.enum(['request', 'operation', 'identity', 'constraint']),
    })).max(6),
  })).max(4),
});
export type Proposal = z.infer<typeof ReviewBatch>['opportunities'][number];

export type Material = {
  ref: string; url: string; title: string; text: string; author: string; language: string; companyDomain?: string;
  publishedAt: string | null; fetchedAt: string; sourceId: string; run: string; query: string;
  platform: string; kind: string; origin: string; independentKey: string;
  /** 仅由服务端根据有效档案关联或已核官网明确给出的链接填入。 */
  attributedTo?: string;
};
export type ContactCandidate = {
  primary: Material; score: number; lead?: Lead; subject: string; nameMatch?: boolean;
};
export type RouteOption = ContactRoute & { ref: string };
export type ReviewInput = {
  materials: Material[]; routes: RouteOption[]; capabilities: Capability[];
  subject: string; now: Date; lead?: Lead;
  /** 服务端调查已核实的经营官网；不等同于已有可用商务入口或商务联系许可。 */
  domain?: string;
};
export type Approved = {
  proposal: Proposal; route: ContactRoute; evidence: ContactProof[]; expiresAt: string;
};
export type CommercialApproval = { proposal: Proposal; evidence: ContactProof[]; expiresAt: string };

const DAY = 86400_000;
export const ACTIVE_DAYS = 30;
/** 只从采集方明确提供的状态识别不可回复、下架或转发。 */
export const unavailableSql = (db: string) => `author IN ('[deleted]', '[removed]') OR text IN ('[deleted]', '[removed]')
  OR match(lowerUTF8(substringUTF8(raw,1,6000)), '"(locked|archived|is_removed|comments_disabled|isretweet|reposted)" *: *true')
  OR (platform IN ('reddit','reddit_comment') AND if(platform='reddit',replaceRegexpOne(external_id,'^t3_',''),parent_id)
    IN (SELECT key FROM ${db}.state FINAL WHERE scope='${REDDIT_CLOSED}' AND updated_at>=now()-INTERVAL ${ACTIVE_DAYS} DAY))`;
export const compactText = (s: string) => s.normalize('NFKC').replace(/\s+/gu, ' ').trim();
const surface = /(?:video|vídeo|film|clips?|reels?|livestream|live (?:shopping|selling|host|commerce)|tiktok|ugc\b|avatar|dubb|voice.?over|lip.?sync|subtitle|locali[sz]|creative (?:team|testing|production|variation|asset)|ad (?:variation|creative|fatigue)|kiosk|wayfinding|concierge|guided tour|receptionist|product listing|virtual (?:host|presenter|assistant|agent)|shopee|lazada|heygen|synthesia|tavus|wizstar|creatify|veo\b|kling\b|runway|dublagem|doblaje|anuncios|criativos|配音|改版|短剧|短劇|广告|廣告|视频|数字人|虛擬|數位人|商品图|圖生|影片|直播|導覽|讲解|口播|字幕|動画|映像|吹き替え|接客|アバター|ไลฟ์|วิดีโอ|โฆษณา|ผู้ช่วย|phim|quang cao|ban hang|san pham|jualan|siaran langsung|iklan|pelatihan)/iu;
const ask = /(?:\b(?:looking for|looking to|can (?:anyone|somebody)|does anyone|which tools?|how (?:can|do|to)|any (?:ideas|tips|suggestions|advice)|recommend(?:ations?)?|help|seeking|switch(?:ing)? (?:from|to)|alternative(?:s)?|replac(?:e|ing)|need(?:ing)?|require(?:d|ments?)?|quotation|rfp|rfq|tender|request for|vendor|paid trial|white.?label|pricing|budget|per minute|too expensive|not converting|no sales?|can.t|struggl\w*|having (?:issues?|trouble)|frustrat\w*|desperat\w*|bottleneck|workaround|our team|we (?:produce|run|create|make|have|manage|currently)|we.re (?:an?|building)|butuh|cari|mencari|perlu|tim (?:doi tac|don vi|nha cung cap)|can thue|can tim|can tu van|xin hoi|moi thau|buscamos|necesito|solicitud|presupuesto|alternativa|precisamos|procuro|procuramos|orcamento|contratacao)\b|推荐|推薦|替代|切换|尋找|寻找|採購|采购|求助|请问|請問|需求|招标|報價|报价|切り替え|乗り換え|探して|募集|相談|見積|導入|検討|困って|必要|หาเอเจนซี่|ต้องการ|แนะนำ|หาผู้|กำลังหา|จัดซื้อ)/iu;
// 购买者自述和正在求助的措辞优先于只提报价、工具名的新闻和清单。
const firstParty = /(?:\b(?:my|our|i|we|i'm|we're|kami|saya|kita|meu|minha|nosso|nossa|eu|nuestro|nuestra|mi|minh|ben minh|chung toi|toi|em can|our team)\b|我們|我们|我司|团队|團隊|弊社|当社|自社|探して|หมู่เรา|ของเรา|กำลังหา)/iu;
const question = /(?:[?？]|looking (?:for|to)|need help|any recommendations|who can|can anyone|request for (?:proposals?|quotation)|tìm đối tác|tim doi tac|butuh (?:bantuan|saran|vendor)|procuramos|buscamos|求助|请问|請問|求推荐|徵求|募集|見積|探して|相談|ขอคำแนะนำ)/iu;
const hiring = /(?:\b(?:hiring|vacan(?:cy|cies)|job opening|apply now|lowongan|recruiting|tuyen dung|vagas|recrutamento)\b|招聘|徵才|招募|求人|採用情報|รับสมัคร)/iu;
const closed = /(?:applications? (?:are )?closed|no longer accepting|position (?:is )?filled|project (?:is )?(?:closed|cancelled)|no (?:generative )?ai (?:tools|allowed)|do not (?:contact|use (?:any )?ai)|ai (?:is )?(?:not allowed|prohibited)|已截标|已结束|已結束|禁止使用.{0,5}(?:ai|生成式)|募集終了|生成ai.{0,8}(?:禁止|不可)|proibido (?:usar )?ia)/iu;
const seller = /(?:^|\s)(?:i will (?:create|make|edit)|i offer|my services|for hire|available for work|use (?:my|our) (?:promo|referral)|use (?:code|coupon)|affiliate disclosure|sponsored post|join my course|dm me for (?:a )?free|接单中|承接各类|我司提供)/iu;

// direct=true 只说明原文渠道适合直接回复，不说明对方已经明确提出选型、合作或采购请求。
// 以下只按原文的请求语气给销售展示分层；不改变商业资格，也不因语气降级删除原文。
const explicitRequest = /\b(?:any (?:recommendations?|suggestions?|ideas|advice|tools?|one)|recommend(?:ations?)?|suggest(?:ions?)?|looking (?:for|to)|searching for|seeking|need(?:ing)?(?: help| advice| a| an| some| a new| an alternative)?|would (?:love|like|appreciate)|interested in|where (?:can|do)|how (?:can|do|to)|which (?:one|tool|platform|software|provider|plan|package)|what (?:tool|platform|software)|who can|can (?:anyone|someone|you)|does anyone|is there (?:a|an|any)|help me|alternative(?:s)?|switch(?:ing)? (?:from|to)|migrat(?:e|ing)|replace(?:ment|s)? for|best\b.*\bfor)\b|求助|求推荐|请问|請問|推荐|推薦|有没有|有沒有|哪个|哪個|哪款|哪档|哪檔|哪家|怎么|怎麼|如何|想找|寻找|尋找|需要.{0,12}(?:帮助|幫助|建议|建議|工具|方案|供应商)|替代|切换|切換|选型|選型|求教|求解|想知道|想了解|想选|想選|不知.{0,8}(?:哪|怎么|如何|是否)|探して|探している|おすすめ|お勧め|教えて|相談|見積|乗り換え|切り替え|導入を検討|必要|どの|どれ|ありませんか|困って|butuh|cari|mencari|rekomendasi|saran|gimana|bagaimana|ingin|buscamos|buscando|necesito|necesitamos|recomiendan|recomendaciones?|alternativa|qual|qué herramienta|preciso|procuro|procuramos|recomendação|recomendacao/iu;
const complaintSignal = /\b(?:too expensive|expensive|costs? too much|problem|issues?|bugs?|broken|doesn.t work|does not work|not working|can.t|cannot|struggl\w*|frustrat\w*|hate|annoying|poor|terrible|awful|useless|confusing|wrong|weird|inconsistent|glitch\w*|jitter\w*|lag\w*|slow|awkward|unhappy|disappointed)\b|太贵|太貴|不理想|卡顿|卡頓|僵硬|抖动|抖動|穿帮|穿幫|不像|不一致|出错|出錯|错误|錯誤|问题|問題|不行|不好用|太麻烦|麻烦|困擾|困扰|无法|無法|不能|崩溃|崩潰|吐槽|抱怨|明明|却|卻|总是|總是|一直/iu;

/** 直接渠道项目的需求强度：明确请求 > 体验/痛点反馈 > 观望信号；非直接项目返回 null。 */
export function requestStrength(p: Pick<Proposal, 'direct' | 'kind' | 'facts'> & { intentQuote?: string; trigger?: string }): RequestStrength | null {
  if (!p.direct) return null;
  // 项目已被模型判为痛点或观望时，不得因若干引文带请求措辞就升级成直接需求；保留项目，只降级展示身份和排序。
  if (p.kind === 'pain') return 'pain';
  if (p.kind === 'watch') return 'exploratory';
  const requests = (p.facts ?? []).filter((f) => f.role === 'request').map((f) => f.quote).join(' ');
  if (p.intentQuote?.trim() || explicitRequest.test(requests)) return 'explicit';
  if (complaintSignal.test(`${requests} ${p.trigger ?? ''}`)) return 'pain';
  return 'exploratory';
}

// 问涨粉、如何起号等泛运营建议，只有同时给出明确制作任务、交付限制或采购条件才考虑。
const generalAdvice = /(?:grow(?:ing)? (?:my |our |a )?(?:following|followers?|audience)|get(?:ting)? more followers|how (?:do i|to) (?:go viral|grow (?:my|our) (?:channel|account))|tips for getting started|(?:thinking (?:of|about)|considering) (?:starting|launching|opening) (?:an? |my )?|如何涨粉|怎么起号|打算开个频道|フォロワーを増や|conseguir (?:más |mais )?seguidores|menambah followers)/iu;
const activeBrief = /(?:our (?:client|customers?|campaign|store|shop)|(?:paid|free) trial|request for (?:proposal|quote)|(?:deadline|invoice|budget|switching from|replacing|reshoot|lip.?sync|dubbing|locali[sz]ation|voice.?over|product video|ad (?:versions?|variations?)|turnaround|video api|white.?label)|\d+\s*(?:skus?|clients?|brands?)\b|付费试用|交付|预算|商品演示|配音|口型|招标|納期|見積|presupuesto|orçamento)/iu;
export function hasBusinessTask(m: Material): boolean {
  const article = articleText(m);
  return !generalAdvice.test(article) || activeBrief.test(article);
}

export function publicUrl(value: string): URL | undefined {
  const url = parseBusinessUrl(value);
  if (!url || !url.hostname.includes('.') || url.port || /(?:^|\.)(?:localhost|internal|local|enrich|test|invalid)$/i.test(url.hostname)) return;
  if (/^(?:www\.)?google\.com$/i.test(url.hostname) && /^\/(?:goto|url)(?:\/|$)/i.test(url.pathname)) return;
  const ip = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(ip) && isPrivateAddress(ip)) return;
  return url;
}

function marketplaceProject(u: URL) {
  return /(?:^|\.)(?:upwork\.com|workana\.com|freelancer\.com|crowdworks\.jp|lancers\.jp|coconala\.com)$/i.test(u.hostname)
    && /\/(?:jobs?|projects?|work\/detail|public\/jobs|requests)\/[^/]+/i.test(u.pathname);
}

export function jobOnly(m: Material): boolean {
  // 采购平台的委托标题也可能写 Hiring。仅允许它接受公开项目页的申请状态核验。
  if (m.kind === '采购' && m.platform === 'web') {
    const url = publicUrl(m.url);
    if (url && marketplaceProject(url)) return false;
  }
  const title = normalizeForPrefilter(m.title).replace(/\b(?:instead of|without|avoid(?:ing)?|rather than|before|cost of|not)\s+hiring\b/gi, '');
  return m.platform === 'jobs' || m.kind === '招聘' || hiring.test(title);
}

export function articleText(m: Material): string {
  return compactText(`${m.title} ${m.text}`);
}

/** 显式拒联和来源失效独立于机械预筛。后者不能记成已调查的业务否决。 */
export function discoveryExclusion(m: Material, text = normalizeForPrefilter(articleText(m))) {
  if (!m.url) return 'missingLink';
  if (!publicUrl(m.url)) return 'invalidLink';
  if (closed.test(text)) return /do not contact/i.test(text) ? 'noContact' : 'closedOrRestricted';
  if (text.length < 6 || seller.test(text) && !ask.test(text) && !['招聘','广告','采购'].includes(m.kind)) return 'prefilter';
  return null;
}

/** 对所有原文独立找需求。这里的分数只控制先调查谁，不允许靠分数上屏。 */
export function discoveryPriority(m: Material): number {
  const text = normalizeForPrefilter(articleText(m));
  if (discoveryExclusion(m,text)) return 0;
  const context = surface.test(text);
  // 词表只调阅读顺序，业务活动即使没有询价或产品名也能进入事实提取。
  const buyer = ask.test(text) || (m.platform === 'web' && directLink(m) === 'project');
  const firsthand = firstParty.test(text);
  const asking = question.test(text);
  const specific = /pricing|alternative|quotation|rfp|paid trial|替代|見積|orcamento|presupuesto/i.test(text);
  return 1 + Number(context) + Number(buyer) * 2 + Number(asking) * 3 + Number(firsthand) * 3 + Number(specific && (asking || firsthand)) * 2;
}

export function directLink(m: Material): ContactRoute['kind'] | undefined {
  const url = publicUrl(m.url);
  if (!url || jobOnly(m)) return;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const path = url.pathname;
  // 只把形似主题帖的地址交给 HTML 核验。标题、发表时间、正文与回复控件仍须在原页上逐项确认。
  if (m.platform === 'web' && ['搜索摘要','原帖'].includes(m.kind) &&
    (/\/(?:t|thread|threads|discussion|discussions|topic|topics)\/[^/]+(?:\/\d+|\.\d+|\/?$)/i.test(path) ||
      /\/viewtopic\.php$/i.test(path) && /^\d+$/.test(url.searchParams.get('t') ?? ''))) return 'reply';
  if (/^(?:reddit\.com|old\.reddit\.com)$/.test(host) && /^\/r\/[^/]+\/comments\/[\w-]+/i.test(path)) return 'reply';
  if (/^(?:twitter\.com|x\.com|mobile\.twitter\.com)$/.test(host) && /\/status\/\d+/.test(path)) return 'reply';
  if (/(^|\.)linkedin\.com$/.test(host) && /^\/(?:posts\/[^/]+|feed\/update\/[^/]+)/.test(path)) return 'reply';
  if (/(^|\.)facebook\.com$/.test(host) && /\/(?:posts|permalink)\/|^\/(?:story|permalink)\.php/.test(path)) return 'reply';
  if (host === 'news.ycombinator.com' && path === '/item' && /^\d+$/.test(url.searchParams.get('id') || '')) return 'reply';
  if (['community.n8n.io', 'community.make.com'].includes(host) && /^\/t\/[^/]+\/\d+/.test(path)) return 'reply';
  if (marketplaceProject(url)) return 'project';
  if ((/(^|\.)tiktok\.com$/.test(host) && /\/video\/\d+/.test(path)) ||
      (/(^|\.)youtube\.com$/.test(host) && (url.searchParams.has('v') || path.startsWith('/shorts/')))) return 'reply';
}

/** 只按当事人原文中的经营和交付事实优先排序，不用赛道分配名额。 */
export function hasCommercialContext(quotes: string[]) {
  const text = normalizeForPrefilter(quotes.join(' '));
  return /(?:\b(?:my|our|own a|own an|run a|run an)\s+(?:small |online |[a-z]{2,18} |e-commerce ){0,2}(?:business|agency|clients?|shop|store|brand|campaign|customers?)\b|\b(?:i|we) (?:sell|sold|launched our|manage|operate|produce for)\b|\d+\s*(?:skus?|brands?|clients?)\b|paid (?:ads?|campaign|trial)|purchase order|request for proposals?|mi tienda|nuestros clientes|minha loja|nossos clientes|loja virtual|toko saya|kami menjual|khach hang|自社|弊社|当社|店舗|我司|公司|客户|店铺|投放|商品卡|采购|招标)/iu.test(text);
}

export function subjectKey(m: Material, lead?: Lead): string {
  if (lead?.kind === 'company' && lead.domain) return 'web:' + lead.domain;
  if (lead) return 'lead:' + lead.lead_id;
  if (['x', 'reddit', 'reddit_comment', 'hn', 'tiktok'].includes(m.platform) && m.author && !/^(?:\[deleted\]|\[removed\]|\[object Object\]|unknown|anonymous|null|undefined)$/i.test(m.author.trim())) {
    return 'author:' + sha1(`${new URL(m.url).hostname}|${m.author.toLowerCase().trim()}`);
  }
  return 'post:' + sha1(normalizeUrl(m.url));
}

export const normalProof = (text: string) => compactText(text).toLocaleLowerCase().replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
/**
 * 引文核对用的文本视图。模型读到的正文经过 publicText（联系方式、网址和账号已隐去，Markdown 链接只剩残缺的括号），引用时还常省掉
 * 强调记号、括号和表情；原文和引文按同一视图比对，否则照抄输入的引文也会判成失配（2026-12-18 回放 594 条快筛结果，
 * 失配由 111 条降到 1 条，原来能对上的引文全部仍能对上）。
 */
const quoteView = (s: string) => normalProof(publicText(s.replace(/\[([^\]\n]*)\]\([^)\s]*\)/g, '$1'))
  .replace(/[*_`~[\]()]+|\p{Extended_Pictographic}|\u{FE0F}|\u{200D}|\u{20E3}/gu, ' '));
export function includesQuote(m: Material, text: string): boolean {
  const quote = quoteView(text).replace(/[\s.,;:!?。，；：！？…]+$/u, '');
  return quote.length >= 6 && quoteView(articleText(m)).includes(quote);
}

export function sameOrigin(a: Material, b: Material): boolean {
  if (normalizeUrl(a.url) === normalizeUrl(b.url) || a.independentKey && a.independentKey === b.independentKey) return true;
  const x = normalProof(a.text), y = normalProof(b.text);
  // 同站的业务页可能共用品牌标题。缺少正文时保守去重，其他情况核对正文和引用。
  if (!x || !y) return normName(a.title) === normName(b.title);
  return x === y || Math.min(x.length,y.length) >= 120 && (x.includes(y) || y.includes(x));
}

export function linkedActivity(fact: Material, domain: string) {
  if (!domain || !publicUrl(fact.url)) return false;
  const official = (fact.platform === 'company' || fact.kind === '广告') && normDomain(fact.url) === domain;
  const attributed = fact.attributedTo === domain && (fact.platform === 'company' || Boolean(fact.publishedAt && fact.run));
  return official || attributed;
}

/** 互证按归属、原文、非重复的业务细节核验。交付标签、机构名称和联系方式本身都不算互证。 */
export function corroboration(primary: Material, anchor: string, fact: Material | undefined, quote: string, domain: string) {
  if (!domain || !primary.publishedAt || primary.kind === '搜索摘要' || !includesQuote(primary,anchor) || !fact ||
      !publicUrl(fact.url) || !includesQuote(fact,quote) || includesQuote(primary,quote) || sameOrigin(primary,fact) ||
      jobOnly(fact) || ['商务联系页','资料','LinkedIn 资料','目录','引用','搜索摘要'].includes(fact.kind)) return;
  if (!linkedActivity(fact,domain)) return;
  return { ref:fact.ref, quote, url:fact.url, at:fact.fetchedAt, origin:fact.origin, anchor };
}

export function proposalSupport(p: Pick<Proposal,'facts'>, materials: Material[], domain: string) {
  const primary = materials[0];
  const activity = p.facts.filter((f) => f.role === 'constraint' || f.role === 'operation');
  const anchor = activity.find((f) => f.ref === primary.ref)?.quote;
  if (!anchor) return;
  for (const fact of activity) {
    if (fact.ref === primary.ref) continue;
    const proof = corroboration(primary,anchor,materials.find((m) => m.ref === fact.ref),fact.quote,domain);
    if (proof) return proof;
  }
}

const unsafeCopy = /(?:https?:\/\/|www\.|mailto:|[\w.+-]+@[\w.-]+|(?:\+\d{1,3}[\s.-]?)?\d[\d -]{8,}\d|\[(?:name|company|姓名|公司)\]|\{\{[^}]+\}\})/i;
const guarantee = /(?:保证|承诺|确保)(?:能|将|可以|实现)?(?:节省|降低|提[升高]|增[长加]|减少|按时|准时|交付|降本)|\b(?:we|wizstar)\s+(?:will\s+)?guarantee\b/i;
const quantities = (s: string) => s.normalize('NFKC').replace(/[,，]/g,'').match(/\d+(?:\.\d+)?/g) ?? [];

/** 假设与试验不允许添加销售承诺。数字只能来自已引原文或核对过的能力条件。 */
export function safePlan(p: Proposal, capabilities: readonly { statement: string; limits: string }[]) {
  const text = [p.hypothesis,p.experiment,p.exit].filter(Boolean).join(' ');
  const support = new Set(quantities([...p.facts.map((f) => f.quote),
    ...capabilities.flatMap((c) => [c.statement,c.limits])].join(' ')));
  return !unsafeCopy.test(text) && !guarantee.test(text) && quantities(text).every((n) => support.has(n));
}

/** 只判断商业机会与能力匹配，不把入口是否可达当作商业不合格。 */
export function validateCommercial(p: Proposal, input: ReviewInput): CommercialApproval | string {
  const primary = input.materials[0];
  if (!['software', 'pain', 'partner'].includes(p.kind) || p.blocked.trim()) return '非当前可联系需求';
  if (primary.kind === '搜索摘要') return '尚未核实首发原文';
  if (closed.test(articleText(primary)) || seller.test(articleText(primary))) return '需求已结束、受限或来自卖方';
  if (!hasBusinessTask(primary)) return '只有泛运营咨询或起步设想';
  if (!p.who || /^(?:未知|匿名用户|待确认|待判定|unknown|n\/a)$/i.test(p.who) || !p.project || !p.headline || !p.context || !p.angle || !p.unknown || !p.opening || !p.openingZh) return '关键信息不足';
  if (p.opening.length > 450 || !/wizstar/i.test(p.opening)) return '开场白过长或没有说明身份';
  if (!includesQuote(primary, p.trigger)) return '时间或需求触发点缺少原话';
  if (!p.capabilityIds.length || !p.capabilityIds.every((id) => input.capabilities.some((c) => c.capability_id === id && !c.conflict && c.status === '官方确认'))) return '产品能力未核实';
  const facts: ContactProof[] = [];
  const events: Material[] = [];
  let request = false;
  for (const f of p.facts) {
    const m = input.materials.find((item) => item.ref === f.ref);
    if (!m || !publicUrl(m.url) || !f.fact.trim() || !includesQuote(m, f.quote)) return '引文与原文不符';
    if (f.role === 'request' && m === primary && !jobOnly(m) && !['官网', '商务联系页', '首发资料', '客户案例', 'LinkedIn 资料', '社媒主页', '资料', '广告', 'official', 'ad', '引用'].includes(m.kind)) request = true;
    if (f.role !== 'identity' && !events.some((prev) => sameOrigin(prev, m))) events.push(m);
    facts.push({ fact: f.fact, quote: f.quote, url: m.url, publishedAt: m.publishedAt, fetchedAt: m.fetchedAt });
  }
  if (!events.includes(primary)) return '缺少原始业务事件';
  if (p.intentQuote && (!p.direct || !includesQuote(primary, p.intentQuote))) return '采购意向缺少本人原话';
  const quotes = new Set(p.facts.filter((f) => f.role !== 'identity').map((f) => normalProof(f.quote)));
  if (quotes.size < 2 || !p.facts.some((f) => f.role === 'operation' || f.role === 'constraint')) return '缺少具体处境或限制';
  const direct = p.direct && !jobOnly(primary) && p.facts.some((f) => f.ref === primary.ref && f.role === 'request');
  if (p.direct && (!direct || !request)) return '缺少可核实的需求证据';
  if (!direct) {
    if (events.length < 2 || !primary.publishedAt) return '间接需求缺少独立佐证';
    if (!p.hypothesis?.trim() || !p.experiment?.trim() || !p.exit?.trim()) return '间接机会缺少验证问题或退出条件';
    const domain = input.domain || input.lead?.domain || '';
    if (!domain) return '未核实合作主体';
    if (!proposalSupport(p,input.materials,domain)) return '缺少可归属的独立业务事实';
  }
  if (p.kind === 'partner' && !direct && !input.domain && !input.lead?.domain) return '未核实合作主体';
  const words = [p.who, p.region, p.headline, p.context, p.angle, p.opening, p.openingZh, ...p.facts.map((f) => f.fact)].join(' ');
  const supported = new Set(quantities([...p.facts.map((f) => f.quote), p.trigger, primary.author].join(' ')));
  if (quantities(words).some((n) => !supported.has(n))) return '使用了证据之外的数字';
  if (unsafeCopy.test(words) || guarantee.test(p.opening + ' ' + p.openingZh)) return '展示文本包含不允许的联系方式、占位符或承诺';
  const claims = input.capabilities.filter((c) => p.capabilityIds.includes(c.capability_id) && c.status === '官方确认' && !c.conflict);
  if (!safePlan(p,claims)) return '假设或验证方式含未经核实的数字、承诺或联系方式';
  if (!primary.publishedAt) return '尚未核实事件日期';
  const date = primary.publishedAt;
  const freshness = Date.parse(date) + ACTIVE_DAYS * DAY;
  const deadline = p.deadline ? Date.parse(p.deadline + 'T23:59:59Z') : freshness;
  if (!Number.isFinite(deadline) || !Number.isFinite(freshness) || Math.min(deadline, freshness) <= input.now.getTime()) return '已过期或日期无效';
  if (p.deadline && !articleText(primary).includes(p.deadline)) return '截止日未在原文核实';
  return { proposal: p, evidence: facts, expiresAt: new Date(Math.min(freshness, deadline)).toISOString() };
}

/** 客户端打开的所有目标都由服务端选择，模型只能引用编号。 */
export function validateOpportunity(p: Proposal, input: ReviewInput): Approved | string {
  const commercial = validateCommercial(p,input);
  if (typeof commercial === 'string') return commercial;
  const primary = input.materials[0];
  const route = input.routes.find((r) => r.ref === p.route);
  const domain = input.domain || input.lead?.domain || '';
  if (!route || input.lead?.suppressed || input.lead?.status === '无效') return '缺少允许的联系入口';
  if (input.lead?.contact_permission === '仅观察' || input.lead?.locked_fields.includes('intent') && input.lead.intent === '低') return '尊重人工判断';
  if (route.kind !== 'reply' && route.kind !== 'project' && input.lead?.contact_permission !== '商务联系') return '没有商务联系许可';
  const direct = p.direct && !jobOnly(primary) && p.facts.some((f) => f.ref === primary.ref && f.role === 'request');
  if (!direct) {
    const host = publicUrl(route.source)?.hostname.replace(/^www\./, '');
    if (!host || (host !== domain && !host.endsWith('.' + domain))) return '商务入口与主体不符';
  }
  if (route.kind === 'reply' || route.kind === 'project') {
    if (!direct || route.url !== primary.url || route.kind !== directLink(primary)) return '原帖与渠道不符';
  }
  const { kind, url, source, verifiedAt } = route;
  return { ...commercial, route: { kind, url, source, verifiedAt } };
}
