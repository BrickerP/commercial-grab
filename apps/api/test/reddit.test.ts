import type { TestingModule } from '@nestjs/testing';
import { BrightDataService } from '../src/collectors/brightdata.service';
import { RedditRssService, RSS_DOWN_HOURS, commentsUrl, fallbackCap, parseRedditFeed, postsUrl, searchUrl, type RedditResponse } from '../src/collectors/reddit-rss.service';
import { AnalyticsService } from '../src/analytics/analytics.service';
import { StoreService } from '../src/mentions/store.service';
import { label, labelRow } from '../src/mentions/types';
import { StrategyService } from '../src/strategy/strategy.service';
import { PipelineService } from '../src/tasks/pipeline.service';
import { coreModule } from './helpers';

const recent = new Date(Date.now() - 3600_000).toISOString().slice(0, 19) + '+00:00';
const entry = (id: string, link: string, title: string, body: string, user = 'alice', at = recent) => `<entry><author><name>/u/${user}</name><uri>https://www.reddit.com/user/${user}</uri></author>
  <category term="x" label="r/x"/><content type="html">${body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</content>
  <id>${id}</id><link href="${link}" /><updated>${at}</updated><published>${at}</published><title>${title}</title></entry>`;
const feed = (...entries: string[]) => `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>${entries.join('')}</feed>`;
const post = (id: string, subreddit: string, title: string, body = 'Deploy keeps failing after the last update', at = recent) =>
  entry(`t3_${id}`, `https://www.reddit.com/r/${subreddit}/comments/${id}/slug/`, title,
    `<div class="md"><p>${body}</p></div> &#32; submitted by &#32; <a href="https://www.reddit.com/user/alice"> /u/alice </a> <br/> <span><a href="https://www.reddit.com/r/${subreddit}/comments/${id}/slug/">[link]</a></span> &#32; <span><a href="x">[comments]</a></span>`, 'alice', at);
const comment = (id: string, postId: string, subreddit: string, body: string) =>
  entry(`t1_${id}`, `https://www.reddit.com/r/${subreddit}/comments/${postId}/slug/${id}/`, `/u/bob on slug`, `<div class="md"><p>${body}</p></div>`, 'bob');
const ok = (text: string): RedditResponse => ({ status: 200, text, resetSec: 0 });

describe('reddit rss', () => {
  let mod: TestingModule;
  let reddit: RedditRssService;
  let store: StoreService;
  const slept: number[] = [];
  beforeAll(async () => {
    mod = await coreModule('radar_test_reddit');
    reddit = mod.get(RedditRssService);
    store = mod.get(StoreService);
    reddit.gapMs = 0;
    reddit.sleep = async (ms) => { slept.push(ms); };
  });
  afterAll(async () => { await mod.close(); });

  test('parses posts and comments, strips id prefix and the submitted-by footer', async () => {
    const { posts, comments } = await parseRedditFeed(feed(post('1x1edd1', 'lovable', 'Deploy broken'), comment('pegv7vx', '1x1edd1', 'lovable', 'Same here, since Tuesday')), 'lovable', 'r/lovable', 'run1', 'src1');
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ platform: 'reddit', external_id: 't3_1x1edd1', title: 'Deploy broken', author: 'alice', community: 'lovable', source_id: 'src1', brand_hint: 'lovable',
      url: 'https://www.reddit.com/r/lovable/comments/1x1edd1/slug/' });
    expect(posts[0].text).toBe('Deploy keeps failing after the last update');
    expect(posts[0].published_at.toISOString().slice(0, 19)).toBe(recent.slice(0, 19));
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ platform: 'reddit_comment', external_id: 'pegv7vx', parent_id: '1x1edd1', author: 'bob', community: 'lovable', text: 'Same here, since Tuesday' });
  });

  test('urls', () => {
    expect(postsUrl('r/lovable')).toBe('https://www.reddit.com/r/lovable/new/.rss?limit=100');
    expect(commentsUrl('lovable', 'abc')).toBe('https://www.reddit.com/r/lovable/comments/abc/.rss?limit=100');
    expect(commentsUrl('lovable', 't3_abc')).toBe(commentsUrl('lovable', 'abc'));   // 库里的帖子 id 带 t3_ 前缀，拼地址时去掉
    expect(searchUrl('medo.dev')).toBe('https://www.reddit.com/search.rss?q=%22medo.dev%22&sort=new&t=week&limit=50');
  });

  test('runPosts stores new posts for free, dedupes on the next run, and isolates a blocked source', async () => {
    const sources = (await mod.get(StrategyService).sources()).filter((s) => ['r/lovable', 'r/vibecoding', 'Reddit 关键词 medo.dev'].includes(s.name));
    const urls: string[] = [];
    reddit.fetcher = async (url) => {
      urls.push(url);
      if (url.includes('/r/vibecoding/')) return { status: 403, text: '', resetSec: 0 };
      if (url.includes('search.rss')) return ok(feed(post('kw1', 'SaaS', 'Tried medo.dev')));
      // 冷清的社区一次能翻回去十几天：太旧的帖子不收
      return ok(feed(post('p1', 'lovable', 'A'), post('p2', 'lovable', 'B'), post('old1', 'lovable', 'Old', 'x', '2026-01-01T00:00:00+00:00')));
    };
    const out = await reddit.runPosts(sources) as any;
    expect(urls).toEqual([postsUrl('lovable'), postsUrl('vibecoding'), searchUrl('medo.dev')]);
    const byName = Object.fromEntries(sources.map((s) => [s.name, out.sources[s.id]]));
    expect(byName['r/lovable']).toEqual({ got: 2, new: 2 });
    expect(byName['r/vibecoding'].error).toContain('403');
    expect(byName['Reddit 关键词 medo.dev']).toEqual({ got: 1, new: 1 });
    expect(out.ok).toBe(2);
    expect(out.failed).toBe(1);
    const usage = await store.db.query<{ provider: string; cost: number }>(`SELECT provider, sum(cost_usd) AS cost FROM ${store.d}.usage WHERE source = 'reddit_posts' GROUP BY provider`);
    expect(usage).toEqual([{ provider: 'free', cost: 0 }]);
    const again = await reddit.runPosts(sources.filter((s) => s.name === 'r/lovable')) as any;
    expect(Object.values(again.sources)).toEqual([{ got: 2, new: 0 }]);
    expect(await reddit.rssDown()).toBe(false);
  });

  test('a 429 waits for the reset window and retries once', async () => {
    const [src] = (await mod.get(StrategyService).sources()).filter((s) => s.name === 'r/replit');
    let n = 0;
    slept.length = 0;
    reddit.fetcher = async () => (++n === 1 ? { status: 429, text: '', resetSec: 37 } : ok(feed(post('r1', 'replit', 'Agent loop'))));
    const out = await reddit.runPosts([src]) as any;
    expect(out.sources[src.id]).toEqual({ got: 1, new: 1 });
    expect(n).toBe(2);
    expect(slept).toContain(39_000);
    // 连续两次 429 就放弃这个源，不无限等
    n = 0;
    reddit.fetcher = async () => { n++; return { status: 429, text: '', resetSec: 5 }; };
    expect(((await reddit.runPosts([src])) as any).sources[src.id].error).toContain('429');
    expect(n).toBe(2);
  });

  test('comments are fetched once for posts already judged useful', async () => {
    const old = new Date(Date.now() - 10 * 3600_000);
    const fresh = new Date(Date.now() - 3600_000);
    const mk = (id: string, at: Date) => ({ platform: 'reddit', external_id: id, kind: 'longform', brand_hint: 'lovable', keyword: '', source_id: 's-lov', author: 'a', author_id: '', title: id, text: '', url: '', lang: '',
      community: 'lovable', metrics: {}, parent_id: '', published_at: at, raw: '{}', source_run: '' });
    await store.upsertMentions([mk('t3_useful1', old), mk('notuseful', old), mk('toofresh', fresh)]);
    await store.upsertLabels([label({ platform: 'reddit', external_id: 't3_useful1', relevant: true, useful: true, model: 't', prompt_version: 'v' }),
      label({ platform: 'reddit', external_id: 'notuseful', relevant: true, useful: false, model: 't', prompt_version: 'v' }),
      label({ platform: 'reddit', external_id: 'toofresh', relevant: true, useful: true, model: 't', prompt_version: 'v' })]);
    const urls: string[] = [];
    reddit.fetcher = async (url) => { urls.push(url); return ok(feed(post('useful1', 'lovable', 'useful1'), comment('c1', 'useful1', 'lovable', 'me too'), comment('c2', 'useful1', 'lovable', 'fixed by rollback'))); };
    const out = await reddit.runComments(10) as any;
    expect(urls).toEqual([commentsUrl('lovable', 'useful1')]);
    expect(out).toMatchObject({ posts: 1, got: 2, new: 2 });
    const rows = await store.db.query<{ external_id: string; parent_id: string; source_id: string }>(`SELECT external_id, parent_id, source_id FROM ${store.d}.mentions WHERE platform = 'reddit_comment' ORDER BY external_id`);
    expect(rows).toEqual([{ external_id: 'c1', parent_id: 'useful1', source_id: 's-lov' }, { external_id: 'c2', parent_id: 'useful1', source_id: 's-lov' }]);
    expect(await reddit.runComments(10)).toEqual({ posts: 0 });
  });

  test('fallback cap follows the real daily volume', () => {
    expect(fallbackCap(6.2, 100)).toBe(12);     // r/lovable：日均 6 条新帖，不再按 100 条计费
    expect(fallbackCap(0.4, 25)).toBe(3);
    expect(fallbackCap(80, 50)).toBe(50);       // 不超过源自己的上限
    expect(fallbackCap(undefined, 25)).toBe(10);
    expect(fallbackCap(20, 0)).toBe(32);
  });

  test('falls back to Bright Data only after RSS has been down for a day', async () => {
    const pipeline = mod.get(PipelineService);
    const bd = mod.get(BrightDataService);
    const trigger = jest.spyOn(bd, 'triggerRedditPosts').mockResolvedValue({ jobs: 1 });
    const bdComments = jest.spyOn(bd, 'triggerRedditComments').mockResolvedValue({ jobs: 0 });
    const sources = (await mod.get(StrategyService).sources()).filter((s) => s.name === 'r/lovable');
    reddit.fetcher = async () => ({ status: 403, text: '', resetSec: 0 });
    // 刚才还成功过：这一轮虽然全部被拒，也不立刻花钱
    let out = await pipeline.collectReddit(sources, true) as any;
    expect(out.fallback).toBeUndefined();
    expect(trigger).not.toHaveBeenCalled();
    await store.setState('reddit_rss', 'health', { last_ok_at: new Date(Date.now() - (RSS_DOWN_HOURS + 1) * 3600_000).toISOString() });
    out = await pipeline.collectReddit(sources, true) as any;
    expect(out.fallback).toBe('brightdata');
    const caps = trigger.mock.calls[0][2] as Record<string, number>;
    expect(caps[sources[0].id]).toBeLessThanOrEqual(12);   // 近 7 天只新增过 2 条，不会按源上限去买
    expect(caps[sources[0].id]).toBeGreaterThanOrEqual(3);
    expect(bdComments).toHaveBeenCalled();
    // RSS 恢复后自动切回
    reddit.fetcher = async () => ok(feed(post('back1', 'lovable', 'back')));
    trigger.mockClear();
    out = await pipeline.collectReddit(sources, false) as any;
    expect(out.fallback).toBeUndefined();
    expect(trigger).not.toHaveBeenCalled();
    trigger.mockRestore(); bdComments.mockRestore();
  });

  test('source stats expose new ratio and cost per useful item', async () => {
    await store.recordUsage('brightdata', 'reddit_posts', 'lovable', 100, 8, 'run-a:src-paid', 0.15, 'src-paid');
    await store.recordUsage('x_api', 'x_search', '', 10, 10, 'run-b:src-dead', 0.05, 'src-dead');
    await store.upsertMentions([{ platform: 'reddit', external_id: 'paid1', kind: 'longform', brand_hint: '', keyword: '', source_id: 'src-paid', author: '', author_id: '', title: 't', text: '', url: '', lang: '', community: 'c', metrics: {}, parent_id: '', published_at: new Date(), raw: '{}', source_run: '' }]);
    await store.upsertLabels([label({ platform: 'reddit', external_id: 'paid1', relevant: true, useful: true, model: 't', prompt_version: 'v' })]);
    const st = await mod.get(AnalyticsService).sourceStats(7);
    expect(st['src-paid']).toMatchObject({ records: 100, new_records: 8, new_ratio: 0.08, useful: 1, cost_per_useful: 0.15 });
    expect(st['src-dead'].new_ratio).toBe(1);
    expect(st['src-dead'].cost_per_useful).toBeUndefined();   // 花了钱却没有产出：不给数字，界面显示「无产出」
  });

  test('帖子 id 与历史数据同一种写法；上线第一轮留下的不带前缀的重复帖被折叠，也不会再进来一次', async () => {
    const sources = (await mod.get(StrategyService).sources()).filter((s) => s.name === 'r/replit');
    const at = new Date(Date.now() - 3600_000);
    const mk = (id: string) => ({ platform: 'reddit', external_id: id, kind: 'longform', brand_hint: 'replit', keyword: '', source_id: sources[0].id, author: 'a', author_id: '', title: id, text: '', url: '', lang: '',
      community: 'replit', metrics: {}, parent_id: '', published_at: at, raw: '{}', source_run: '' });
    // twin：两种写法都在库里（重复）；solo：只有不带前缀的那条（第一轮 RSS 抓到、付费源没抓过的新帖）
    await store.upsertMentions([mk('t3_twin'), mk('twin'), mk('solo')]);
    // 模型标签写在一分钟前：labels 的版本列是秒级时间，和折叠标签落在同一秒会分不出先后
    await store.db.insert('labels', [{ ...labelRow(label({ platform: 'reddit', external_id: 'twin', relevant: true, useful: true, model: 'llm', prompt_version: 'v' })), judged_at: new Date(Date.now() - 60_000) }]);
    // 重复的那条已经被归进话题：折叠时要把它放出来，否则话题计数里还留着它
    await store.db.insert('topic_assignments', [{ platform: 'reddit', external_id: 'twin', topic_id: 'tp-twin', kind: '卡点', assigned_by: 'agent:cluster', assigned_at: new Date(Date.now() - 60_000) }]);
    reddit.fetcher = async () => ok(feed(post('twin', 'replit', 'twin'), post('solo', 'replit', 'solo'), post('brandnew', 'replit', 'new one')));
    const res = await reddit.runPosts(sources) as any;
    expect(res.folded_duplicates).toBe(1);
    expect(res.sources[sources[0].id]).toEqual({ got: 3, new: 1 });           // solo 不会以 t3_solo 再进来一次
    const ids = (await store.db.query<{ external_id: string }>(`SELECT external_id FROM ${store.d}.mentions WHERE platform = 'reddit' AND external_id IN ('twin', 't3_twin', 'solo', 't3_solo', 'brandnew', 't3_brandnew') ORDER BY external_id`)).map((r) => r.external_id);
    expect(ids).toEqual(['solo', 't3_brandnew', 't3_twin', 'twin']);
    const view = await store.db.query<{ external_id: string; useful: number; model: string }>(`SELECT external_id, useful, model FROM ${mod.get(AnalyticsService).labeledViewSql()} WHERE platform = 'reddit' AND external_id = 'twin'`);
    expect(view).toEqual([{ external_id: 'twin', useful: 0, model: 'rule/duplicate' }]);   // 原来被模型判成有用的那条被盖掉
    const assigned = await store.db.query<{ topic_id: string }>(`SELECT topic_id FROM ${mod.get(AnalyticsService).assignmentsSql()} WHERE platform = 'reddit' AND external_id = 'twin'`);
    expect(assigned).toEqual([{ topic_id: '' }]);
    expect(await reddit.foldLegacyTwins()).toBe(0);
    // 打标那一步先给它记了重复标签、但它还挂在话题上：折叠仍然认得出来，把归属放掉
    await store.upsertMentions([mk('t3_twin2'), mk('twin2')]);
    await store.upsertLabels([label({ platform: 'reddit', external_id: 'twin2', relevant: false, model: 'rule/duplicate', prompt_version: 'v' })]);
    await store.db.insert('topic_assignments', [{ platform: 'reddit', external_id: 'twin2', topic_id: 'tp-twin', kind: '卡点', assigned_by: 'agent:cluster', assigned_at: new Date(Date.now() - 60_000) }]);
    expect(await reddit.foldLegacyTwins()).toBe(1);
    expect(await store.db.query(`SELECT topic_id FROM ${mod.get(AnalyticsService).assignmentsSql()} WHERE platform = 'reddit' AND external_id = 'twin2'`)).toEqual([{ topic_id: '' }]);
    expect(await reddit.foldLegacyTwins()).toBe(0);                            // 收拾完就是空操作
  });
});
