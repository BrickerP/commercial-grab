import type { TestingModule } from '@nestjs/testing';
import { coreModule } from './helpers';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { StoreService } from '../src/mentions/store.service';
import { FreeSourcesService } from '../src/collectors/free-sources.service';
import { TopicsService } from '../src/topics/topics.service';
import { TasksService } from '../src/tasks/tasks.service';
import { TaskContext } from '../src/tasks/task-context';
import { StrategyService } from '../src/strategy/strategy.service';
import { AnalyticsService } from '../src/analytics/analytics.service';
import { label, labelRow, mention, mentionRow } from '../src/mentions/types';
import { fromHn, fromRedditComment, fromRedditPost, fromXPost, redditCommentsFrom, redditPostsFrom, xPostsFromAnyApi } from '../src/mentions/normalize';

let mod: TestingModule;
let store: StoreService;
let db: ClickHouseService;
beforeAll(async () => { mod = await coreModule('radar_test_store'); store = mod.get(StoreService); db = mod.get(ClickHouseService); });
afterAll(async () => { await db.command('DROP DATABASE IF EXISTS radar_test_store'); await mod.close(); });

test('负的互动数夹到 0，不让一条被踩的帖子拖垮整批写入', () => {
  expect(mentionRow(mention({ platform: 'reddit', external_id: 'neg', metrics: { upvotes: -7, comments: 3 } })).metrics).toEqual({ upvotes: 0, comments: 3 });
});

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

  await store.recordUsage({ provider: 'glasser', source: 'x_search', brand: 'medo', records: 10, newRecords: 8, runId: 'run1', costUsd: 0.05, dataset: 'product_intel' });
  await store.recordUsage({ provider: 'glasser', source: 'reddit_posts', brand: 'lovable', records: 100, newRecords: 90, runId: 'run2', costUsd: 0.15, dataset: 'product_intel' });
  expect(await store.monthSpend()).toBeCloseTo(0.2, 6);
  expect(await store.monthSpend({ provider: 'glasser' })).toBeCloseTo(0.2, 6);
  // usage 排序键是 (dt, provider, source, brand, run_id)：同一轮多个源必须各带唯一 run_id，否则合并后只剩一行
  await store.recordUsage({ provider: 'free', source: 'hn_query', brand: '', records: 5, newRecords: 5, runId: 'runX:hn_query-001', costUsd: 0.01, sourceId: 'hn_query-001', dataset: 'product_intel' });
  await store.recordUsage({ provider: 'free', source: 'hn_query', brand: '', records: 7, newRecords: 7, runId: 'runX:hn_query-002', costUsd: 0.02, sourceId: 'hn_query-002', dataset: 'product_intel' });
  await db.command(`OPTIMIZE TABLE ${db.database}.usage FINAL`);
  expect(await store.monthSpend({ provider: 'free' })).toBeCloseTo(0.03, 6);

  // 费用按数据集记：各数据集的日预算与月上限都各算各的（月度按 usage.dataset 分开合计）；不传数据集时是全平台合计
  await store.recordUsage({ provider: 'glasser', source: 'x_search', brand: '', records: 20, newRecords: 20, runId: 'leads:1', costUsd: 0.4, sourceId: 'leads-1', dataset: 'leads' });
  expect(await store.daySpend('glasser', 'product_intel')).toBeCloseTo(0.2, 6);
  expect(await store.daySpend('glasser', 'product_intel', 'medo')).toBeCloseTo(0.15, 6);
  expect(await store.daySpend('glasser', 'leads')).toBeCloseTo(0.4, 6);
  expect(await store.monthSpend({ dataset: 'product_intel' })).toBeCloseTo(0.23, 6);
  expect(await store.monthSpend()).toBeCloseTo(0.63, 6);
});

test('normalize sources', () => {
  const [t] = xPostsFromAnyApi({ items: [{ id: '123', authorUsername: 'bob', authorId: 'u1', text: 'hi', lang: 'en', createdUtc: Date.UTC(2026, 8, 10, 12) / 1000, likeCount: 2, replyCount: 1, retweetCount: 0, quoteCount: 1, viewCount: 50, authorFollowers: 10 }] });
  const m = fromXPost(t, 'medo', 'medo.dev');
  expect(m.url).toBe('https://x.com/bob/status/123'); expect(m.metrics.reposts).toBe(1); expect(m.metrics.followers).toBe(10); expect(m.published_at.getUTCHours()).toBe(12);
  const [p] = redditPostsFrom({ posts: [{ id: '1abcd2', url: 'https://example.com/out', permalink: '/r/lovable/comments/1abcd2/x/', title: 't', selftext: 'd', score: 5, numComments: 3, subreddit: 'lovable', createdUtc: Date.UTC(2026, 8, 9) / 1000 }] });
  const r = fromRedditPost(p, 'lovable', 'lovable.dev');
  expect(r.external_id).toBe('t3_1abcd2'); expect(r.metrics).toEqual({ upvotes: 5, comments: 3 }); expect(r.url).toBe('https://www.reddit.com/r/lovable/comments/1abcd2/x/');   // 链接帖用帖子地址，外链放进 raw
  const [c] = redditCommentsFrom({ comments: [{ id: 'p8zwfu2', body: 'c', author: 'a', score: 2, createdUtc: Date.UTC(2026, 8, 10) / 1000 }] }, 't3_1wcmq75');
  const cm = fromRedditComment(c, 'mpv', '');
  expect(cm.external_id).toBe('p8zwfu2'); expect(cm.parent_id).toBe('1wcmq75'); expect(cm.url).toBe('https://www.reddit.com/r/mpv/comments/1wcmq75/comment/p8zwfu2/');
  const h = fromHn({ objectID: '9', title: 'Show HN', author: 'a', points: 3, created_at: '2026-09-01T00:00:00Z', _tags: ['story'] }, 'bolt', 'bolt.new');
  expect(h.url.endsWith('item?id=9')).toBe(true);
});

test('pages: first crawl skips undated entries, later crawls pick up new ones', async () => {
  const free = mod.get(FreeSourcesService);
  let html = '<html><body><h2>Custom domains launched</h2><p>Bind your own domain.</p><h2>Team workspaces</h2><p>Invite teammates.</p></body></html>';
  const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>a1</id><title>v1.2 released</title><link href="https://x/1"/><updated>${new Date(Date.now() - 86400_000).toISOString()}</updated><summary>fix</summary></entry></feed>`;
  const fetcher = async (url: string) => ({ ok: true, status: 200, text: async () => (url.includes('feed') ? atom : html), json: async () => ({}) });
  const src = (id: string, type: 'changelog' | 'feed', url: string) => ({ id, type, name: id, enabled: true, dataset: 'product_intel' as const, product: 'lovable', params: { url }, cap: 10, schedule: 'daily' as const, note: '', added_by: '', added_at: '' });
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

test('pages: 相对链接入库前补全，预发布条目不入库也不占每轮上限', async () => {
  const free = mod.get(FreeSourcesService);
  const items = ['v2.0.0-canary.1', 'v2.0.0-canary.2', 'v2.0.0-canary.3', 'v1.9.0'].map((t, i) => `<entry><id>r${i}</id><title>${t}</title><link href="/releases/${i}"/><updated>${new Date(Date.now() - 3600_000).toISOString()}</updated></entry>`).join('');
  const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${items}</feed>`;
  const fetcher = async () => ({ ok: true, status: 200, text: async () => atom, json: async () => ({}) });
  const src = { id: 'feed-rel', type: 'feed' as const, name: 'rel', enabled: true, dataset: 'product_intel' as const, product: 'lovable', params: { url: 'https://github.com/acme/app/releases.atom' }, cap: 1, schedule: 'daily' as const, note: '', added_by: '', added_at: '' };
  await free.runPages([src], fetcher);
  const rows = await db.query<{ title: string; url: string }>(`SELECT title, url FROM ${db.database}.mentions WHERE source_id = 'feed-rel'`);
  // 上限 1：三个 canary 先被剔掉，正式版拿到这个名额
  expect(rows).toEqual([{ title: 'v1.9.0', url: 'https://github.com/releases/3' }]);
});

test('pages: 页面重定向过时，相对链接按最终地址补全，条目 id 仍按配置的地址算', async () => {
  const free = mod.get(FreeSourcesService);
  const html = '<html><body><h2><a href="./updates/firewall">Firewall rules</a></h2><p>x</p><h2><a href="#ai-search">AI search ranking</a></h2><p>y</p></body></html>';
  const fetcher = async () => ({ ok: true, status: 200, url: 'https://www.framer.com/updates', text: async () => html, json: async () => ({}) });
  const src = { id: 'changelog-redir', type: 'changelog' as const, name: 'r', enabled: true, dataset: 'product_intel' as const, product: 'framer', params: { url: 'https://www.framer.com/updates/' }, cap: 10, schedule: 'daily' as const, note: '', added_by: '', added_at: '' };
  const got = await free.sample(src, 10, fetcher);
  // 线上 framer 的真实写法：页面 /updates/ 308 到 /updates，条目链接写成 ./updates/xxx
  expect(got.map((m) => m.url)).toEqual(['https://www.framer.com/updates/firewall', 'https://www.framer.com/updates#ai-search']);
});

test('topics: a topic whose mentions are all gone is zeroed and hidden', async () => {
  const topics = mod.get(TopicsService);
  const now = new Date();
  await db.insert('topics', [{ topic_id: 'orphan1', kind: '需求求助', title: '孤儿话题', title_override: '', description: '', status: '待评估', status_reason: '', merged_into: '', mention_count: 3, author_count: 2, products: [], platforms: [],
    first_seen: now, last_seen: now, sample_ids: ['x:1'], daily: '[]', new_7d: 3, prev_7d: 0, updated_by: 't', updated_at: now }]);
  expect((await topics.list({ kind: '需求求助' })).map((t) => t.topic_id)).toContain('orphan1');
  await topics.refresh();
  expect((await topics.list({ kind: '需求求助' })).map((t) => t.topic_id)).not.toContain('orphan1');
  expect(await topics.get('orphan1')).toMatchObject({ mention_count: 0, new_7d: 0 });
});

test('usage 的模型费用按每次调用记的费用汇总：不收费的服务商记 0，不按 token 重算', async () => {
  const tasks = mod.get(TasksService), ctx = mod.get(TaskContext);
  const call = (model: string, cost_usd: number) => ({ model, tokens_in: 100000, cached_in: 0, tokens_out: 50000, reasoning_out: 0, cost_usd, ms: 1, transport: '{}', task: 't', effort: 'off', attempt: 1, outcome: 'ok' as const, prompt_sha: 'x', warnings: '', error: '' });
  const failed = await tasks.run('discovery_search', 'test', {}, async () => {
    ctx.addCall({ ...call('schema-rejected', 0.007), outcome: 'error' });
    return {};
  });
  const measured = await db.queryOne<{ n: number; c: number; ti: number }>(`SELECT records AS n,cost_usd AS c,tokens_in AS ti FROM ${db.database}.usage FINAL WHERE provider='llm' AND run_id='${failed.run_id}'`);
  expect(Number(measured.n)).toBe(0);
  expect(Number(measured.c)).toBeCloseTo(0.007,6);
  expect(Number(measured.ti)).toBe(100000);
  const r = await tasks.run('label', 'test', {}, async () => { ctx.addCall(call('magpie-model', 0)); ctx.addCall(call('deepseek', 0.012)); return {}; });
  const row = await db.queryOne<{ c: number; n: number; ti: number }>(`SELECT sum(cost_usd) AS c, sum(records) AS n, sum(tokens_in) AS ti FROM ${db.database}.usage WHERE provider = 'llm' AND run_id = '${r.run_id}'`);
  expect(Number(row.c)).toBeCloseTo(0.012, 6);
  expect(Number(row.n)).toBe(2);
  expect(Number(row.ti)).toBe(200000);
});

test('同秒写入的新标签在待处理列表、漏判重判和分析视图中一致', async () => {
  const key = { platform: 'reddit', external_id: 'same-second' };
  await store.upsertMentions([mention({ ...key, text: 'recheck' })]);
  const judged_at = new Date();
  for (const [model, version] of [['rule/model-missing', 'old'], ['checked', 'current']]) {
    await db.insert('labels', [{ ...labelRow(label({ ...key, model, prompt_version: version })), judged_at }]);
  }
  expect((await store.unlabeled(200, 'current')).some((r) => r.external_id === key.external_id)).toBe(false);
  expect((await store.missedRecent(1)).some((r) => r.external_id === key.external_id)).toBe(false);
  const view = mod.get(AnalyticsService).labeledViewSql();
  expect(await db.query(`SELECT model,prompt_version FROM ${view} WHERE external_id='same-second'`)).toEqual([{ model: 'checked', prompt_version: 'current' }]);
});

test('待处理超过 14 天的提案自动驳回，新提案与已裁决的不动', async () => {
  const strategy = mod.get(StrategyService);
  const old = new Date(Date.now() - 15 * 86400_000), fresh = new Date();
  const row = (id: string, status: string, at: Date) => ({ proposal_id: id, created_by: 'agent:review', status, title: id, reason: '', evidence: '', changes: '[]', decided_by: '', decision_note: '', applied_version: 0, created_at: at, updated_at: at });
  await db.insert('proposals', [row('p-old', 'pending', old), row('p-new', 'pending', fresh), row('p-done', 'approved', old)]);
  expect(await strategy.expireProposals(14)).toBe(1);
  const by = new Map((await strategy.proposals()).map((p) => [p.proposal_id, p]));
  expect(by.get('p-old')).toMatchObject({ status: 'rejected', decided_by: 'system:expire' });
  expect(by.get('p-old')!.decision_note).toContain('过期');
  expect(by.get('p-new')!.status).toBe('pending');
  expect(by.get('p-done')!.status).toBe('approved');
});

test('商机长任务提前落调用流水，重启只补缺失的账单，不重复记费', async () => {
  const tasks = mod.get(TasksService), ctx = mod.get(TaskContext);
  const call = { model:'agent', tokens_in:12, cached_in:0, tokens_out:3,reasoning_out:0,cost_usd:0.007,ms:2,transport:'{}',
    task:'buyer_action',effort:'max',attempt:1,outcome:'ok' as const,prompt_sha:'test',warnings:'',error:'' };
  const done = await tasks.run('outreach','observation',{},async (s) => {
    ctx.addCall(call);
    await s.checkpoint!();
    expect((await db.query(`SELECT seq FROM ${db.database}.llm_calls WHERE run_id='${s.runId}'`)).map((r) => r.seq)).toEqual([1]);
    ctx.addCall({ ...call,outcome:'error',cost_usd:0.002 });
    return {};
  });
  const seen = await db.query(`SELECT seq FROM ${db.database}.llm_calls WHERE run_id='${done.run_id}' ORDER BY seq`);
  expect(seen.map((r) => r.seq)).toEqual([1,2]);
  const id = 'interrupted-agent-job';
  const started = new Date(Date.now()-10000);
  await db.insert('tasks',[{run_id:id,kind:'outreach',status:'running',trigger:'observation',input:'{}',output:'{}',
    error:'',started_at:started,finished_at:null,updated_at:started,cost_usd:0,tokens_in:0,tokens_out:0}]);
  await db.insert('llm_calls',[{...call,kind:'outreach',run_id:id,seq:1,dt:started.toISOString().slice(0,10),ran_at:started}]);
  expect(await tasks.sweepInterrupted(new Date())).toBeGreaterThanOrEqual(1);
  await tasks.sweepInterrupted(new Date());
  const bill = await db.query(`SELECT cost_usd,records FROM ${db.database}.usage WHERE run_id='${id}'`);
  expect(bill).toHaveLength(1);
  expect(Number(bill[0].cost_usd)).toBeCloseTo(0.007,6);
  expect(Number(bill[0].records)).toBe(1);
});

test('llm_calls 持久记录安全传输诊断，新增列 DDL 可重复执行', async () => {
  await db.applyDdl();
  const tasks = mod.get(TasksService), ctx = mod.get(TaskContext);
  const transport = JSON.stringify({ status:400, code:'gateway_quota_rule', type:'upstream_policy_error', requestId:'req_store_1' });
  const call = { model:'agent', tokens_in:12, cached_in:0, tokens_out:3, reasoning_out:0, cost_usd:0.007, ms:2, transport,
    task:'buyer_action', effort:'max', attempt:1, outcome:'error' as const, prompt_sha:'test', warnings:'', error:'rejected: 脱敏摘要' };
  const done = await tasks.run('outreach','observation',{},async (s) => {
    ctx.addCall(call);
    await s.checkpoint!();
    return {};
  });
  const row = await db.queryOne<{ attempt:number; outcome:string; error:string; transport:string }>(
    `SELECT attempt, outcome, error, transport FROM ${db.database}.llm_calls FINAL WHERE run_id='${done.run_id}'`);
  expect(row).toMatchObject({ attempt:1, outcome:'error', error:'rejected: 脱敏摘要', transport });
  expect(JSON.parse(row.transport)).toMatchObject({ status:400, code:'gateway_quota_rule', requestId:'req_store_1' });
});
