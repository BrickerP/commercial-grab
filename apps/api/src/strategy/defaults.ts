// 策略默认值：产品名单、信息源、预算。第一次启动写成第 1 版；之后只从 config 表读，这里的改动不会覆盖线上。
// 产品名单按 docs/design/core/wizstar-radar-prd.md「竞品」：Wizstar 自家 + KU 定的 15 个固定竞品 + 扩展监控。
// 别名要精确：产品名是日常词的进 AMBIGUOUS_NAMES，规则预筛只认它们的带限定别名。
import { createHash } from 'node:crypto';
import { type Budget, type DatasetId, type Product, type ProductTier, type Source, type SourceSchedule, type SourceType, type Track } from '@medo-radar/shared';

/** tracks 的第一个是主赛道；note 写关注重点。 */
const P = (name: string, label: string, tier: ProductTier, tracks: [Track, ...Track[]], aliases: string[], website: string, note: string, extra: Partial<Product> = {}): Product =>
  ({ name, label, is_own: false, enabled: true, tier, track: tracks[0], tracks, aliases, website, note, ...extra });

// 只能往末尾加：线上策略按 slug 对齐，顺序只影响展示
export const DEFAULT_PRODUCTS: Product[] = [
  P('wizstar', 'Wizstar', 'fixed', ['live_avatar', 'realtime_avatar', 'avatar_video', 'video_gen'], ['wizstar.com', 'wizstar ai', '百度一镜', '百度一鏡', '慧播星', 'huiboxing'], 'https://www.wizstar.com',
    '百度一镜（原慧播星）的海外版；外部提及 Wizstar 单独成区', { is_own: true }),
  // 固定竞品（KU 定的 15 个）
  P('byteplus-ai-live', 'BytePlus AI Live', 'fixed', ['live_avatar'], ['byteplus ai live', 'byteplus live', 'byteplus 直播'], 'https://www.byteplus.com',
    '商品库、实时回评、TikTok 与 Shopee 推流能力'),
  P('anylive', 'AnyLive（AnyMind）', 'fixed', ['live_avatar'], ['anylive', 'anymind anylive', 'anymind group', 'anymindgroup'], 'https://anymindgroup.com',
    '东南亚多市场、多品牌的复制打法（三星八个市场、Shopee 台湾接入）；另抓官方新闻稿和客户案例'),
  P('heygen', 'HeyGen / LiveAvatar', 'fixed', ['avatar_video', 'realtime_avatar'], ['heygen.com', 'heygen ai', 'liveavatar', 'liveavatar.com', 'heygen interactive avatar', 'heygen streaming avatar'], 'https://www.heygen.com',
    '一致性形象与实时 API'),
  P('tavus', 'Tavus', 'fixed', ['realtime_avatar'], ['tavus.io', 'tavus ai', 'tavus cvi'], 'https://www.tavus.io',
    '企业级 API 与白标方案的商业化'),
  P('synthesia', 'Synthesia', 'fixed', ['avatar_video', 'realtime_avatar'], ['synthesia.io', 'synthesia ai'], 'https://www.synthesia.io',
    '大客户付费逻辑，向实时互动的延伸'),
  P('d-id', 'D-ID', 'fixed', ['avatar_video', 'realtime_avatar'], ['d-id.com', 'd-id ai', 'd-id agents', 'd-id studio'], 'https://www.d-id.com',
    '视频生成与实时 Agent 共用形象和 API'),
  P('akool', 'Akool', 'fixed', ['avatar_video', 'realtime_avatar'], ['akool.com', 'akool ai'], 'https://akool.com',
    '视频、实时互动与多语本地化的打包售卖'),
  P('deepbrain', 'DeepBrain AI / AI STUDIOS', 'fixed', ['avatar_video', 'realtime_avatar'], ['deepbrain ai', 'deepbrain', 'aistudios', 'aistudios.com', 'deepbrain.io'], 'https://www.aistudios.com',
    '金融、门店等线下实时数字人终端的部署'),
  P('colossyan', 'Colossyan', 'fixed', ['avatar_video'], ['colossyan.com', 'colossyan creator'], 'https://www.colossyan.com',
    '把文档和课件工作流转成数字人课程'),
  P('google-veo', 'Google Veo', 'fixed', ['video_gen'], ['google veo', 'veo 3', 'veo3', 'veo 3.1', 'veo 4', 'google flow', 'flow by google'], 'https://deepmind.google/models/veo/',
    'Google 怎样通过工具矩阵（Flow 等）分发模型能力'),
  P('kling', 'Kling（可灵）', 'fixed', ['video_gen'], ['kling ai', 'klingai', 'klingai.com', 'kling 2', 'kling 3', 'kling 4', '可灵', '可靈'], 'https://klingai.com',
    '模型、创作者产品与 API 三线并进'),
  P('runway', 'Runway', 'fixed', ['video_gen'], ['runwayml', 'runway ml', 'runwayml.com', 'runway gen-4', 'runway gen4', 'runway aleph', 'runway act-two'], 'https://runwayml.com',
    '影视及专业团队的真实痛点与需求'),
  P('luma', 'Luma', 'fixed', ['video_gen'], ['luma ai', 'lumalabs', 'luma labs', 'lumalabs.ai', 'luma dream machine', 'luma ray'], 'https://lumalabs.ai',
    '角色一致性与品牌资产的演进路径'),
  P('seedance', 'Seedance', 'fixed', ['video_gen'], ['seedance 2', 'seedance 1', 'seedance pro', 'byteplus seedance', 'doubao seedance'], 'https://seed.bytedance.com',
    '只跟模型和 API 更新、BytePlus 生态分发，不作为独立产品对比；只抓官网、文档、BytePlus 博客与模型页'),
  P('iriam', 'IRIAM', 'fixed', ['other_virtual'], ['iriam.com', 'iriam app'], 'https://www.iriam.com',
    '虚拟艺人、直播与创作者生态；社区讨论基本是日语，不在采集语言里，产出以官方来源为主'),
  // 扩展监控：数字人直播
  P('genpio', 'Genpio', 'extended', ['live_avatar'], ['genpio ai'], '', '2026-08 上线，43 个平台推流；官网待核实'),
  P('syntopia', 'Syntopia', 'extended', ['live_avatar'], ['syntopia ai', 'syntopia live'], '', '2026-10 进入国际市场，主打 TikTok Shop 和 Shopee Live、可自助购买；官网待核实'),
  P('upperlive', 'UpperLive', 'extended', ['live_avatar'], ['upper live'], '', '泰国的 AI 直播；官网待核实'),
  P('guiji', '硅基智能', 'extended', ['live_avatar', 'avatar_video'], ['硅基智能', '矽基智能', 'silicon intelligence', 'guiji ai', 'guiji.ai'], 'https://www.guiji.ai', '国内数字人直播与数字人视频'),
  P('zenvideo', '腾讯智影', 'extended', ['live_avatar', 'avatar_video'], ['腾讯智影', '騰訊智影', 'tencent zenvideo', 'zenvideo'], 'https://zenvideo.qq.com', '腾讯的数字人直播与视频创作平台'),
  // 扩展监控：数字人实时互动
  P('soul-machines', 'Soul Machines', 'extended', ['realtime_avatar'], ['soul machines', 'soulmachines', 'soulmachines.com'], 'https://www.soulmachines.com', '企业实时数字人'),
  P('uneeq', 'UneeQ', 'extended', ['realtime_avatar'], ['uneeq digital humans', 'digitalhumans.com'], 'https://www.digitalhumans.com', '企业实时数字人'),
  P('simli', 'Simli', 'extended', ['realtime_avatar'], ['simli.com', 'simli ai'], 'https://www.simli.com', '实时数字人 API'),
  P('anam', 'Anam', 'extended', ['realtime_avatar'], ['anam.ai', 'anam ai'], 'https://anam.ai', '实时数字人 API'),
  // 扩展监控：数字人视频
  P('captions', 'Captions', 'extended', ['avatar_video'], ['captions.ai', 'captions app', 'captions ai'], 'https://www.captions.ai', 'AI 口播与剪辑 App'),
  P('hedra', 'Hedra', 'extended', ['avatar_video', 'video_gen'], ['hedra.com', 'hedra ai', 'hedra character'], 'https://www.hedra.com', '角色说话视频'),
  P('arcads', 'Arcads', 'extended', ['avatar_video'], ['arcads.ai', 'arcads ai'], 'https://www.arcads.ai', 'AI UGC 广告'),
  P('creatify', 'Creatify', 'extended', ['avatar_video'], ['creatify.ai', 'creatify ai'], 'https://creatify.ai', '电商 AI 广告视频'),
  P('argil', 'Argil', 'extended', ['avatar_video'], ['argil.ai', 'argil ai'], 'https://www.argil.ai', '创作者数字分身'),
  P('vidnoz', 'Vidnoz', 'extended', ['avatar_video'], ['vidnoz.com', 'vidnoz ai'], 'https://www.vidnoz.com', '免费数字人视频'),
  P('jogg', 'Jogg', 'extended', ['avatar_video'], ['jogg.ai', 'jogg ai'], 'https://www.jogg.ai', 'AI UGC 与数字人广告'),
  P('pippit', 'Pippit', 'extended', ['avatar_video'], ['pippit.ai', 'pippit ai', 'capcut pippit'], 'https://www.pippit.ai', 'CapCut 的电商视频工具'),
  P('topview', 'Topview', 'extended', ['avatar_video'], ['topview.ai', 'topview ai'], 'https://www.topview.ai', '电商 AI 视频与数字人'),
  // 扩展监控：视频生成与多模型创作平台
  P('sora', 'Sora', 'extended', ['video_gen'], ['openai sora', 'sora 2', 'sora app', 'sora.com'], 'https://sora.com', 'OpenAI 的视频模型与 App'),
  P('pika', 'Pika', 'extended', ['video_gen'], ['pika.art', 'pika labs', 'pika ai'], 'https://pika.art', '视频生成'),
  P('hailuo', 'Hailuo（海螺）', 'extended', ['video_gen'], ['hailuo ai', 'hailuoai', 'minimax hailuo', '海螺 ai', '海螺ai', '海螺视频', '海螺影片'], 'https://hailuoai.video', 'MiniMax 的视频生成'),
  P('vidu', 'Vidu', 'extended', ['video_gen'], ['vidu.com', 'vidu ai', 'shengshu vidu'], 'https://www.vidu.com', '生数科技的视频生成'),
  P('pixverse', 'PixVerse', 'extended', ['video_gen'], ['pixverse.ai', 'pixverse ai'], 'https://pixverse.ai', '视频生成'),
  P('higgsfield', 'Higgsfield', 'extended', ['video_gen'], ['higgsfield.ai', 'higgsfield ai'], 'https://higgsfield.ai', '多模型创作平台'),
  P('wan', 'Wan', 'extended', ['video_gen'], ['wan.video', 'wan 2', 'wan2', 'tongyi wanxiang', '通义万相', '通義萬相'], 'https://wan.video', '阿里通义万相视频模型'),
  P('openart', 'OpenArt', 'extended', ['video_gen'], ['openart.ai', 'openart ai'], 'https://openart.ai', '多模型创作平台'),
  P('pollo-ai', 'Pollo AI', 'extended', ['video_gen'], ['pollo ai', 'pollo.ai'], 'https://pollo.ai', '多模型创作平台'),
  P('deevid-ai', 'DeeVid AI', 'extended', ['video_gen'], ['deevid ai', 'deevid.ai', 'deevid'], 'https://deevid.ai', '多模型创作平台'),
  P('leonardo-ai', 'Leonardo.Ai', 'extended', ['video_gen'], ['leonardo.ai', 'leonardo ai'], 'https://leonardo.ai', '图片与视频创作平台'),
  P('invideo-ai', 'invideo AI', 'extended', ['video_gen'], ['invideo ai', 'invideo.io', 'invideo'], 'https://invideo.io', '提示词生成整片'),
  P('flova', 'Flova', 'extended', ['video_gen'], ['flova ai', 'flova.ai'], '', '多模型创作平台；官网待核实'),
  // 扩展监控：视频翻译（五条赛道外的能力线，挂在数字人视频下）
  P('rask', 'Rask', 'extended', ['avatar_video'], ['rask.ai', 'rask ai'], 'https://www.rask.ai', '视频翻译与唇形同步'),
  P('elevenlabs-dubbing', 'ElevenLabs Dubbing', 'extended', ['avatar_video'], ['elevenlabs dubbing', 'elevenlabs dubbing studio', 'eleven labs dubbing'], 'https://elevenlabs.io/dubbing', '视频翻译与配音'),
  P('vozo', 'Vozo', 'extended', ['avatar_video'], ['vozo.ai', 'vozo ai'], 'https://www.vozo.ai', '视频翻译与唇形同步'),
  P('perso-ai', 'Perso.ai', 'extended', ['avatar_video'], ['perso.ai', 'perso ai'], 'https://perso.ai', '视频翻译与数字人'),
];

/**
 * 这些产品名或显示名是日常词：不拿它们本身当规则预筛的命中词（否则含 runway / captions / sora 的内容全部放行，预筛等于没有），
 * 只用它们的带限定别名（runwayml、captions.ai、openai sora……）。归属判断仍然由模型看上下文来做。
 * kling 会命中 klingon、jogg 会命中 jogging、d-id 会命中 android-id。
 */
export const AMBIGUOUS_NAMES = new Set(['runway', 'luma', 'kling', 'captions', 'sora', 'pika', 'wan', 'jogg', 'argil', 'rask', 'anam', 'd-id', 'syntopia', 'invideo', 'deevid', 'deepbrain']);

// ---------- Wizstar 出厂信源（2026-12-10） ----------
// 按 PRD「信源」两张表配：竞品与行业进产品情报（product_intel），目标用户与线索进线索（leads）。
// 社区讨论（Reddit、X 关键词、YouTube / TikTok 搜索、Hacker News）、东南亚卖家社区与 Facebook 群组每天 4 轮（schedule: community），其余每天 1 次。
// Wizstar 官方页经 Monid 采集，继续走 changelog 的去重和能力变更提案。
// 付费采集全部走 Monid 白名单端点（collectors/monid.ts），按条计费的源都设了 cap。按线索查的端点（Shopee 店铺、TikTok 直播状态、公司基础信息、LinkedIn 个人资料）由线索流程按需调用，不在这里配固定源。
// 产品按名字引用（产品名单以策略中心为准）；id 由类型 + 关键参数生成，可以随意增删、调顺序。
const slug = (s: string) => s.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
/** 关键参数含非 ASCII（泰语、中文等会被 slug 吃掉）或过长时，带上 8 位摘要防撞 */
const wzId = (type: SourceType, key: string): string => {
  const base = slug(key);
  if (base && base.length < 48 && !/\P{ASCII}/u.test(key) && type.length + 1 + base.length <= 61) return `${type}-${base}`;
  return `${type}-${base.slice(0, Math.max(0, 50 - type.length - 1))}-${createHash('sha1').update(key).digest('hex').slice(0, 8)}`.replace(/--+/g, '-');
};
type WzOpt = { dataset?: DatasetId; schedule?: SourceSchedule; track?: string; language?: string; product?: string; cap?: number; note?: string; key?: string };
const wz = (type: SourceType, name: string, params: Record<string, string>, o: WzOpt = {}): Source => ({
  id: wzId(type, o.key ?? Object.values(params).join(' ')), type, name, enabled: true, dataset: o.dataset ?? 'product_intel', params, product: o.product ?? '', cap: o.cap ?? 0,
  schedule: o.schedule ?? 'daily', track: o.track ?? '', language: o.language ?? '', note: o.note ?? '', added_by: 'system', added_at: '2026-12-10',
});
const LEAD: WzOpt = { dataset: 'leads' };
const COMMUNITY: WzOpt = { schedule: 'community' };
const urlName = (url: string) => url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '').slice(0, 100);
/** 竞品官网的产品页、更新日志、博客：changelog 逐日对比，打标时算官方来源 */
const cpage = (url: string, product: string, track: string) => wz('changelog', urlName(url), { url }, { product, track, cap: 10 });
const cfeed = (url: string, name: string, o: WzOpt = {}) => wz('feed', name, { url }, { cap: 20, ...o });
/** Google News 关键词订阅：每种采集语言分别订阅 */
const GNEWS_LOCALE: Record<string, string> = { en: 'hl=en-US&gl=US&ceid=US:en', id: 'hl=id&gl=ID&ceid=ID:id', vi: 'hl=vi&gl=VN&ceid=VN:vi', th: 'hl=th&gl=TH&ceid=TH:th', 'zh-TW': 'hl=zh-TW&gl=TW&ceid=TW:zh-Hant', ms: 'hl=ms&gl=MY&ceid=MY:ms', 'zh-CN': 'hl=zh-CN&gl=CN&ceid=CN:zh-Hans' };
const gnews = (q: string, language: string, o: WzOpt = {}) =>
  wz('feed', `Google News · ${q.replace(/"/g, '')}（${language}）`, { url: `https://news.google.com/rss/search?q=${encodeURIComponent(`${q} when:7d`)}&${GNEWS_LOCALE[language]}` }, { language, cap: 20, key: `gnews ${language} ${q}`, ...o });
/** Monid 端点源：input 是端点入参（JSON），platform 是入库的平台名，kind 是内容类别 */
const mon = (name: string, provider: string, endpoint: string, input: Record<string, unknown>, platform: string, kind: string, o: WzOpt = {}, extra: Record<string, string> = {}) =>
  wz('monid', name, { provider, endpoint, input: JSON.stringify(input), platform, kind, ...extra }, { key: `${provider}${endpoint} ${JSON.stringify(input)}`, ...o });

/** 固定竞品：产品名、主赛道、官网动态页（2026-12-10 直连 200）、X 官号、LinkedIn 公司页 */
const COMPETITORS: { product: string; track: string; pages: string[]; x?: string; linkedin?: string; query: string }[] = [
  { product: 'byteplus-ai-live', track: 'live_avatar', pages: ['https://www.byteplus.com/en/product/ai-live', 'https://www.byteplus.com/en/blog'], x: 'BytePlusGlobal', linkedin: 'byteplus', query: '("byteplus" (live OR livestream OR avatar))' },
  { product: 'anylive', track: 'live_avatar', pages: ['https://anylive.jp/', 'https://anymindgroup.com/news/'], x: 'AnyMindGroup', linkedin: 'anymindgroup', query: '(anylive OR "anymind" live)' },
  { product: 'heygen', track: 'avatar_video', pages: ['https://www.heygen.com/blog', 'https://www.liveavatar.com/'], x: 'HeyGen_Official', linkedin: 'heygen', query: '(heygen OR @HeyGen_Official OR liveavatar)' },
  { product: 'tavus', track: 'realtime_avatar', pages: ['https://www.tavus.io/blog', 'https://www.tavus.io/updates'], x: 'heytavus', linkedin: 'tavus-io', query: '(tavus OR @heytavus)' },
  { product: 'synthesia', track: 'avatar_video', pages: ['https://www.synthesia.io/blog'], x: 'synthesiaIO', linkedin: 'synthesia', query: '(synthesia OR @synthesiaIO)' },
  { product: 'd-id', track: 'avatar_video', pages: ['https://www.d-id.com/blog/'], x: 'D_ID_', linkedin: 'deidentification', query: '("d-id" OR @D_ID_) (avatar OR video OR agent)' },
  { product: 'akool', track: 'avatar_video', pages: ['https://akool.com/blog'], linkedin: 'akool', query: '(akool)' },
  { product: 'deepbrain', track: 'avatar_video', pages: ['https://www.aistudios.com/blog'], linkedin: 'deepbrainai', query: '("deepbrain ai" OR "ai studios" avatar)' },
  { product: 'colossyan', track: 'avatar_video', pages: ['https://www.colossyan.com/blog/'], x: 'colossyan', linkedin: 'colossyan', query: '(colossyan)' },
  { product: 'google-veo', track: 'video_gen', pages: ['https://deepmind.google/models/veo/'], x: 'GoogleDeepMind', query: '("google veo" OR "veo 3" OR "veo 3.1" OR "google flow" video)' },
  { product: 'kling', track: 'video_gen', pages: ['https://kling.ai/release-notes'], x: 'Kling_ai', query: '("kling ai" OR "kling 3" OR @Kling_ai OR 可灵)' },
  { product: 'runway', track: 'video_gen', pages: ['https://runway.com/changelog', 'https://runway.com/news'], x: 'runwayml', linkedin: 'runwayml', query: '(runwayml OR "runway gen" OR "runway aleph" OR @runwayml)' },
  { product: 'luma', track: 'video_gen', pages: ['https://lumalabs.ai/changelog', 'https://lumalabs.ai/news'], x: 'LumaLabsAI', linkedin: 'luma-ai', query: '("luma ai" OR "dream machine" OR "luma ray" OR @LumaLabsAI)' },
  { product: 'seedance', track: 'video_gen', pages: ['https://seed.bytedance.com/en/seedance', 'https://seed.bytedance.com/en/blog', 'https://www.byteplus.com/en/product/seedance', 'https://docs.byteplus.com/en/docs/modelark/model-release-announcement'], query: '(seedance)' },
  { product: 'iriam', track: 'other_virtual', pages: ['https://iriam.com/news'], query: '(iriam)' },
];

/** 扩展监控：Google News 与 X 关键词覆盖（名单外产品先靠媒体与讨论发现动态，官网动态页由人按需加） */
const EXTENDED: { product: string; name: string; track: string }[] = [
  ...['Genpio', 'Syntopia', 'UpperLive', '硅基智能', '腾讯智影'].map((name) => ({ name, track: 'live_avatar' })),
  ...['Soul Machines', 'UneeQ', 'Simli', 'Anam'].map((name) => ({ name, track: 'realtime_avatar' })),
  ...['Captions', 'Hedra', 'Arcads', 'Creatify', 'Argil', 'Vidnoz', 'Jogg', 'Pippit', 'Topview'].map((name) => ({ name, track: 'avatar_video' })),
  ...['Sora', 'Pika', 'Hailuo', 'Vidu', 'PixVerse', 'Higgsfield', 'Wan', 'OpenArt', 'Pollo AI', 'DeeVid AI', 'Leonardo.Ai', 'invideo AI', 'Flova'].map((name) => ({ name, track: 'video_gen' })),
  ...['Rask', 'ElevenLabs Dubbing', 'Vozo', 'Perso.ai'].map((name) => ({ name, track: 'other_virtual' })),
].map((x) => ({ ...x, product: /\P{ASCII}/u.test(x.name) ? ({ 硅基智能: 'guiji', 腾讯智影: 'zenvideo' } as Record<string, string>)[x.name] : slug(x.name) }));
/** 扩展监控产品名后面跟的限定词：名字是常用词的（Captions、Wan、Sora…）不加限定会抓回大量无关新闻 */
const EXT_QUALIFIER = '(AI video OR avatar OR "AI live")';

/** 外部提及 Wizstar：各渠道单列关键词 */
const WIZSTAR_X = '(wizstar OR "wizstar.com" OR 百度一镜 OR 慧播星)';

/** Wizstar 官网：sitemap 发现新页面，帮助中心与各功能、模型、企业方案、定价、对比页每天抓正文，变化出能力变更建议 */
const WIZSTAR_PAGES = ['sitemap.xml', 'help-guide', 'help-guide/tool-user-guide', 'help-guide/faq', 'help-guide/live-operation-manual', 'help-guide/realtime-interaction-guide', 'help-guide/image-user-guide',
  'help-guide/drama-user-guide', 'help-guide/api-access-doc', 'features', 'features/ai-video-agent', 'features/ai-avatar', 'enterprise', 'enterprise/sales', 'enterprise/off-market-services', 'enterprise/e-commerce',
  'compare', 'pricing', 'pricing/api', 'models', 'models/wizstar-r1'].map((p) => `https://www.wizstar.com/${p}`);

/** 平台 AI 直播政策页（PRD「平台 AI 直播政策」首批出处），变化出政策变更建议 */
const POLICY_PAGES: [string, string][] = [
  ['https://help.shopee.co.th/portal/4/article/198745', 'Shopee 泰国 · Shopee Live 条款（第 11 节 AI 直播）'],
  ['https://help.shopee.co.id/portal/4/article/130278', 'Shopee 印尼 · Shopee Live 直播规则'],
  ['https://seller.shopee.ph/edu/article/25213', 'Shopee 菲律宾 · Guidelines for Using AI on Shopee Live'],
  ['https://help.shopee.ph/portal/4/article/188873-Shopee-Live-Terms-of-Service', 'Shopee 菲律宾 · Shopee Live 条款'],
  ['https://seller-us.tiktok.com/university/course?content_id=4581457528243969&learning_id=4357891188557610', 'TikTok Shop 美国 · Requirements for High-Quality Videos and LIVEs'],
  ['https://seller-id.tokopedia.com/university/essay?knowledge_id=7470993900914449&lang=en', 'TikTok Shop 印尼 · AI-Generated Content'],
  ['https://pages.lazada.sg/wow/i/sg/corp/lazada-content-terms-of-service?hybrid=1', 'Lazada · Content Terms of Service'],
];

/** 各采集语言的线索关键词（数字人直播为主，招聘与合作帖另列） */
const LEAD_TERMS: { language: string; x: string; linkedin: string[]; tiktok: string; youtube: string; news: string[] }[] = [
  { language: 'en', x: '("AI live host" OR "AI livestream host" OR "AI live selling" OR "AI avatar livestream" OR "virtual host" live) (shopee OR "tiktok shop" OR lazada)', linkedin: ['AI live host', 'AI livestream TikTok Shop', 'live commerce agency Southeast Asia', 'digital human livestream'], tiktok: 'AI live host shopee', youtube: 'AI live streaming avatar shopee tiktok shop', news: ['"AI live streaming" ecommerce', '"AI avatar" livestream shopping', '"digital human" live commerce', '"AI video generator"', '"interactive avatar" AI'] },
  { language: 'id', x: '("live AI" OR "host AI" OR "avatar AI" OR "live streaming AI") (shopee OR "tiktok shop") lang:in', linkedin: ['host live streaming AI', 'agensi live streaming shopee'], tiktok: 'live streaming AI shopee', youtube: 'live streaming AI shopee tiktok', news: ['"live streaming AI" shopee', '"host AI" live'] },
  { language: 'vi', x: '("livestream AI" OR "MC ảo" OR "người dẫn AI") lang:vi', linkedin: ['livestream bán hàng AI'], tiktok: 'livestream AI bán hàng', youtube: 'livestream AI bán hàng tiktok shop', news: ['"livestream AI"', '"MC ảo" livestream'] },
  { language: 'th', x: '("ไลฟ์สด AI" OR "พิธีกร AI" OR "ไลฟ์ AI") lang:th', linkedin: ['ไลฟ์สด ขายของ AI'], tiktok: 'ไลฟ์สด AI', youtube: 'ไลฟ์สด AI shopee', news: ['"ไลฟ์สด AI"', 'อวตาร AI ไลฟ์'] },
  { language: 'zh-TW', x: '("AI 直播" OR 數位人直播 OR 虛擬主播 帶貨 OR 數字人直播) lang:zh', linkedin: ['AI 直播 蝦皮', '數位人直播', '直播带货 招聘'], tiktok: 'AI直播 蝦皮', youtube: 'AI 直播 蝦皮 數位人', news: ['AI 直播 蝦皮', '數位人 直播帶貨'] },
  { language: 'ms', x: '("live AI" OR "hos AI" OR "live streaming AI") (shopee OR "tiktok shop") lang:ms', linkedin: ['hos live streaming AI'], tiktok: 'live AI shopee malaysia', youtube: 'live streaming AI shopee malaysia', news: ['"live streaming AI" shopee', '"hos AI" live'] },
];

/** 招聘：直播运营、主播、短视频制作（按国家查） */
type LeadLanguage = 'id' | 'th' | 'vi' | 'en' | 'ms' | 'zh-TW';
const JOB_MARKETS: { country: string; gl: string; location: string; language: LeadLanguage; q: string; indeed: string }[] = [
  { country: 'Indonesia', gl: 'id', location: 'Indonesia', language: 'id', q: 'host live streaming', indeed: 'host live' },
  { country: 'Thailand', gl: 'th', location: 'Thailand', language: 'th', q: 'ไลฟ์สด', indeed: 'livestream host' },
  { country: 'Vietnam', gl: 'vn', location: 'Vietnam', language: 'vi', q: 'nhân viên livestream', indeed: 'livestream' },
  { country: 'Philippines', gl: 'ph', location: 'Philippines', language: 'en', q: 'livestream host', indeed: 'livestream host' },
  { country: 'Malaysia', gl: 'my', location: 'Malaysia', language: 'ms', q: 'live streaming host', indeed: 'live host' },
  { country: 'Taiwan', gl: 'tw', location: 'Taiwan', language: 'zh-TW', q: '直播主', indeed: '直播 主播' },
];

/** 东南亚及台湾的非直播线索：每个赛道同时找招聘和明确的找供应商、寻合作帖。 */
const NON_LIVE_B2B_QUERIES: Record<LeadLanguage, [track: Track, job: string, procurement: string][]> = {
  id: [
    ['realtime_avatar', 'AI chatbot customer service kiosk', '("cari vendor" OR "butuh vendor") ("kios AI" OR "chatbot layanan pelanggan")'],
    ['avatar_video', 'produser drama pendek video avatar', '("cari vendor" OR "butuh jasa") ("video avatar AI" OR "produksi drama pendek")'],
    ['video_gen', 'editor video iklan produk e-commerce', '("cari agensi" OR "butuh jasa") ("video iklan produk" OR "produksi video e-commerce")'],
  ],
  th: [
    ['realtime_avatar', 'AI แชทบอท บริการลูกค้า', '("จัดซื้อ" OR "หาผู้ให้บริการ") ("ตู้บริการ AI" OR "แชทบอทบริการลูกค้า")'],
    ['avatar_video', 'โปรดิวเซอร์ ละครสั้น วิดีโอ', '("จัดหา" OR "หาทีมผลิต") ("วิดีโออวตาร" OR "ผลิตละครสั้น")'],
    ['video_gen', 'ตัดต่อวิดีโอโฆษณาสินค้า', '("จัดซื้อ" OR "หาเอเจนซี่") ("วิดีโอโฆษณาสินค้า" OR "ผลิตวิดีโออีคอมเมิร์ซ")'],
  ],
  vi: [
    ['realtime_avatar', 'chatbot AI chăm sóc khách hàng', '("tìm nhà cung cấp" OR "mời thầu") ("kiosk AI" OR "chatbot chăm sóc khách hàng")'],
    ['avatar_video', 'sản xuất phim ngắn video avatar', '("tìm đối tác" OR "cần thuê") ("video avatar AI" OR "sản xuất phim ngắn")'],
    ['video_gen', 'biên tập video quảng cáo thương mại điện tử', '("tìm đối tác" OR "cần thuê") ("video quảng cáo sản phẩm" OR "video thương mại điện tử")'],
  ],
  en: [
    ['realtime_avatar', 'interactive AI customer service kiosk', '("RFP" OR "looking for a vendor") ("interactive avatar" OR "AI customer service kiosk")'],
    ['avatar_video', 'short drama video producer', '("request for proposal" OR "looking for a production partner") ("AI avatar video" OR "short drama series")'],
    ['video_gen', 'ecommerce advertising video editor', '("seeking agency" OR "looking for a vendor" OR "RFP") ("ecommerce video production" OR "product ad videos")'],
  ],
  ms: [
    ['realtime_avatar', 'chatbot AI khidmat pelanggan', '("cari pembekal" OR "tender") ("kiosk AI" OR "chatbot khidmat pelanggan")'],
    ['avatar_video', 'penerbit drama pendek video avatar', '("cari vendor" OR "cari rakan produksi") ("video avatar AI" OR "produksi drama pendek")'],
    ['video_gen', 'editor video iklan produk e-dagang', '("cari agensi" OR "tender") ("video iklan produk" OR "produksi video e-dagang")'],
  ],
  'zh-TW': [
    ['realtime_avatar', '數位人 AI 客服 導覽', '(徵求 OR 採購 OR 招標) ("互動數位人" OR "AI客服機台")'],
    ['avatar_video', '短劇製作 AI 數位人口播', '(徵求 OR 外包 OR 尋找合作) ("數位人口播" OR "短劇製作團隊")'],
    ['video_gen', '電商 商品廣告 影片製作', '(外包 OR 徵求 OR 採購) ("電商商品影片" OR "商品廣告影片製作")'],
  ],
};

const NON_LIVE_B2B_SOURCES: Source[] = JOB_MARKETS.flatMap(({ country, gl, language }) =>
  NON_LIVE_B2B_QUERIES[language].flatMap(([track, job, procurement]) => {
    const opts = { ...LEAD, track, language, cap: 10 };
    return [
      mon(`Indeed 招聘 · ${job}（${country}）`, 'litescrape', '/indeed/search', { q: job, country: gl.toUpperCase(), sort: 'date', fromage: 3 }, 'jobs', '招聘', opts),
      mon(`Google 采购 · ${job}（${country}）`, 'anyapi', '/google.search', { query: procurement, gl, hl: language.slice(0, 2), timeframe: '7d' }, 'web', '采购', opts),
    ];
  }));

/** AI 搜索答案：每条赛道、每种语言一组买家会问的问题，只入库答案引用的原文 */
const AI_QUESTIONS: [string, string, string][] = [
  ['live_avatar', 'en', 'What AI live streaming host tools do Shopee and TikTok Shop sellers in Southeast Asia use?'],
  ['live_avatar', 'id', 'Aplikasi AI live streaming apa yang bagus untuk jualan di Shopee Indonesia?'],
  ['live_avatar', 'th', 'เครื่องมือไลฟ์สด AI สำหรับขายของบน Shopee ตัวไหนดี'],
  ['live_avatar', 'vi', 'Công cụ livestream AI nào tốt cho bán hàng trên TikTok Shop?'],
  ['live_avatar', 'zh-TW', '蝦皮直播可以用哪些 AI 虛擬主播工具？'],
  ['realtime_avatar', 'en', 'Best real-time interactive AI avatar API for customer service or sales kiosks'],
  ['avatar_video', 'en', 'Best AI avatar video generator for marketing and training videos'],
  ['video_gen', 'en', 'Best AI video generator for ecommerce product videos'],
];

// 用买方常说的生产任务和选型问题找需求。每条查询单独执行，岗位只供核对产能。
const BUYER_JOBS: [string, string, string, string, string][] = [
  ['video_gen', 'Indonesia', 'id', 'id', 'video editor iklan produk'],
  ['avatar_video', 'Philippines', 'ph', 'en', 'video localization specialist'],
  ['video_gen', 'Philippines', 'ph', 'en', 'performance creative strategist'],
  ['realtime_avatar', 'Singapore', 'sg', 'en', 'interactive kiosk solutions'],
  ['realtime_avatar', 'Thailand', 'th', 'th', 'digital signage customer experience'],
  ['avatar_video', 'Vietnam', 'vn', 'vi', 'sản xuất video bài giảng'],
  ['avatar_video', 'Japan', 'jp', 'ja', '動画 ローカライズ ディレクター'],
  ['video_gen', 'Brazil', 'br', 'pt', 'editor de criativos para tráfego pago'],
  ['video_gen', 'Mexico', 'mx', 'es', 'editor de anuncios para ecommerce'],
];
const BUYER_WEB: [string, string, string, string][] = [
  ['video_gen', 'en', 'us', 'site:upwork.com/jobs "video automation" API'],
  ['avatar_video', 'en', 'us', 'site:freelancer.com/projects "video translation"'],
  ['avatar_video', 'pt', 'br', 'site:workana.com "demanda semanal" vídeos'],
  ['video_gen', 'es', 'mx', 'site:workana.com anuncios UGC prueba pagada'],
  ['avatar_video', 'ja', 'jp', 'site:crowdworks.jp/public/jobs 動画翻訳 ツール'],
  ['avatar_video', 'ja', 'jp', 'site:lancers.jp/work/detail 動画制作 継続'],
  ['avatar_video', 'ja', 'jp', 'site:coconala.com/requests 動画 外注'],
  ['video_gen', 'en', 'ph', 'site:onlinejobs.ph "creative variations"'],
  ['video_gen', 'id', 'id', 'site:glints.com "video per hari" produk'],
  ['video_gen', 'en', 'my', 'site:jobstreet.com "creative testing" video'],
  ['avatar_video', 'en', 'ph', 'site:kalibrr.com "short-form video"'],
  ['avatar_video', 'vi', 'vn', 'site:dauthau.asia "video bài giảng"'],
  ['video_gen', 'pt', 'br', 'site:gov.br edital "inteligência artificial" audiovisual SaaS'],
  ['realtime_avatar', 'en', 'sg', 'site:gebiz.gov.sg kiosk wayfinding tender'],
  ['realtime_avatar', 'en', 'sg', '"digital concierge" request for proposal'],
  ['realtime_avatar', 'ja', 'jp', 'デジタル接客 多言語 導入検討'],
  ['video_gen', 'en', 'us', 'site:community.n8n.io/t/ product video automation'],
  ['avatar_video', 'en', 'us', 'site:community.make.com/t/ HeyGen videos'],
  ['avatar_video', 'en', 'gb', '"case study" localized video ads multiple markets agency'],
  ['video_gen', 'en', 'us', 'site:shopify.com/partners/directory "video production"'],
  ['video_gen', 'en', 'us', 'agency "ad variations" "brands" case study'],
  ['live_avatar', 'id', 'id', 'integrasi katalog produk live Shopee biaya'],
];
const BUYER_POSTS: [string, string, string][] = [
  ['avatar_video', 'en', '("HeyGen" OR "Synthesia") ("switching from" OR "too expensive" OR "alternative to")'],
  ['video_gen', 'en', '"video API" ("pricing" OR "looking for" OR "bulk")'],
  ['video_gen', 'en', '("creative fatigue" OR "ad variations") ("our ads" OR "we need" OR "looking for")'],
  ['video_gen', 'en', '("product video" OR "product listing") ("no sales" OR "not converting" OR "per SKU")'],
  ['realtime_avatar', 'en', '("virtual receptionist" OR "digital concierge") ("need" OR "looking for" OR "vendor")'],
  ['realtime_avatar', 'en', '("roleplay simulation" OR "sales training") ("avatar" OR "AI coach")'],
  ['avatar_video', 'es', '("alternativa a HeyGen" OR "doblaje automático") ("precio" OR "busco")'],
  ['avatar_video', 'pt', '("dublagem" OR "voz") ("alternativa ao HeyGen" OR "vídeos por semana")'],
  ['video_gen', 'ja', '("動画生成API" OR "HeyGen") ("見積もり" OR "乗り換え")'],
  ['avatar_video', 'ja', '("縦型広告" OR "動画翻訳") ("有償" OR "導入" OR "外注")'],
];
export const BUYER_SOURCES: Source[] = [
  ...BUYER_JOBS.flatMap(([track, location, gl, language, q]) => {
    const options = { ...LEAD, track, language, cap: 10 };
    return [
      mon(`LinkedIn 招聘 · ${q}（${location}）`, 'crawl4ai', '/linkedin/jobs', { query: q, location, posted: 'week', with_description: true, timeout: 90 }, 'jobs', '招聘', options),
      mon(`Google Jobs · ${q}（${location}）`, 'serpapi', '/google/jobs', { q: q + ' ' + location, gl, hl: language }, 'jobs', '招聘', options),
    ];
  }),
  ...BUYER_WEB.map(([track, language, gl, q]) =>
    mon(`公开需求 · ${q}`, 'anyapi', '/google.search', { query: q, gl, hl: language, timeframe: '7d' }, 'web', '采购', { ...LEAD, track, language, cap: 10 })),
  ...BUYER_POSTS.map(([track, language, query]) =>
    wz('x_search', `X · ${query}`, { query }, { ...LEAD, ...COMMUNITY, track, language, cap: 20 })),
  ...['PPC', 'FacebookAds', 'shopify', 'agency', 'VideoEditingJobs', 'aitubers'].map((subreddit) =>
    wz('reddit_subreddit', 'r/' + subreddit, { subreddit }, { ...LEAD, ...COMMUNITY, track: 'video_gen', language: 'en', cap: 20 })),
  ...['HeyGen alternative', 'product video automation', 'video translation API', 'digital concierge', 'video localization', 'video ad variations'].map((keyword) =>
    wz('reddit_keyword', 'Reddit · ' + keyword, { keyword }, { ...LEAD, ...COMMUNITY, track: 'video_gen', language: 'en', cap: 15 })),
  ...['looking for a video localization partner', 'creative automation API', 'white label video platform',
    'seeking UGC production agency', 'buscamos proveedor de vídeos', 'procuramos parceiro de produção de vídeos', '動画制作 パートナー募集'].map((query, i) =>
    mon('LinkedIn · ' + query, 'scrapecreators', '/linkedin/search-posts', { query, date_posted: 'last-week' }, 'linkedin', '帖子',
      { ...LEAD, track: 'video_gen', language: ['en', 'en', 'en', 'en', 'es', 'pt', 'ja'][i], cap: 10 })),
];

const WIZSTAR_INITIAL_SOURCES: Source[] = [
  // ===== 竞品与行业（product_intel） =====
  // 竞品产品页、更新日志、博客
  ...COMPETITORS.flatMap((c) => c.pages.map((u) => cpage(u, c.product, c.track))),
  cfeed('https://blog.google/innovation-and-ai/models-and-research/google-deepmind/rss/', 'Google DeepMind 博客', { product: 'google-veo', track: 'video_gen' }),
  cfeed('https://blog.google/innovation-and-ai/technology/ai/rss/', 'Google AI 博客', { track: 'video_gen' }),
  // 官方 X 账号
  ...COMPETITORS.filter((c) => c.x).map((c) => wz('x_account', `X 官号 @${c.x}`, { handle: c.x! }, { product: c.product, track: c.track, cap: 20 })),
  // LinkedIn 公司页与公司帖子（官方）
  ...COMPETITORS.filter((c) => c.linkedin).flatMap((c) => [
    mon(`LinkedIn 公司页 · ${c.linkedin}`, 'litescrape', '/linkedin/company', { company: c.linkedin }, 'linkedin', '资料', { product: c.product, track: c.track }, { official: '1' }),
    mon(`LinkedIn 公司帖子 · ${c.linkedin}`, 'litescrape', '/linkedin/company-posts', { company: c.linkedin, limit: 20 }, 'linkedin', '帖子', { product: c.product, track: c.track, cap: 20 }, { official: '1' }),
  ]),
  // 社区讨论：X 关键词（每天 4 轮）
  ...COMPETITORS.map((c) => wz('x_search', `X · ${c.product} 提及`, { query: `${c.query} -is:retweet` }, { ...COMMUNITY, product: c.product, track: c.track, cap: 40 })),
  ...EXTENDED.map((e) => wz('x_search', `X · ${e.name} 提及（扩展监控）`, { query: `"${e.name}" ${EXT_QUALIFIER} -is:retweet` }, { ...COMMUNITY, product: e.product, track: e.track, cap: 20 })),
  wz('x_search', 'X · AI 直播话题', { query: '("AI livestream" OR "AI live streaming" OR "AI live host" OR "digital human livestream") -is:retweet' }, { ...COMMUNITY, track: 'live_avatar', language: 'en', cap: 40 }),
  wz('x_search', 'X · 数字人视频话题', { query: '("AI avatar video" OR "talking avatar" OR "AI presenter" OR "lip sync" avatar) -is:retweet' }, { ...COMMUNITY, track: 'avatar_video', language: 'en', cap: 40 }),
  wz('x_search', 'X · 实时数字人话题', { query: '("interactive avatar" OR "real-time avatar" OR "conversational video" OR "AI kiosk") -is:retweet' }, { ...COMMUNITY, track: 'realtime_avatar', language: 'en', cap: 30 }),
  wz('x_search', 'X · 视频生成话题', { query: '("AI video generator" OR "text to video" OR "image to video") (consistent OR character OR brand) -is:retweet' }, { ...COMMUNITY, track: 'video_gen', language: 'en', cap: 40 }),
  // 社区讨论：Reddit 版块与关键词（每天 4 轮）
  ...([['aivideo', '', 'video_gen'], ['runwayml', 'runway', 'video_gen'], ['KlingAI_Videos', 'kling', 'video_gen'], ['LumaAI', 'luma', 'video_gen'], ['VEO3', 'google-veo', 'video_gen'], ['SoraAi', 'sora', 'video_gen'], ['HeyGen', 'heygen', 'avatar_video']] as const)
    .map(([sub, product, track]) => wz('reddit_subreddit', `r/${sub}`, { subreddit: sub }, { ...COMMUNITY, product, track, language: 'en', cap: 25 })),
  ...([['heygen', 'heygen', 'avatar_video'], ['synthesia', 'synthesia', 'avatar_video'], ['ai avatar video', '', 'avatar_video'], ['ai live streaming', '', 'live_avatar'], ['interactive avatar', '', 'realtime_avatar']] as const)
    .map(([kw, product, track]) => wz('reddit_keyword', `Reddit 关键词 ${kw}`, { keyword: kw }, { ...COMMUNITY, product, track, language: 'en', cap: 15 })),
  // 社区讨论：Hacker News（免费，主要服务视频生成和实时互动）
  ...([['heygen', 'heygen', 'avatar_video'], ['synthesia', 'synthesia', 'avatar_video'], ['tavus', 'tavus', 'realtime_avatar'], ['ai avatar', '', 'avatar_video'], ['real-time avatar', '', 'realtime_avatar'], ['video generation model', '', 'video_gen'],
    ['veo', 'google-veo', 'video_gen'], ['kling', 'kling', 'video_gen'], ['runway', 'runway', 'video_gen'], ['luma ai', 'luma', 'video_gen'], ['seedance', 'seedance', 'video_gen']] as const)
    .map(([q, product, track]) => wz('hn_query', `HN · ${q}`, { query: q }, { ...COMMUNITY, product, track, language: 'en', cap: 50 })),
  // 社区讨论：YouTube 与 TikTok 搜索（各采集语言）
  ...LEAD_TERMS.map((t) => mon(`YouTube 搜索 · ${t.youtube}`, 'litescrape', '/youtube/search', { q: t.youtube, upload_date: 'this_week', type: 'video' }, 'youtube', '视频', { ...COMMUNITY, track: 'live_avatar', language: t.language })),
  ...([['heygen review', 'heygen', 'avatar_video'], ['AI avatar video generator', '', 'avatar_video'], ['interactive AI avatar demo', '', 'realtime_avatar'], ['AI video generator review', '', 'video_gen']] as const)
    .map(([q, product, track]) => mon(`YouTube 搜索 · ${q}`, 'litescrape', '/youtube/search', { q, upload_date: 'this_week', type: 'video' }, 'youtube', '视频', { ...COMMUNITY, product, track, language: 'en' })),
  ...LEAD_TERMS.map((t) => mon(`TikTok 搜索 · ${t.tiktok}`, 'anyapi', '/tiktok.search_keyword', { query: t.tiktok, sortBy: 'date-posted', datePosted: 7 }, 'tiktok', '视频', { ...COMMUNITY, track: 'live_avatar', language: t.language, cap: 20 })),
  ...([['heygen', 'heygen', 'avatar_video'], ['AI avatar video', '', 'avatar_video'], ['AI video generator', '', 'video_gen']] as const)
    .map(([q, product, track]) => mon(`TikTok 搜索 · ${q}`, 'anyapi', '/tiktok.search_keyword', { query: q, sortBy: 'date-posted', datePosted: 7 }, 'tiktok', '视频', { ...COMMUNITY, product, track, language: 'en', cap: 20 })),
  // 产品评价
  wz('producthunt', 'Product Hunt 首页', {}, { cap: 0 }),
  ...([['heygen', 'heygen', 'avatar_video'], ['synthesia', 'synthesia', 'avatar_video'], ['d-id', 'd-id', 'avatar_video'], ['colossyan-creator', 'colossyan', 'avatar_video'], ['tavus', 'tavus', 'realtime_avatar']] as const)
    .map(([g2, product, track]) => mon(`G2 评价 · ${g2}`, 'anyapi', '/g2.reviews', { product: g2, limit: 50, sortBy: 'recent' }, 'g2', '评论', { product, track, cap: 50 })),
  ...([['https://www.capterra.com/p/10015133/HeyGen/', 'heygen'], ['https://www.capterra.com/p/198045/Enact/', 'synthesia']] as const)
    .map(([url, product]) => mon(`Capterra 评价 · ${product}`, 'anyapi', '/capterra.reviews', { product: url, limit: 10, sortBy: 'recent' }, 'capterra', '评论', { product, track: 'avatar_video', cap: 10 })),
  ...([['heygen.com', 'heygen', 'avatar_video'], ['synthesia.io', 'synthesia', 'avatar_video'], ['d-id.com', 'd-id', 'avatar_video'], ['akool.com', 'akool', 'avatar_video'], ['runwayml.com', 'runway', 'video_gen'], ['klingai.com', 'kling', 'video_gen'], ['lumalabs.ai', 'luma', 'video_gen']] as const)
    .map(([domain, product, track]) => mon(`Trustpilot 评价 · ${domain}`, 'anyapi', '/trustpilot.reviews', { company: `https://www.trustpilot.com/review/${domain}`, limit: 20, sortBy: 'recent' }, 'trustpilot', '评论', { product, track, cap: 20 })),
  ...([['6711356409', 'heygen', 'avatar_video'], ['6463755563', 'd-id', 'avatar_video'], ['6744886059', 'akool', 'avatar_video'], ['6738049229', 'kling', 'video_gen'], ['1665024375', 'runway', 'video_gen'], ['6478852867', 'luma', 'video_gen']] as const)
    .map(([id, product, track]) => mon(`App Store 评价 · ${product}`, 'litescrape', '/app-store/reviews', { product_id: id, country: 'us', sort: 'mostrecent' }, 'app_store', '评论', { product, track })),
  ...([['com.heygen.app', 'heygen', 'avatar_video'], ['kling.ai.video.chat', 'kling', 'video_gen']] as const)
    .map(([id, product, track]) => mon(`Google Play 评价 · ${product}`, 'litescrape', '/google-play/reviews', { product_id: id, sort_by: 2, num: 40 }, 'google_play', '评论', { product, track })),
  // 公开广告库：TikTok 广告库（只收欧洲投放）与 Creative Center 热门广告（Meta / Google 在投广告走 ugc_ads，由广告采集配置）
  ...COMPETITORS.filter((c) => ['heygen', 'synthesia', 'akool', 'd-id', 'kling', 'runway'].includes(c.product))
    .map((c) => mon(`TikTok 广告库 · ${c.product}`, 'anyapi', '/tiktok.ad_library_search', { query: c.product === 'd-id' ? 'D-ID' : c.product, days: 30 }, 'tiktok', '广告', { product: c.product, track: c.track, cap: 20 })),
  ...['ID', 'TH', 'VN', 'MY', 'PH'].map((country) => mon(`TikTok 热门广告 · ${country}`, 'everyinfra', '/tiktok/top_ads', { country, time_window: '7d' }, 'tiktok', '广告', { track: 'video_gen' })),
  // 行业媒体与新品：Google News 关键词（每种采集语言分别订阅）
  ...COMPETITORS.map((c) => gnews(c.query.replace(/\s*@\w+/g, '').replace(/\bOR\s*\)/g, ')').replace(/\(\s*OR\s+/g, '('), 'en', { product: c.product, track: c.track })),
  ...EXTENDED.map((e) => gnews(`"${e.name}" ${EXT_QUALIFIER}`, /\P{ASCII}/u.test(e.name) ? 'zh-CN' : 'en', { product: e.product, track: e.track })),
  ...LEAD_TERMS.flatMap((t) => t.news.map((q) => gnews(q, t.language, { track: 'live_avatar' }))),
  // AI 搜索答案：只把答案引用的原文入库
  ...AI_QUESTIONS.flatMap(([track, language, q]) => [
    mon(`ChatGPT 搜索 · ${q}`, 'mrscraper', '/gpt/web-search', { query: q }, 'web', '引用', { track, language }),
    mon(`Google AI 模式 · ${q}`, 'mrscraper', '/google/ai-mode', { keyword: q }, 'web', '引用', { track, language }),
  ]),
  // 平台 AI 直播政策页
  ...POLICY_PAGES.map(([url, name]) => wz('changelog', name, { url, role: 'policy' }, { track: 'live_avatar', cap: 5, key: url })),
  // Wizstar 官方
  ...WIZSTAR_PAGES.map((url) => wz('changelog', `Wizstar · ${url.replace('https://www.wizstar.com/', '')}`, { url, role: 'wizstar_official' }, { product: 'wizstar', cap: 10, key: url })),
  // 外部提及 Wizstar
  wz('x_search', 'X · Wizstar 提及', { query: `${WIZSTAR_X} -is:retweet` }, { ...COMMUNITY, product: 'wizstar', cap: 40 }),
  wz('reddit_keyword', 'Reddit 关键词 wizstar', { keyword: 'wizstar' }, { ...COMMUNITY, product: 'wizstar', cap: 15 }),
  wz('hn_query', 'HN · wizstar', { query: 'wizstar' }, { ...COMMUNITY, product: 'wizstar', cap: 50 }),
  gnews('wizstar AI', 'en', { product: 'wizstar' }),
  gnews('百度一镜 OR 慧播星', 'zh-CN', { product: 'wizstar' }),
  mon('YouTube 搜索 · wizstar', 'litescrape', '/youtube/search', { q: 'wizstar AI', upload_date: 'this_week' }, 'youtube', '视频', { ...COMMUNITY, product: 'wizstar' }),
  mon('TikTok 搜索 · wizstar', 'anyapi', '/tiktok.search_keyword', { query: 'wizstar', sortBy: 'date-posted', datePosted: 7 }, 'tiktok', '视频', { ...COMMUNITY, product: 'wizstar', cap: 20 }),

  // ===== 目标用户与线索（leads） =====
  // LinkedIn 关键词帖子（多语言）
  ...LEAD_TERMS.flatMap((t) => t.linkedin.map((q) => mon(`LinkedIn 帖子 · ${q}`, 'scrapecreators', '/linkedin/search-posts', { query: q, date_posted: 'last-week' }, 'linkedin', '帖子', { ...LEAD, track: 'live_avatar', language: t.language }))),
  ...([['AI avatar video agency', 'avatar_video'], ['interactive avatar kiosk', 'realtime_avatar'], ['AI video production agency', 'video_gen']] as const)
    .map(([q, track]) => mon(`LinkedIn 帖子 · ${q}`, 'scrapecreators', '/linkedin/search-posts', { query: q, date_posted: 'last-week' }, 'linkedin', '帖子', { ...LEAD, track, language: 'en' })),
  // X 线索关键词（多语言）
  ...LEAD_TERMS.map((t) => wz('x_search', `X · AI 直播线索（${t.language}）`, { query: `${t.x} -is:retweet` }, { ...LEAD, ...COMMUNITY, track: 'live_avatar', language: t.language, cap: 30 })),
  // Facebook：东南亚卖家公开群组（每天 4 轮）与电商机构、MCN 公开主页（按名称找主页）
  ...([['https://www.facebook.com/groups/614751765653533/', 'Shopee Malaysia Seller Community', 'ms'], ['https://www.facebook.com/groups/7755062504547911/', '虾皮 Shopee Lazada TikTok MY 卖家交流群', 'zh-TW']] as const)
    .map(([url, name, language]) => mon(`Facebook 群组 · ${name}`, 'anyapi', '/facebook.group_posts', { url, sort: 'CHRONOLOGICAL' }, 'facebook', '帖子', { ...LEAD, ...COMMUNITY, track: 'live_avatar', language, cap: 30 })),
  ...([['live streaming agency Indonesia', 'ID', 'id'], ['livestream agency Thailand', 'TH', 'th'], ['livestream agency Vietnam', 'VN', 'vi'], ['live selling agency Philippines', 'PH', 'en'], ['live streaming agency Malaysia', 'MY', 'ms'], ['直播代播 台灣', 'TW', 'zh-TW']] as const)
    .map(([query, country, language]) => mon(`Facebook 主页搜索 · ${query}`, 'litescrape', '/facebook/search-pages', { query, country, limit: 15 }, 'facebook', '资料', { ...LEAD, track: 'live_avatar', language })),
  // TikTok 与 YouTube 上的线索关键词（卖家视角）
  ...([['agency live streaming shopee', 'id'], ['agency livestream tiktok shop', 'vi'], ['เอเจนซี่ไลฟ์สด', 'th'], ['直播代播', 'zh-TW'], ['agensi live streaming', 'ms']] as const)
    .map(([q, language]) => mon(`TikTok 搜索 · ${q}`, 'anyapi', '/tiktok.search_keyword', { query: q, sortBy: 'date-posted', datePosted: 7 }, 'tiktok', '视频', { ...LEAD, ...COMMUNITY, track: 'live_avatar', language, cap: 20 })),
  // 平台服务商名录（直连，需渲染才出内容的由人改走 Monid 网页抓取端点）
  wz('changelog', 'TikTok Shop Partner 名录', { url: 'https://partner.tiktokshop.com/partner-directory' }, { ...LEAD, track: 'live_avatar', cap: 50 }),
  wz('changelog', 'TikTok Shop Partner 首页（优秀服务商）', { url: 'https://partner.tiktokshop.com/' }, { ...LEAD, track: 'live_avatar', cap: 50 }),
  wz('changelog', 'Shopee 跨境服务市场', { url: 'https://shopee.cn/sm' }, { ...LEAD, track: 'live_avatar', cap: 50 }),
  // 服务商目录：Clutch 视频制作与电商营销代理
  ...['video-production', 'ecommerce-marketing'].map((category) => mon(`Clutch · ${category}`, 'clutch', '/search_companies', { category }, 'web', '资料', { ...LEAD, track: 'video_gen' })),
  // 招聘：LinkedIn、Indeed、Google Jobs（JobStreet、Glints、Kalibrr 经 Google Jobs 聚合）
  ...JOB_MARKETS.flatMap((m) => [
    mon(`LinkedIn 招聘 · ${m.q}（${m.country}）`, 'crawl4ai', '/linkedin/jobs', { query: m.q, location: m.location, posted: 'week', with_description: true, timeout: 90 }, 'jobs', '招聘', { ...LEAD, track: 'live_avatar', language: m.language }),
    ...(m.q === 'livestream host' ? [] : [mon(`LinkedIn 招聘 · livestream host（${m.country}）`, 'crawl4ai', '/linkedin/jobs', { query: 'livestream host', location: m.location, posted: 'week', with_description: true, timeout: 90 }, 'jobs', '招聘', { ...LEAD, track: 'live_avatar', language: 'en' })]),
    mon(`Indeed 招聘 · ${m.indeed}（${m.country}）`, 'litescrape', '/indeed/search', { q: m.indeed, country: m.gl.toUpperCase(), sort: 'date', fromage: 3 }, 'jobs', '招聘', { ...LEAD, track: 'live_avatar', language: m.language }),
    mon(`Google Jobs · ${m.q}（${m.country}）`, 'serpapi', '/google/jobs', { q: `${m.q} ${m.location}`, gl: m.gl, hl: 'en' }, 'jobs', '招聘', { ...LEAD, track: 'live_avatar', language: m.language }),
  ]),
  mon('LinkedIn 招聘 · 直播运营（Taiwan）', 'crawl4ai', '/linkedin/jobs', { query: '直播運營', location: 'Taiwan', posted: 'week', with_description: true, timeout: 90 }, 'jobs', '招聘', { ...LEAD, track: 'live_avatar', language: 'zh-TW' }),
  // 东南亚卖家社区：Reddit 卖家版块与关键词（每天 4 轮）
  ...['TikTokshop', 'Shopee', 'ShopeePH', 'lazada', 'ecommerce'].map((sub) => wz('reddit_subreddit', `r/${sub}`, { subreddit: sub }, { ...LEAD, ...COMMUNITY, track: 'live_avatar', language: 'en', cap: 25 })),
  ...['AI live host', 'AI livestream shopee', 'tiktok shop AI live'].map((kw) => wz('reddit_keyword', `Reddit 关键词 ${kw}`, { keyword: kw }, { ...LEAD, ...COMMUNITY, track: 'live_avatar', language: 'en', cap: 15 })),
  // 东南亚卖家社区：本地论坛与公开合作 / 采购帖（Google 站内搜索，每天 4 轮）
  ...([['site:kaskus.co.id live streaming (AI OR host OR agensi)', 'id'], ['site:pantip.com ไลฟ์สด (AI OR ขายของ)', 'th'], ['site:voz.vn livestream (AI OR bán hàng)', 'vi'], ['site:dcard.tw AI 直播 蝦皮', 'zh-TW'], ['site:lowyat.net live streaming shopee', 'ms'],
    ['site:facebook.com/groups ("AI live" OR "live AI") (shopee OR "tiktok shop")', 'en'], ['("looking for" OR "hiring") ("live streaming agency" OR "livestream agency") (shopee OR "tiktok shop")', 'en'], ['("cari" OR "butuh") ("jasa live streaming" OR "host live") shopee', 'id']] as const)
    .map(([q, language]) => mon(`Google 站内搜索 · ${q}`, 'anyapi', '/google.search', { query: q, hl: language.slice(0, 2), timeframe: '7d' }, 'web', '帖子', { ...LEAD, ...COMMUNITY, track: 'live_avatar', language })),
];

/** 第一次启动写进策略 v1 的信源：Wizstar 出厂名单 */
export const WIZSTAR_SOURCES: Source[] = [...WIZSTAR_INITIAL_SOURCES, ...NON_LIVE_B2B_SOURCES, ...BUYER_SOURCES];

// ---------- 竞品在投广告（产品情报，2026-12） ----------
/** 广告源出厂名单的批次号：同 SEED_BATCH，每个环境只自动补一次。 */
export const ADS_SEED_BATCH = '2026-12-ads';
const adSource = (product: string, advertiser: string, params: Record<string, string>, note = ''): Source =>
  ({ id: `ugc_ads-${params.network}-${slug(params.page_id || params.domain)}`.slice(0, 61), type: 'ugc_ads', name: `竞品广告 · ${params.network === 'meta' ? 'Meta' : 'Google'} · ${advertiser}`, enabled: true,
    dataset: 'product_intel', params: { ...params, advertiser }, product, cap: 0, schedule: 'daily', note, added_by: 'system', added_at: '2026-12-07' });

/**
 * 竞品在投广告。Meta 必须用主页 id 查（按公司名会撞同名品牌：Lovable 撞上过一家珠宝店），
 * 主页 id 用 /facebook.ads_search（searchType keyword_exact_phrase）反查，再按主页 id 查在投广告核对主页名与落地页后加（2026-12-07 核实了下面五家）。
 * Google 广告透明度中心按域名查。
 */
export const AD_SOURCES: Source[] = ([
  ['heygen.com', 'heygen', 'HeyGen'], ['synthesia.io', 'synthesia', 'Synthesia'], ['d-id.com', 'd-id', 'D-ID'], ['akool.com', 'akool', 'Akool'],
  ['tavus.io', 'tavus', 'Tavus'], ['colossyan.com', 'colossyan', 'Colossyan'], ['aistudios.com', 'deepbrain', 'DeepBrain AI'],
  ['runwayml.com', 'runway', 'Runway'], ['lumalabs.ai', 'luma', 'Luma'], ['klingai.com', 'kling', 'Kling'],
  ['anymindgroup.com', 'anylive', 'AnyLive'], ['byteplus.com', 'byteplus-ai-live', 'BytePlus AI Live'],
  ['arcads.ai', 'arcads', 'Arcads'], ['creatify.ai', 'creatify', 'Creatify'], ['vidnoz.com', 'vidnoz', 'Vidnoz'],
] as const).map(([domain, product, advertiser]) => adSource(product, advertiser, { network: 'google', domain }));

/** Wizstar 出厂名单的批次号：每个环境只自动补一次（见 PipelineService.seedOnce），之后人删掉的不会再被加回来。 */
export const DEFAULT_SOURCES: Source[] = [...WIZSTAR_SOURCES, ...AD_SOURCES];

export const WIZSTAR_SEED_BATCH = '2026-12-wizstar';

/** 出厂名单的全部批次，按顺序各补一次。MeDo 时期的批次（Agent 全赛道、行业博主、营销、机会帖）已停用。 */
export const SEED_BATCHES: { id: string; sources: Source[]; products: boolean }[] = [
  { id: WIZSTAR_SEED_BATCH, sources: [...WIZSTAR_INITIAL_SOURCES, ...AD_SOURCES], products: true },
  { id: '2026-12-wizstar-b2b-demand', sources: NON_LIVE_B2B_SOURCES, products: false },
  { id: '2026-12-wizstar-buyers', sources: BUYER_SOURCES, products: false },
];

/**
 * 预算。2026-12-10 用户决定采集不设花费上限：预算值 -1 表示「不限」，0 表示这个数据集分不到付费额度（见 sources/source-rules.ts 的 isUnlimited）。
 * 月度按数据集各算各的，当日按 DATASET_DAILY_BUDGET_KEY：产品情报、线索、产品建议；competitor_stop_usd 到了先停竞品与领域的付费采集。
 * 预算不限时，预算分配器按每个源的需要量给足，只受源上的 cap 约束；按条计费的 Monid 源必须设 cap。
 * glasser_daily_usd / glasser_price_per_item / glasser_low_balance_usd 是已上线策略快照里的历史键名，均对应 Monid 采集，保留不改名。
 * 模型单价（美元 / 百万 token）：llm_fast_* 是快速模型，llm_heavy_* 是重活模型（Opus 级）；旧的 llm_in_per_1m 等保留，作快速模型单价缺省时的兜底。
 */
export const DEFAULT_BUDGET: Budget = {
  monthly_cap_usd: -1, competitor_stop_usd: -1, glasser_daily_usd: -1, leads_monthly_usd: -1, leads_daily_usd: -1,
  product_suggestions_monthly_usd: -1, product_suggestions_daily_usd: -1,
  glasser_price_per_item: 0.00003, glasser_low_balance_usd: 20,
  llm_in_per_1m: 0.15, llm_out_per_1m: 0.6, llm_cache_in_per_1m: 0.003,
  llm_fast_in_per_1m: 0.15, llm_fast_out_per_1m: 0.6, llm_fast_cache_in_per_1m: 0.003,
  llm_heavy_in_per_1m: 2, llm_heavy_out_per_1m: 12, llm_heavy_cache_in_per_1m: 0.2, llm_fast_concurrency: 4, llm_heavy_concurrency: 2,
  // 快速档留出一个并发位给其他任务，打标按轮分批。
  reddit_comment_posts_per_day: 20, label_batch: 20, label_max_batches_per_run: 240, label_concurrency: 3, label_gap_ms: 300,
};

/**
 * 领域词：规则预筛用，正文 / 标题 / 社区里一个都不含的 Reddit / 订阅源 / Product Hunt 内容不送模型。产品别名会在运行时并进来。
 * 每种采集语言一套（英语、印尼语、马来语、越南语、泰语、繁体中文，另带简体中文）：数字人直播、实时数字人、数字人视频、AI 视频生成，
 * 以及直播带货本身（卖家在讨论直播运营的帖子也是线索来源）。
 */
export const DOMAIN_TERMS = [
  // 英语
  'ai avatar', 'digital human', 'virtual human', 'virtual host', 'virtual presenter', 'digital presenter', 'ai host', 'ai presenter', 'ai spokesperson', 'ai actor', 'ai influencer', 'talking head', 'talking avatar', 'talking photo',
  'lip sync', 'lipsync', 'lip-sync', 'interactive avatar', 'streaming avatar', 'conversational avatar', 'realtime avatar', 'real-time avatar', 'avatar api', 'kiosk avatar',
  'ai live stream', 'ai livestream', 'ai live streaming', 'ai streamer', 'virtual streamer', 'vtuber', 'live commerce', 'livestream shopping', 'live shopping', 'live selling', 'shopee live', 'tiktok live', 'tiktok shop', 'lazada live',
  'ai video', 'video generator', 'video generation', 'text to video', 'text-to-video', 'image to video', 'image-to-video', 'video model', 'ugc ads', 'ai ugc', 'faceless video', 'ai clone', 'voice clone', 'video translation', 'ai dubbing', 'video dubbing',
  // 印尼语、马来语
  'avatar ai', 'manusia digital', 'host virtual', 'host ai', 'live jualan', 'jualan live', 'live shopee', 'siaran langsung', 'video ai', 'buat video ai', 'pembuat video', 'presenter ai', 'dubbing ai', 'terjemahan video', 'hos maya', 'hos ai', 'penstriman langsung',
  // 越南语
  'người ảo', 'nhân vật ảo', 'người dẫn ảo', 'mc ảo', 'idol ảo', 'livestream ai', 'livestream bán hàng', 'bán hàng livestream', 'tạo video ai', 'tạo video bằng ai', 'lồng tiếng ai', 'dịch video',
  // 泰语
  'มนุษย์ดิจิทัล', 'อวตาร', 'ไลฟ์สด', 'ไลฟ์ขายของ', 'วิดีโอ ai', 'วิดีโอai', 'สร้างวิดีโอ', 'พรีเซนเตอร์ ai', 'พากย์เสียง',
  // 繁体与简体中文
  '數位人', '數字人', '数字人', '虛擬人', '虚拟人', '虛擬主播', '虚拟主播', 'ai主播', 'ai 主播', 'ai直播', 'ai 直播', '直播帶貨', '直播带货', '無人直播', '无人直播',
  'ai影片', 'ai 影片', 'ai视频', 'ai 视频', '影片生成', '视频生成', '文生影片', '文生视频', '圖生影片', '图生视频', '對嘴', '对口型', 'ai配音', 'ai 配音', '口播', '虛擬偶像', '虚拟偶像',
];
