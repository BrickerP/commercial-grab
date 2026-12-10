// 出厂能力基线与平台政策：PRD「Wizstar 能力基线」「平台 AI 直播政策」两节表格逐条转写（2026-12-10 核验）。
// 状态、出处类型、出处链接、核验日期、冲突标记照抄 PRD；PRD 只写了出处名称、没给链接的，source_url 留空、出处名称写进 note，不编链接。
// 直播的平台与站点按「平台 + 市场」拆成单独的条目（live_<platform>_<market>），线索按平台和市场对照支持状态时直接按 id 找。
import type { Capability, PlatformPolicy } from '@medo-radar/shared';

export const BASELINE_VERIFIED_AT = '2026-12-10';
export const SEED_ACTOR = 'system:seed';

type CapSeed = Pick<Capability, 'capability_id' | 'domain' | 'name' | 'statement' | 'status' | 'source_type' | 'source_url'> & Partial<Pick<Capability, 'limits' | 'languages' | 'entry' | 'conflict' | 'note'>>;
type PolicySeed = Pick<PlatformPolicy, 'platform' | 'market' | 'policy_id' | 'topic' | 'statement' | 'risk' | 'source_url' | 'source_type'> & Partial<Pick<PlatformPolicy, 'note'>>;

const W = 'https://wizstar.com';
const LANG12 = ['英语', '中文', '葡萄牙语', '印尼语', '德语', '法语', '西班牙语', '泰语', '越南语', '日语', '韩语', '阿拉伯语'];
const AGENT_CONFLICT = '出处冲突：帮助中心的 Premium 模型只列了 Seedance 2.0 和 Kling 3.0 Omni，功能页另列 Seedance 2.5、MiniMax H3；出片分辨率两处说法也不一致，待内部确认以哪个为准';

const CAPS: CapSeed[] = [
  // ---------- Wizstar Agent ----------
  {
    capability_id: 'agent', domain: '视频生成', name: 'Wizstar Agent（Creative Agent V2.0）', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide`, entry: '自助体验',
    statement: '电商模式：Fast Mode 固定 15 秒、只收图片、跳过分镜和脚本确认；Premium Mode 4–60 秒，Seedance 2.0 支持 4–15 秒、Kling 3.0 Omni 支持 5–60 秒。创意模式 5–30 秒。需求概览、分镜、脚本、分镜视频逐步确认；9:16 与 16:9',
    limits: '对白、配音和字幕当前只支持英语', languages: ['英语'], conflict: true, note: AGENT_CONFLICT,
  },
  {
    capability_id: 'agent_promo', domain: '视频生成', name: 'Wizstar Agent（落地页）', status: '官方宣传', source_type: '功能页', source_url: `${W}/features/ai-video-agent`, entry: '自助体验',
    statement: '自动规划分镜、按镜头选模型（Seedance 2.5 单镜最长 30 秒、可多张参考图，另有 Seedance 2.0、MiniMax H3、Kling 3.0 Omni）；只改单个镜头、角色或台词，不必整片重来；同一项目内跨镜头保持角色和风格一致；当前出片 720P',
    conflict: true, note: AGENT_CONFLICT,
  },
  // ---------- AI Avatar ----------
  {
    capability_id: 'ai_avatar', domain: '数字人视频', name: 'AI Avatar', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/tool-user-guide`, entry: '自助体验',
    statement: '一次最多 10 段脚本批量生成口播视频，每段最多 1,000 字；公共库或克隆的形象与声音；内置中、英、日、印尼语的脚本翻译',
    limits: '每段脚本最多 1,000 字，一次最多 10 段', languages: LANG12,
  },
  {
    capability_id: 'ai_avatar_promo', domain: '数字人视频', name: 'AI Avatar（功能页）', status: '官方宣传', source_type: '功能页', source_url: `${W}/features/ai-avatar`,
    statement: '照片或视频生成说话视频，支持侧脸和部分遮挡',
  },
  {
    capability_id: 'ai_avatar_enterprise_promo', domain: '数字人视频', name: 'AI Avatar 形象与声音数量（企业页）', status: '官方宣传', source_type: '企业方案页', source_url: `${W}/enterprise`,
    statement: '企业页称 130+ 精品形象、250+ 声音',
  },
  {
    capability_id: 'ai_avatar_turbo', domain: '数字人视频', name: 'AI Avatar (Turbo)', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/tool-user-guide`, entry: '自助体验',
    statement: '视频对口型或照片说话；脚本最多 1,000 字或音频最长 5 分钟；可描述情绪、动作、镜头；按实际生成时长计费，失败退积分',
    limits: '脚本最多 1,000 字或音频最长 5 分钟', languages: LANG12, note: `另见 ${W}/help-guide/faq`,
  },
  // ---------- 形象与声音克隆 ----------
  {
    capability_id: 'clone', domain: '形象与声音', name: '形象与声音克隆', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/faq`, entry: '自助体验',
    statement: '实景形象（视频和直播都能用）、绿幕形象（只能用于直播）；形象素材为 30 秒到 30 分钟的视频，声音素材 10–300 秒；声音克隆每次 80 积分，形象克隆按素材时长每 60 秒 1,100 积分',
    limits: '克隆的形象和声音只能用于 AI Avatar、AI Avatar (Turbo) 和直播，Video Agent 和其他视频工具暂不支持',
  },
  // ---------- 数字人直播 ----------
  {
    capability_id: 'live', domain: '数字人直播', name: '数字人直播', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/live-operation-manual`, entry: '商务咨询',
    statement: '单独购买的直播订阅（月付或年付，「高价增值服务」），不含在普通套餐里。2D 真人虚拟主播、直播脚本、直播间装修、Smart Reply 实时回复评论',
    limits: '需单独购买直播订阅',
  },
  ...([['tw', '台湾', '繁体中文'], ['id', '印尼', '印尼语'], ['th', '泰国', '泰语']] as const).map(([m, label, lang]): CapSeed => ({
    capability_id: `live_shopee_${m}`, domain: '平台与站点', name: `Shopee ${label}站直播`, status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/live-operation-manual`, entry: '商务咨询',
    statement: `接入 Shopee 开放平台，一键授权（卖家主播、联盟主播两种角色，授权 365 天有效），支持 Shopee ${label}站点；自动同步在售商品和上次直播的商品；讲解时自动弹商品卡；直播控制台看成交额、在线人数和时长；脚本提供${lang}，可用 AI 生成多语言脚本`,
    limits: '需店铺已开通直播权限并联系运营开通 Wizstar 海外直播权限；商品只能在 Shopee 卖家中心改', languages: [lang],
  })),
  {
    capability_id: 'live_other_platforms', domain: '平台与站点', name: '其他平台直播（OBS 推流）', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/live-operation-manual`, entry: '商务咨询',
    statement: '经 OBS 和虚拟摄像头、虚拟麦克风推流，读评论要装抓取插件',
    limits: '只支持 Chrome，对电脑配置有要求',
  },
  {
    capability_id: 'live_promo', domain: '数字人直播', name: '24/7 AI 主播（功能页）', status: '官方宣传', source_type: '功能页', source_url: `${W}/features`,
    statement: '功能页「24/7 AI 主播」',
  },
  {
    capability_id: 'live_enterprise_cases', domain: '数字人直播', name: '直播企业案例', status: '官方宣传', source_type: '企业方案页', source_url: `${W}/enterprise`,
    statement: '企业案例：一汽大众（线索成本降 55%）、零跑、北汽越野、美的、三星 App 内直播等',
  },
  {
    capability_id: 'live_third_party', domain: '数字人直播', name: '直播（第三方转述）', status: '公开资料未观察到', source_type: '第三方转述', source_url: '',
    statement: '第三方转述的产品资料称 3,000+ 形象、面向 TikTok、YouTube、Shopee、Lazada，直播有单独价目',
    note: '第三方转述只作补充说明，不升级成官方确认；PRD 未记原文链接',
  },
  // ---------- 数字人实时互动 ----------
  {
    capability_id: 'realtime', domain: '实时互动', name: '数字人实时互动', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/realtime-interaction-guide`, entry: 'Demo',
    statement: '自然语言对话，可打断，多语言理解；表情和动作随对话编排；能看懂用户所处的画面；约 1 秒起答；长期记忆；实时字幕；云端或端侧渲染，ASR、LLM、TTS 全链路接入；Android、iOS、Web SDK；可经 API 接企业知识库',
  },
  {
    capability_id: 'realtime_promo', domain: '实时互动', name: '实时互动企业场景（企业方案页）', status: '官方宣传', source_type: '企业方案页', source_url: `${W}/enterprise/sales`,
    statement: '企业方案页：AI 销售顾问、产品演示、地产、汽车、银行保险导购、门店 Kiosk', note: `另见 ${W}/enterprise/off-market-services`,
  },
  {
    capability_id: 'realtime_media', domain: '实时互动', name: '实时互动（媒体报道）', status: '公开资料未观察到', source_type: '媒体报道', source_url: '',
    statement: '媒体报道称响应小于 2 秒、24 小时长期记忆、情绪识别', note: '媒体报道只作补充说明，不升级成官方确认；PRD 未记原文链接',
  },
  {
    capability_id: 'realtime_third_party', domain: '实时互动', name: '实时互动（第三方转述）', status: '公开资料未观察到', source_type: '第三方转述', source_url: '',
    statement: '第三方转述称 16 种语言、可接 CRM 和预约系统', note: '第三方转述只作补充说明，不升级成官方确认；PRD 未记原文链接',
  },
  // ---------- 视频翻译 ----------
  {
    capability_id: 'video_translate', domain: '视频翻译与配音', name: '视频翻译', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/tool-user-guide`, entry: '自助体验',
    statement: '字幕、AI 配音、唇形同步，可保留原声音色；网页端 99 种输入语言、75 种输出语言，可只出配音不对口型；视频最长 60 分钟',
    limits: '视频最长 60 分钟',
  },
  {
    capability_id: 'video_translate_promo', domain: '视频翻译与配音', name: '视频翻译语言数（首页、企业页、定价页）', status: '官方宣传', source_type: '定价页', source_url: `${W}/pricing`,
    statement: '首页和企业页写 75+ 语言，定价页写任意语言', note: `另见 ${W}/compare`,
  },
  // ---------- 电商工具 ----------
  {
    capability_id: 'ecommerce_tools', domain: '视频生成', name: '电商工具', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/tool-user-guide`, entry: '自助体验',
    statement: '商品图转视频（主图加可选的细节图、场景图，出带字幕和口型的可编辑视频）；商品图；爆款视频复刻（参考 10–90 秒的视频学脚本和镜头，可解析 Amazon、TikTok Shop、Shopify 的商品链接，按商品推荐站外热门广告）',
    limits: '爆款视频复刻的参考视频 10–90 秒', note: `另见 ${W}/compare`,
  },
  {
    capability_id: 'ecommerce_features_promo', domain: '视频生成', name: '电商视频（功能页）', status: '官方宣传', source_type: '功能页', source_url: `${W}/features`,
    statement: '功能页另有 AI 广告生成、促销视频、短广告视频',
  },
  {
    capability_id: 'ecommerce_enterprise_promo', domain: '企业与 API', name: '企业电商方案', status: '官方宣传', source_type: '企业方案页', source_url: `${W}/enterprise/e-commerce`,
    statement: '企业电商方案：商品转视频、AI 广告、24/7 AI 直播、多语言客服',
  },
  // ---------- 图片工具 ----------
  {
    capability_id: 'image_tools', domain: '其他', name: '图片工具', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/image-user-guide`, entry: '自助体验',
    statement: '图片生成、Logo 生成、图片放大、换脸、魔法消除、商品图六项；1K、2K、4K 输出（2K 和 4K 需订阅）；每次最多出 8 张；上传图片最大 20MB',
    limits: '2K 和 4K 需订阅；每次最多 8 张；上传图片最大 20MB',
  },
  {
    capability_id: 'image_tools_promo', domain: '其他', name: '图片工具（功能页）', status: '官方宣传', source_type: '功能页', source_url: `${W}/features`,
    statement: '功能页另有 AI 修图、视频去背景',
  },
  // ---------- 短剧 ----------
  {
    capability_id: 'drama', domain: '其他', name: '短剧', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/drama-user-guide`, entry: '自助体验',
    statement: '小说转剧本：中文到中文、中文到英文、英文到英文，输入最多 200 万字；剧本本地化：只支持中文剧本转北美英语，输入最多 20 万字；收 doc、docx、txt，最大 10MB；可「Ask AI」改写；导出 docx、txt、pdf',
    limits: '小说转剧本输入最多 200 万字；剧本本地化输入最多 20 万字；文件最大 10MB', languages: ['中文', '英语'],
  },
  {
    capability_id: 'drama_promo', domain: '其他', name: 'Motion Comics（功能页）', status: '官方宣传', source_type: '功能页', source_url: `${W}/features`,
    statement: '功能页有「Motion Comics」（动态漫画），帮助中心未写操作说明',
  },
  // ---------- 模型 ----------
  {
    capability_id: 'model_r1', domain: '视频生成', name: 'Wizstar R1（参考图生视频）', status: '官方确认', source_type: '模型页', source_url: `${W}/models/wizstar-r1`, entry: '自助体验',
    statement: '自研 Wizstar R1（参考图生视频）：至少 1 张、最多 9 张参考图，提示词最多 2,000 字符，720p，9:16 或 16:9，5–15 秒，原生音频，每次 1–4 条；生成器里最便宜',
    limits: '1–9 张参考图；提示词最多 2,000 字符；720p；5–15 秒',
  },
  {
    capability_id: 'models_catalog', domain: '视频生成', name: '视频与图片模型清单', status: '官方确认', source_type: '模型页', source_url: `${W}/models`, entry: '自助体验',
    statement: '视频模型：Seedance 2.5（4–30 秒）、Seedance 2.0、Seedance 1.5、MiniMax H3 / H3 Max、Kling 4.0（3–30 秒）、Kling 3.0 Omni、Gemini Omni 1.1 Flash、Gemini Omni Flash、Veo 3.1；图片模型：GPT Image 2.5、GPT Image 2、Nano Banana 2 / 2 Lite / Pro、Seedream 5.0、Gemini 3 Pro Image Preview。各模型的时长、分辨率、单价以模型页为准',
  },
  {
    capability_id: 'model_r1_pricing_promo', domain: '定价与套餐', name: 'R1 首发期无限用（定价页）', status: '官方宣传', source_type: '定价页', source_url: `${W}/pricing`,
    statement: 'R1 首发期 Pro 会员无限用，年付 Starter 和 Plus 按天数无限用',
  },
  {
    capability_id: 'model_r1_promo', domain: '视频生成', name: 'R1 可用率（官方内测）', status: '官方宣传', source_type: '模型页', source_url: `${W}/models/wizstar-r1`,
    statement: '官方内测称产品视频可用率与 Seedance 2.0 持平',
  },
  {
    capability_id: 'model_sora_page', domain: '视频生成', name: 'Sora 2 模型页', status: '官方宣传', source_type: '模型页', source_url: `${W}/models`,
    statement: 'sitemap 另有 Sora 2 模型页',
  },
  // ---------- API ----------
  {
    capability_id: 'api', domain: '企业与 API', name: 'API', status: '官方确认', source_type: 'API 文档', source_url: `${W}/help-guide/api-access-doc`, entry: '自助体验',
    statement: '文件上传、文生视频、图生视频、视频翻译、唇形同步、商品图转视频、视频复刻、数字人批量口播、形象与声音检索、任务查询、完成回调；异步任务，建议轮询间隔不少于 3 秒，最长等 24 小时，失败退积分',
    limits: '异步任务，轮询间隔不少于 3 秒，最长等 24 小时',
  },
  {
    capability_id: 'api_limits', domain: '企业与 API', name: 'API 比网页端窄', status: '官方确认', source_type: 'API 文档', source_url: `${W}/help-guide/api-access-doc`,
    statement: '视频翻译 API 的目标语言只有 12 种（英、中、葡、印尼、德、法、西、泰、越、日、韩、阿拉伯）；数字人批量口播 API 只支持中、英、日、印尼语；视频复刻 API 只出英语；文生视频、图生视频只能 5 秒或 10 秒；商品图转视频只能用 Kling',
    limits: '见陈述', languages: LANG12,
  },
  {
    capability_id: 'api_live_realtime', domain: '企业与 API', name: '直播生成与实时互动数字人 API', status: '官方确认', source_type: '定价页', source_url: `${W}/pricing/api`, entry: '商务咨询',
    statement: 'API 定价页另列直播生成（商品库、AI 脚本、问答知识库、混流推流、直播中实时问答）和实时互动数字人，两者都要联系销售开通',
    limits: '要联系销售开通',
  },
  {
    capability_id: 'api_press_promo', domain: '企业与 API', name: 'API（新闻稿）', status: '官方宣传', source_type: '新闻稿', source_url: '',
    statement: '新闻稿列出的 API 还有商品转视频、互动问答', note: 'PRD 未记新闻稿链接',
  },
  // ---------- 套餐 ----------
  {
    capability_id: 'plans', domain: '定价与套餐', name: '套餐', status: '官方确认', source_type: '定价页', source_url: `${W}/pricing`, entry: '自助体验',
    statement: 'Starter、Plus、Pro、Enterprise，按月积分（1,310 / 2,690 / 13,040）计费，并发 5 / 10 / 20；自定义形象和声音是付费加购；新用户有免费积分，活跃用户每月另得 20 积分；形象生成与声音合成要付费套餐；企业版定制价',
    note: `另见 ${W}/compare`,
  },
  {
    capability_id: 'plans_promo', domain: '定价与套餐', name: '新用户首月折扣（对比页）', status: '官方宣传', source_type: '对比页', source_url: `${W}/compare`,
    statement: '对比页写新用户首月 4 折（10.99 美元）',
  },
  // ---------- 语言按工具不同 ----------
  {
    capability_id: 'lang_ai_avatar', domain: '多语言', name: 'AI Avatar 与 Turbo 的语言', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/tool-user-guide`,
    statement: 'AI Avatar、AI Avatar (Turbo)：输入和生成都支持 12 种语言（英、中、葡、印尼、德、法、西、泰、越、日、韩、阿拉伯）', languages: LANG12,
  },
  {
    capability_id: 'lang_product_video', domain: '多语言', name: '商品图转视频与 AI Video Generator 的语言', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/tool-user-guide`,
    statement: '商品图转视频、AI Video Generator：12 种语言输入，生成只出英语、中文、西班牙语、日语、韩语', languages: ['英语', '中文', '西班牙语', '日语', '韩语'],
  },
  {
    capability_id: 'lang_replicate', domain: '多语言', name: '爆款视频复刻的语言', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/tool-user-guide`,
    statement: '爆款视频复刻：参考视频只收中、英、印尼、葡、西语，生成英语视频', languages: ['英语'],
  },
  {
    capability_id: 'lang_agent', domain: '多语言', name: 'Wizstar Agent 的语言', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide`,
    statement: 'Wizstar Agent：只出英语', languages: ['英语'],
  },
  {
    capability_id: 'lang_drama_localize', domain: '多语言', name: '短剧剧本本地化的语言', status: '官方确认', source_type: '帮助中心', source_url: `${W}/help-guide/drama-user-guide`,
    statement: '短剧剧本本地化：只出北美英语', languages: ['英语'],
  },
  // ---------- 背景（媒体报道） ----------
  {
    capability_id: 'background_media', domain: '平台与站点', name: 'Wizstar 背景与宣称的平台覆盖（媒体报道）', status: '公开资料未观察到', source_type: '媒体报道', source_url: '',
    statement: 'Wizstar 是百度一镜（原「慧播星」）的海外版，2026-05-13 在百度 Create 大会发布；首期支持 12 种语言，2026 年重点做东南亚、拉美、北美、欧洲，宣称覆盖 TikTok、Shopee、Lazada、阿里国际站',
    note: '销售建联时可以引用这个背景；它说的平台覆盖不等于帮助中心确认的接入能力；PRD 未记原文链接',
  },
  // ---------- 2026-12-10 核验时公开资料未观察到的 ----------
  ...([['tiktok', 'TikTok'], ['tiktok_shop', 'TikTok Shop'], ['lazada', 'Lazada']] as const).map(([k, p]): CapSeed => ({
    capability_id: `live_${k}`, domain: '平台与站点', name: `${p} 直播接入`, status: '公开资料未观察到', source_type: '帮助中心', source_url: `${W}/help-guide/live-operation-manual`,
    statement: `帮助中心里没有 ${p} 直播的专门接入说明（媒体报道称覆盖，帮助中心只写了 Shopee 和经 OBS 推流的「其他平台」）`,
  })),
  ...([['vn', '越南'], ['my', '马来西亚'], ['ph', '菲律宾'], ['sg', '新加坡']] as const).map(([m, label]): CapSeed => ({
    capability_id: `live_shopee_${m}`, domain: '平台与站点', name: `Shopee ${label}站直播`, status: '公开资料未观察到', source_type: '帮助中心', source_url: `${W}/help-guide/live-operation-manual`,
    statement: `帮助中心只写了 Shopee 台湾、印尼、泰国站点，没写${label}站`,
  })),
  {
    capability_id: 'live_languages_other', domain: '多语言', name: '非 Shopee 平台直播的语言清单', status: '公开资料未观察到', source_type: '帮助中心', source_url: `${W}/help-guide/live-operation-manual`,
    statement: '公开资料没有非 Shopee 平台直播的语言清单',
  },
  {
    capability_id: 'realtime_languages', domain: '多语言', name: '实时互动的官方语言清单', status: '公开资料未观察到', source_type: '帮助中心', source_url: `${W}/help-guide/realtime-interaction-guide`,
    statement: '公开资料没有实时互动的官方语言清单',
  },
  {
    capability_id: 'cross_video_character', domain: '数字人视频', name: '跨视频、跨剧集复用同一角色', status: '公开资料未观察到', source_type: '功能页', source_url: `${W}/features/ai-video-agent`,
    statement: '落地页只说同一项目内跨镜头一致，克隆形象不能用于 Agent；跨视频、跨剧集复用同一角色公开资料未观察到',
  },
  {
    capability_id: 'team_collab', domain: '企业与 API', name: '团队协作', status: '公开资料未观察到', source_type: '帮助中心', source_url: `${W}/help-guide`,
    statement: '公开资料没有团队协作的说明',
  },
  {
    capability_id: 'multi_account', domain: '企业与 API', name: '多人账号', status: '公开资料未观察到', source_type: '帮助中心', source_url: `${W}/help-guide`,
    statement: '公开资料没有多人账号的说明',
  },
  {
    capability_id: 'brand_assets', domain: '企业与 API', name: '品牌资产库', status: '公开资料未观察到', source_type: '帮助中心', source_url: `${W}/help-guide`,
    statement: '公开资料没有品牌资产库的说明',
  },
  {
    capability_id: 'live_pricing', domain: '定价与套餐', name: '直播订阅的价格', status: '公开资料未观察到', source_type: '定价页', source_url: `${W}/pricing`,
    statement: '公开资料没有直播订阅的价格',
  },
  {
    capability_id: 'api_live_realtime_docs', domain: '企业与 API', name: '直播生成和实时互动 API 的公开文档', status: '公开资料未观察到', source_type: 'API 文档', source_url: `${W}/help-guide/api-access-doc`,
    statement: '公开资料没有直播生成和实时互动 API 的文档（API 定价页只列了名目，要联系销售开通）',
  },
  {
    capability_id: 'changelog', domain: '其他', name: '更新日志', status: '公开资料未观察到', source_type: '帮助中心', source_url: `${W}/help-guide`,
    statement: '公开资料没有 Wizstar 的更新日志',
  },
];

const POLICIES: PolicySeed[] = [
  {
    platform: 'Shopee', market: 'TH', policy_id: 'ai_live', topic: 'AI 直播准入', risk: '需申请', source_type: '平台规则', source_url: '',
    statement: 'AI 直播只对受邀卖家开放，须经官方表单申请，批准后才能开播',
    note: '出处：Shopee 泰国 Shopee Live 条款第 11 节；Shopee 卖家教育中心「Using AI in Shopee Live」',
  },
  {
    platform: 'Shopee', market: 'ID', policy_id: 'ai_live', topic: 'AI 直播准入', risk: '需申请', source_type: '平台规则', source_url: 'https://help.shopee.co.id',
    statement: '未经 Shopee 审核批准的 AI 直播属重度违规（停播、扣 12 分），审核通过的允许',
    note: '出处：help.shopee.co.id「Ketentuan streaming di Shopee Live」',
  },
  {
    platform: 'Shopee', market: 'PH', policy_id: 'ai_live', topic: 'AI 直播申报与标识', risk: '需申报', source_type: '平台规则', source_url: 'https://seller.shopee.ph',
    statement: '2026-02-25 起 AI 直播须先填申报表；须有「AI 生成」标识；禁止同一 AI 主播跨多个账号开播、不回应观众、拿录好的视频当直播',
    note: '出处：seller.shopee.ph「Guidelines for Using AI on Shopee Live」。「同一 AI 主播不能跨多个账号开播」直接影响代运营机构的用法',
  },
  {
    platform: 'Shopee', market: 'TW', policy_id: 'ai_live', topic: 'AI 直播准入', risk: '公开资料未观察到', source_type: '新闻稿', source_url: '',
    statement: '未找到公开的 AI 直播政策或申请入口；AnyLive 于 2026-05-28 宣布接入 Shopee 台湾',
    note: '出处：AnyMind 新闻稿',
  },
  {
    platform: 'TikTok Shop', market: 'US', policy_id: 'ai_live', topic: 'AI 语音与动画形象', risk: '限制', source_type: '平台规则', source_url: '',
    statement: '直播禁止使用 AI 合成语音等非实时语音，禁止动画形象占屏幕一半以上（2026-07-31 版）',
    note: '出处：TikTok Shop US Academy「Requirements for High-Quality Videos and LIVEs」。线索照样收，标「平台限制」，建联话术改推视频类能力',
  },
  ...(['ID', 'TH', 'VN'] as const).map((market): PolicySeed => ({
    platform: 'TikTok Shop', market, policy_id: 'ai_content', topic: 'AI 生成内容', risk: '有条件', source_type: '平台规则', source_url: '',
    statement: 'AI 生成内容在如实标注、商品信息准确的前提下允许；禁止 AI 生成的医生、警察、宗教人士等权威形象；对 AI 主播直播语音没有单独条款',
    note: '出处：各市场 TikTok Shop Academy「AI-Generated Content」。PRD 写的是「TikTok Shop 东南亚（印尼、泰国、越南等）」，影响为「允许（带条件）」',
  })),
  {
    platform: 'Lazada', market: '*', policy_id: 'host_approval', topic: '主播准入', risk: '公开资料未观察到', source_type: '平台规则', source_url: '',
    statement: '主播须经卖家中心或 App 申请、由平台酌情批准；条款没有专门提 AI 主播',
    note: '出处：Lazada Content Terms of Service。market 为 * 表示不分市场',
  },
];

export function seedCapabilities(now = new Date()): Capability[] {
  return CAPS.map((c) => ({
    capability_id: c.capability_id, basis: '公开资料', domain: c.domain, name: c.name, statement: c.statement, limits: c.limits ?? '', languages: c.languages ?? [], entry: c.entry ?? '',
    status: c.status, source_type: c.source_type, source_url: c.source_url, verified_at: BASELINE_VERIFIED_AT, confirmed_by: '', conflict: c.conflict ?? false, note: c.note ?? '',
    updated_by: SEED_ACTOR, updated_at: now.toISOString(),
  }));
}
export function seedPolicies(now = new Date()): PlatformPolicy[] {
  return POLICIES.map((p) => ({
    ...p, note: p.note ?? '', verified_at: BASELINE_VERIFIED_AT, confirmed_by: '', conflict: false, updated_by: SEED_ACTOR, updated_at: now.toISOString(),
  }));
}
