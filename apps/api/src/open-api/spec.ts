// /v1 的 OpenAPI 3.1 描述与文档页。文档页由同一份描述在服务端渲染成静态 HTML，不加载任何外部脚本。
// 新增或修改 /v1 接口时同步改这里；测试会核对控制器里的每个路由都在描述里。
import { API_ANON_RATE_PER_MIN, API_DEFAULT_RATE_PER_MIN, API_DEFAULT_SQL_PER_MIN, API_PAGE_MAX, API_SQL_MAX_ROWS, API_SQL_TIMEOUT_S, CREATOR_STATUS, DATASETS, OPP_REQUESTERS, OPP_SCENARIOS, REPLY_POLICIES, SIGNAL_TYPES, TRACKS, UGC_DISCOVERY, UGC_FORMATS, UGC_OFFTOPIC, UGC_PLATFORMS, UGC_RISKS } from '@medo-radar/shared';
import { ROLES } from './params';

type Param = { name: string; in: 'query' | 'path'; description: string; required?: boolean; schema: Record<string, unknown> };
const q = (name: string, description: string, schema: Record<string, unknown> = { type: 'string' }): Param => ({ name, in: 'query', description, schema });
const path = (name: string, description: string): Param => ({ name, in: 'path', required: true, description, schema: { type: 'string' } });
const int = (def: number, min: number, max: number) => ({ type: 'integer', default: def, minimum: min, maximum: max });
const en = (values: readonly string[]) => ({ type: 'string', enum: [...values] });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const list = (item: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: 'object', properties: { data: { type: 'array', items: item }, ...extra } });

const P = {
  days: (def = 7) => q('days', `往前推多少天（滚动窗口，UTC）`, int(def, 1, 365)),
  limit: (def: number, max = API_PAGE_MAX) => q('limit', `每页条数`, int(def, 1, max)),
  product: q('product', '产品 slug（如 lovable、claude-code）。口径是「提到这个产品」，包括拿它做对比的内容'),
  track: q('track', '赛道', en(TRACKS)),
  signal: q('signal', '信号类型', en(SIGNAL_TYPES)),
  role: q('role', '谁说的：user 用户自述、official 官方、media 媒体报道、ad 官方广告、promo 推广帖', en(ROLES)),
  words: q('q', '关键词，可重复（q=额度&q=credits），任一命中即可（match=all 时要全部命中）。中英文都给：摘要是中文，原文多是英文', { type: 'array', items: { type: 'string' } }),
  fullText: q('full_text', '返回完整原文（默认截到 2000 字符）', { type: 'boolean', default: false }),
};

const ITEM = {
  type: 'object',
  description: '一条内容：原文 + 最新标签（含人工改动）+ 话题归属。产品、信号类型、话题归属由模型判断，会有错。',
  properties: {
    id: { type: 'string', description: '<platform>:<external_id>，全局唯一' }, dataset: { type: 'string' }, platform: { type: 'string', description: 'x / reddit / reddit_comment / hn / 页面源' },
    external_id: { type: 'string' }, url: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' }, text_truncated: { type: 'boolean' },
    author: { type: 'string' }, community: { type: 'string' }, lang: { type: 'string' }, published_at: { type: 'string', format: 'date-time' }, metrics: { type: 'object' }, source_id: { type: 'string' },
    product: { type: 'string', description: '主产品 slug' }, products: { type: 'array', items: { type: 'string' }, description: '提到的全部产品' },
    signal: en(SIGNAL_TYPES), role: en(ROLES), sentiment: { type: 'string' }, track: en(TRACKS), module: { type: 'string' },
    summary: { type: 'string', description: '中文摘要' }, quote: { type: 'string' }, quote_zh: { type: 'string' }, topic_phrase: { type: 'string' },
    topic_id: { type: 'string', description: '所属话题，空 = 还没归进话题' }, topic_title: { type: 'string' }, why_useful: { type: 'string' },
    useful: { type: 'boolean' }, relevant: { type: 'boolean' }, impact: { type: 'number' }, labeled_at: { type: 'string', format: 'date-time', description: '标签（或人工改动）写入时间' },
    hit: { type: 'string', enum: ['summary', 'text'], description: '有关键词时：summary = 摘要/标题/引语命中（对口），text = 只在原文命中（多半不相关）' },
  },
};
const TOPIC_ROW = {
  type: 'object',
  properties: {
    topic_id: { type: 'string' }, kind: en(SIGNAL_TYPES), title: { type: 'string' }, description: { type: 'string' },
    n: { type: 'integer', description: '筛选范围内的条数（可跨话题相加）' }, people: { type: 'integer', description: '筛选范围内有署名的不同作者数（不能跨话题相加）' },
    prev: { type: 'integer', description: '再往前同样长一段的条数，看涨跌' }, total: { type: 'integer', description: '全部时间、全部产品的累计，不要拿来说单个产品' },
    status: { type: 'string' }, last: { type: 'string', format: 'date' }, sample: { type: 'string' }, sample_url: { type: 'string' },
  },
};
const UGC_ITEM = {
  type: 'object',
  description: '一条营销内容：完整原文、最新互动数、UGC 分与营销标签。label 为 null 表示还没进爆款（没打营销标签）。',
  properties: {
    id: { type: 'string', description: '<platform>:<external_id>' }, dataset: { type: 'string', enum: ['marketing_ugc'] }, platform: en(UGC_PLATFORMS), external_id: { type: 'string' }, url: { type: 'string' },
    author: { type: 'string', description: '账号 handle' }, author_name: { type: 'string' }, author_followers: { type: 'integer', description: '抓取时的粉丝数，平台没给时为 0' },
    title: { type: 'string' }, text: { type: 'string', description: '完整原文（视频是描述或字幕摘要）' }, lang: { type: 'string' }, published_at: { type: 'string', format: 'date-time' },
    discovery: { ...en(UGC_DISCOVERY), description: 'theme_search 主题搜索 / event_burst 领域事件 / quote_chain 引用链 / creator_track 对标账号 / creator_repost 对标账号转发的原帖（作者是原作者）' },
    query: { type: 'string', description: '命中的搜索词或账号；creator_repost 是第一个转发它的对标账号' }, source_id: { type: 'string' }, parent_id: { type: 'string', description: '引用链：被引用的原帖 id' },
    metrics: { type: 'object', description: 'likes / comments / reposts / quotes / shares / saves / bookmarks / views，各平台给多少有多少' },
    engagement: { type: 'number', description: '互动量：点赞 + 评论 + 收藏 + 2×(转发 + 引用 + 分享)；平台不给互动只给播放时取播放的 1%' },
    velocity: { type: 'number', description: '最近两次快照之间每小时新增互动，没有两次快照时为 0' },
    trend: { type: ['object', 'null'], description: '只在列表按 score / velocity 排序时返回：最近两次快照的互动量（与 velocity 同一口径），不足两次快照为 null', properties: {
      from: { type: 'object', properties: { at: { type: 'string', format: 'date-time' }, engagement: { type: 'number' } } }, to: { type: 'object', properties: { at: { type: 'string', format: 'date-time' }, engagement: { type: 'number' } } } } },
    score: { type: 'number', description: 'UGC 分：互动量级 + 互动率 + 超出作者基线的倍数 + 增速，越高越值得看（0～约 15）' }, fetched_at: { type: 'string', format: 'date-time' },
    reposted_by: { type: 'array', items: { type: 'string' }, description: '转发过这条的对标账号（小写 handle），没有为空数组' },
    label: { type: ['object', 'null'], properties: {
      relevant: { type: 'boolean', description: '和 MeDo 营销相关。false = 模型判为无关（政治社会新闻、个人生活、炒股炒币、娱乐八卦等），列表与增量默认不给' },
      format: en(UGC_FORMATS), hook: { type: 'string' }, hook_zh: { type: 'string' }, theme: { type: 'string', description: '英文小写主题短语，跨条聚合用' },
      replicable: { type: 'boolean', description: '能不能用 MeDo 一句话做出同款' }, replicate_how: { type: 'string' }, risk: en(UGC_RISKS), fit_platforms: { type: 'array', items: { type: 'string' } },
      summary_zh: { type: 'string' }, labeled_at: { type: 'string', format: 'date-time' } } },
  },
};
const OPP_ITEM = {
  type: 'object',
  description: '一条社区机会帖：帖子原文、采样时的状态、版块的版规口径与模型判定。字段是白名单：不含邮箱、电话（入库前已抹掉），不含平台原始返回。',
  properties: {
    id: { type: 'string', description: 'reddit:<external_id>' }, dataset: { type: 'string', enum: ['opportunities'] }, platform: { type: 'string', enum: ['reddit'] }, external_id: { type: 'string' },
    url: { type: 'string', description: '原帖链接' }, community: { type: 'string', description: '版块名（不带 r/）' }, title: { type: 'string' }, text: { type: 'string', description: '正文，邮箱与电话已替换成占位' },
    author: { type: 'string', description: '发帖人的公开用户名' }, published_at: { type: 'string', format: 'date-time' }, first_seen_at: { type: 'string', format: 'date-time', description: '第一次采到的时间' },
    sampled_at: { type: 'string', format: 'date-time', description: '最近一次采到的时间；locked、archived、comments 是那一刻的状态' }, age_hours: { type: 'integer', description: '发布到现在多少小时（按请求时刻算）' },
    locked: { type: 'boolean' }, archived: { type: 'boolean' }, open: { type: 'boolean', description: '还能回复：没锁、没归档、发布不超过 7 天' }, comments: { type: 'integer' },
    reply_policy: { ...en(REPLY_POLICIES), description: '版规口径：can_mention_tool 可以提工具（须披露关系）/ advice_only 只给方法，不带链接、不点名 / no_reply 只读不回' },
    source_id: { type: 'string' }, query: { type: 'string', description: '搜到它的短语' },
    judgment: { type: 'object', properties: {
      qualified: { type: 'boolean', description: '有明确的建站 / 小应用需求、发帖人是需求方、不是招聘外包' }, scenario: { ...en(OPP_SCENARIOS), description: 'booking 预约询盘 / portal 客户门户与轻管理 / other_site 一般建站' },
      requester_type: en(OPP_REQUESTERS), industry: { type: 'string' }, region_hint: { type: 'string', description: '正文里明确写的地区；没有为 unknown' }, asks_for_tool: { type: 'boolean' },
      suspected_planted: { type: 'boolean', description: '疑似厂商铺垫的托帖；默认不返回这类帖子' }, reply_angle_zh: { type: 'string', description: '回复切入点（一句中文要点，不是回复正文）' },
      summary_zh: { type: 'string' }, judged_at: { type: 'string', format: 'date-time' }, prompt_version: { type: 'string' } } },
  },
};
const PLANTED = q('include_planted', '也返回疑似托帖（judgment.suspected_planted=true）', { type: 'boolean', default: false });
const UGC_DAYS = q('days', '近多少天发布的（UTC 滚动窗口）', int(7, 1, 30));
const COVERAGE = { type: 'object', description: '有用内容里还没归进话题的条数：话题归并有滞后，最近几天的话题 n 偏低', properties: { items: { type: 'integer' }, untopiced: { type: 'integer' } } };
const PROBLEM = { type: 'object', description: 'RFC 9457 problem+json', properties: { type: { type: 'string' }, title: { type: 'string' }, status: { type: 'integer' }, code: { type: 'string' }, detail: { type: 'string' } } };

type Op = { summary: string; description?: string; tag: string; params?: Param[]; scope?: 'public' | 'read' | 'sql'; body?: Record<string, unknown>; ok: Record<string, unknown>; okType?: string };
const OPS: Record<string, Record<'get' | 'post', Op | undefined>> = {} as never;
function op(method: 'get' | 'post', p: string, o: Op) { (OPS[p] ??= { get: undefined, post: undefined })[method] = o; }

op('get', '/v1', { tag: '基础', summary: '入口', scope: 'public', ok: { type: 'object' } });
op('get', '/v1/openapi.json', { tag: '基础', summary: '本描述（OpenAPI 3.1）', scope: 'public', ok: { type: 'object' } });
op('get', '/v1/docs', { tag: '基础', summary: '文档页', scope: 'public', ok: { type: 'string' }, okType: 'text/html' });
op('get', '/v1/me', { tag: '基础', summary: '当前调用方：Key 名称、权限、限额；匿名时 anonymous = true', ok: { type: 'object' } });
op('get', '/v1/datasets', { tag: '基础', summary: '数据集列表', ok: list({ type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' } } }) });
op('get', '/v1/status', { tag: '基础', summary: '数据新鲜度：最近一次采集完成时间、待打标条数、采集资金是否偏低', ok: { type: 'object', properties: { last_collect_at: { type: ['string', 'null'] }, unlabeled: { type: 'integer' }, collection_funds_low: { type: 'boolean' } } } });
op('get', '/v1/budget', { tag: '基础', summary: '各数据集的预算状态：今天与本月花费、日预算、月上限、竞品停采线，以及是否快到上限（warn）或闸门已停（stopped）。要带 Key，办公网匿名也不行', ok: { type: 'object', properties: {
  at: { type: 'string', format: 'date-time' }, month: { type: 'string' }, level: { type: 'string', enum: ['ok', 'warn', 'stopped'] }, warn_ratio: { type: 'number' },
  items: { type: 'array', items: { type: 'object', properties: { dataset: { type: 'string' }, name: { type: 'string' }, level: { type: 'string', enum: ['ok', 'warn', 'stopped'] },
    stops: { type: 'array', items: { type: 'string', enum: ['day', 'month', 'competitor'] } }, day_spend: { type: 'number' }, day_cap: { type: 'number' }, month_spend: { type: 'number' },
    month_cap: { type: 'number' }, competitor_stop: { type: ['number', 'null'] }, message: { type: 'string' } } } } } } });

op('get', '/v1/items', {
  tag: '内容', summary: '列内容 / 关键词搜索',
  description: '默认只返回有用的内容（useful=false 看全部）。有关键词时摘要命中的排前面。翻页用 next_cursor，翻到底为 null；深翻（超过 1 万条）请缩小时间范围或改用 /v1/items/changes。stats=true 额外返回命中总数、去重人数和按主产品小计。',
  params: [P.words, q('match', 'any = 任一关键词，all = 全部关键词', en(['any', 'all'])), q('in', 'summary = 只在摘要/标题/引语里找，all = 也找原文', en(['summary', 'all'])),
    P.product, q('brand', '只要主产品是它的内容'), P.signal, P.role, P.track, q('platform', '平台：x、reddit、reddit_comment、hn 等'), q('source_id', '信息源 id'), q('topic_id', '话题 id'),
    q('useful', '默认 true 只看有用的；false = 全部', { type: 'boolean', default: true }), P.days(7), q('since', '起始时间（含），YYYY-MM-DD 或 ISO 8601；给了就不用 days'), q('until', '结束时间（不含）'),
    P.limit(50), q('cursor', '上一页返回的 next_cursor'), q('stats', '返回汇总数字', { type: 'boolean', default: false }), P.fullText],
  ok: list(ref('Item'), { next_cursor: { type: ['string', 'null'] }, stats: { type: 'object', properties: { matched: { type: 'integer' }, in_summary: { type: 'integer' }, people: { type: 'integer' }, by_product: { type: 'array', items: { type: 'object' } } } } }),
});
op('get', '/v1/items/changes', {
  tag: '内容', summary: '增量拉取（同步到自己库用）',
  description: '按标签（或人工改动）写入时间从早到晚返回新增或改过标签的内容，默认包括被改成「没用」的，按 id 覆盖、按 useful 决定留不留。第一次可传 since（默认最近 1 天），之后把 next_cursor 存起来、下次原样传回；has_more = true 时立刻再拉一页。最近 5 秒内写入的下一次才给。',
  params: [q('cursor', '上次返回的 next_cursor'), q('since', '没有 cursor 时从哪个时间开始（标签写入时间）'), q('useful', 'true 只要有用的；不传或 false = 全部', { type: 'boolean', default: false }), P.limit(200), P.fullText],
  ok: list(ref('Item'), { next_cursor: { type: 'string' }, has_more: { type: 'boolean' } }),
});
op('get', '/v1/items/{platform}/{external_id}', { tag: '内容', summary: '一条内容（完整原文）', params: [path('platform', '平台'), path('external_id', '平台内 id')], ok: { type: 'object', properties: { data: ref('Item') } } });

op('get', '/v1/topics', {
  tag: '话题', summary: '话题排行',
  description: 'n / people / prev 只统计筛选范围内；total 是全量累计。stats 是去重后的合计（命中话题里的全部内容，官方动作也算）。coverage 给出话题覆盖比例。带 track 且对比期早于赛道标签上线日时返回 note，此时不谈涨跌。',
  params: [P.words, P.product, q('kind', '话题类型（信号类型）', en(SIGNAL_TYPES)), P.track, q('sort', 'n 条数 / people 人数 / growth 涨幅', en(['n', 'people', 'growth'])), q('ids', '只看这些话题，逗号分隔'), P.days(7), P.limit(20)],
  ok: list(ref('TopicRow'), { stats: { type: 'object' }, coverage: ref('Coverage'), note: { type: 'string' } }),
});
op('get', '/v1/topics/{id}', { tag: '话题', summary: '一个话题：说明、按产品分布、原文', description: '不带 days 时产品分布和原文都是全部时间的。已被合并的话题自动跟到合并后的话题，data.merged_from 是原 id。data.sample_url 是话题最有代表性的一条原文。',
  params: [path('id', '话题 id'), P.product, P.role, q('days', '只看最近多少天', int(30, 1, 365)), P.limit(20)], ok: { type: 'object', properties: { data: { type: 'object' }, by_product: { type: 'array', items: { type: 'object' } }, items: { type: 'array', items: ref('Item') } } } });

op('get', '/v1/products', { tag: '产品', summary: '跟踪的产品名单（slug、名称、档位、主赛道与全部赛道、是否 Wizstar 自家）', ok: list({ type: 'object' }) });
op('get', '/v1/products/{slug}/summary', { tag: '产品', summary: '某产品一页看完：信号 × 来源角色、用户卡点与需求求助话题（按该产品口径计数）、还没归进话题的用户卡点与需求求助、官方动作',
  description: '口径是「提到这个产品」。时间范围内没有提到它的有用内容时返回 404，detail 里列出名字相近的产品。不在跟踪名单里的产品也能查（product.listed = false）。',
  params: [path('slug', '产品 slug'), P.days(30), q('limit', '每个列表最多几条', int(8, 1, 100))], ok: { type: 'object' } });
op('get', '/v1/overview', { tag: '产品', summary: '领域全景：信号类型总数、产品 × 信号、条数最多与涨得最快（至少 3 条且比上一段多）的话题、话题覆盖', params: [P.days(7), P.track], ok: { type: 'object' } });
op('get', '/v1/sources', { tag: '产品', summary: '信息源与健康状态', ok: list({ type: 'object' }) });

op('get', '/v1/reports', { tag: '报告', summary: '日报 / 近 7 天简报', params: [q('type', 'daily 日报 / weekly 近 7 天简报', en(['daily', 'weekly'])), q('day', '统计周期第一天 YYYY-MM-DD'), P.limit(7, 60)], ok: list({ type: 'object' }) });
op('get', '/v1/weekly', { tag: '报告', summary: '周报列表（每周三生成）', params: [P.limit(20, 100)], ok: list({ type: 'object' }) });
op('get', '/v1/weekly/{doc_id}', { tag: '报告', summary: '一份周报（正文 HTML）', params: [path('doc_id', 'w-<周三日期> 或 s-<截止日期>')], ok: { type: 'object' } });

op('get', '/v1/marketing/items', {
  tag: '营销', summary: '营销爆款内容列表（完整原文）',
  description: '默认只给爆款：同平台近 7 天互动前 30%，或超过作者基线 3 倍，这些条目打过营销标签；模型判为和营销无关的默认不给（见 offtopic）。hits_only=false 时也给没进爆款的条目（label 为 null）。排序在服务端按 UGC 分算，用 next_cursor 翻页，最多翻到第 5000 条；要全量同步用 /v1/marketing/items/changes。',
  params: [q('platform', '平台', en(UGC_PLATFORMS)), q('discovery', '怎么发现的', en(UGC_DISCOVERY)), q('theme', '营销标签的主题短语（英文小写，精确匹配）'), q('author', '作者账号（handle，不分大小写，可带 @）'),
    q('q', '关键词，可重复，全部命中（在原文和标题里找）', { type: 'array', items: { type: 'string' } }), UGC_DAYS,
    q('hits_only', '只要爆款（打过营销标签的）', { type: 'boolean', default: true }),
    q('offtopic', '模型判为和营销无关的条目：hide 不给（hits_only=false 时也不给）/ include 一起给 / only 只给无关的（抽查用）', { ...en(UGC_OFFTOPIC), default: 'hide' }), q('replicable', '只要能 / 不能用 MeDo 做同款的', { type: 'boolean' }),
    q('min_score', 'UGC 分下限', { type: 'number', minimum: 0, maximum: 20 }), q('sort', '排序：score UGC 分 / engagement 互动量 / velocity 增速 / published 发布时间', { ...en(['score', 'engagement', 'velocity', 'published']), default: 'score' }),
    P.limit(50), q('cursor', '上一页的 next_cursor')],
  ok: list(ref('UgcItem'), { next_cursor: { type: ['string', 'null'] } }),
});
op('get', '/v1/marketing/items/changes', {
  tag: '营销', summary: '增量拉取：新进爆款或标签改过的条目',
  description: '按营销标签写入时间排序，游标包含时间和主键，不漏不重。互动数的变化不进增量；要最新互动数看列表或单条。判为和营销无关的条目（label.relevant=false）默认不给正文，只在 removed 里列出键（含第一次打标就判为无关的；重判成无关的条目，已同步过的副本据此删掉），带 include_offtopic=true 才放进 data。第一次可用 since（UTC 日期或时间）起步，之后只传 next_cursor。',
  params: [q('cursor', '上次返回的 next_cursor'), q('since', '没有游标时从这个时间开始（UTC）'), q('include_offtopic', '判为无关的也放进 data', { type: 'boolean', default: false }), P.limit(200)],
  ok: list(ref('UgcItem'), { removed: { type: 'array', items: { type: 'object', properties: { platform: { type: 'string' }, external_id: { type: 'string' }, reason: { type: 'string', enum: ['offtopic'] } } } }, next_cursor: { type: ['string', 'null'] }, has_more: { type: 'boolean' } }),
});
op('get', '/v1/marketing/items/{platform}/{external_id}', { tag: '营销', summary: '一条营销内容：原文、标签、历次互动快照与媒体链接',
  description: '字段与列表相同（原文、标题、链接、作者公开名与粉丝数、互动数、标签），另加历次快照与媒体链接（图片、视频、封面）。不返回平台原始返回，不含邮箱、电话等联系方式。',
  params: [path('platform', '平台'), path('external_id', '平台内 id')],
  ok: { type: 'object', properties: { data: { allOf: [ref('UgcItem'), { type: 'object', properties: { snapshots: { type: 'array', items: { type: 'object', properties: { at: { type: 'string' }, age_hours: { type: 'number' }, metrics: { type: 'object' } } } }, media: { type: 'array', items: { type: 'string' }, description: '图片、视频、封面的 https 链接（平台 CDN，可能过期）' } } }] } } } });
op('get', '/v1/marketing/creators', {
  tag: '营销', summary: '对标账号：候选、跟踪中、降频、已移除',
  description: '候选由爆款自动发现（30 天内 2 次进爆款，或单条超过基线 3 倍）；转为跟踪要人在策略中心批准提案；30 天没进爆款先降频，再 30 天移除。baseline 是作者近期帖子互动量的中位数。',
  params: [q('status', '状态', en(CREATOR_STATUS)), q('platform', '平台', en(UGC_PLATFORMS)), q('category', '分类，照返回的 category 原文写（如「中文 AI 博主」）；none 是没有分类的（自动发现的账号）', { type: 'string', maxLength: 40 }), P.limit(100)],
  ok: list({ type: 'object', properties: { platform: { type: 'string' }, handle: { type: 'string' }, display_name: { type: 'string' }, followers: { type: 'integer' }, category: { type: 'string' }, status: en(CREATOR_STATUS),
    origin: { type: 'string' }, baseline: { type: 'number' }, hits_30d: { type: 'integer' }, last_hit_at: { type: 'string' }, first_seen: { type: 'string' }, note: { type: 'string' }, updated_at: { type: 'string' } } }),
});
op('get', '/v1/marketing/ads', {
  tag: '营销', summary: '竞品在投广告（Meta 广告库、Google 广告透明度中心）',
  description: '每周抓一次（每次一页：Meta 30 条、Google 40 条），按广告开始投放时间倒序。只覆盖策略里配置的竞品主页和域名。active 表示还在投：最近一次见到时广告库标为在投，且近 15 天（两轮抓取）内还见到过；连着两轮没出现的算不在投。',
  params: [q('advertiser', '竞品名（不区分大小写）'), q('network', '广告平台', en(['meta', 'google'])), q('active', '只要还在投的（含义见上）', { type: 'boolean', default: false }), q('days', '近多少天抓到的', int(30, 1, 365)), P.limit(100)],
  ok: list({ type: 'object', properties: { network: { type: 'string' }, ad_id: { type: 'string' }, advertiser: { type: 'string' }, page_id: { type: 'string' }, domain: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' },
    cta: { type: 'string' }, landing_url: { type: 'string' }, media_url: { type: 'string' }, started_at: { type: 'string' }, ended_at: { type: 'string' }, active: { type: 'boolean' }, fetched_at: { type: 'string' } } }),
});
op('get', '/v1/marketing/picks', {
  tag: '营销', summary: '每日精选：北京时间每天 9 点选出的前 20 条',
  description: '从近 48 小时发布、已进爆款（判为和营销相关）的条目里按 UGC 分选，同平台最多 6 条、同作者最多 2 条。每天一份存档，days 是有精选的日期（最近 60 天）。精选之后才判为无关的条目不再返回，rank 按剩下的重排。',
  params: [q('day', '北京时间日期 YYYY-MM-DD，不传取最近一天')],
  ok: { type: 'object', properties: { day: { type: ['string', 'null'] }, days: { type: 'array', items: { type: 'string' } }, data: { type: 'array', items: { type: 'object', properties: { day: { type: 'string' }, rank: { type: 'integer' }, reason: { type: 'string' }, item: ref('UgcItem') } } } } },
});

op('get', '/v1/opportunities/items', {
  tag: '机会帖', summary: '社区机会帖列表（Reddit 小商家与无代码版块的求助帖）',
  description: '只给模型判过的帖子，新发的在前。默认只给合格、不是疑似托帖的；open=true 只要还能回复的（没锁、没归档、7 天内）。每条带版块的版规口径 reply_policy，回复由人工按口径写，提到 MeDo 要披露关系。每天两轮采集（UTC 07:20、14:20）。',
  params: [q('scenario', '场景', en(OPP_SCENARIOS)), q('community', '版块名，例如 smallbusiness'), q('reply_policy', '版规口径', en(REPLY_POLICIES)), q('days', '近多少天发布的（UTC 滚动窗口）', int(7, 1, 30)),
    q('qualified', '合格 / 不合格', { type: 'boolean', default: true }), q('open', '只要还能回复的', { type: 'boolean', default: false }), PLANTED, P.limit(50), q('cursor', '上一页的 next_cursor')],
  ok: list(ref('OppItem'), { next_cursor: { type: ['string', 'null'] } }),
});
op('get', '/v1/opportunities/items/changes', {
  tag: '机会帖', summary: '增量拉取：新判定或重判过的机会帖',
  description: '按判定写入时间排序，游标包含时间和主键，不漏不重。合格与不合格都给，按 judgment.qualified 取；疑似托帖默认不给正文，只在 removed 里列出 id（含第一次判定就是托帖的；重判成托帖的帖子，已同步过的副本据此删掉），带 include_planted=true 才和其他帖子一样放进 data。第一次可用 since（UTC 日期或时间）起步，之后只传 next_cursor。',
  params: [q('cursor', '上次返回的 next_cursor'), q('since', '没有游标时从这个时间开始（UTC）'), PLANTED, P.limit(200)],
  ok: list(ref('OppItem'), { removed: { type: 'array', items: { type: 'object', properties: { platform: { type: 'string' }, external_id: { type: 'string' }, reason: { type: 'string', enum: ['suspected_planted'] } } } }, next_cursor: { type: ['string', 'null'] }, has_more: { type: 'boolean' } }),
});
op('get', '/v1/opportunities/items/reddit/{external_id}', {
  tag: '机会帖', summary: '一条机会帖', description: '字段与列表相同。疑似托帖不带 include_planted=true 时返回 404。',
  params: [path('external_id', 'Reddit 帖子 id，例如 1yekwxr'), PLANTED], ok: { type: 'object', properties: { data: ref('OppItem') } },
});

op('get', '/v1/schema', { tag: 'SQL', summary: 'SQL 能查的表、列与占位符', scope: 'sql', ok: { type: 'object' } });
op('post', '/v1/sql', {
  tag: 'SQL', summary: '只读 SQL', scope: 'sql',
  description: `一条 SELECT / WITH / DESCRIBE / SHOW / EXPLAIN。{items} 展开成与 /v1/items 同口径的宽表，{topics} 是每个话题的最新版本。最多 ${API_SQL_MAX_ROWS} 行（truncated 表示还有更多，总数请用 count()），单次 ${API_SQL_TIMEOUT_S} 秒。需要 sql 权限的 Key，每分钟默认 ${API_DEFAULT_SQL_PER_MIN} 次。`,
  body: { type: 'object', required: ['query'], properties: { query: { type: 'string' }, max_rows: int(1000, 1, API_SQL_MAX_ROWS) } },
  ok: { type: 'object', properties: { columns: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string' } } } }, rows: { type: 'array', items: { type: 'array' } }, truncated: { type: 'boolean' }, elapsed_ms: { type: 'integer' }, rows_read: { type: 'integer' } } },
});

const ERR = (d: string) => ({ description: d, content: { 'application/problem+json': { schema: ref('Problem') } } });

export function openApiSpec(): Record<string, unknown> {
  const paths: Record<string, unknown> = {};
  for (const [p, ms] of Object.entries(OPS)) {
    const item: Record<string, unknown> = {};
    for (const m of ['get', 'post'] as const) {
      const o = ms[m];
      if (!o) continue;
      const scope = o.scope ?? 'read';
      item[m] = {
        tags: [o.tag], summary: o.summary, ...(o.description ? { description: o.description } : {}), operationId: `${m}${p.replace(/[^a-zA-Z0-9]+(.)?/g, (_, c: string) => (c ? c.toUpperCase() : ''))}`,
        ...(o.params ? { parameters: o.params } : {}),
        ...(o.body ? { requestBody: { required: true, content: { 'application/json': { schema: o.body } } } } : {}),
        security: scope === 'public' ? [] : scope === 'sql' ? [{ bearer: ['sql'] }, { apiKeyHeader: ['sql'] }] : [{ bearer: ['read'] }, { apiKeyHeader: ['read'] }, {}],
        'x-scope': scope,
        responses: {
          200: { description: 'OK', content: { [o.okType ?? 'application/json']: { schema: o.ok } } },
          ...(scope === 'public' ? {} : { 400: ERR('参数不对'), 401: ERR('缺 Key 或 Key 无效'), 403: ERR('Key 没有这个权限'), 429: ERR('超过限额，看 Retry-After') }),
        },
      };
    }
    paths[p] = item;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'MeDo 雷达数据 API', version: '1.0.0',
      description: `MeDo 雷达的只读数据接口。数据集：${DATASETS.filter((d) => d.open).map((d) => `${d.id}（${d.name}）`).join('、')}。所有时间都是 UTC。`,
    },
    servers: [{ url: 'https://radar-api.dev.medo.dev', description: '公网，必须带 Key' }, { url: 'https://radar.dev.medo.dev', description: '办公网，读接口可匿名' }],
    tags: ['基础', '内容', '话题', '产品', '报告', '营销', '机会帖', 'SQL'].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', description: 'Authorization: Bearer rdr_…' },
        apiKeyHeader: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
      },
      schemas: { Item: ITEM, UgcItem: UGC_ITEM, OppItem: OPP_ITEM, TopicRow: TOPIC_ROW, Coverage: COVERAGE, Problem: PROBLEM },
    },
  };
}

/** spec 里所有 METHOD /path（测试核对控制器路由用）。 */
export function specRoutes(): string[] {
  return Object.entries(OPS).flatMap(([p, ms]) => (['get', 'post'] as const).filter((m) => ms[m]).map((m) => `${m.toUpperCase()} ${p.replace(/\{([^}]+)\}/g, ':$1')}`));
}

const h = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const typeOf = (s: Record<string, unknown>): string => s.enum ? (s.enum as string[]).join(' / ') : s.type === 'array' ? `${typeOf((s.items as Record<string, unknown>) ?? {})}[]` : String(s.type ?? '');

let cachedDocs = '';
export function docsHtml(): string {
  if (cachedDocs) return cachedDocs;
  const sections = ['基础', '内容', '话题', '产品', '报告', '营销', '机会帖', 'SQL'].map((tag) => {
    const ops = Object.entries(OPS).flatMap(([p, ms]) => (['get', 'post'] as const).filter((m) => ms[m]?.tag === tag).map((m) => ({ p, m, o: ms[m]! })));
    return `<section><h2 id="tag-${h(tag)}">${h(tag)}</h2>${ops.map(({ p, m, o }) => `
      <article class="op"><h3><span class="m m-${m}">${m.toUpperCase()}</span> <code>${h(p)}</code> <span class="scope">${{ public: '无需鉴权', read: 'read', sql: '需 sql 权限' }[o.scope ?? 'read']}</span></h3>
      <p>${h(o.summary)}</p>${o.description ? `<p class="desc">${h(o.description)}</p>` : ''}
      ${o.params?.length ? `<table><thead><tr><th scope="col">参数</th><th scope="col">位置</th><th scope="col">类型 / 默认</th><th scope="col">说明</th></tr></thead><tbody>${o.params.map((x) => `<tr><td><code>${h(x.name)}</code></td><td>${x.in === 'path' ? '路径' : '查询'}</td><td>${h(typeOf(x.schema))}${x.schema.default !== undefined ? `，默认 ${h(x.schema.default)}` : ''}</td><td>${h(x.description)}</td></tr>`).join('')}</tbody></table>` : ''}
      ${o.body ? `<p>请求体：<code>{"query": "SELECT …", "max_rows": 1000}</code></p>` : ''}</article>`).join('')}</section>`;
  }).join('');
  cachedDocs = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MeDo 雷达数据 API</title>
<style>body{font:15px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif;margin:0;color:#1d2330;background:#f7f8fa}main{max-width:960px;margin:0 auto;padding:32px 20px 64px}
h1{font-size:28px;margin:0 0 8px}h2{margin:40px 0 12px;font-size:21px}h3{font-size:16px;margin:0 0 6px;display:flex;flex-wrap:wrap;gap:8px;align-items:center}code,pre{font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
pre{background:#11151c;color:#e8eaee;padding:14px 16px;border-radius:8px;overflow:auto}.op{background:#fff;border:1px solid #e3e6eb;border-radius:10px;padding:16px 18px;margin:12px 0}
.m{font:600 12px/1 ui-monospace,monospace;padding:4px 7px;border-radius:5px;color:#fff}.m-get{background:#1f6feb}.m-post{background:#1a7f37}.scope{font-size:12px;color:#57606a;border:1px solid #d0d7de;border-radius:999px;padding:1px 8px}
.desc{color:#424a53}table{border-collapse:collapse;width:100%;display:block;overflow-x:auto;font-size:13.5px}th,td{border-top:1px solid #eaeef2;padding:6px 8px;text-align:left;vertical-align:top}th{color:#57606a;font-weight:600}
td code{word-break:break-all}.note{background:#fff;border:1px solid #e3e6eb;border-radius:10px;padding:12px 16px}a{color:#0b57d0}</style></head><body><main>
<h1>MeDo 雷达数据 API</h1>
<p>Agent 领域公开内容的只读数据接口：X、Reddit、Hacker News、Product Hunt、官方更新页与博客，模型判过有没有用、属于哪个产品和信号类型，并归并成话题（数据集 <code>product_intel</code>，路径 <code>/v1/items</code>、<code>/v1/topics</code> 等）；以及各平台正在起量的营销内容、对标账号与竞品广告（数据集 <code>marketing_ugc</code>，路径 <code>/v1/marketing/*</code>）；以及 Reddit 小商家与无代码版块里在找预约页、客户门户或建站做法的求助帖（数据集 <code>opportunities</code>，路径 <code>/v1/opportunities/*</code>）。机器可读描述：<a href="/v1/openapi.json">/v1/openapi.json</a>（OpenAPI 3.1）。</p>
<h2 id="auth">鉴权</h2>
<div class="note"><p>公网地址 <code>https://radar-api.dev.medo.dev</code> 必须带 Key：<code>Authorization: Bearer rdr_…</code> 或 <code>X-API-Key: rdr_…</code>。办公网地址 <code>https://radar.dev.medo.dev</code> 的读接口可以不带 Key。Key 向雷达管理员申请，只在创建时显示一次，只能放在服务端（环境变量或密钥管理），不要写进前端代码或仓库。</p>
<p>权限：<code>read</code> = 全部读接口；<code>sql</code> = 额外允许只读 SQL。数据集：Key 只能读授权给它的数据集，授权为 <code>*</code> 的 Key 能读全部已开放的数据集；没有授权时返回 403 <code>dataset_forbidden</code>。只读 SQL 目前只开放产品情报的表。</p></div>
<h2 id="limits">限额</h2>
<div class="note"><p>每个 Key 普通接口每分钟 ${API_DEFAULT_RATE_PER_MIN} 次，办公网匿名每个 IP 每分钟 ${API_ANON_RATE_PER_MIN} 次；SQL 每个 Key 每分钟 ${API_DEFAULT_SQL_PER_MIN} 次、单次 ${API_SQL_TIMEOUT_S} 秒、最多 ${API_SQL_MAX_ROWS} 行。单页最多 ${API_PAGE_MAX} 条。每个响应带 <code>RateLimit-Limit</code>、<code>RateLimit-Remaining</code>、<code>RateLimit-Reset</code>；超限返回 429 和 <code>Retry-After</code>（秒）。</p></div>
<h2 id="numbers">读数字</h2>
<div class="note"><ul><li><code>n</code>、<code>people</code>、<code>prev</code> 只统计筛选范围内；<code>prev</code> 是再往前同样长的一段。<code>total</code> 是话题全部时间、全部产品的累计，说单个产品时只用 <code>n</code>。</li>
<li>一条内容只属于一个话题，<code>n</code> 可以相加；<code>people</code> 不能相加，去重人数看 <code>stats</code>。</li><li>话题归并有滞后，最近几天约三成内容还没归进话题，看 <code>coverage</code>。</li>
<li>赛道标签从 2026-10-02 才有；全库数据从 2026 年 9 月中旬起量。</li><li>产品、信号类型、话题归属由模型判断，会有错；下结论前看原文（<code>url</code>）。雷达只覆盖它抓取名单里的产品和渠道。</li></ul></div>
<h2 id="example">示例</h2>
<pre>curl -H "Authorization: Bearer $RADAR_API_KEY" \\
  "https://radar-api.dev.medo.dev/v1/items?product=lovable&amp;signal=用户卡点&amp;role=user&amp;days=7&amp;limit=50"</pre>
<h2 id="errors">错误</h2>
<div class="note"><p>错误统一为 <code>application/problem+json</code>：<code>{"type","title","status","code","detail"}</code>。常见 code：<code>key_required</code>、<code>invalid_key</code>、<code>insufficient_scope</code>、<code>rate_limited</code>、<code>invalid_param</code>、<code>invalid_cursor</code>、<code>not_found</code>、<code>unknown_product</code>、<code>dataset_forbidden</code>、<code>cursor_too_deep</code>、<code>invalid_sql</code>、<code>sql_error</code>、<code>sql_timeout</code>。</p></div>
${sections}
</main></body></html>`;
  return cachedDocs;
}
