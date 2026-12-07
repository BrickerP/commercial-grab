// 策略默认值：产品名单、信息源、预算。第一次启动写成第 1 版；之后只从 config 表读，这里的改动不会覆盖线上。
// 关键词要精确：裸 lovable 是英文常用词，一周 8800 条几乎全是噪音；用域名和带产品限定的词组。
// Reddit 主要按社区发现：按关键词发现的帖子只有约 30% 正文含品牌词，按社区拉最新帖 10/10 相关（2026-09-17 实测）。
// 官号 handle 以 X counts 接口实测为准（2026-09-17）。信息源在 2026-09-17 逐个探测过可达性，403 / 404 的没收。
import { UGC_CREATOR_BATCHES } from './ugc-creators';
import { BLOGGER_ID_PREFIX, type Budget, type Product, type ReplyPolicy, type Source, type SourceType, type Track } from '@medo-radar/shared';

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

// 这一段的 id 由位置计数器生成，往中间插一条会让后续 id 整体错位，只能往末尾加；新增的源写到下面的 V4_SOURCES（id 由类型 + 关键参数生成）。
let n = 0;
const S = (type: SourceType, name: string, params: Record<string, string>, product = '', cap = 0, schedule: 'hourly' | 'daily' = 'daily'): Source =>
  ({ id: `${type}-${String(++n).padStart(3, '0')}`, type, name, enabled: true, dataset: 'product_intel', params, product, cap, schedule, note: '', added_by: 'system', added_at: '2026-09-17' });

export const DEFAULT_SOURCES: Source[] = [
  // X：MeDo 每小时全抓；竞品与领域话题每天取最新 cap 条（X 不支持按互动过滤）
  S('x_search', 'X · MeDo 提及', { query: '(medo.dev OR "medo ai" OR miaoda OR @Medo_CodeFree) -lang:pt -lang:es -lang:in' } /* "medo ai" 在葡语里是常见短语（medo=害怕），不排除语言会抓回大量噪音 */, 'medo', 0, 'hourly'),
  S('x_search', 'X · Lovable 提及', { query: '(lovable.dev OR "lovable ai" OR "lovable app" OR "lovable dev" OR @Lovable)' }, 'lovable', 60),
  S('x_search', 'X · Bolt 提及', { query: '(bolt.new OR @boltdotnew)' }, 'bolt', 60),
  S('x_search', 'X · v0 提及', { query: '(v0.dev OR v0.app OR "v0 by vercel" OR "vercel v0")' }, 'v0', 60),
  S('x_search', 'X · Replit Agent 提及', { query: '("replit agent" OR @Replit)' }, 'replit', 60),
  S('x_search', 'X · Base44 提及', { query: '(base44 OR base44.com)' }, 'base44', 60),
  S('x_search', 'X · Manus 提及', { query: '(manus.im OR "manus ai" OR "manus agent")' }, 'manus', 60),
  S('x_search', 'X · Emergent 提及', { query: '(emergent.sh OR "emergent ai")' }, 'emergent', 40),
  S('x_search', 'X · vibe coding 话题', { query: '("vibe coding" OR "vibe coded" OR vibecoding) -is:reply' }, '', 60),
  S('x_search', 'X · AI app builder 话题', { query: '("ai app builder" OR "build an app with ai" OR "no-code ai" OR "app generator") -is:reply' }, '', 40),
  S('x_search', 'X · built with 话题', { query: '("built with lovable" OR "built with bolt" OR "built with v0" OR "built with replit" OR "built with cursor")' }, '', 40),
  // X 官号
  ...[['Medo_CodeFree', 'medo'], ['Lovable', 'lovable'], ['boltdotnew', 'bolt'], ['v0', 'v0'], ['Replit', 'replit'], ['base44', 'base44'], ['ManusAI', 'manus'], ['EmergentLabs', 'emergent'], ['cursor_ai', 'cursor'], ['windsurf', 'windsurf'], ['kirodotdev', 'kiro']]
    .map(([h, p]) => S('x_account', `X 官号 @${h}`, { handle: h }, p, 20)),
  // Reddit 社区（经 Glasser，每天两轮最新帖）：产品社区 + 领域社区
  ...[['lovable', 'lovable'], ['boltnewbuilders', 'bolt'], ['replit', 'replit'], ['Base44', 'base44'], ['ManusOfficial', 'manus'], ['cursor', 'cursor'], ['ClaudeAI', 'claude-code'], ['webflow', 'webflow'], ['framer', 'framer'], ['Bubble', 'bubble'],
    ['vibecoding', ''], ['nocode', ''], ['ChatGPTCoding', ''], ['AI_Agents', ''], ['SaaS', ''], ['indiehackers', ''], ['SideProject', ''], ['nocodesaas', '']]
    .map(([sub, p]) => S('reddit_subreddit', `r/${sub}`, { subreddit: sub }, p, 25)),
  // Reddit 域名级关键词兜底
  ...[['medo.dev', 'medo'], ['lovable.dev', 'lovable'], ['bolt.new', 'bolt'], ['v0.dev', 'v0'], ['base44.com', 'base44'], ['manus.im', 'manus'], ['emergent.sh', 'emergent']]
    .map(([kw, p]) => S('reddit_keyword', `Reddit 关键词 ${kw}`, { keyword: kw }, p, 10)),
  // Hacker News（免费）
  ...[['medo.dev', 'medo'], ['lovable', 'lovable'], ['bolt.new', 'bolt'], ['v0.dev', 'v0'], ['replit agent', 'replit'], ['base44', 'base44'], ['manus', 'manus'], ['cursor', 'cursor'], ['claude code', 'claude-code'], ['windsurf', 'windsurf'], ['vibe coding', ''], ['app builder', ''], ['no-code', '']]
    .map(([q, p]) => S('hn_query', `HN · ${q}`, { query: q }, p, 50)),
  S('producthunt', 'Product Hunt 首页', {}, '', 0),
  // 官方更新日志 / 博客（HTML 逐日对比，首次入库最新 cap 条）
  ...[['https://lovable.dev/changelog', 'lovable'], ['https://lovable.dev/blog', 'lovable'], ['https://bolt.new/blog', 'bolt'], ['https://v0.app/changelog', 'v0'], ['https://replit.com/changelog', 'replit'], ['https://replit.com/blog', 'replit'],
    ['https://base44.com/changelog', 'base44'], ['https://manus.im/blog', 'manus'], ['https://cursor.com/changelog', 'cursor'], ['https://windsurf.com/changelog', 'windsurf'], ['https://kiro.dev/changelog/', 'kiro'],
    ['https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md', 'claude-code'], ['https://softgen.ai/changelog', 'softgen'], ['https://www.tempo.new/changelog', 'tempo'], ['https://rork.com/changelog', 'rork'],
    ['https://www.magicpatterns.com/changelog', 'magicpatterns'], ['https://www.figma.com/release-notes/', 'figma-make'], ['https://webflow.com/updates', 'webflow'], ['https://www.framer.com/updates/', 'framer'],
    ['https://www.glideapps.com/updates', 'glide'], ['https://www.softr.io/changelog', 'softr'], ['https://vercel.com/blog', 'v0'], ['https://www.anthropic.com/news', 'claude-code']]
    .map(([url, p]) => S('changelog', url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''), { url }, p, 10)),
  // RSS / Atom（免费）
  ...[['https://github.blog/changelog/label/copilot/feed/', 'copilot'], ['https://dev.to/feed/tag/nocode', ''], ['https://dev.to/feed/tag/vibecoding', ''], ['https://dev.to/feed/tag/lowcode', ''],
    ['https://www.latent.space/feed', ''], ['https://openai.com/news/rss.xml', ''], ['https://blog.google/technology/ai/rss/', '']]
    .map(([url, p]) => S('feed', url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''), { url }, p, 20)),
];

// ---------- 2026-10 范围扩到 Agent 全赛道时加的源 ----------
// id 由类型 + 关键参数生成（不靠位置），所以这一段可以随意增删、调顺序。
// 地址与账号都在 2026-10-09 从线上集群试抓过：订阅源与页面返回 200 且有条目，X 官号能取到近 12 天的帖子。
const slug = (s: string) => s.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
const N = (type: SourceType, key: string, name: string, params: Record<string, string>, product = ''): Source =>
  ({ id: `${type}-${slug(key)}`, type, name, enabled: true, dataset: 'product_intel', params, product, cap: 0, schedule: 'daily', note: '', added_by: 'system', added_at: '2026-10-09' });
const feed = (url: string, product = '', name = '') => N('feed', url, name || url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '').slice(0, 100), { url }, product);
/** 有产品归属的官方博客订阅源：记成更新页类型，打标时算官方来源（订阅源类型的官方内容会被当成用户说法降权）。 */
const blog = (url: string, product: string) => N('changelog', url, url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '').slice(0, 100), { url }, product);
const page = (url: string, product = '') => N('changelog', url, url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '').slice(0, 100), { url }, product);
const gh = (repo: string, product = '') => N(product ? 'changelog' : 'feed', `gh-${repo}`, `GitHub releases · ${repo}`, { url: `https://github.com/${repo}/releases.atom` }, product);
/** Google News 关键词订阅：没有自己社区和订阅源的产品（Personal Agent 赛道的大多数）靠它覆盖媒体报道。 */
const news = (q: string, product = '') => N('feed', `gnews-${q}`, `Google News · ${q.replace(/"/g, '')}`, { url: `https://news.google.com/rss/search?q=${encodeURIComponent(`${q} when:7d`)}&hl=en-US&gl=US&ceid=US:en` }, product);
const yt = (channel: string, name: string) => N('feed', `yt-${channel}`, `YouTube · ${name}`, { url: `https://www.youtube.com/feeds/videos.xml?channel_id=${channel}` });

/** 出厂名单的批次号：每个环境对每个批次只自动补一次（见 PipelineService.seedOnce），之后人删掉的不会再被加回来。 */
export const SEED_BATCH = '2026-10';

/** 行业博主名单的批次号：同 SEED_BATCH，每个环境只自动补一次，之后人删掉的不会再被加回来。 */
export const BLOGGER_SEED_BATCH = '2026-11-bloggers';

/**
 * 行业博主（2026-11-18）：个人账号，发的是评测、实测、观点和对产品的评价，不是产品官方动态。
 * 名单取自内部「大佬说」关注名单，再挑出在 Agent 产品、应用生成与 AI 编程上持续有产出的人；公司掌门与评论员（马斯克、Marcus 等）内容多与产品无关，不放。
 * 周报的「博主观点」就是这批人。每人每天几条，经 Glasser 按页计费，一个月不到一美元。
 */
type Blogger = { handle: string; name: string; group: '中文博主' | '英文实践派'; about: string };
export const BLOGGERS: Blogger[] = [
  { handle: 'dotey', name: '宝玉', group: '中文博主', about: '翻译与解读海外 AI 动态，Prompt 与 Agent 实践' },
  { handle: 'vista8', name: '向阳乔木', group: '中文博主', about: 'AI 产品体验与小工具实践' },
  { handle: 'op7418', name: '歸藏', group: '中文博主', about: 'AI 产品评测与新模型 / 新产品速递' },
  { handle: 'shao__meng', name: 'meng shao', group: '中文博主', about: 'Agent 与大模型应用的技术解读' },
  { handle: 'oran_ge', name: '橘子（Orange AI）', group: '中文博主', about: 'AI 产品与工具实测' },
  { handle: 'xiaohu', name: '小互', group: '中文博主', about: 'AI 新闻与产品动态' },
  { handle: 'Gorden_Sun', name: 'Gorden Sun', group: '中文博主', about: 'AI 工具与开源项目推荐' },
  { handle: 'simonw', name: 'Simon Willison', group: '英文实践派', about: 'LLM 与 Agent 的第一手实测，Claude Code / MCP 用法' },
  { handle: 'swyx', name: 'swyx', group: '英文实践派', about: 'AI 工程师社区，Agent 与 Coding Agent 观察' },
  { handle: 'rauchg', name: 'Guillermo Rauch', group: '英文实践派', about: 'Vercel CEO，v0 与 AI SDK' },
  { handle: 'amasad', name: 'Amjad Masad', group: '英文实践派', about: 'Replit CEO，应用生成与 Agent' },
  { handle: 'levelsio', name: 'Pieter Levels', group: '英文实践派', about: '独立开发者，用 AI 做产品的真实用法' },
  { handle: 'mckaywrigley', name: 'Mckay Wrigley', group: '英文实践派', about: 'AI 编程与 Agent 工作流实测' },
  { handle: 'hwchase17', name: 'Harrison Chase', group: '英文实践派', about: 'LangChain，Agent 框架与最佳实践' },
  { handle: 'garrytan', name: 'Garry Tan', group: '英文实践派', about: 'YC 总裁，AI 创业与应用生成趋势' },
];
const bloggerSources = (list: Blogger[], addedAt: string): Source[] => list.map((b) => ({
  id: `${BLOGGER_ID_PREFIX}${slug(b.handle)}`, type: 'x_account', name: `X 博主 @${b.handle}（${b.name}）`, enabled: true, dataset: 'product_intel',
  params: { handle: b.handle, kind: 'blogger', display: b.name, group: b.group }, product: '', cap: 15, schedule: 'daily', note: b.about, added_by: 'system', added_at: addedAt,
}));
/** id 以 x_blogger- 开头：打标按 id 前缀认官方来源（x_account-），博主不能落进去。 */
export const BLOGGER_SOURCES: Source[] = bloggerSources(BLOGGERS, '2026-11-18');

/** 第二批行业博主的批次号（2026-12-08）。 */
export const BLOGGER_SEED_BATCH_2 = '2026-12-bloggers';

/**
 * 第二批行业博主（2026-12-08）：按近 30 天原创帖的互动量与发帖频率筛出、负责人审过的 X 账号里，用途是产品情报的个人账号。
 * 多是各家产品与模型的负责人和一线工程师（产品动作第一手），以及长期写实测与观点的开发者；规则同第一批。
 */
export const BLOGGERS_2: Blogger[] = [
  { handle: 'antonosika', name: 'Anton Osika', group: '英文实践派', about: 'Lovable CEO，应用生成头号竞品的产品动作' },
  { handle: 'thsottiaux', name: 'Tibo', group: '英文实践派', about: 'Codex 负责人，额度与产品动作第一手' },
  { handle: 'bcherny', name: 'Boris Cherny', group: '英文实践派', about: 'Claude Code 负责人，产品动作第一手' },
  { handle: '_mohansolo', name: 'Varun Mohan', group: '英文实践派', about: 'Antigravity 负责人，增长数据与产品动作' },
  { handle: 'kevinhou22', name: 'Kevin Hou', group: '英文实践派', about: 'Antigravity 产品工程负责人' },
  { handle: 'mitchellh', name: 'Mitchell Hashimoto', group: '英文实践派', about: '知名开发者，开发工具与 Agent 观点' },
  { handle: 'ryolu_', name: 'Ryo Lu', group: '英文实践派', about: 'Cursor 设计负责人，常谈「人人能做软件」' },
  { handle: 'OfficialLoganK', name: 'Logan Kilpatrick', group: '英文实践派', about: 'Gemini / AI Studio 负责人，模型发布第一手' },
  { handle: 'leerob', name: 'Lee Robinson', group: '英文实践派', about: '前 Cursor / Vercel，产品观点' },
  { handle: 'steipete', name: 'Peter Steinberger', group: '英文实践派', about: 'OpenClaw 作者，Agent 工具' },
  { handle: 'trq212', name: 'Thariq', group: '英文实践派', about: '前 Claude Code、现 OpenAI，行业动态' },
  { handle: 'addyosmani', name: 'Addy Osmani', group: '英文实践派', about: 'Claude Code 团队，工程实践' },
  { handle: 'lydiahallie', name: 'Lydia Hallie', group: '英文实践派', about: 'Claude Code 团队，额度与界面变化' },
  { handle: 'mattpocockuk', name: 'Matt Pocock', group: '英文实践派', about: '开发者教育，Agent 工作流' },
  { handle: 'theo', name: 'Theo', group: '英文实践派', about: '开发者 YouTuber（t3.gg），观点帖互动高' },
  { handle: 'osanseviero', name: 'Omar Sanseviero', group: '英文实践派', about: 'Gemini / Gemma 团队' },
  { handle: 'Steve_Yegge', name: 'Steve Yegge', group: '英文实践派', about: 'Agent 编程长期观点' },
  { handle: 'ArtificialAnlys', name: 'Artificial Analysis', group: '英文实践派', about: '独立模型评测，发布对比数据' },
  { handle: 'adamwathan', name: 'Adam Wathan', group: '英文实践派', about: 'Tailwind 作者，前端与 AI 编码' },
  { handle: 'rasbt', name: 'Sebastian Raschka', group: '英文实践派', about: 'LLM 研究与科普' },
  { handle: 'emollick', name: 'Ethan Mollick', group: '英文实践派', about: 'AI 研究者，使用观察' },
  { handle: '_philschmid', name: 'Philipp Schmid', group: '英文实践派', about: 'Gemini API / Agent 实践' },
  { handle: 'dhh', name: 'DHH', group: '英文实践派', about: 'Rails 作者，AI 观点' },
  { handle: 'goodside', name: 'Riley Goodside', group: '英文实践派', about: '提示词与模型行为' },
  { handle: 'stephenhaney', name: 'Stephen Haney', group: '英文实践派', about: 'Paper（设计工具）CEO' },
  { handle: 'testingcatalog', name: 'TestingCatalog', group: '英文实践派', about: 'AI 产品泄露与灰度追踪' },
  { handle: 'tobi', name: 'Tobi Lütke', group: '英文实践派', about: 'Shopify CEO，亲自用新模型做项目' },
  { handle: 'ThePrimeagen', name: 'ThePrimeagen', group: '英文实践派', about: '开发者 YouTuber，AI 编码观点' },
  { handle: 'romainhuet', name: 'Romain Huet', group: '英文实践派', about: 'OpenAI 开发者体验负责人' },
  { handle: 'jayair', name: 'Jay', group: '英文实践派', about: 'opencode CEO' },
  { handle: 'omarsar0', name: 'elvis', group: '英文实践派', about: '论文与 Agent 研究解读' },
  { handle: 'mikeyk', name: 'Mike Krieger', group: '英文实践派', about: 'Anthropic Labs' },
  { handle: 'mattshumer_', name: 'Matt Shumer', group: '英文实践派', about: 'Agent 观点' },
  { handle: 'thisisgrantlee', name: 'Grant Lee', group: '英文实践派', about: 'Gamma 联创，模型排行榜' },
  { handle: 'jsngr', name: 'Jordan Singer', group: '英文实践派', about: 'Mainframe CEO，前 Figma' },
  { handle: 'legit_api', name: 'Legit', group: '英文实践派', about: 'AI 泄露与新闻' },
  { handle: '_akhaliq', name: 'AK', group: '英文实践派', about: '论文与模型发布' },
  { handle: 'DerekNee', name: 'Derek Nee', group: '英文实践派', about: 'Flowith CEO' },
  { handle: 'btibor91', name: 'Tibor Blaho', group: '英文实践派', about: '新模型日常实测' },
  { handle: 'Dimillian', name: 'Thomas Ricouard', group: '英文实践派', about: 'Codex 开发者体验' },
  { handle: 'Khazix0918', name: '数字生命卡兹克', group: '中文博主', about: '中文 AI 头部创作者' },
  { handle: 'Barret_China', name: 'Barret李靖', group: '中文博主', about: '中文 AI 工程' },
  { handle: 'HiTw93', name: 'Tw93', group: '中文博主', about: '独立开源工具' },
  { handle: 'lifesinger', name: '玉伯', group: '中文博主', about: '中文产品与 AI' },
  { handle: 'yetone', name: 'yetone', group: '中文博主', about: 'avante.nvim 作者' },
  { handle: 'DIYgod', name: 'DIYgod', group: '中文博主', about: 'RSSHub 作者' },
  { handle: 'Jason_Young1231', name: 'Jason Young', group: '中文博主', about: 'CC Switch 作者' },
  { handle: 'tianyi', name: 'Tianyi Cui', group: '中文博主', about: 'DeepSeek 产品，中文第一手' },
  { handle: 'karminski3', name: 'karminski-牙医', group: '中文博主', about: '模型与硬件实测' },
  { handle: 'goocarlos', name: 'Luyu Zhang', group: '中文博主', about: 'Dify 创始人' },
  { handle: 'chenchengpro', name: '陈成', group: '中文博主', about: 'Qoder 工程，umijs 作者' },
  { handle: '9hills', name: '九原客', group: '中文博主', about: 'AI coding 模式与反模式' },
  { handle: 'CuiMao', name: 'CuiMao', group: '中文博主', about: '本地 AI 实践' },
  { handle: 'jiayuan_jy', name: 'Jiayuan Zhang', group: '中文博主', about: 'Multica 创始人' },
];
export const BLOGGER_SOURCES_2: Source[] = bloggerSources(BLOGGERS_2, '2026-12-08');

/** 同一批审过的名单里、雷达还没跟的竞品官号：按官方来源抓（产品动作）。 */
export const OFFICIAL_X_2: Source[] = ([['figma', 'figma-make'], ['framer', 'framer'], ['bubble', 'bubble'], ['rork', 'rork']] as const)
  .map(([h, p]) => ({ ...N('x_account', h, `X 官号 @${h}`, { handle: h }, p), added_at: '2026-12-08' }));

export const V4_SOURCES: Source[] = [
  // X 官号（经 Glasser 按账号抓时间线，游标是已入库的最新帖子 id）
  ...([['magicpatterns', 'magicpatterns'], ['genspark_ai', 'genspark'], ['OpenAI', 'chatgpt'], ['claudeai', 'claude'], ['AnthropicAI', 'claude'], ['perplexity_ai', 'perplexity'], ['MSFTCopilot', 'ms-copilot'],
    ['GeminiApp', 'gemini'], ['GoogleLabs', 'gemini'], ['OpenAIDevs', 'codex'], ['cognition', 'devin'], ['ampcode', 'amp'], ['opencode', 'opencode'], ['cline', 'cline'], ['OpenHandsDev', 'openhands'],
    ['FactoryAI', 'factory'], ['augmentcode', 'augment'], ['zeddotdev', 'zed'], ['warpdotdev', 'warp'], ['code', 'copilot'], ['xai', 'grok-bot'], ['AIatMeta', 'meta-muse'], ['interaction', 'poke'],
    ['openclaw', 'openclaw'], ['NousResearch', 'hermes-agent'], ['SimularAI', 'simular'], ['llama_index', 'llamaindex'], ['mem0ai', 'mem0'], ['Letta_AI', 'letta'], ['browser_use', 'browser-use'],
    ['trycua', 'cua'], ['e2b', 'e2b'], ['composio', 'composio'], ['aisdk', 'ai-sdk'], ['dify_ai', 'dify'], ['n8n_io', 'n8n'], ['GoogleDeepMind', ''], ['MistralAI', ''], ['ollama', '']] as const)
    .map(([h, p]) => N('x_account', h, `X 官号 @${h}`, { handle: h }, p)),
  // Reddit 社区（经 Glasser）
  ...([['mcp', 'mcp'], ['LocalLLaMA', ''], ['openclaw', 'openclaw'], ['OpenAI', 'chatgpt'], ['ClaudeCode', 'claude-code'], ['GeminiAI', 'gemini'], ['perplexity_ai', 'perplexity'], ['AgentsOfAI', ''], ['codex', 'codex']] as const)
    .map(([sub, p]) => ({ ...N('reddit_subreddit', sub, `r/${sub}`, { subreddit: sub }, p), cap: 25 })),
  // Hacker News 关键词
  ...([['openclaw', 'openclaw'], ['claude cowork', 'claude'], ['mcp server', 'mcp'], ['agent skills', 'agent-skills'], ['personal agent', ''], ['computer use', ''], ['codex', 'codex'], ['gemini cli', 'gemini-cli'], ['devin', 'devin'], ['genspark', 'genspark']] as const)
    .map(([q, p]) => ({ ...N('hn_query', q, `HN · ${q}`, { query: q }, p), cap: 50 })),
  // 官方博客与更新（有订阅源的）
  feed('https://deepmind.google/blog/rss.xml'), feed('https://huggingface.co/blog/feed.xml'), blog('https://www.langchain.com/blog/rss.xml', 'langgraph'), blog('https://www.augmentcode.com/blog/rss.xml', 'augment'),
  blog('https://ampcode.com/news.rss', 'amp'), feed('https://sourcegraph.com/blog/rss.xml'), blog('https://github.blog/ai-and-ml/feed/', 'copilot'), blog('https://code.visualstudio.com/feed.xml', 'copilot'),
  feed('https://blog.jetbrains.com/ai/feed/'), feed('https://ollama.com/blog/rss.xml'), feed('https://blog.cloudflare.com/tag/ai/rss/'), feed('https://developers.googleblog.com/feeds/posts/default'),
  blog('https://zed.dev/blog.rss', 'zed'), blog('https://n8n.io/blog/rss/', 'n8n'), blog('https://blog.modelcontextprotocol.io/index.xml', 'mcp'), blog('https://blog.google/products/gemini/rss/', 'gemini'),
  // 官方博客与更新（没有订阅源，解析页面）
  page('https://cursor.com/blog', 'cursor'), page('https://cognition.com/blog', 'devin'), page('https://docs.devin.ai/release-notes/overview', 'devin'), page('https://factory.com/news', 'factory'),
  page('https://www.augmentcode.com/changelog', 'augment'), page('https://www.warp.dev/blog', 'warp'), page('https://kiro.dev/blog/', 'kiro'), page('https://learn.chatgpt.com/docs/changelog', 'codex'),
  page('https://www.anthropic.com/engineering', 'claude'), page('https://support.claude.com/en/articles/12138966-release-notes', 'claude'), page('https://gemini.google/release-notes/', 'gemini'),
  page('https://www.genspark.ai/blog', 'genspark'), page('https://flowith.io/blog/', 'flowith'), page('https://skywork.ai/blog', 'skywork'), page('https://openclaw.ai/blog', 'openclaw'),
  page('https://www.simular.ai/blog', 'simular'), page('https://rork.com/blog', 'rork'), page('https://e2b.dev/resources', 'e2b'), page('https://composio.dev/blog', 'composio'),
  page('https://mem0.ai/blog', 'mem0'), page('https://dify.ai/blog', 'dify'), page('https://mistral.ai/news/'), page('https://openrouter.ai/blog/'),
  // GitHub releases：名单内产品的算官方更新，其余算领域订阅源
  gh('google-gemini/gemini-cli', 'gemini-cli'), gh('sst/opencode', 'opencode'), gh('All-Hands-AI/OpenHands', 'openhands'), gh('cline/cline', 'cline'), gh('browser-use/browser-use', 'browser-use'),
  gh('langchain-ai/langgraph', 'langgraph'), gh('openai/openai-agents-python', 'openai-agents-sdk'), gh('anthropics/claude-agent-sdk-python', 'claude-agent-sdk'), gh('modelcontextprotocol/modelcontextprotocol', 'mcp'),
  gh('mem0ai/mem0', 'mem0'), gh('letta-ai/letta', 'letta'), gh('langgenius/dify', 'dify'), gh('zed-industries/zed', 'zed'), gh('vercel/ai', 'ai-sdk'), gh('openclaw/openclaw', 'openclaw'),
  gh('NousResearch/hermes-agent', 'hermes-agent'), gh('trycua/cua', 'cua'), gh('microsoft/playwright-mcp', 'mcp'),
  gh('block/goose'), gh('RooCodeInc/Roo-Code'), gh('Aider-AI/aider'), gh('continuedev/continue'), gh('microsoft/autogen'), gh('crewAIInc/crewAI'), gh('FoundationAgents/OpenManus'), gh('browserbase/stagehand'),
  gh('huggingface/smolagents'), gh('google/adk-python'), gh('pydantic/pydantic-ai'), gh('mastra-ai/mastra'), gh('QwenLM/qwen-code'), gh('charmbracelet/crush'), gh('paperclipai/paperclip'), gh('badlogic/pi-mono'), gh('Kilo-Org/kilocode'),
  // Newsletter、个人博客与媒体
  ...['https://simonwillison.net/atom/everything/', 'https://news.smol.ai/rss.xml', 'https://importai.substack.com/feed', 'https://www.bensbites.com/feed', 'https://rss.beehiiv.com/feeds/2R3C6Bt5wj.xml',
    'https://lastweekin.ai/feed', 'https://www.interconnects.ai/feed', 'https://www.oneusefulthing.org/feed', 'https://thezvi.substack.com/feed', 'https://diamantai.substack.com/feed',
    'https://newsletter.pragmaticengineer.com/feed', 'https://hamel.dev/index.xml', 'https://addyosmani.com/rss.xml', 'https://www.testingcatalog.com/rss/', 'https://the-decoder.com/feed/',
    'https://techcrunch.com/category/artificial-intelligence/feed/', 'https://www.theverge.com/rss/ai-artificial-intelligence/index.xml', 'https://www.wired.com/feed/tag/ai/latest/rss',
    'https://nlp.elvissaravia.com/feed', 'https://www.ai-supremacy.com/feed', 'https://thesequence.substack.com/feed', 'https://www.lennysnewsletter.com/feed', 'https://www.seangoedecke.com/rss.xml',
    'https://martinalderson.com/feed.xml', 'https://newsletter.claudecodemasterclass.com/feed', 'https://steipete.me/rss.xml', 'https://ghuntley.com/rss/', 'https://lucumr.pocoo.org/feed.atom',
    'https://mitchellh.com/feed.xml', 'https://www.swyx.io/rss.xml', 'https://eugeneyan.com/rss/', 'https://www.qbitai.com/feed', 'https://www.leiphone.com/feed', 'https://quaily.com/op7418/feed/atom',
    'https://baoyu.io/feed.xml', 'https://www.techmeme.com/feed.xml', 'https://lobste.rs/t/ai.rss'].map((u) => feed(u)),
  // 新品发现
  feed('https://www.producthunt.com/feed?category=artificial-intelligence', '', 'Product Hunt · AI 类目'), feed('https://mshibanami.github.io/GitHubTrendingRSS/daily/all.xml', '', 'GitHub Trending · 每日'),
  feed('https://hnrss.org/frontpage?points=200', '', 'Hacker News · 首页高分'),
  // 播客与 YouTube
  feed('https://feeds.megaphone.fm/nopriors', '', 'No Priors（播客）'), feed('https://changelog.com/practicalai/feed', '', 'Practical AI（播客）'),
  yt('UCXZCJLdBC09xxGZ6gcdrc6A', 'OpenAI'), yt('UCrDwWp7EBBv4NwvScIpBDOA', 'Anthropic'), yt('UCP7jMXSY2xbc3KCAE0MHQ-A', 'Google DeepMind'), yt('UCcefcZRL2oaA_uBNeo5UOWg', 'Y Combinator'),
  yt('UCawZsQWqfGSbCI5yjkdVkTA', 'Matthew Berman'), yt('UCNJ1Ymd5yFuUPtn21xtRbbw', 'AI Explained'), yt('UCbRP3c757lWg9M-U7TyEkXA', 'Theo - t3.gg'), yt('UCXl4i9dYBrFOabk0xGmbkRA', 'Dwarkesh Patel'),
  // Google News 关键词：没有自己社区的产品
  news('"Meta Muse" agent', 'meta-muse'), news('"OpenAI dots"', 'openai-dots'), news('"Gemini Spark"', 'gemini-spark'), news('"Grok Bot" xAI', 'grok-bot'), news('"Manus Cue"', 'manus-cue'),
  news('"Alexa+" agent', 'alexa-plus'), news('"Hark" AI assistant', 'hark'), news('Instinct AI agent startup', 'instinct'), news('"Poke" AI assistant', 'poke'), news('"personal agent" AI'),
  news('"OpenClaw"', 'openclaw'), news('"Hermes Agent"', 'hermes-agent'), news('"Genspark"', 'genspark'), news('"Claude Cowork"', 'claude'), news('"ChatGPT agent"', 'chatgpt'),
];
DEFAULT_SOURCES.push(...V4_SOURCES);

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

/** 出厂名单的全部批次，按顺序各补一次。2026-10 是 Agent 全赛道的产品与信息源；2026-11-bloggers 与 2026-12-bloggers 补行业博主（后者另带 4 个竞品官号）；其余 2026-12 批次是营销与机会帖的源。 */
export const SEED_BATCHES: { id: string; sources: Source[]; products: boolean }[] = [
  { id: SEED_BATCH, sources: V4_SOURCES, products: true },
  { id: BLOGGER_SEED_BATCH, sources: BLOGGER_SOURCES, products: false },
  { id: BLOGGER_SEED_BATCH_2, sources: [...BLOGGER_SOURCES_2, ...OFFICIAL_X_2], products: false },
  { id: UGC_SEED_BATCH, sources: [...UGC_THEME_SOURCES, ...UGC_AD_SOURCES], products: false },
  ...UGC_CREATOR_BATCHES,
  { id: OPP_SEED_BATCH, sources: OPP_SOURCES, products: false },
];

/**
 * 预算。月度按数据集各算各的（DATASET_MONTHLY_BUDGET_KEY，各数据集当月花费含模型费）：
 * monthly_cap_usd 是产品情报的月上限，到了产品情报只留自家产品的采集、停掉打标；competitor_stop_usd 到了先停竞品与领域的付费采集。
 * marketing_ugc_monthly_usd 是营销爆款的月上限，到了营销的采集、快照、基线、打标都停；marketing_ugc_daily_usd 是营销当天的上限。
 * opportunities_daily_usd / opportunities_monthly_usd 是机会帖的当天与月上限（7 个版块 × 10 个短语 × 每天两轮约 $0.05/天，留约一倍余量给回补与加版块）。
 * 当日：glasser_daily_usd 是竞品与领域每天能花在 Glasser 上的钱，预算分配器按它给各付费源分当日额度，采集时再封一次顶。
 * glasser_price_per_item：估算额度时每条内容的单价（一页约 20 条、约 $0.0005），实际费用按每次 Run 实收记账。
 * glasser_low_balance_usd：Glasser 余额低于它时，管理员页面标红提醒充值。
 */
export const DEFAULT_BUDGET: Budget = {
  monthly_cap_usd: 45, competitor_stop_usd: 40, glasser_daily_usd: 1, marketing_ugc_monthly_usd: 30, marketing_ugc_daily_usd: 1,
  opportunities_monthly_usd: 3, opportunities_daily_usd: 0.1, glasser_price_per_item: 0.00003, glasser_low_balance_usd: 20,
  llm_in_per_1m: 0.15, llm_out_per_1m: 0.6, llm_cache_in_per_1m: 0.003,
  // 打标一次一批、每批 10 条、批与批之间停 2 秒：积压多时并发高会变慢，订阅额度也和其他项目共用；10 条也在兜底服务商不思考模式 8192 token 的输出上限以内
  reddit_comment_posts_per_day: 20, label_batch: 10, label_max_batches_per_run: 160, label_concurrency: 1, label_gap_ms: 2000,
};

/** 领域词：规则预筛用，正文 / 标题 / 社区里一个都不含的 Reddit / YouTube / 订阅源内容不送模型。产品别名会在运行时并进来。 */
export const DOMAIN_TERMS = ['vibe cod', 'vibecod', 'app builder', 'ai builder', 'no-code', 'nocode', 'no code', 'low-code', 'lowcode', 'website builder', 'site builder',
  'generate an app', 'build an app', 'build apps', 'build a saas', 'ai coding', 'coding agent', 'ai agent', 'subagent', 'multiagent', 'multi-agent', 'copilot', 'codex', 'text to app', 'prompt to app', 'ai generated app', 'ai website',
  // 2026-10 范围扩到 Agent 全赛道
  'agent', 'llm', 'mcp', 'chatgpt', 'openai', 'anthropic', 'claude', 'gemini', 'computer use', 'ai assistant', 'ai model', '智能体', '大模型'];
