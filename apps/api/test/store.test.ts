import { writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestingModule } from '@nestjs/testing';
import { coreModule } from './helpers';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { StoreService } from '../src/mentions/store.service';
import { SeedImportService } from '../src/collectors/seed-import.service';
import { FreeSourcesService } from '../src/collectors/free-sources.service';
import { TopicsService } from '../src/topics/topics.service';
import { label, mention } from '../src/mentions/types';
import { fromBdRedditComment, fromBdRedditPost, fromHn, fromXTweet } from '../src/mentions/normalize';

let mod: TestingModule;
let store: StoreService;
let db: ClickHouseService;
beforeAll(async () => { mod = await coreModule('radar_test_store'); store = mod.get(StoreService); db = mod.get(ClickHouseService); });
afterAll(async () => { await db.command('DROP DATABASE IF EXISTS radar_test_store'); await mod.close(); });

test('upsert dedup, unlabeled, state, usage', async () => {
  const a = mention({ platform: 'x', external_id: '1', brand_hint: 'medo', text: 'medo.dev is great', published_at: new Date('2026-09-10T01:00:00Z'), metrics: { likes: 3, replies: 0 } });
  const b = mention({ platform: 'x', external_id: '2', brand_hint: 'lovable', text: 'lovable broke my deploy', published_at: new Date('2026-09-11T01:00:00Z') });
  expect(await store.upsertMentions([a, b, a])).toEqual([3, 2]);
  expect(await store.upsertMentions([a])).toEqual([1, 0]);
  expect(await db.tableCount('mentions')).toBe(2);
  // 时间按 UTC 原样落库，不受本机时区影响
  const row = await db.queryOne<{ p: string }>(`SELECT toString(published_at) AS p FROM radar_test_store.mentions WHERE external_id = '1'`);
  expect(row.p).toBe('2026-09-10 01:00:00');

  expect(new Set((await store.unlabeled(10)).map((r) => r.external_id))).toEqual(new Set(['1', '2']));
  await store.upsertLabels([label({ platform: 'x', external_id: '1', relevant: true, brand: 'medo', sentiment: 'positive', signal_type: '口碑评价', impact: 4, model: 't', prompt_version: 'v1' })]);
  expect((await store.unlabeled(10)).map((r) => r.external_id)).toEqual(['2']);

  await store.setState('x_cursor', 'medo', { since_id: '1' });
  await store.setState('x_cursor', 'medo', { since_id: '9' });
  expect(await store.getState<{ since_id: string }>('x_cursor', 'medo', { since_id: '' })).toEqual({ since_id: '9' });

  await store.recordUsage('x_api', 'x_mentions', 'medo', 10, 8, 'run1', 0.05);
  await store.recordUsage('brightdata', 'reddit_posts', 'lovable', 100, 90, 'run2', 0.15);
  expect(await store.monthSpend()).toBeCloseTo(0.2, 6);
  expect(await store.monthSpend('x_api')).toBeCloseTo(0.05, 6);
  // usage 排序键是 (dt, provider, source, brand, run_id)：同一轮多个源必须各带唯一 run_id，否则合并后只剩一行
  await store.recordUsage('free', 'hn_query', '', 5, 5, 'runX:hn_query-001', 0.01, 'hn_query-001');
  await store.recordUsage('free', 'hn_query', '', 7, 7, 'runX:hn_query-002', 0.02, 'hn_query-002');
  await db.command(`OPTIMIZE TABLE ${db.database}.usage FINAL`);
  expect(await store.monthSpend('free')).toBeCloseTo(0.03, 6);
});

test('normalize sources', () => {
  const t = { id: '123', author_id: 'u1', text: 'hi', lang: 'en', created_at: '2026-09-10T12:00:00.000Z', public_metrics: { like_count: 2, reply_count: 1, retweet_count: 0, quote_count: 1, impression_count: 50 } };
  const m = fromXTweet(t, { u1: { username: 'bob', public_metrics: { followers_count: 10 } } }, 'medo', 'medo.dev');
  expect(m.url).toBe('https://x.com/bob/status/123'); expect(m.metrics.reposts).toBe(1); expect(m.published_at.getUTCHours()).toBe(12);
  const r = fromBdRedditPost({ url: 'https://www.reddit.com/r/lovable/comments/1abcd2/x/', title: 't', description: 'd', num_upvotes: '5', date_posted: '2026-09-09T15:02:15.747Z' }, 'lovable', 'lovable.dev')!;
  expect(r.external_id).toBe('1abcd2'); expect(r.metrics.upvotes).toBe(5);
  const c = fromBdRedditComment({ url: 'https://www.reddit.com/r/mpv/comments/1wcmq75/i_made/p8zwfu2/', comment: 'c', post_url: 'https://www.reddit.com/r/mpv/comments/1wcmq75/i_made/', date_posted: '2026-09-10T17:59:22.000Z' }, '', '')!;
  expect(c.external_id).toBe('p8zwfu2'); expect(c.parent_id).toBe('1wcmq75');
  const h = fromHn({ objectID: '9', title: 'Show HN', author: 'a', points: 3, created_at: '2026-09-01T00:00:00Z', _tags: ['story'] }, 'bolt', 'bolt.new');
  expect(h.url.endsWith('item?id=9')).toBe(true);
});

test('seed import smoke', async () => {
  const root = join(tmpdir(), `xm-seed-${Date.now()}`);
  mkdirSync(join(root, 'reddit_posts'), { recursive: true });
  writeFileSync(join(root, 'reddit_posts', 's1.json'), JSON.stringify([
    { post_id: 'abc', url: 'https://www.reddit.com/r/x/comments/abc/t/', title: 'Lovable vs Bolt', description: '...', discovery_input: { keyword: 'lovable.dev' }, date_posted: '2026-09-05T00:00:00Z', num_upvotes: 1 },
    { error: 'dead page', input: { url: 'x' } },
  ]));
  const st = await mod.get(SeedImportService).importDir(root);
  expect(st.reddit_posts).toEqual({ raw: 1, new: 1 });
  const row = await db.queryOne<{ brand_hint: string }>(`SELECT brand_hint FROM radar_test_store.mentions WHERE platform='reddit' AND external_id='abc'`);
  expect(row.brand_hint).toBe('lovable');
});

test('pages: first crawl skips undated entries, later crawls pick up new ones', async () => {
  const free = mod.get(FreeSourcesService);
  let html = '<html><body><h2>Custom domains launched</h2><p>Bind your own domain.</p><h2>Team workspaces</h2><p>Invite teammates.</p></body></html>';
  const atom = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>a1</id><title>v1.2 released</title><link href="https://x/1"/><updated>2026-09-01T00:00:00Z</updated><summary>fix</summary></entry></feed>';
  const fetcher = async (url: string) => ({ ok: true, status: 200, text: async () => (url.includes('feed') ? atom : html), json: async () => ({}) });
  const src = (id: string, type: 'changelog' | 'feed', url: string) => ({ id, type, name: id, enabled: true, product: 'lovable', params: { url }, cap: 10, schedule: 'daily' as const, note: '', added_by: '', added_at: '' });
  const first = await free.runPages([src('changelog-1', 'changelog', 'https://example.com/changelog'), src('feed-1', 'feed', 'https://example.com/feed')], fetcher) as any;
  // HTML 更新页的条目没有日期：首次只记为已见，不入库；Atom 自带日期照常收
  expect(first.sources['changelog-1']).toMatchObject({ entries: 2, new: 0, baseline: true });
  expect(first.sources['feed-1']).toMatchObject({ entries: 1, new: 1, baseline: true });
  html = html.replace('<h2>Custom', '<h2>Brand new agent mode</h2><p>Just shipped.</p><h2>Custom');
  const second = await free.runPages([src('changelog-1', 'changelog', 'https://example.com/changelog')], fetcher) as any;
  expect(second.sources['changelog-1']).toMatchObject({ entries: 3, new: 1, baseline: false });
  const titles = await db.query<{ title: string }>(`SELECT title FROM ${db.database}.mentions WHERE platform = 'changelog'`);
  expect(titles.map((r) => r.title)).toEqual(['Brand new agent mode']);
});

test('topics: a topic whose mentions are all gone is zeroed and hidden', async () => {
  const topics = mod.get(TopicsService);
  const now = new Date();
  await db.insert('topics', [{ topic_id: 'orphan1', kind: '需求', title: '孤儿话题', title_override: '', description: '', status: '待评估', status_reason: '', merged_into: '', mention_count: 3, author_count: 2, products: [], platforms: [],
    first_seen: now, last_seen: now, sample_ids: ['x:1'], daily: '[]', new_7d: 3, prev_7d: 0, updated_by: 't', updated_at: now }]);
  expect((await topics.list({ kind: '需求' })).map((t) => t.topic_id)).toContain('orphan1');
  await topics.refresh();
  expect((await topics.list({ kind: '需求' })).map((t) => t.topic_id)).not.toContain('orphan1');
  expect(await topics.get('orphan1')).toMatchObject({ mention_count: 0, new_7d: 0 });
});
