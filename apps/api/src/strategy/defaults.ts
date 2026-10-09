// 策略默认值：产品名单、信息源、预算。第一次启动写成第 1 版；之后只从 config 表读，这里的改动不会覆盖线上。
// 关键词要精确：裸 lovable 是英文常用词，一周 8800 条几乎全是噪音；用域名和带产品限定的词组。
// Reddit 主要按社区发现：按关键词发现的帖子只有约 30% 正文含品牌词，按社区拉最新帖 10/10 相关（2026-09-17 实测）。
// 官号 handle 以 X counts 接口实测为准（2026-09-17）。信息源在 2026-09-17 逐个探测过可达性，403 / 404 的没收。
import type { Budget, Product, ProductTier, Source, SourceType } from '@medo-radar/shared';

const P = (name: string, label: string, aliases: string[], website: string, extra: Partial<Product> = {}): Product =>
  ({ name, label, is_own: false, enabled: true, tier: TIER_SEED[name] ?? 'reference', aliases, website, note: '', ...extra });

/**
 * 产品分层的出厂值。也用于给早于分层功能的存量策略补默认值（2026-09-20 加分层时线上已有 26 个产品）。
 * 认不出的按参考算：新产品在被人工归类之前不该挤掉竞品的版面。
 */
export const TIER_SEED: Record<string, ProductTier> = {
  medo: 'competitor',
  // 竞品：一句话 / 对话式生成应用、网站、小程序
  lovable: 'competitor', bolt: 'competitor', v0: 'competitor', replit: 'competitor', base44: 'competitor', manus: 'competitor',
  emergent: 'competitor', softgen: 'competitor', tempo: 'competitor', rork: 'competitor', magicpatterns: 'competitor', 'figma-make': 'competitor',
  // 相邻赛道：无代码建站 / 应用搭建，抢同一批用户但路径不同
  webflow: 'adjacent', framer: 'adjacent', bubble: 'adjacent', glide: 'adjacent', softr: 'adjacent',
  // 参考：面向开发者的编码 Agent / IDE / CLI
  cursor: 'reference', 'claude-code': 'reference', codex: 'reference', opencode: 'reference', copilot: 'reference',
  windsurf: 'reference', kiro: 'reference', 'gemini-cli': 'reference',
};

export const DEFAULT_PRODUCTS: Product[] = [
  P('medo', 'MeDo', ['medo.dev', 'medo ai', 'miaoda', '秒哒'], 'https://medo.dev', { is_own: true }),
  P('lovable', 'Lovable', ['lovable.dev', 'lovable ai', 'lovable app'], 'https://lovable.dev'),
  P('bolt', 'Bolt', ['bolt.new', 'boltdotnew', 'stackblitz bolt'], 'https://bolt.new'),
  P('v0', 'v0', ['v0.dev', 'v0.app', 'v0 by vercel', 'vercel v0'], 'https://v0.app'),
  P('replit', 'Replit Agent', ['replit agent', 'replit'], 'https://replit.com'),
  P('base44', 'Base44', ['base44.com'], 'https://base44.com'),
  P('manus', 'Manus', ['manus.im', 'manus ai'], 'https://manus.im'),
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
];

let n = 0;
const S = (type: SourceType, name: string, params: Record<string, string>, product = '', cap = 0, schedule: 'hourly' | 'daily' = 'daily'): Source =>
  ({ id: `${type}-${String(++n).padStart(3, '0')}`, type, name, enabled: true, params, product, cap, schedule, note: '', added_by: 'system', added_at: '2026-09-17' });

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
  // Reddit 社区（Bright Data，每天最新 N 帖）：产品社区 + 领域社区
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

/**
 * 预算。月度：monthly_cap_usd 是总闸，到了就只留自家产品的采集、停掉打标；competitor_stop_usd 到了先停竞品与领域的付费采集。
 * 当日：x_daily_usd / bd_daily_usd 是竞品与领域每天能花在 X 官方接口 / Bright Data 上的钱，预算分配器按它给各付费源分当日额度，采集时再封一次顶。
 * x_accounts_via_bd：1 = X 官号走 Bright Data，0 = 全部回到 X 官方接口（Bright Data 出问题时不用发版就能切回去）。
 */
// 注意 DEFAULT_SOURCES 的 id 由位置计数器生成，往中间插一条会让后续 id 整体错位，只能往末尾加。
export const DEFAULT_BUDGET: Budget = {
  monthly_cap_usd: 45, competitor_stop_usd: 40, x_daily_usd: 0.3, bd_daily_usd: 0.4, x_accounts_via_bd: 1,
  x_price_per_post: 0.005, bd_price_per_1k: 1.5, llm_in_per_1m: 0.15, llm_out_per_1m: 0.6, llm_cache_in_per_1m: 0.003,
  reddit_comment_posts_per_day: 20, label_batch: 40, label_max_batches_per_run: 40, label_concurrency: 4,
};

/** 领域词：规则预筛用，正文 / 标题 / 社区里一个都不含的 Reddit / YouTube / 订阅源内容不送模型。产品别名会在运行时并进来。 */
export const DOMAIN_TERMS = ['vibe cod', 'vibecod', 'app builder', 'ai builder', 'no-code', 'nocode', 'no code', 'low-code', 'lowcode', 'website builder', 'site builder',
  'generate an app', 'build an app', 'build apps', 'build a saas', 'ai coding', 'coding agent', 'ai agent', 'copilot', 'codex', 'text to app', 'prompt to app', 'ai generated app', 'ai website'];
