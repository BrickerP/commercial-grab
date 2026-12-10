// 策略默认值：产品名单、信息源、预算。第一次启动写成第 1 版；之后只从 config 表读，这里的改动不会覆盖线上。
// 关键词要精确：常用词做产品名的（Captions、Wan、Sora…）一定带限定词；用域名和带产品限定的词组。
import { createHash } from 'node:crypto';
import { type Budget, type DatasetId, type Product, type ReplyPolicy, type Source, type SourceSchedule, type SourceType, type Track } from '@medo-radar/shared';

const P = (name: string, label: string, aliases: string[], website: string, extra: Partial<Product> = {}): Product =>
  ({ name, label, is_own: false, enabled: true, track: TRACK_SEED[name] ?? 'app_builder', aliases, website, note: '', ...extra });

/**
 * 产品赛道的出厂值。也用于给早于赛道功能的存量策略补默认值（存量策略里只有竞品 / 相邻 / 参考三层）。
 * 同一家公司的不同产品分开归：Manus 是通用 Agent，Manus Cue 是 Personal Agent；Claude 是通用 Agent，Claude Code 是 Coding Agent。
 */
export const TRACK_SEED: Record<string, Track> = {
  // 应用生成：一句话 / 对话生成应用、网站、小程序；含无代码建站
  medo: 'app_builder', lovable: 'app_builder', bolt: 'app_builder', v0: 'app_builder', replit: 'app_builder', base44: 'app_builder', emergent: 'app_builder',
  softgen: 'app_builder', tempo: 'app_builder', rork: 'app_builder', magicpatterns: 'app_builder', 'figma-make': 'app_builder', circleeai: 'app_builder',
  webflow: 'app_builder', framer: 'app_builder', bubble: 'app_builder', glide: 'app_builder', softr: 'app_builder', wix: 'app_builder',
  // 通用 Agent：按任务工作
  manus: 'general_agent', genspark: 'general_agent', chatgpt: 'general_agent', claude: 'general_agent', gemini: 'general_agent', perplexity: 'general_agent',
  'ms-copilot': 'general_agent', flowith: 'general_agent', skywork: 'general_agent', 'minimax-agent': 'general_agent', lindy: 'general_agent',
  // Coding Agent：面向开发者的编码 Agent / IDE / CLI
  cursor: 'coding_agent', 'claude-code': 'coding_agent', codex: 'coding_agent', opencode: 'coding_agent', copilot: 'coding_agent', windsurf: 'coding_agent', kiro: 'coding_agent',
  'gemini-cli': 'coding_agent', devin: 'coding_agent', amp: 'coding_agent', cline: 'coding_agent', openhands: 'coding_agent', factory: 'coding_agent', augment: 'coding_agent',
  zed: 'coding_agent', warp: 'coding_agent',
  // Personal Agent：常驻、有记忆、主动干活
  'meta-muse': 'personal_agent', 'openai-dots': 'personal_agent', 'gemini-spark': 'personal_agent', 'grok-bot': 'personal_agent', 'manus-cue': 'personal_agent',
  'alexa-plus': 'personal_agent', instinct: 'personal_agent', hark: 'personal_agent', poke: 'personal_agent', today: 'personal_agent', alfred: 'personal_agent',
  simular: 'personal_agent', openclaw: 'personal_agent', 'hermes-agent': 'personal_agent',
  // Agent 底层：协议、框架、记忆、computer use、沙箱
  mcp: 'infra', 'agent-skills': 'infra', 'openai-agents-sdk': 'infra', 'claude-agent-sdk': 'infra', langgraph: 'infra', 'browser-use': 'infra', mem0: 'infra',
  letta: 'infra', cua: 'infra', e2b: 'infra', composio: 'infra', llamaindex: 'infra', 'ai-sdk': 'infra', dify: 'infra', n8n: 'infra',
};

/** 2026-10 范围扩大之前就在出厂名单里的产品。补齐出厂名单时不碰它们：线上没有，就是人删掉的。 */
export const LEGACY_PRODUCTS = new Set(['medo', 'lovable', 'bolt', 'v0', 'replit', 'base44', 'manus', 'emergent', 'cursor', 'windsurf', 'claude-code', 'kiro', 'copilot', 'softgen', 'tempo', 'rork',
  'magicpatterns', 'figma-make', 'webflow', 'framer', 'glide', 'softr', 'bubble']);

// 只能往末尾加：线上策略按 slug 对齐，顺序只影响展示
export const DEFAULT_PRODUCTS: Product[] = [
  P('medo', 'MeDo', ['medo.dev', 'medo ai', 'miaoda', '秒哒'], 'https://medo.dev', { is_own: true }),
  P('lovable', 'Lovable', ['lovable.dev', 'lovable ai', 'lovable app'], 'https://lovable.dev'),
  P('bolt', 'Bolt', ['bolt.new', 'boltdotnew', 'stackblitz bolt'], 'https://bolt.new'),
  P('v0', 'v0', ['v0.dev', 'v0.app', 'v0 by vercel', 'vercel v0'], 'https://v0.app'),
  P('replit', 'Replit Agent', ['replit agent', 'replit'], 'https://replit.com'),
  P('base44', 'Base44', ['base44.com'], 'https://base44.com'),
  P('manus', 'Manus', ['manus.im', 'manus ai', 'manus agent'], 'https://manus.im'),
  P('emergent', 'Emergent', ['emergent.sh', 'emergent ai'], 'https://emergent.sh'),
  P('cursor', 'Cursor', ['cursor.com', 'cursor ai', 'cursor agent'], 'https://cursor.com'),
  P('windsurf', 'Windsurf', ['windsurf.com', 'codeium'], 'https://windsurf.com'),
  P('claude-code', 'Claude Code', ['claude code'], 'https://claude.com/product/claude-code'),
  P('kiro', 'Kiro', ['kiro.dev', 'aws kiro'], 'https://kiro.dev'),
  P('copilot', 'GitHub Copilot / Spark', ['github copilot', 'github spark', 'copilot workspace'], 'https://github.com/features/copilot'),
  P('softgen', 'Softgen', ['softgen.ai'], 'https://softgen.ai'),
  P('tempo', 'Tempo', ['tempo.new', 'tempo labs'], 'https://www.tempo.new'),
  P('rork', 'Rork', ['rork.com', 'rork app'], 'https://rork.com'),
  P('magicpatterns', 'Magic Patterns', ['magicpatterns.com', 'magic patterns'], 'https://www.magicpatterns.com'),
  P('figma-make', 'Figma Make', ['figma make'], 'https://www.figma.com/make/'),
  P('webflow', 'Webflow', ['webflow.com'], 'https://webflow.com'),
  P('framer', 'Framer', ['framer.com'], 'https://www.framer.com'),
  P('glide', 'Glide', ['glideapps.com', 'glide apps'], 'https://www.glideapps.com'),
  P('softr', 'Softr', ['softr.io'], 'https://www.softr.io'),
  P('bubble', 'Bubble', ['bubble.io'], 'https://bubble.io'),
  P('wix', 'Wix', ['wix.com'], 'https://www.wix.com'),
  // 通用 Agent
  P('genspark', 'Genspark', ['genspark.ai', 'genspark ai'], 'https://www.genspark.ai'),
  P('chatgpt', 'ChatGPT', ['chatgpt agent', 'chatgpt', 'openai operator'], 'https://chatgpt.com'),
  P('claude', 'Claude', ['claude cowork', 'claude.ai', 'claude ai'], 'https://claude.ai'),
  P('gemini', 'Gemini', ['gemini agent', 'gemini app', 'google gemini'], 'https://gemini.google.com'),
  P('perplexity', 'Perplexity', ['perplexity.ai', 'perplexity comet', 'comet browser'], 'https://www.perplexity.ai'),
  P('ms-copilot', 'Microsoft Copilot', ['microsoft copilot', 'copilot studio', 'm365 copilot'], 'https://copilot.microsoft.com'),
  P('flowith', 'Flowith', ['flowith.io', 'flowith neo'], 'https://flowith.io'),
  P('skywork', 'Skywork', ['skywork.ai'], 'https://skywork.ai'),
  P('minimax-agent', 'MiniMax Agent', ['minimax agent', 'minimax.io'], 'https://www.minimax.io'),
  P('lindy', 'Lindy', ['lindy.ai', 'lindy ai'], 'https://www.lindy.ai'),
  // Coding Agent
  P('codex', 'Codex', ['openai codex', 'codex cli'], 'https://openai.com/codex'),
  P('opencode', 'OpenCode', ['opencode.ai', 'sst opencode'], 'https://opencode.ai'),
  P('gemini-cli', 'Gemini CLI', ['gemini cli'], 'https://github.com/google-gemini/gemini-cli'),
  P('devin', 'Devin', ['devin ai', 'devin.ai', 'cognition devin'], 'https://devin.ai'),
  P('amp', 'Amp', ['ampcode', 'amp code', 'sourcegraph amp'], 'https://ampcode.com'),
  P('cline', 'Cline', ['cline.bot', 'cline ai'], 'https://cline.bot'),
  P('openhands', 'OpenHands', ['open hands', 'all hands ai'], 'https://www.all-hands.dev'),
  P('factory', 'Factory', ['factory.ai', 'factory droid', 'droid cli'], 'https://factory.ai'),
  P('augment', 'Augment Code', ['augment code', 'augmentcode'], 'https://www.augmentcode.com'),
  P('zed', 'Zed', ['zed.dev', 'zed editor'], 'https://zed.dev'),
  P('warp', 'Warp', ['warp.dev', 'warp terminal'], 'https://www.warp.dev'),
  // Personal Agent
  P('meta-muse', 'Meta Muse', ['meta muse', 'muse agent'], 'https://www.meta.ai'),
  P('openai-dots', 'OpenAI dots', ['openai dots', 'chatgpt dots'], 'https://openai.com'),
  P('gemini-spark', 'Gemini Spark', ['gemini spark'], 'https://gemini.google.com'),
  P('grok-bot', 'Grok Bot', ['grok bot', 'grok bots'], 'https://x.ai'),
  P('manus-cue', 'Manus Cue', ['manus cue'], 'https://manus.im'),
  P('alexa-plus', 'Alexa+', ['alexa+', 'alexa plus'], 'https://www.amazon.com/alexa'),
  P('instinct', 'Instinct', ['instinct ai', 'instinct agents'], ''),
  P('hark', 'Hark', ['hark pro', 'hark ai'], ''),
  P('poke', 'Poke', ['poke.com', 'poke ai', 'interaction company'], 'https://poke.com'),
  P('today', 'Today', ['today.ai'], 'https://today.ai'),
  P('alfred', 'alfred_', ['alfred_', 'get-alfred'], ''),
  P('simular', 'Simular', ['simular ai', 'simular sai', 'sai agent'], 'https://www.simular.ai'),
  P('openclaw', 'OpenClaw', ['open claw', 'clawdbot', 'moltbot'], 'https://openclaw.ai'),
  P('hermes-agent', 'Hermes Agent', ['hermes agent'], 'https://hermes-agent.nousresearch.com'),
  // Agent 底层
  P('mcp', 'MCP', ['model context protocol', 'mcp server', 'mcp servers'], 'https://modelcontextprotocol.io'),
  P('agent-skills', 'Agent Skills', ['agent skills', 'claude skills', 'skill.md'], ''),
  P('openai-agents-sdk', 'OpenAI Agents SDK', ['agents sdk', 'agentkit'], 'https://github.com/openai/openai-agents-python'),
  P('claude-agent-sdk', 'Claude Agent SDK', ['claude agent sdk'], 'https://github.com/anthropics/claude-agent-sdk-python'),
  P('langgraph', 'LangGraph / LangChain', ['langgraph', 'langchain'], 'https://www.langchain.com'),
  P('browser-use', 'Browser Use', ['browser use', 'browser-use'], 'https://browser-use.com'),
  P('mem0', 'mem0', ['mem0.ai'], 'https://mem0.ai'),
  P('letta', 'Letta', ['letta.com', 'memgpt'], 'https://www.letta.com'),
  P('cua', 'Cua', ['trycua', 'cua.ai'], 'https://github.com/trycua/cua'),
  P('e2b', 'E2B', ['e2b.dev'], 'https://e2b.dev'),
  P('composio', 'Composio', ['composio.dev'], 'https://composio.dev'),
  P('llamaindex', 'LlamaIndex', ['llama index', 'llamaindex'], 'https://www.llamaindex.ai'),
  P('ai-sdk', 'Vercel AI SDK', ['ai sdk', 'vercel ai sdk'], 'https://ai-sdk.dev'),
  P('dify', 'Dify', ['dify.ai'], 'https://dify.ai'),
  P('n8n', 'n8n', ['n8n.io'], 'https://n8n.io'),
];

/**
 * 这些产品名是日常英文词：不拿产品名本身当规则预筛的命中词（否则含 today / amp / factory 的内容全部放行，预筛等于没有），
 * 只用它们的别名（today.ai、ampcode、factory droid……）。归属判断仍然由模型看上下文来做。
 */
export const AMBIGUOUS_NAMES = new Set(['today', 'instinct', 'poke', 'hark', 'amp', 'factory', 'warp', 'zed', 'cua', 'alfred', 'alfred_']);

// ---------- Wizstar 出厂信源（2026-12-10） ----------
// 按 PRD「信源」两张表配：竞品与行业进产品情报（product_intel），目标用户与线索进线索（leads）。
// 社区讨论（Reddit、X 关键词、YouTube / TikTok 搜索、Hacker News）、东南亚卖家社区与 Facebook 群组每天 4 轮（schedule: community），其余每天 1 次。
// 免费的网页与订阅源在 2026-12-10 直连试抓过（200）；wizstar.com 对本机网络回 403（AWS 负载均衡拦截），上线后看信源状态，不通就改走 Monid 网页抓取端点。
// 付费采集全部走 Monid 白名单端点（collectors/monid.ts），按条计费的源都设了 cap。按线索查的端点（Shopee 店铺、TikTok 直播状态、公司基础信息、LinkedIn 个人资料）由线索流程按需调用，不在这里配固定源。
// 产品按名字引用（产品名单以策略中心为准）；id 由类型 + 关键参数生成，可以随意增删、调顺序。
const slug = (s: string) => s.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
/** 关键参数含非 ASCII（泰语、中文等会被 slug 吃掉）或过长时，带上 8 位摘要防撞 */
const wzId = (type: SourceType, key: string): string => {
  const base = slug(key);
  if (base && base.length < 48 && !/[^\x00-\x7f]/.test(key) && type.length + 1 + base.length <= 61) return `${type}-${base}`;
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
  { product: 'anylive', track: 'live_avatar', pages: ['https://anylive.jp/', 'https://anymindgroup.com/news/'], x: 'AnyMindGroup', linkedin: 'anymind-group', query: '(anylive OR "anymind" live)' },
  { product: 'heygen', track: 'avatar_video', pages: ['https://www.heygen.com/blog', 'https://www.liveavatar.com/'], x: 'HeyGen_Official', linkedin: 'heygen', query: '(heygen OR @HeyGen_Official OR liveavatar)' },
  { product: 'tavus', track: 'realtime_avatar', pages: ['https://www.tavus.io/blog', 'https://www.tavus.io/updates'], x: 'heytavus', linkedin: 'tavus', query: '(tavus OR @heytavus)' },
  { product: 'synthesia', track: 'avatar_video', pages: ['https://www.synthesia.io/blog'], x: 'synthesiaIO', linkedin: 'synthesia', query: '(synthesia OR @synthesiaIO)' },
  { product: 'd-id', track: 'avatar_video', pages: ['https://www.d-id.com/blog/'], x: 'D_ID_', linkedin: 'd-id', query: '("d-id" OR @D_ID_) (avatar OR video OR agent)' },
  { product: 'akool', track: 'avatar_video', pages: ['https://akool.com/blog'], linkedin: 'akool', query: '(akool)' },
  { product: 'deepbrain', track: 'avatar_video', pages: ['https://www.aistudios.com/blog'], linkedin: 'deepbrainai', query: '("deepbrain ai" OR "ai studios" avatar)' },
  { product: 'colossyan', track: 'avatar_video', pages: ['https://www.colossyan.com/blog/'], x: 'colossyan', linkedin: 'colossyan', query: '(colossyan)' },
  { product: 'veo', track: 'video_gen', pages: ['https://deepmind.google/models/veo/'], x: 'GoogleDeepMind', query: '("google veo" OR "veo 3" OR "veo 3.1" OR "google flow" video)' },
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
].map((x) => ({ ...x, product: /[^\x00-\x7f]/.test(x.name) ? ({ 硅基智能: 'guiji', 腾讯智影: 'tencent-zenvideo' } as Record<string, string>)[x.name] : slug(x.name) }));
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
const JOB_MARKETS: { country: string; gl: string; location: string; language: string; q: string; indeed: string }[] = [
  { country: 'Indonesia', gl: 'id', location: 'Indonesia', language: 'id', q: 'host live streaming', indeed: 'host live' },
  { country: 'Thailand', gl: 'th', location: 'Thailand', language: 'th', q: 'ไลฟ์สด', indeed: 'livestream host' },
  { country: 'Vietnam', gl: 'vn', location: 'Vietnam', language: 'vi', q: 'nhân viên livestream', indeed: 'livestream' },
  { country: 'Philippines', gl: 'ph', location: 'Philippines', language: 'en', q: 'livestream host', indeed: 'livestream host' },
  { country: 'Malaysia', gl: 'my', location: 'Malaysia', language: 'ms', q: 'live streaming host', indeed: 'live host' },
  { country: 'Taiwan', gl: 'tw', location: 'Taiwan', language: 'zh-TW', q: '直播主', indeed: '直播 主播' },
];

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

export const WIZSTAR_SOURCES: Source[] = [
  // ===== 竞品与行业（product_intel） =====
  // 竞品产品页、更新日志、博客
  ...COMPETITORS.flatMap((c) => c.pages.map((u) => cpage(u, c.product, c.track))),
  cfeed('https://blog.google/innovation-and-ai/models-and-research/google-deepmind/rss/', 'Google DeepMind 博客', { product: 'veo', track: 'video_gen' }),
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
  ...([['aivideo', '', 'video_gen'], ['runwayml', 'runway', 'video_gen'], ['KlingAI_Videos', 'kling', 'video_gen'], ['LumaAI', 'luma', 'video_gen'], ['VEO3', 'veo', 'video_gen'], ['SoraAi', 'sora', 'video_gen'], ['HeyGen', 'heygen', 'avatar_video']] as const)
    .map(([sub, product, track]) => wz('reddit_subreddit', `r/${sub}`, { subreddit: sub }, { ...COMMUNITY, product, track, language: 'en', cap: 25 })),
  ...([['heygen', 'heygen', 'avatar_video'], ['synthesia', 'synthesia', 'avatar_video'], ['ai avatar video', '', 'avatar_video'], ['ai live streaming', '', 'live_avatar'], ['interactive avatar', '', 'realtime_avatar']] as const)
    .map(([kw, product, track]) => wz('reddit_keyword', `Reddit 关键词 ${kw}`, { keyword: kw }, { ...COMMUNITY, product, track, language: 'en', cap: 15 })),
  // 社区讨论：Hacker News（免费，主要服务视频生成和实时互动）
  ...([['heygen', 'heygen', 'avatar_video'], ['synthesia', 'synthesia', 'avatar_video'], ['tavus', 'tavus', 'realtime_avatar'], ['ai avatar', '', 'avatar_video'], ['real-time avatar', '', 'realtime_avatar'], ['video generation model', '', 'video_gen'],
    ['veo', 'veo', 'video_gen'], ['kling', 'kling', 'video_gen'], ['runway', 'runway', 'video_gen'], ['luma ai', 'luma', 'video_gen'], ['seedance', 'seedance', 'video_gen']] as const)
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
  ...EXTENDED.map((e) => gnews(`"${e.name}" ${EXT_QUALIFIER}`, /[^\x00-\x7f]/.test(e.name) ? 'zh-CN' : 'en', { product: e.product, track: e.track })),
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
  ...LEAD_TERMS.flatMap((t) => t.linkedin.map((q) => mon(`LinkedIn 帖子 · ${q}`, 'scrapecreators', '/linkedin/search-posts', { query: q, date_posted: 'last-day' }, 'linkedin', '帖子', { ...LEAD, track: 'live_avatar', language: t.language }))),
  ...([['AI avatar video agency', 'avatar_video'], ['interactive avatar kiosk', 'realtime_avatar'], ['AI video production agency', 'video_gen']] as const)
    .map(([q, track]) => mon(`LinkedIn 帖子 · ${q}`, 'scrapecreators', '/linkedin/search-posts', { query: q, date_posted: 'last-day' }, 'linkedin', '帖子', { ...LEAD, track, language: 'en' })),
  // X 线索关键词（多语言）
  ...LEAD_TERMS.map((t) => wz('x_search', `X · AI 直播线索（${t.language}）`, { query: `${t.x} -is:retweet` }, { ...LEAD, ...COMMUNITY, track: 'live_avatar', language: t.language, cap: 30 })),
  // Facebook：东南亚卖家公开群组（每天 4 轮）与电商机构、MCN 公开主页（按名称找主页）
  ...([['https://www.facebook.com/groups/614751765653533/', 'Shopee Malaysia Seller Community', 'ms'], ['https://www.facebook.com/groups/7755062504547911/', '虾皮 Shopee Lazada TikTok MY 卖家交流群', 'zh-TW']] as const)
    .map(([url, name, language]) => mon(`Facebook 群组 · ${name}`, 'anyapi', '/facebook.group_posts', { url, sort: 'CHRONOLOGICAL' }, 'facebook', '帖子', { ...LEAD, ...COMMUNITY, track: 'live_avatar', language, cap: 30 })),
  ...([['live streaming agency Indonesia', 'ID', 'id'], ['livestream agency Thailand', 'TH', 'th'], ['livestream agency Vietnam', 'VN', 'vi'], ['live selling agency Philippines', 'PH', 'en'], ['live streaming agency Malaysia', 'MY', 'ms'], ['直播代播 台灣', 'TW', 'zh-TW']] as const)
    .map(([query, country, language]) => mon(`Facebook 主页搜索 · ${query}`, 'litescrape', '/facebook/search-pages', { query, country, limit: 20 }, 'facebook', '资料', { ...LEAD, track: 'live_avatar', language })),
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
    mon(`LinkedIn 招聘 · ${m.q}（${m.country}）`, 'litescrape', '/linkedin/jobs', { q: m.q, location: m.location }, 'jobs', '招聘', { ...LEAD, track: 'live_avatar', language: m.language }),
    ...(m.q === 'livestream host' ? [] : [mon(`LinkedIn 招聘 · livestream host（${m.country}）`, 'litescrape', '/linkedin/jobs', { q: 'livestream host', location: m.location }, 'jobs', '招聘', { ...LEAD, track: 'live_avatar', language: 'en' })]),
    mon(`Indeed 招聘 · ${m.indeed}（${m.country}）`, 'litescrape', '/indeed/search', { q: m.indeed, country: m.gl, sort: 'date', fromage: 3 }, 'jobs', '招聘', { ...LEAD, track: 'live_avatar', language: m.language }),
    mon(`Google Jobs · ${m.q}（${m.country}）`, 'serpapi', '/google/jobs', { q: `${m.q} ${m.location}`, gl: m.gl, hl: 'en' }, 'jobs', '招聘', { ...LEAD, track: 'live_avatar', language: m.language }),
  ]),
  mon('LinkedIn 招聘 · 直播运营（Taiwan）', 'litescrape', '/linkedin/jobs', { q: '直播運營', location: 'Taiwan' }, 'jobs', '招聘', { ...LEAD, track: 'live_avatar', language: 'zh-TW' }),
  // 东南亚卖家社区：Reddit 卖家版块与关键词（每天 4 轮）
  ...['TikTokshop', 'Shopee', 'ShopeePH', 'lazada', 'ecommerce'].map((sub) => wz('reddit_subreddit', `r/${sub}`, { subreddit: sub }, { ...LEAD, ...COMMUNITY, track: 'live_avatar', language: 'en', cap: 25 })),
  ...['AI live host', 'AI livestream shopee', 'tiktok shop AI live'].map((kw) => wz('reddit_keyword', `Reddit 关键词 ${kw}`, { keyword: kw }, { ...LEAD, ...COMMUNITY, track: 'live_avatar', language: 'en', cap: 15 })),
  // 东南亚卖家社区：本地论坛与公开合作 / 采购帖（Google 站内搜索，每天 4 轮）
  ...([['site:kaskus.co.id live streaming (AI OR host OR agensi)', 'id'], ['site:pantip.com ไลฟ์สด (AI OR ขายของ)', 'th'], ['site:voz.vn livestream (AI OR bán hàng)', 'vi'], ['site:dcard.tw AI 直播 蝦皮', 'zh-TW'], ['site:lowyat.net live streaming shopee', 'ms'],
    ['site:facebook.com/groups ("AI live" OR "live AI") (shopee OR "tiktok shop")', 'en'], ['("looking for" OR "hiring") ("live streaming agency" OR "livestream agency") (shopee OR "tiktok shop")', 'en'], ['("cari" OR "butuh") ("jasa live streaming" OR "host live") shopee', 'id']] as const)
    .map(([q, language]) => mon(`Google 站内搜索 · ${q}`, 'litescrape', '/google/search', { q, as_qdr: 'w' }, 'web', '帖子', { ...LEAD, ...COMMUNITY, track: 'live_avatar', language })),
];

/** 第一次启动写进策略 v1 的信源：Wizstar 出厂名单 */
export const DEFAULT_SOURCES: Source[] = WIZSTAR_SOURCES;

// ---------- 营销爆款（marketing_ugc，2026-12） ----------
/** 营销出厂名单的批次号：同 SEED_BATCH，每个环境只自动补一次。 */
export const UGC_SEED_BATCH = '2026-12-marketing';
const ugcId = (type: SourceType, ...keys: string[]) => `${type}-${keys.map(slug).join('-')}`.slice(0, 61);
const ugcSource = (type: SourceType, name: string, params: Record<string, string>, note = '', key = Object.values(params).join(' ')): Source =>
  ({ id: ugcId(type, key), type, name, enabled: true, dataset: 'marketing_ugc', params, product: '', cap: 0, schedule: 'daily', note, added_by: 'system', added_at: '2026-12-07' });
const UGC_LABEL: Record<string, string> = { x: 'X', tiktok: 'TikTok', youtube: 'YouTube', instagram: 'Instagram', threads: 'Threads', linkedin: 'LinkedIn' };

/**
 * 主题搜索的出厂主题词 × 平台。挑的是 MeDo 同款最可能出现的内容：AI 做应用 / 网页 / 小游戏、交互网页作品、AI 工具演示。
 * 每个平台按各自的热度门槛发现（见 marketing/normalize.ts searchSteps），产出差的主题由信源状态自动降频、14 天没进爆款的自动停用；
 * 新主题由模型从爆款标签里聚出来，提案给人批。
 */
export const UGC_THEMES: { query: string; platforms: string[]; min_faves?: number }[] = [
  { query: 'vibe coding', platforms: ['x', 'tiktok', 'youtube', 'instagram', 'threads', 'linkedin'] },
  { query: 'built with AI', platforms: ['x', 'tiktok', 'instagram', 'threads'] },
  { query: 'AI app builder', platforms: ['x', 'tiktok', 'youtube', 'linkedin'] },
  { query: 'made this with AI', platforms: ['x', 'tiktok', 'instagram'] },
  { query: 'interactive website', platforms: ['x', 'tiktok', 'instagram'] },
  { query: 'browser game', platforms: ['x', 'tiktok', 'youtube'] },
  { query: 'AI game', platforms: ['x', 'tiktok', 'youtube'] },
  { query: 'no code app', platforms: ['tiktok', 'youtube', 'instagram', 'linkedin'] },
  { query: 'AI website', platforms: ['tiktok', 'instagram', 'youtube'] },
  { query: 'AI tools', platforms: ['x', 'tiktok', 'instagram', 'youtube'], min_faves: 1000 },
  { query: 'claude code', platforms: ['x', 'youtube', 'tiktok'], min_faves: 500 },
  { query: 'one prompt', platforms: ['x', 'tiktok'], min_faves: 500 },
  { query: 'indie hacker', platforms: ['x', 'threads'] },
  { query: 'side project', platforms: ['x', 'threads', 'linkedin'] },
];
export const UGC_THEME_SOURCES: Source[] = UGC_THEMES.flatMap((t) => t.platforms.map((p) =>
  ugcSource('ugc_search', `营销 · ${UGC_LABEL[p]} · ${t.query}`, { platform: p, query: t.query, ...(p === 'x' && t.min_faves ? { min_faves: String(t.min_faves) } : {}) }, '', `${p} ${t.query}`)));

/**
 * 竞品在投广告。Meta 必须用主页 id 查（按公司名会撞同名品牌：Lovable 撞上过一家珠宝店），
 * 主页 id 用 Glasser /facebook.ads_search（searchType keyword_exact_phrase）反查，再按主页 id 查在投广告核对主页名与落地页后加（2026-12-07 核实了下面五家）。
 * Google 广告透明度中心按域名查。TikTok 广告库只覆盖欧盟 / 英国，首期不接。
 */
export const UGC_AD_SOURCES: Source[] = [
  ugcSource('ugc_ads', '竞品广告 · Meta · Lovable', { network: 'meta', page_id: '544022015466938', advertiser: 'Lovable' }, '2026-12-07 反查并核对落地页为 lovable.dev'),
  ugcSource('ugc_ads', '竞品广告 · Meta · Bolt', { network: 'meta', page_id: '576758425523479', advertiser: 'Bolt' }, '2026-12-07 反查：主页 Bolt.new，在投广告落地页为 bolt.new 与 stackblitz.com'),
  ugcSource('ugc_ads', '竞品广告 · Meta · Base44', { network: 'meta', page_id: '585615734640190', advertiser: 'Base44' }, '2026-12-07 反查：主页 Base44，在投广告落地页全是 base44.com'),
  ugcSource('ugc_ads', '竞品广告 · Meta · Replit', { network: 'meta', page_id: '918361448197040', advertiser: 'Replit' }, '2026-12-07 反查：主页 Replit，历史广告落地页为 replit.com；当天美国没有在投广告'),
  ugcSource('ugc_ads', '竞品广告 · Meta · Vercel（含 v0）', { network: 'meta', page_id: '100149261684127', advertiser: 'Vercel' }, '2026-12-07 反查：v0 没有单独的主页，广告挂在 Vercel 主页下，在投广告落地页为 vercel.com'),
  ...([['lovable.dev', 'Lovable'], ['replit.com', 'Replit'], ['bolt.new', 'Bolt'], ['base44.com', 'Base44'], ['v0.app', 'v0']] as const)
    .map(([domain, advertiser]) => ugcSource('ugc_ads', `竞品广告 · Google · ${advertiser}`, { network: 'google', domain, advertiser })),
];

// ---------- 社区机会帖（opportunities，2026-12） ----------
/** 机会帖出厂名单的批次号：同 SEED_BATCH，每个环境只自动补一次。 */
export const OPP_SEED_BATCH = '2026-12-opportunities';
/**
 * 搜索短语：前 8 个是 2026-12-07 调研（20 个短语 × 10 个版块实跑）里有合格产出的，后 2 个是范围扩到一般小商家建站 / 小应用时加的试用短语。
 * 版块内搜索按词匹配、不认短语，采集后先按本地锚点粗筛（shared OPP_ANCHORS）再送模型。
 */
export const OPP_QUERIES = ['website for my business', 'booking page', 'booking website', 'booking app', 'booking system', 'portal for clients', 'CRM', 'dashboard for clients',
  'app for my business', 'need a website'];
const oppSource = (sub: string, policy: ReplyPolicy, note: string, extra: Record<string, string> = {}): Source =>
  ({ id: `opp_search-${slug(sub)}`, type: 'opp_search', name: `机会帖 · r/${sub}`, enabled: true, dataset: 'opportunities', params: { subreddit: sub, queries: OPP_QUERIES.join('|'), reply_policy: policy, ...extra },
    product: '', cap: 0, schedule: 'daily', note, added_by: 'system', added_at: '2026-12-07' });
/**
 * 版块与版规口径（2026-12-07 读版规定）：r/nocode、r/vibecoding 可以提工具但要披露关系；r/smallbusiness 2026-06 起删推广性的产品提及、禁止链接，只给建议；
 * r/squarespace 只收嵌入或迁移类问题（版块本身是 Squarespace 用户，劝人迁走容易离题）。
 * 非美国的小商家版块没有实测过，先按只读（no_reply）试采：信源状态与预算分配器按每条合格帖的花费降频、停抓，转不转正由负责人决定。竞品社区（r/lovable、r/replit、r/boltnewbuilders）与禁止推广的行业版块不采。
 */
export const OPP_SOURCES: Source[] = [
  oppSource('nocode', 'can_mention_tool', '调研合格率最高（26%）；提到工具要披露关系，公司身份要挂 flair'),
  oppSource('vibecoding', 'can_mention_tool', '版规不限推广；仍要披露关系，不发 AI 直出的回复'),
  oppSource('smallbusiness', 'advice_only', '2026-06 起推广性的产品提及会被删、禁止链接：只给方法和判断标准，不点名'),
  oppSource('squarespace', 'can_mention_tool', '只收嵌入或迁移类问题；链接到自己的网站要挂 Self-Promotion flair', { must: 'embed|migrat|move away|moving|switch|leave squarespace|leaving squarespace|export|integrat|third-party|third party' }),
  oppSource('smallbusinessuk', 'no_reply', '试采（未实测）：先只读；分配器按单条合格成本降频、停抓，转正由负责人决定', { trial: '1' }),
  oppSource('AusSmallBusiness', 'no_reply', '试采（未实测）：先只读；分配器按单条合格成本降频、停抓，转正由负责人决定', { trial: '1' }),
  oppSource('smallbusinesscanada', 'no_reply', '试采（未实测）：先只读；分配器按单条合格成本降频、停抓，转正由负责人决定', { trial: '1' }),
];

/** Wizstar 出厂名单的批次号：每个环境只自动补一次（见 PipelineService.seedOnce），之后人删掉的不会再被加回来。 */
export const WIZSTAR_SEED_BATCH = '2026-12-wizstar';

/** 出厂名单的全部批次，按顺序各补一次。MeDo 时期的批次（Agent 全赛道、行业博主、营销、机会帖）已停用。 */
export const SEED_BATCHES: { id: string; sources: Source[]; products: boolean }[] = [
  { id: WIZSTAR_SEED_BATCH, sources: WIZSTAR_SOURCES, products: true },
];

/**
 * 预算。2026-12-10 用户决定采集不设花费上限：预算值 -1 表示「不限」，0 表示这个数据集分不到付费额度（见 sources/source-rules.ts 的 isUnlimited）。
 * 月度按数据集各算各的（DATASET_MONTHLY_BUDGET_KEY，各数据集当月花费含模型费），当日按 DATASET_DAILY_BUDGET_KEY：
 * 产品情报 monthly_cap_usd / glasser_daily_usd，线索 leads_monthly_usd / leads_daily_usd，产品建议 product_suggestions_*；competitor_stop_usd 到了先停竞品与领域的付费采集。
 * 预算不限时，预算分配器按每个源的需要量给足，只受源上的 cap 约束；按条计费的 Monid 源必须设 cap。
 * glasser_price_per_item：估算额度时每条内容的单价，实际费用按每次 Run 实收记账。glasser_low_balance_usd：Monid 余额低于它时，管理员页面标红提醒充值。
 * 模型单价（美元 / 百万 token）：llm_fast_* 是快速模型，llm_heavy_* 是重活模型（Opus 级）；旧的 llm_in_per_1m 等保留，作快速模型单价缺省时的兜底。
 */
export const DEFAULT_BUDGET: Budget = {
  monthly_cap_usd: -1, competitor_stop_usd: -1, glasser_daily_usd: -1, leads_monthly_usd: -1, leads_daily_usd: -1,
  marketing_ugc_monthly_usd: -1, marketing_ugc_daily_usd: -1, opportunities_monthly_usd: -1, opportunities_daily_usd: -1,
  product_suggestions_monthly_usd: -1, product_suggestions_daily_usd: -1,
  glasser_price_per_item: 0.00003, glasser_low_balance_usd: 20,
  llm_in_per_1m: 0.15, llm_out_per_1m: 0.6, llm_cache_in_per_1m: 0.003,
  llm_fast_in_per_1m: 0.15, llm_fast_out_per_1m: 0.6, llm_fast_cache_in_per_1m: 0.003,
  llm_heavy_in_per_1m: 15, llm_heavy_out_per_1m: 75, llm_heavy_cache_in_per_1m: 1.5,
  // 打标一次一批、每批 10 条、批与批之间停 2 秒：积压多时并发高会变慢；一批太多条输出会被截断
  reddit_comment_posts_per_day: 20, label_batch: 10, label_max_batches_per_run: 160, label_concurrency: 1, label_gap_ms: 2000,
};

/** 领域词：规则预筛用，正文 / 标题 / 社区里一个都不含的 Reddit / YouTube / 订阅源内容不送模型。产品别名会在运行时并进来。 */
export const DOMAIN_TERMS = ['vibe cod', 'vibecod', 'app builder', 'ai builder', 'no-code', 'nocode', 'no code', 'low-code', 'lowcode', 'website builder', 'site builder',
  'generate an app', 'build an app', 'build apps', 'build a saas', 'ai coding', 'coding agent', 'ai agent', 'subagent', 'multiagent', 'multi-agent', 'copilot', 'codex', 'text to app', 'prompt to app', 'ai generated app', 'ai website',
  // 2026-10 范围扩到 Agent 全赛道
  'agent', 'llm', 'mcp', 'chatgpt', 'openai', 'anthropic', 'claude', 'gemini', 'computer use', 'ai assistant', 'ai model', '智能体', '大模型'];
