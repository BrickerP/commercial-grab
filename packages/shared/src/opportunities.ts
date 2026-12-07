// 社区机会帖数据集（opportunities）的枚举、类型与纯规则：Reddit 小商家版块里有人在找预约 / 询盘页、客户门户、CRM 或一般建站的求助帖。
// 只读、只出线索：雷达采集和判定，不自动回复、不私信；回复由运营人工用真实账号发出。口径见 docs/design/features/opportunities.md。

/** 场景：booking 预约、询盘、报名；portal 客户门户、CRM、订单 / 会员 / 内部管理；other_site 一般的小商家建站或小应用求助。 */
export const OPP_SCENARIOS = ['booking', 'portal', 'other_site'] as const;
export type OppScenario = (typeof OPP_SCENARIOS)[number];
export const OPP_SCENARIO_LABEL: Record<OppScenario, string> = { booking: '预约 / 询盘', portal: '客户门户 / 轻管理', other_site: '一般建站 / 小应用' };

/**
 * 版块的回复口径，按版规定，写在信息源参数里（reply_policy），随每条数据返回，不交给模型判：
 * can_mention_tool 可以回复、可以提到工具（必须披露关系）；advice_only 只给方法和判断标准，不带链接、不点名自家产品；no_reply 只读，不回复。
 */
export const REPLY_POLICIES = ['can_mention_tool', 'advice_only', 'no_reply'] as const;
export type ReplyPolicy = (typeof REPLY_POLICIES)[number];
export const REPLY_POLICY_LABEL: Record<ReplyPolicy, string> = { can_mention_tool: '可提工具（须披露关系）', advice_only: '只给建议，不带链接、不点名', no_reply: '只读，不回复' };
export const isReplyPolicy = (x: unknown): x is ReplyPolicy => (REPLY_POLICIES as readonly unknown[]).includes(x);

/** 发帖人：owner 店主 / 经营者；operator 团队里负责这件事的人；founder_builder 自己用无代码或 AI 工具在搭、卡住了的人；vendor 卖方、开发者、代理商（一律不合格）。 */
export const OPP_REQUESTERS = ['owner', 'operator', 'founder_builder', 'vendor', 'unknown'] as const;
export type OppRequester = (typeof OPP_REQUESTERS)[number];
export const OPP_REQUESTER_LABEL: Record<OppRequester, string> = { owner: '店主 / 经营者', operator: '团队负责人', founder_builder: '自己在搭', vendor: '卖方 / 开发者', unknown: '不确定' };

/** 帖子发布超过这么多天就不算「还能回复的机会」（Reddit 老帖回复没人看，且很多版块会锁）。 */
export const OPP_OPEN_DAYS = 7;
/** 上线后第一次运行回看的天数（版块内搜索的 timeframe=month），之后每轮只看近一周。 */
export const OPP_BACKFILL_DAYS = 30;

/**
 * 本地短语过滤：Reddit 版块内搜索按词匹配、不认短语（搜 booking page 会把只含 page 的帖子也带回来），
 * 标题和正文里一个锚点都没有的不送模型。锚点按场景分，宽一点，宁可多送几条给模型判。
 */
export const OPP_ANCHORS: Record<OppScenario, RegExp[]> = {
  booking: [/\bbook(ing|ings|ed)?\b/i, /\bappointments?\b/i, /\bschedul(e|es|ing|er)\b/i, /\breservations?\b/i, /\b(enquir|inquir)(y|ies)\b/i, /\bsign[- ]?ups?\b/i, /\bcalendly\b/i],
  portal: [/\bportals?\b/i, /\bcrm\b/i, /\bdashboards?\b/i, /\bclient (management|tracking|list)\b/i, /\bmember(ship)? (site|area|portal)s?\b/i, /\border(s)? (management|tracking)\b/i, /\binvoic(e|es|ing)\b/i, /\bspreadsheets?\b/i, /\bexcel\b/i, /\bairtable\b/i],
  other_site: [/\bweb ?sites?\b/i, /\blanding pages?\b/i, /\bweb ?apps?\b/i, /\b(an?|my|simple|custom|own) app\b/i, /\bno[- ]?code\b/i, /\b(site|website|app) builders?\b/i, /\bsquarespace\b/i, /\bwix\b/i],
};

/** 标题 + 正文命中了哪些场景的锚点（可能多个，也可能一个都没有）。 */
export function oppAnchorScenarios(title: string, text: string): OppScenario[] {
  const s = `${title}\n${text}`;
  return OPP_SCENARIOS.filter((sc) => OPP_ANCHORS[sc].some((re) => re.test(s)));
}

/** 源参数 must：| 分隔的词，帖子里至少含一个才收（r/squarespace 只收嵌入或迁移类问题）。没配返回 true。 */
export function oppMustHit(title: string, text: string, must: string | undefined): boolean {
  const words = String(must ?? '').split('|').map((w) => w.trim().toLowerCase()).filter(Boolean);
  if (!words.length) return true;
  const s = `${title}\n${text}`.toLowerCase();
  return words.some((w) => s.includes(w));
}

/** 源参数 queries：| 分隔的搜索短语，去空去重。 */
export const oppQueries = (q: string | undefined): string[] => [...new Set(String(q ?? '').split('|').map((x) => x.trim()).filter(Boolean))];

/** 还能回复：没锁、没归档，且发布在 OPP_OPEN_DAYS 天内。由代码按采样到的状态算，不交给模型。 */
export function oppOpen(x: { locked: boolean; archived: boolean; published_at: string }, now = Date.now()): boolean {
  const t = Date.parse(x.published_at);
  return !x.locked && !x.archived && Number.isFinite(t) && now - t <= OPP_OPEN_DAYS * 86400_000;
}

/** 模型的判定。suspected_planted 的照样入库，对外接口默认不返回（include_planted=true 才返回）。 */
export type OppJudgmentView = {
  qualified: boolean; scenario: OppScenario; requester_type: OppRequester; industry: string; region_hint: string; asks_for_tool: boolean; suspected_planted: boolean;
  /** 回复从哪个点切入，一句中文，只写要点、不代写回复正文 */
  reply_angle_zh: string; summary_zh: string; judged_at: string; prompt_version: string;
};
/**
 * 对外的一条机会帖：字段白名单。不存、不返回邮箱和电话（入库前从正文里抹掉），不返回平台原始 JSON。
 * sampled_at 是最近一次采样（搜到）的时间，locked / archived / comments 是那一刻的状态；age_hours 按请求时刻算。
 */
export type OppItemView = {
  id: string; dataset: 'opportunities'; platform: 'reddit'; external_id: string; url: string; community: string; title: string; text: string; author: string;
  published_at: string; first_seen_at: string; sampled_at: string; age_hours: number; locked: boolean; archived: boolean; open: boolean; comments: number;
  reply_policy: ReplyPolicy; source_id: string; query: string; judgment: OppJudgmentView | null;
};
