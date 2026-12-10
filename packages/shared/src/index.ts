// 前后端共用的枚举、类型与校验。后端 zod 校验入参，前端拿类型。
import { z } from 'zod';
import { DATASET_IDS, type DatasetId } from './datasets';
import { CAPABILITY_DOMAINS, type SOURCE_LABELS } from './wizstar';

// ---------- 枚举 ----------
/** 信号类型：一条内容「是什么」（口径见 docs/design/core/wizstar-radar-prd.md「判定流水线与模型」）。TOPIC_KINDS 里的会归并成话题。 */
export const SIGNAL_TYPES = ['产品动作', '新品发布', '用户卡点', '用户正反馈', '推广叙事', '需求求助', '招聘采购', '平台政策', '提及 Wizstar', '其他'] as const;
export type SignalType = (typeof SIGNAL_TYPES)[number];
/** 招聘采购交给线索判定，提及 Wizstar 单独成区，都不归话题 */
export const TOPIC_KINDS = ['用户卡点', '需求求助', '用户正反馈', '产品动作', '新品发布', '推广叙事', '平台政策'] as const;
export type TopicKind = (typeof TOPIC_KINDS)[number];
/** Wizstar 自家被提到时的信号类型：这类内容进「外部提及 Wizstar」，不占要点名额。 */
export const WIZSTAR_SIGNAL: SignalType = '提及 Wizstar';
/**
 * 出处（底线规则「宣传与口碑隔离」）。official / media 可以直接陈述；ad 是竞品自己投的广告，只算宣传口径；
 * user 是个人说法，要写成「一位用户称」；promo 是推广帖，不算独立用户反馈，只有推广叙事类才收。
 */
export const SOURCE_ROLES = ['official', 'media', 'ad', 'user', 'promo'] as const;
export type SourceRole = (typeof SOURCE_ROLES)[number];
export const SOURCE_ROLE_LABEL: Record<SourceRole, (typeof SOURCE_LABELS)[number]> = { official: '官方', media: '媒体报道', ad: '官方广告', user: '用户自述', promo: '推广帖' };

/**
 * 热度分 0–6：粉丝量级（0–3）+ 互动量级（0–3），全部按数量级分档，不受单个极端值影响。
 * X 有粉丝数；Reddit / HN 没有作者粉丝数，互动量级翻倍代替。用代码算而不是让模型估，
 * 因为模型会把「内容听起来重要」和「真的有人看」混在一起。
 */
export function reachScore(platform: string, metrics: Record<string, number | string | undefined> | null | undefined): number {
  const n = (k: string) => Number(metrics?.[k] ?? 0) || 0;
  const tier = (v: number, cuts: [number, number, number]) => (v >= cuts[2] ? 3 : v >= cuts[1] ? 2 : v >= cuts[0] ? 1 : 0);
  if (platform === 'x') return tier(n('followers'), [1_000, 10_000, 100_000]) + tier(n('likes') + 2 * n('reposts') + n('replies'), [10, 100, 1_000]);
  if (platform === 'reddit' || platform === 'reddit_comment' || platform === 'hn') return 2 * tier(n('upvotes') + n('comments'), [10, 50, 200]);
  return 0;
}
/** 单人、非官方的内容要进「今日热点」，热度分至少要到这个数（例：万粉账号且有十几个互动，或帖子本身上百互动）。 */
export const HOT_MIN_REACH = 3;

/**
 * 情报价值分：决定各板块的排序，以及低于阈值的不进首页与简报（内容流里仍能查到）。
 * impact 是模型按锚点给的，其余都是代码算的硬指标，避免「模型觉得重要」一票定音。
 */
export function valueScore(x: { useful: boolean; impact: number; reach: number; people?: number; source_role?: string; module?: string; wizstar?: boolean }): number {
  if (!x.useful || x.source_role === 'promo') return 0;
  const role = x.source_role === 'official' ? 2 : x.source_role === 'media' || x.source_role === 'ad' ? 1 : 0;
  const people = Math.min(3, Math.max(0, (x.people ?? 1) - 1));
  const ours = x.module && x.module !== '其他' ? 1 : 0; // 落在 Wizstar 的某个能力域上，能直接拿去对照能力基线
  // 赛道不加权：各条赛道在首页有各自的名额（TRACK_SLOTS），用不着靠分数互相挤。只有谈到 Wizstar 自家的加分
  return Math.min(10, x.impact) + x.reach + role + people + ours + (x.wizstar ? 2 : 0);
}
/** 低于此分的不进首页与简报。单人无传播的用户帖（impact 2 + reach 0）刚好在线下。 */
export const VALUE_MIN = 4;

export const SENTIMENTS = ['positive', 'negative', 'neutral', 'mixed'] as const;
/** 模块就是能力基线的能力域：打标落到能力域上，卡片和建议的能力对照直接按它找能力。 */
export const MODULES = CAPABILITY_DOMAINS;
export const TOPIC_STATUS = ['待评估', '已确认', '已排期', '已上线', '不做'] as const;
export const LABEL_OVERRIDE_FIELDS = ['relevant', 'useful', 'brand', 'sentiment', 'signal_type', 'module', 'topic', 'source_role', 'track'] as const;
/**
 * ugc_ 开头的三类属于营销爆款数据集：主题搜索（params.platform + query）、对标账号（platform + handle）、竞品广告（network + page_id / domain）。
 * opp_search 属于机会帖数据集：一个 Reddit 版块（params.subreddit）× 几个搜索短语（queries，| 分隔），版规口径写在 reply_policy。
 */
export const SOURCE_TYPES = ['x_search', 'x_account', 'reddit_subreddit', 'reddit_keyword', 'hn_query', 'feed', 'changelog', 'producthunt', 'ugc_search', 'ugc_creator', 'ugc_ads', 'opp_search'] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];
/**
 * 行业博主：个人账号，不是产品官号。类型仍是 x_account（抓取方式一样），但 id 以 x_blogger- 开头：
 * 打标认「官方来源」看的是 id 前缀 x_account，博主不能被当成官方；参数里 kind = blogger，group 是名册分组。
 */
export const BLOGGER_ID_PREFIX = 'x_blogger-';
export const isBloggerSource = (s: { id?: string; params?: Record<string, string> }): boolean => String(s.id ?? '').startsWith(BLOGGER_ID_PREFIX) || s.params?.kind === 'blogger';
export const STRATEGY_KEYS = ['products', 'sources', 'budget', 'prompts'] as const;
export type StrategyKey = (typeof STRATEGY_KEYS)[number];
export const PROMPT_NAMES = ['enrich', 'cluster', 'consolidate', 'merge_check', 'digest', 'weekly', 'review', 'audit', 'ugc_label', 'opp_judge', 'lead_judge', 'cards', 'suggest', 'capability_diff'] as const;
export const TASK_KINDS = ['collect_hourly', 'collect_daily', 'collect_reddit', 'label', 'cluster', 'consolidate', 'digest', 'weekly_digest', 'weekly_report', 'review', 'audit', 'source_state', 'seed_defaults', 'recluster', 'source_test', 'pipeline',
  'ugc_collect', 'ugc_snapshot', 'ugc_label', 'ugc_creators', 'ugc_picks', 'opp_collect', 'opp_judge',
  'collect_community', 'lead_judge', 'lead_merge', 'cards', 'suggest', 'capability_diff', 'backup', 'backfill'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
/**
 * 任务属于哪个数据集：模型费用按它记到 usage.dataset。'' = 平台级任务（重算信源状态、补出厂名单、试抓），不调模型。
 * 新数据集的任务另起种类，不复用这些：这些任务的逻辑只针对产品情报。
 */
export const TASK_DATASET: Record<TaskKind, DatasetId | ''> = {
  collect_hourly: 'product_intel', collect_daily: 'product_intel', collect_reddit: 'product_intel', label: 'product_intel', cluster: 'product_intel', consolidate: 'product_intel',
  digest: 'product_intel', weekly_digest: 'product_intel', weekly_report: 'product_intel', review: 'product_intel', audit: 'product_intel', recluster: 'product_intel', pipeline: 'product_intel',
  source_state: '', seed_defaults: '', source_test: '',
  ugc_collect: 'marketing_ugc', ugc_snapshot: 'marketing_ugc', ugc_label: 'marketing_ugc', ugc_creators: 'marketing_ugc', ugc_picks: 'marketing_ugc',
  opp_collect: 'opportunities', opp_judge: 'opportunities',
  collect_community: 'product_intel', lead_judge: 'leads', lead_merge: 'leads', cards: 'product_intel', suggest: 'product_suggestions', capability_diff: 'product_intel', backup: '', backfill: '',
};
/** 提示词文件名（apps/api/prompts/<file>.md）。改版本只改这里：打标的重洗游标 PROMPT_VERSION 由它派生。 */
export const PROMPT_FILES: Record<(typeof PROMPT_NAMES)[number], string> = {
  enrich: 'enrich_v6', cluster: 'cluster_v5', consolidate: 'consolidate_v4', merge_check: 'merge_check_v2', digest: 'digest_v6', weekly: 'weekly_v2', review: 'review_v9', audit: 'audit_v1',
  ugc_label: 'ugc_label_v3', opp_judge: 'opp_judge_v2',
  lead_judge: 'lead_judge_v1', cards: 'cards_v1', suggest: 'suggest_v1', capability_diff: 'capability_diff_v1',
};
/** 打标标签上记的版本，同时充当重洗游标：换 enrich 文件即触发全量重新打标。 */
export const PROMPT_VERSION = PROMPT_FILES.enrich;
/** 访客建议：想让雷达多看什么。 */
export const FEEDBACK_KINDS = ['信息源', '领域方向', '产品', '其他'] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
export const FEEDBACK_STATUS = ['pending', 'adopted', 'dismissed'] as const;
/** 首页全景表的列：哪些信号值得按产品横向比 */
export const LANDSCAPE_SIGNALS = ['产品动作', '用户卡点', '用户正反馈', '推广叙事'] as const;

export const PLATFORM_LABEL: Record<string, string> = {
  x: 'X', reddit: 'Reddit', reddit_comment: 'Reddit 评论', hn: 'Hacker News', producthunt: 'Product Hunt', changelog: '更新日志', feed: '博客 / 订阅源',
};
export const SENTIMENT_LABEL: Record<string, string> = { positive: '正面', negative: '负面', neutral: '中性', mixed: '褒贬不一' };
export const SOURCE_TYPE_LABEL: Record<SourceType, string> = {
  x_search: 'X 搜索', x_account: 'X 账号', reddit_subreddit: 'Reddit 社区', reddit_keyword: 'Reddit 关键词', hn_query: 'Hacker News 搜索', feed: 'RSS / Atom', changelog: '更新日志页', producthunt: 'Product Hunt',
  ugc_search: '营销 · 主题搜索', ugc_creator: '营销 · 对标账号', ugc_ads: '营销 · 竞品广告', opp_search: '机会帖 · 版块搜索',
};
/** 计费方：X 与 Reddit 都经 Glasser（按次实收），其余是免费直连。 */
export const SOURCE_PROVIDER: Record<SourceType, 'glasser' | 'free'> = {
  x_search: 'glasser', x_account: 'glasser', reddit_subreddit: 'glasser', reddit_keyword: 'glasser', hn_query: 'free', feed: 'free', changelog: 'free', producthunt: 'free',
  ugc_search: 'glasser', ugc_creator: 'glasser', ugc_ads: 'glasser', opp_search: 'glasser',
};
/** 自动采纳时可以直接加的付费源：按账号 / 社区抓，单次几分之一美分、量有上界。X 关键词搜索的量没有上界，留给人。 */
export const AUTO_ADD_PAID_TYPES: readonly SourceType[] = ['x_account', 'reddit_subreddit', 'reddit_keyword'];

// ---------- 策略（白盒配置） ----------
/**
 * 赛道（PRD「赛道与目标用户」），资源向前四条倾斜。赛道只决定关注场景，不决定用户类型。
 * 一个产品、一条线索都可以涉及多条赛道：记主赛道（track）和全部赛道（tracks，主赛道在第一个）。
 */
export const TRACKS = ['live_avatar', 'realtime_avatar', 'avatar_video', 'video_gen', 'other_virtual'] as const;
export type Track = (typeof TRACKS)[number];
export const isTrack = (v: unknown): v is Track => (TRACKS as readonly unknown[]).includes(v);
export const TRACK_LABEL: Record<Track, string> = { live_avatar: '数字人直播', realtime_avatar: '数字人实时互动', avatar_video: '数字人视频', video_gen: '视频生成', other_virtual: '其他虚拟人场景' };
export const TRACK_HINT: Record<Track, string> = {
  live_avatar: '面向群体观众长时间持续开播，含带弹幕或评论实时回复',
  realtime_avatar: '一对一实时对话，或嵌入网页、移动端、线下终端（Kiosk）的实时交互',
  avatar_video: '用可复用、长相一致的 AI 形象做预渲染成片（画面偶然带到人物不算）',
  video_gen: '通用 AI 视频模型与创作工具；主打角色一致性的工具同时挂数字人视频',
  other_virtual: '客服、门店大屏、游戏 NPC、虚拟艺人、教育、线下活动等相邻方向',
};
/** 判不出赛道时的归处：其他虚拟人场景本来就是「尚未明确的新场景」，不占主要资源。 */
export const DEFAULT_TRACK: Track = 'other_virtual';
/**
 * 一条内容归哪条赛道：谈的是名单里的产品时，模型判的赛道落在该产品的赛道里就用它（HeyGen 的实时 API 归实时互动），
 * 否则用产品的主赛道（代码定，不听模型的）；名单外的用模型判的；都没有的归 DEFAULT_TRACK。
 * byName：产品 slug → 全部赛道，主赛道在第一个。
 */
export function trackOf(brand: string, labelTrack: string | undefined, byName: Map<string, readonly Track[]>): Track {
  const own = byName.get(brand);
  if (own?.length) return isTrack(labelTrack) && own.includes(labelTrack) ? labelTrack : own[0];
  return isTrack(labelTrack) ? labelTrack : DEFAULT_TRACK;
}
/**
 * 首页每个板块给每条赛道的名额：先保底（有内容的赛道至少露出 min 条），再按价值补齐，单条赛道不超过 max。
 * 讨论量最大的赛道（视频生成）因此占不满版面，量小的赛道（数字人实时互动）也不会被挤没。
 */
export const TRACK_SLOTS = { topics: { min: 1, max: 4 }, events: { min: 3, max: 4 }, learnables: { min: 1, max: 3 } } as const;

/**
 * 首页先放确定性高的内容（官方发布、媒体报道、新产品），用户反馈放后面并设门槛：
 * 官方与报道排在用户转述前面；用户反馈的话题要有这么多人在说才上首页，每类最多放这么多条。
 */
export const sourceTier = (role?: string): number => (role === 'official' || role === 'media' || role === 'ad' ? 1 : 0);
export const HOME_TOPIC_MIN_PEOPLE = 2;
export const HOME_TOPICS = 5;
/** 要点卡里用户反馈最多占 1 条，且话题要有这么多不同的人在说（今日 / 近 7 天）。 */
export const FEEDBACK_SIGNALS: readonly string[] = ['需求求助', '用户卡点', '用户正反馈'];
export const FEEDBACK_HIGHLIGHT_MAX = 1;
export const FEEDBACK_HIGHLIGHT_MIN_PEOPLE = { daily: 3, weekly: 5 } as const;
/** 要点卡至少有这么多条：用户反馈被门槛挡掉后不够数时，用排在最前面的动态补。 */
export const HIGHLIGHTS_MIN = 3;

/** 竞品档位：固定竞品（KU 定的名单）、扩展监控（名单外已上线较久的）、新兴竞品（观察席转入的）。 */
export const PRODUCT_TIERS = ['fixed', 'extended', 'newcomer'] as const;
export type ProductTier = (typeof PRODUCT_TIERS)[number];
export const PRODUCT_TIER_LABEL: Record<ProductTier, string> = { fixed: '固定竞品', extended: '扩展监控', newcomer: '新兴竞品' };
/**
 * 产品名单里的一条。is_own 是 Wizstar 自家（有且只有一条）；track 是主赛道，tracks 是全部赛道且第一个就是 track；
 * note 写关注重点。
 */
export type Product = { name: string; label: string; is_own: boolean; enabled: boolean; tier: ProductTier; track: Track; tracks: Track[]; aliases: string[]; website: string; note: string };
export type Source = {
  id: string; type: SourceType; name: string; enabled: boolean;
  /** 属于哪个数据集：决定由哪条流水线采集、内容进哪张表、花哪份预算。早于数据集的策略快照里没有，读取时按产品情报补上 */
  dataset: DatasetId;
  /** 类型相关参数：x_search.query / x_account.handle / reddit_subreddit.subreddit / reddit_keyword.keyword / hn_query.query / feed.url / changelog.url */
  params: Record<string, string>;
  product: string;            // 归属产品 slug；'' = 领域
  cap: number;                // 人手工设的硬上限，0 = 不设。付费源每天抓多少条由预算分配器算（SourceState.quota），这里只是封顶；免费的页面源是每轮最多收几条新条目
  schedule: 'hourly' | 'daily';
  note: string; added_by: string; added_at: string;
};
export type Budget = Record<string, number>;
export type Strategy = { products: Product[]; sources: Source[]; budget: Budget; prompts: Record<string, string> };
export type StrategyVersion = { version: number; created_by: string; reason: string; changed_keys: string[]; created_at: string };
export type Change = { key: StrategyKey; op: 'add' | 'update' | 'remove' | 'set'; id?: string; field?: string; value?: unknown };
/** 按 OR 切开，但不切引号里的 OR（`"a OR b"` 是一个精确短语） */
function splitOr(body: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  const toks = body.split(/(\s+)/);
  for (const t of toks) {
    for (const ch of t) if (ch === '"') quoted = !quoted;
    if (!quoted && t.trim() === t && t.trim() === 'OR') { out.push(cur); cur = ''; continue; }   // X 里只有大写 OR 是运算符，小写 or 是普通词
    cur += t;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}
/**
 * 原样切出 OR 子句（保留引号、保留以 - 开头的分支）：判断「只删子句」要用它。
 * 引号不能动（`"a b"` 是精确短语、`a b` 是词的 AND，去引号是放宽）；`-` 分支也不能当成不存在，
 * `(x OR -is:reply)` 匹配所有非回复推文，是极大放宽（2026-09-20 复评实测会被误判成收窄）。
 */
export function rawClauses(query: string): string[] {
  const m = /\(([^()]*)\)/.exec(query);
  const body = m ? m[1] : query.split(/\s+/).filter((t) => t && !t.startsWith('-')).join(' ');
  return [...new Set(splitOr(body))];
}
/**
 * 把查询拆成 OR 子句并去掉包裹引号与过滤分支：用来按子句算 ROI（拿子句去正文里做文本匹配）。
 * 判断一次改动是不是「只删子句」不能用它，见 rawClauses。
 */
export function queryClauses(query: string): string[] {
  return [...new Set(rawClauses(query).filter((x) => !x.startsWith('-')).map((x) => x.replace(/^"(.*)"$/, '$1').trim()).filter(Boolean))];
}
/** 查询里的过滤器：有括号时是括号外的全部词，没括号时是以 - 开头的词（其余都是子句） */
export function queryFilters(query: string): string[] {
  const m = /\(([^()]*)\)/.exec(query);
  const rest = m ? query.replace(/\([^()]*\)/, ' ') : query.split(/\s+/).filter((t) => t.startsWith('-')).join(' ');
  return rest.split(/\s+/).filter(Boolean).sort();
}
/**
 * 规范形态：全部 OR 子句在唯一一个括号组里，括号组前面没有负号，括号内外都没有独立的小写 or。
 * 不是这个形态就判不出「谁包含谁」，一律不认：
 *   - 丢掉括号时追加的过滤器只绑最后一个分支（`a OR b -is:retweet` ≡ `a OR (b AND 非转推)`），是放宽
 *   - `-(a OR b)` 是排除组，删里面的词等于少排除，是放宽
 *   - 小写 or 在 X 里是普通词而不是运算符
 */
function canonicalQuery(q: string): boolean {
  const m = /^([^()]*)\(([^()]*)\)([^()]*)$/.exec(q);
  if (!m) return false;
  if (/-\s*$/.test(m[1])) return false;
  if ([m[1], m[3]].some((x) => /(^|\s)or(\s|$)/i.test(x))) return false;   // 括号外还有 OR：判不了谁包含谁
  return !/(^|\s)or(\s|$)/.test(m[2]);                                     // 括号内的小写 or 是普通词，不是运算符
}
/** newQ 是否只是删掉了 oldQ 的若干子句：两边都是规范形态、子句原文为真子集、至少留一个、过滤器一字不改 */
export function narrowsQuery(oldQ: string, newQ: string): boolean {
  if (!canonicalQuery(oldQ)) return false;
  // 只剩一个子句时允许不写括号
  if (!canonicalQuery(newQ) && !(!/[()]/.test(newQ) && !/(^|\s)or(\s|$)/i.test(newQ) && rawClauses(newQ).length === 1)) return false;
  const a = rawClauses(oldQ);
  const b = rawClauses(newQ);
  if (!b.length || b.length >= a.length || !b.every((x) => a.includes(x))) return false;
  return queryFilters(oldQ).join('\u0001') === queryFilters(newQ).join('\u0001');
}

/** 一轮复盘最多自动落地几条提案：越界的留给人 */
export const AUTO_APPLY_MAX = 3;
/**
 * 同一个源多少天内只允许一次自动改动。
 * 没有这条时「收紧」是单向棘轮：复盘每天都能找到「当前最差的源」再砍一刀，这个目标永远不会用尽，
 * 2026-09-21 ～ 09-28 七天里自动落地了 20 次全是下调，同一个源被连日砍两次，最后砍到了有用率最高的源。
 */
export const AUTO_COOLDOWN_DAYS = 7;
/** 自动停抓要求的最小样本：判过这么多条还一条有用都没有，才算证明这个源是死的 */
export const AUTO_DISABLE_MIN_LABELED = 20;
/**
 * 自动删子句要求的最小样本：这个子句必须实测**打过标**这么多条、且最多 1 条有用，才算证明它在白花钱。
 * 用打过标的条数而不是抓取条数：打标停过几天时，子句会显示成「抓了 25 条 0 条有用」，证据其实是空的。
 * 不给「一条有用都没有」开后门：分子句统计靠正文文本匹配，`medo.dev` 这类靠链接命中的子句在统计里就是 0 条，
 * 放行等于允许静默删掉一个其实在产出的子句（2026-09-20 复评）。抓得少的子句留给人判断。
 */
export const AUTO_NARROW_MIN_LABELED = 20;
/** 看起来是公网上的 https 域名：不是 IP 字面量、不是单标签主机名、不是内网后缀、没有账号密码和端口。抓取时还会再按解析结果拦一次内网地址。 */
export function isPublicHttpsUrl(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const h = u.hostname.toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(h) || !h.includes('.') || /^[0-9.]+$/.test(h)) return false;
  return !/(^|\.)(localhost|local|internal|intranet|lan|corp|home|svc|cluster\.local)$/.test(h) && !h.endsWith('.arpa');
}
/** 月预算用掉超过这个比例就不再自动加付费源：花超了要人来拍 */
export const AUTO_ADD_MAX_SPEND_RATIO = 0.7;
export type AutoApplyCtx = {
  sources: Record<string, Pick<Source, 'type' | 'cap' | 'enabled' | 'params' | 'product'>>;
  stats: Record<string, { labeled: number; useful: number }>;
  /** 分子句统计：源 id → 子句（已去引号）→ 打标 / 有用条数。删子句要靠它证明这个子句确实差 */
  clauseStats?: Record<string, Record<string, { labeled: number; useful: number }>>;
  /** 自家产品（is_own）的 slug：它们的源不限流、不停抓是有意为之，不许自动改 */
  ownProducts: string[];
  /** 冷却名单：最近 AUTO_COOLDOWN_DAYS 天被自动改过的源 */
  cooldownSources?: string[];
  /** 本月已花与月预算：自动加付费源要看还有没有余量 */
  budget?: { monthSpendUsd: number; monthlyCapUsd: number };
};
/**
 * 低风险提案自动落地的判据。只认可一键回滚、且最坏结果有上界的改动：
 *   - 加产品（不是自家产品）：只影响归类，不直接花钱
 *   - 加免费源：不花采集费；打标费被「每源每天新条目上限」和「有用率长期过低自动停用」两头封住
 *   - 加 X 官号、Reddit 社区或关键词：经 Glasser 按次计费，单次成本低；月预算过了 AUTO_ADD_MAX_SPEND_RATIO 就不再自动加
 *   - 停抓已证明零产出的源、只删 OR 子句地收窄查询
 * 付费源抓多少条不在这里：每天由预算分配器按真实新增量和单条有用内容成本算（见 api 的 source-rules），所以没有「调上限」这类提案。
 * 冷却名单由调用方维护，必须把本轮已经落地的源也算进去，否则一轮里连改三次就把冷却期绕过去了。
 * 其它一律返回 null 留给人：加 X 关键词搜索、删源删产品、改产品字段、动预算与提示词、重新启用源。
 */
export function autoApplyRule(changes: Change[], ctx: AutoApplyCtx): { rule: string; why: string } | null {
  if (changes.length !== 1) return null;   // 一条提案只做一件事，才能把「自动采纳了什么」说清楚
  const c = changes[0];
  if (c.op === 'add') {
    const v = c.value as Record<string, unknown> | null;
    if (!v || typeof v !== 'object') return null;
    if (c.key === 'products') {
      const name = String(v.name ?? c.id ?? '');   // slug 可以写在 value.name，也可以写在改动的 id 上
      if (v.is_own === true || !name) return null;
      return { rule: '加产品', why: `名单加入 ${String(v.label || name)}` };
    }
    if (c.key !== 'sources') return null;
    if (v.dataset !== undefined && v.dataset !== 'product_intel') return null;       // 复盘 Agent 只管产品情报的源
    const type = String(v.type ?? '') as SourceType;
    if (!(SOURCE_TYPES as readonly string[]).includes(type)) return null;
    if (v.enabled === false) return null;                                             // 加一个不启用的源没有意义，多半是写错
    if (typeof v.product === 'string' && ctx.ownProducts.includes(v.product)) return null;   // 自家产品的源由人定
    const name = String(v.name || type);
    // 自动加的源不许自带上限和频率：上限放大了「每轮新条目封顶」就封不住打标费，每小时抓会把请求量翻 24 倍
    if ((v.cap !== undefined && v.cap !== 0) || (v.schedule !== undefined && v.schedule !== 'daily')) return null;
    // 页面与订阅源的地址只认公网 https 域名：这类提案的线索可能来自匿名访客建议
    if ((type === 'feed' || type === 'changelog') && !isPublicHttpsUrl(String((v.params as Record<string, unknown> | undefined)?.url ?? ''))) return null;
    if (SOURCE_PROVIDER[type] === 'free') return { rule: '加免费源', why: `新增 ${SOURCE_TYPE_LABEL[type]}「${name}」` };
    if (!AUTO_ADD_PAID_TYPES.includes(type)) return null;                             // X 关键词搜索的量没有上界，留给人
    const b = ctx.budget;
    if (!b || !(b.monthlyCapUsd > 0) || !Number.isFinite(b.monthSpendUsd) || b.monthSpendUsd >= b.monthlyCapUsd * AUTO_ADD_MAX_SPEND_RATIO) return null;
    return { rule: type === 'x_account' ? '加 X 官号' : '加 Reddit 源', why: `新增${SOURCE_TYPE_LABEL[type]}「${name}」，本月已花 $${b.monthSpendUsd.toFixed(2)} / $${b.monthlyCapUsd}` };
  }
  if (c.key !== 'sources' || c.op !== 'update' || !c.id) return null;
  const s = ctx.sources[c.id];
  if (!s) return null;
  if (s.product && ctx.ownProducts.includes(s.product)) return null;   // 自家产品的源不自动动
  if (isBloggerSource(s)) return null;                                  // 博主是人挑的，停不停由人定
  if (ctx.cooldownSources?.includes(c.id)) return null;                // 冷却期内不再自动动同一个源
  const st = ctx.stats[c.id] ?? { labeled: 0, useful: 0 };
  // 改动可以写成 field + value，也可以写成一个补丁对象，统一成补丁再看
  const patch = (c.field ? { [c.field]: c.value } : c.value) as Record<string, unknown> | null;
  if (!patch || typeof patch !== 'object' || !Object.keys(patch).length) return null;
  const rules: string[] = [];
  const whys: string[] = [];
  for (const [field, value] of Object.entries(patch)) {
    if (field === 'enabled') {
      if (value !== false || !s.enabled) return null;
      if (st.useful !== 0 || st.labeled < AUTO_DISABLE_MIN_LABELED) return null;
      rules.push('停抓零产出源');
      whys.push(`${c.id} 判过 ${st.labeled} 条 0 条有用`);
    } else if (field === 'params') {
      if (s.type !== 'x_search') return null;   // 只有 X 搜索语法里的括号与 OR 是运算符，HN 走全文检索，删词是放宽
      const v = (value ?? {}) as Record<string, string>;
      const keys = Object.keys(v);
      if (keys.length !== Object.keys(s.params).length || !keys.every((k) => Object.hasOwn(s.params, k))) return null;
      if (keys.some((k) => k !== 'query' && v[k] !== s.params[k])) return null;
      if (!s.params.query || !narrowsQuery(s.params.query, String(v.query ?? ''))) return null;
      const kept = rawClauses(String(v.query));
      const dropped = rawClauses(s.params.query).filter((x) => !kept.includes(x));
      // 每个被删的子句都要有数据支撑：实测打过标够了样本、且最多 1 条有用。统计里查不到的留给人
      const cs = ctx.clauseStats?.[c.id] ?? {};
      for (const d of dropped) {
        const st2 = cs[d.replace(/^"(.*)"$/, '$1').trim()];
        if (!st2 || st2.labeled < AUTO_NARROW_MIN_LABELED || st2.useful > 1) return null;
      }
      rules.push('收窄查询子句');
      whys.push(`${c.id} 删掉子句 ${dropped.join(' / ')}`);
    } else return null;
  }
  return { rule: [...new Set(rules)].join(' + '), why: whys.join('；') };
}

export type Proposal = {
  proposal_id: string; created_by: string; status: 'pending' | 'approved' | 'rejected'; title: string; reason: string; evidence: string;
  changes: Change[]; decided_by: string; decision_note: string; applied_version: number; created_at: string; updated_at: string;
  /** 提案动的是哪个数据集（建提案时按建的人和改的源定）；'' = 早于这个字段的旧提案 */
  dataset?: DatasetId | '';
};

// ---------- 数据 ----------
export type Mention = {
  platform: string; external_id: string; kind: string; author: string; title: string; text: string; url: string; source_id: string;
  community: string; metrics: Record<string, number>; published_at: string; brand_hint: string;
  relevant: number; useful: number; why_useful: string; brand: string; products: string[]; sentiment: string; signal_type: string; impact: number;
  module: string; summary_zh: string; topic: string; quote: string; quote_zh: string; has_comparison: number; topic_id: string;
  /** 来源角色：official / media / user / promo；重新打标之前的旧标签为空 */
  source_role?: string;
};
export type Topic = {
  topic_id: string; kind: string; title: string; title_override: string; description: string; status: string; status_reason: string; merged_into: string;
  mention_count: number; author_count: number; products: string[]; platforms: string[]; first_seen: string; last_seen: string; sample_ids: string[];
  daily: { dt: string; c: number }[]; new_7d: number; prev_7d: number; updated_by: string; updated_at: string;
};
export type Task = {
  run_id: string; kind: string; status: string; trigger: string; input: string; output: string; error: string;
  cost_usd: number; tokens_in: number; tokens_out: number; started_at: string; finished_at: string | null;
};
export type Report = { report_type: 'daily' | 'weekly'; period_start: string; period_end: string; summary_md: string; stats: string; built_at: string };
/** 要点：一句结论 + 指向输入里真实存在的话题或原文（AI 写的要点里，不在输入里的引用会被丢弃）。to 是站内页面（例如营销每日精选里的某一条），优先于 url（原文，新窗口打开）。 */
export type Highlight = { text: string; signal: string; topic_id?: string; to?: string; url?: string };
/** 总览卡上的一段统计：和简报页同一期（start、end 是含头含尾的 UTC 日期），条数按发布时间算。 */
export type DatasetPeriodCount = { label: string; start: string; end: string; total: number; useful: number };
/**
 * 首页「数据底座总览」的一张卡：一个已开放的数据集。产品情报的「今日」「近 7 天」和简报页同一期、同一个数，
 * 当期报告已生成时取报告里的数，否则实时统计；待打标与本月花费只对管理员返回，访客拿到 null。
 * 亮点是这个数据集最值得先看的几条（产品情报取当期近 7 天简报的要点，没有就按简报页的规则自动摘取）。
 */
export type DatasetCard = {
  id: DatasetId; name: string; description: string;
  day: DatasetPeriodCount; week: DatasetPeriodCount;
  /** useful 这个数在该数据集里叫什么：产品情报是「有用」，营销爆款是「爆款」 */
  useful_label: string;
  last_collect_at: string | null;
  sources: Record<SourceHealth, number> & { total: number };
  unlabeled: number | null; month_spend_usd: number | null;
  headline: string; highlights: Highlight[];
};
/** 简报的结构化部分（reports.stats JSON）。v3 新增的字段都是可选的，旧报告照常显示。 */
export type Brief = {
  headline: string;
  highlights?: Highlight[];
  /** cost_usd 只对管理员返回，访客看到的是 0 */
  counts: { total: number; relevant: number; useful: number; cost_usd: number; sources: number; signals?: Record<string, number> };
  /** 产品 × 信号：本期有用内容按产品分行，每行按 LANDSCAPE_SIGNALS 计数 */
  landscape?: { product: string; total: number; cells: Record<string, number> }[];
  /** 本期「用户卡点」按能力域分布 */
  modules?: Record<string, number>;
  /** track 是 v5 加的赛道，旧报告没有 */
  topics: { topic_id: string; kind: string; title: string; count: number; /** 本期提到的不同作者数；旧报告没有 */ people?: number; delta: number; products: string[]; why: string; is_new?: boolean; track?: Track }[];
  /** source_role / value 是 v4 加的：前者决定转述口吻，后者是排序用的价值分；旧报告没有 */
  events: { title: string; product: string; dt: string; url: string; summary: string; source_role?: string; value?: number; track?: Track; signal?: string }[];
  learnables: { title: string; why: string; url: string; source_role?: string; value?: number; track?: Track }[];
  /** 名单外新冒出来的产品：本期被判为「新品发布」或「产品动作」、主角不在产品名单里的内容，按产品名去重。v5 新增 */
  newcomers?: { name: string; title: string; summary: string; url: string; dt: string; track: Track; sources: number }[];
  /** 外部提及 Wizstar：单独成区，不占要点名额 */
  wizstar: { summary: string; url: string; sentiment: string }[];
};
/** 报告里存的 stats 是 Brief 形状（有 topics 与 counts）才用；旧格式或坏 JSON 返回 null，调用方退回实时统计。 */
export function parseBriefStats(raw: string | undefined): Brief | null {
  try {
    const v = JSON.parse(raw || '{}') as Partial<Brief>;
    return Array.isArray(v.topics) && v.counts && typeof v.counts === 'object' ? { headline: '', events: [], learnables: [], wizstar: [], ...v } as Brief : null;
  } catch { return null; }
}
/**
 * 没有 AI 要点（旧报告 / 还没生成）时，从结构化数据里摘最重要的几条，保证头部永远有一眼能看的结论。
 * 和 AI 要点同一个次序：动态在前，新产品与做法其次，不放用户反馈。简报页与首页总览共用。
 */
export function autoHighlights(b: Pick<Brief, 'events' | 'learnables' | 'newcomers'>): Highlight[] {
  const out: Highlight[] = b.events.slice(0, 3).map((e) => ({ text: e.title, signal: e.signal || '产品动作', url: e.url }));
  const n = b.newcomers?.[0];
  if (n && !out.some((h) => h.url === n.url)) { out.push({ text: `新产品 ${n.name}：${n.title}`, signal: '新品发布', url: n.url }); }   // 新产品最好的那条可能已经在前三条动态里
  if (b.learnables[0]) { out.push({ text: `值得借鉴：${b.learnables[0].title}`, signal: '用户正反馈', url: b.learnables[0].url }); }
  return out.slice(0, 5);
}
/** 质检结果：热点里「只读标题会误解原文」的疑似条目，管理员可以一键采纳改写。 */
export type AuditSuspect = { id: string; platform: string; external_id: string; url: string; topic: string; problem: string; fix: string; source_role: string };
export type AuditReport = { at: string; checked: number; suspects: AuditSuspect[] };
/** 判断质量的漂移指标：近 N 天对比再往前 N 天。比率都是 0～1。 */
export type QualityWindow = { labeled: number; relevant_rate: number; useful_rate: number; override_rate: number };
export type QualityDrift = { days: number; now: QualityWindow; prev: QualityWindow; pain_topics: number; pain_singleton_rate: number };
export type Feedback = {
  feedback_id: string; kind: FeedbackKind; text: string; url: string; contact: string; status: (typeof FEEDBACK_STATUS)[number];
  note: string; handled_by: string; created_at: string; updated_at: string;
};
export type Usage = {
  month: string; total_cost: number; llm_cost: number;
  by_source: { provider: string; source: string; source_id: string; records: number; new_records: number; cost: number }[];
  daily: { dt: string; provider: string; cost: number; records: number }[];
  budget: Budget;
};
export type SourceStat = {
  source_id: string; records: number; new_records: number; labeled: number; relevant: number; useful: number; cost: number; last_run: string;
  /** 新增占比 = 新入库 / 抓回条数（0～1）。付费源按抓回条数计费，占比低说明在为重复数据付钱；没抓回过东西时不给 */
  new_ratio?: number;
  /** 每条有用内容的成本（美元）。免费源是 0；花了钱却一条有用都没有时不给，界面显示「无产出」 */
  cost_per_useful?: number;
  /** 窗口内失败的轮数、最近一次报错与时间；last_error_at 晚于 last_run 表示现在还在失败 */
  failed_runs?: number; last_error?: string; last_error_at?: string;
};
/** 信息源的健康状态。failed 的源平时不抓，每周一试一次，恢复后自动回来。 */
export const SOURCE_HEALTH = ['unknown', 'healthy', 'degraded', 'failed'] as const;
export type SourceHealth = (typeof SOURCE_HEALTH)[number];
export const SOURCE_HEALTH_LABEL: Record<SourceHealth, string> = { unknown: '还没跑过', healthy: '正常', degraded: '不稳定或停更', failed: '失效' };
/** 信息源的运行状态：每天早上重算一次（source_stats 表），不进策略版本。 */
export type SourceState = {
  source_id: string; health: SourceHealth; consecutive_failures: number; failing_since: string; last_error: string; last_ok_at: string; last_item_at: string;
  items_per_day: number; labeled: number; useful: number; cost_usd: number; quality: number;
  /** 付费源当日额度（条）：-1 不限，0 今天不抓 */
  quota: number; cadence_days: number; slow_since: string; note: string; updated_at: string;
};
export type Overview = {
  range: [string, string]; total: number; relevant: number; useful: number; unlabeled: number; authors: number;
  by: Record<'brand' | 'signal_type' | 'sentiment' | 'platform' | 'module', Record<string, number>>;
  daily: { dt: string; total: number; useful: number }[];
};

/** 解 HTML 实体（HN 等来源的正文带 &#x27; &quot; 之类）。只处理实体，不处理标签。 */
export function decodeEntities(s: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return named[e.toLowerCase()] ?? m;
  });
}

// ---------- 入参 schema ----------
export const LoginSchema = z.object({ user: z.string().trim().min(1).max(100).refine((u) => !u.includes('|'), '账号不能包含 |'), password: z.string().min(1).max(200) });
/** website 是给机器人的陷阱字段：真人看不到，填了就当垃圾丢掉 */
export const FeedbackSchema = z.object({
  kind: z.enum(FEEDBACK_KINDS),
  text: z.string().trim().min(4, '多写几个字，说说为什么值得看').max(1000),
  url: z.union([z.literal(''), z.string().trim().url('链接格式不对').max(500).refine((u) => /^https?:\/\//i.test(u), '只收 http / https 链接')]).default(''),
  contact: z.string().trim().max(100).default(''),
  website: z.string().max(200).default(''),
});
export const FeedbackDecisionSchema = z.object({ feedback_id: z.string().min(1).max(64), status: z.enum(['adopted', 'dismissed', 'pending']), note: z.string().max(500).default('') });
export const StrategyPutSchema = z.object({ key: z.enum(STRATEGY_KEYS), value: z.unknown(), reason: z.string().max(500).default('') });
export const StrategyRollbackSchema = z.object({ version: z.number().int().positive(), reason: z.string().max(500).default('') });
export const OverrideSchema = z.object({ platform: z.string().min(1), external_id: z.string().min(1), field: z.enum(LABEL_OVERRIDE_FIELDS), value: z.string() });
export const TopicUpdateSchema = z.object({
  topic_id: z.string().min(1), title: z.string().max(200).optional(), status: z.enum(TOPIC_STATUS).optional(), status_reason: z.string().max(500).optional(),
  merge_into: z.string().optional(), description: z.string().max(1000).optional(),
});
export const ProposalDecisionSchema = z.object({ proposal_id: z.string().min(1), decision: z.enum(['approve', 'reject']), note: z.string().max(500).default('') });
export const RunTaskSchema = z.object({ kind: z.enum(TASK_KINDS), params: z.record(z.string(), z.unknown()).default({}) });
export const SourceTestSchema = z.object({ source: z.object({ type: z.enum(SOURCE_TYPES), dataset: z.enum(DATASET_IDS).default('product_intel'), params: z.record(z.string(), z.string()), cap: z.number().int().min(1).max(50).default(10) }) });
export * from './weekly';
export * from './datasets';
export * from './open-api';
export * from './marketing';
export * from './opportunities';
export * from './wizstar';
