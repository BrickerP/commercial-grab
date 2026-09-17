// 品牌 / 关键词 / 预算配置。存在 config 表（key=brands / budget / industry_subreddits），这里给默认值与读写。
// 关键词要精确：裸 lovable 是英文常用词，一周 8800 条几乎全是噪音；用域名和带产品限定的词组。
// Reddit 主要按社区发现（reddit_subreddits）：实习生种子数据里按关键词发现的帖子 5,770 条只有约 30% 正文含品牌词，
// 而 r/lovable 按社区拉最新 10 条 10 条全相关（2026-09-17 实测）。关键词发现只保留域名级精确词兜底。
// 官号 handle 以 counts 接口实测为准（2026-09-17）：Lovable / Medo_CodeFree / EmergentLabs / ManusAI / boltdotnew / base44 / v0 / Replit。
import { Injectable } from '@nestjs/common';
import type { Brand } from '@medo-radar/shared';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { esc } from '../common/util';

export const DEFAULT_BRANDS: Brand[] = [
  { name: 'medo', label: 'MeDo', is_own: true, enabled: true, x_query: '(medo.dev OR "medo ai" OR miaoda OR @Medo_CodeFree)', x_hourly: true, x_daily_cap: 0,
    x_official: ['Medo_CodeFree'], reddit_keywords: ['medo.dev'], reddit_subreddits: [], changelog_urls: [], hn_query: 'medo.dev' },
  { name: 'lovable', label: 'Lovable', is_own: false, enabled: true, x_query: '(lovable.dev OR "lovable ai" OR "lovable app" OR "lovable dev" OR @Lovable)', x_hourly: false, x_daily_cap: 60,
    x_official: ['Lovable'], reddit_keywords: ['lovable.dev'], reddit_subreddits: ['lovable'], changelog_urls: ['https://lovable.dev/changelog'], hn_query: 'lovable.dev' },
  { name: 'bolt', label: 'Bolt', is_own: false, enabled: true, x_query: '(bolt.new OR @boltdotnew)', x_hourly: false, x_daily_cap: 60,
    x_official: ['boltdotnew'], reddit_keywords: ['bolt.new'], reddit_subreddits: ['boltnewbuilders'],
    changelog_urls: ['https://bolt.new/blog', 'https://github.com/stackblitz/bolt.new/releases.atom'], hn_query: 'bolt.new' },
  { name: 'v0', label: 'v0', is_own: false, enabled: true, x_query: '(v0.dev OR v0.app OR "v0 by vercel" OR "vercel v0")', x_hourly: false, x_daily_cap: 60,
    x_official: ['v0'], reddit_keywords: ['v0.dev', 'v0.app'], reddit_subreddits: [], changelog_urls: ['https://v0.app/changelog'], hn_query: 'v0.dev' },
  { name: 'replit', label: 'Replit Agent', is_own: false, enabled: true, x_query: '("replit agent" OR @Replit)', x_hourly: false, x_daily_cap: 60,
    x_official: ['Replit'], reddit_keywords: ['replit agent'], reddit_subreddits: ['replit'],
    changelog_urls: ['https://replit.com/changelog', 'https://blog.replit.com/'], hn_query: 'replit agent' },
  { name: 'base44', label: 'Base44', is_own: false, enabled: true, x_query: '(base44 OR base44.com)', x_hourly: false, x_daily_cap: 60,
    x_official: ['base44'], reddit_keywords: ['base44.com'], reddit_subreddits: ['Base44'], changelog_urls: ['https://base44.com/changelog'], hn_query: 'base44' },
  { name: 'manus', label: 'Manus', is_own: false, enabled: true, x_query: '(manus.im OR "manus ai" OR "manus agent")', x_hourly: false, x_daily_cap: 60,
    x_official: ['ManusAI'], reddit_keywords: ['manus.im'], reddit_subreddits: ['ManusOfficial'], changelog_urls: ['https://manus.im/blog'], hn_query: 'manus.im' },
  { name: 'emergent', label: 'Emergent', is_own: false, enabled: true, x_query: '(emergent.sh OR "emergent ai")', x_hourly: false, x_daily_cap: 60,
    x_official: ['EmergentLabs'], reddit_keywords: ['emergent.sh'], reddit_subreddits: [], changelog_urls: [], hn_query: 'emergent.sh' },
];
export const DEFAULT_INDUSTRY_SUBREDDITS = ['vibecoding', 'nocode'];
export const DEFAULT_BUDGET: Record<string, number> = {
  monthly_cap_usd: 60, competitor_stop_usd: 50, x_price_per_post: 0.005, bd_price_per_1k: 1.5,
  x_competitor_daily_cap: 60, reddit_posts_per_keyword: 10, reddit_posts_per_subreddit: 25, reddit_comment_posts_per_day: 20,
};
const SEED: Record<string, unknown> = { brands: DEFAULT_BRANDS, budget: DEFAULT_BUDGET, industry_subreddits: DEFAULT_INDUSTRY_SUBREDDITS };

@Injectable()
export class BrandsService {
  constructor(private readonly db: ClickHouseService) {}

  async getConfig<T = unknown>(key: string, fallback?: T): Promise<T> {
    const rows = await this.db.query<{ value: string }>(`SELECT argMax(value, updated_at) AS value FROM ${this.db.database}.config WHERE key = '${esc(key)}'`);
    if (rows.length && rows[0].value) return JSON.parse(rows[0].value) as T;
    return (SEED[key] ?? fallback) as T;
  }
  async setConfig(key: string, value: unknown, by = 'system'): Promise<void> {
    await this.db.insert('config', [{ key, value: JSON.stringify(value), updated_by: by, updated_at: new Date() }]);
  }
  async brands(onlyEnabled = true): Promise<Brand[]> {
    const bs = await this.getConfig<Brand[]>('brands');
    return onlyEnabled ? bs.filter((b) => b.enabled !== false) : bs;
  }
  async budget(): Promise<Record<string, number>> {
    return { ...DEFAULT_BUDGET, ...(await this.getConfig<Record<string, number>>('budget')) };
  }
  async industrySubreddits(): Promise<string[]> {
    return [...((await this.getConfig<string[]>('industry_subreddits')) ?? [])];
  }
}
