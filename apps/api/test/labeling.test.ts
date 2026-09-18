import type { TestingModule } from '@nestjs/testing';
import { coreModule, FakeLlm } from './helpers';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { BrightDataService, redditTriggerArgs, type BdApi } from '../src/collectors/brightdata.service';
import { extractEntries, extractMarkdownEntries } from '../src/collectors/free-sources.service';
import { periodOf } from '../src/digest/digest.service';
import { xQuery } from '../src/collectors/x.service';
import { LabelBatchSchema, LabelingService, RULE_MODEL, rulePrefilter, toLabel } from '../src/labeling/labeling.service';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { StrategyService } from '../src/strategy/strategy.service';
import { TopicsService } from '../src/topics/topics.service';

test('label schema is lenient and toLabel maps aliases', () => {
  const parsed = LabelBatchSchema.parse({ items: [
    { id: 'x:1', relevant: true, useful: true, why_useful: '提了具体需求', brand: 'Lovable.dev', products: ['Lovable', 'softgen'], sentiment: 'angry', signal_type: '乱写', topic: '希望支持自定义域名', module: '计费与额度', impact: '7', summary_zh: 'x'.repeat(200) },
    { id: 'x:2', relevant: false },
  ] });
  const aliases = new Map([['lovable', 'lovable'], ['lovable.dev', 'lovable']]);
  const a = toLabel(parsed.items[0], { platform: 'x', external_id: '1' }, aliases, 'm', 'v');
  expect(a).toMatchObject({ brand: 'lovable', products: ['lovable', 'softgen'], sentiment: 'neutral', signal_type: '其他', useful: true, impact: 2, module: '计费与额度' });
  expect(a.topic).toBe(''); // 其他 类型不归并
  expect(a.summary_zh).toHaveLength(160);
  const b = toLabel(parsed.items[1], { platform: 'x', external_id: '2' }, aliases, 'm', 'v');
  expect(b).toMatchObject({ relevant: false, useful: false, brand: 'other', signal_type: '', module: '' });
  const c = toLabel(LabelBatchSchema.parse({ items: [{ id: 'r:3', relevant: true, useful: true, brand: 'other', products: [], signal_type: '卡点', topic: '部署后白屏', impact: 5 }] }).items[0], { platform: 'r', external_id: '3' }, aliases, 'm', 'v');
  expect(c.topic).toBe('部署后白屏'); expect(c.brand).toBe('other');
});

test('rulePrefilter only drops noisy platforms without terms', () => {
  const rows = [
    { platform: 'reddit', external_id: 'a', title: 'My cat', text: 'cute', community: 'cats' },
    { platform: 'reddit', external_id: 'b', title: 'Which AI app builder?', text: '', community: 'nocode' },
    { platform: 'youtube', external_id: 'c', title: 'Cooking', text: '', community: '' },
    { platform: 'x', external_id: 'd', title: '', text: 'random', community: '' },
    { platform: 'changelog', external_id: 'e', title: 'v1.2', text: '', community: '' },
    { platform: 'reddit_comment', external_id: 'f', title: '', text: 'same here, deploy broke', community: 'lovable' },
  ];
  const [keep, rules] = rulePrefilter(rows, ['app builder', 'lovable']);
  expect(keep.map((r) => r.external_id)).toEqual(['b', 'd', 'e', 'f']);
  expect(new Set(rules.map((r) => r.external_id))).toEqual(new Set(['a', 'c'])); expect(rules.every((r) => r.model === RULE_MODEL && !r.relevant)).toBe(true);
});

test('xQuery adds retweet / reply filters', () => {
  const s = { id: 's', type: 'x_search', name: '', enabled: true, params: { query: '(bolt.new OR @boltdotnew)' }, product: 'bolt', cap: 60, schedule: 'daily', note: '', added_by: '', added_at: '' } as const;
  expect(xQuery(s, false)).toBe('(bolt.new OR @boltdotnew) -is:retweet -is:reply');
  expect(xQuery(s, true)).toBe('(bolt.new OR @boltdotnew) -is:retweet');
  expect(xQuery({ ...s, type: 'x_account', params: { handle: 'v0' } }, false)).toBe('from:v0 -is:retweet -is:reply');
});

test('extractEntries parses HTML headings, Atom feeds and Markdown changelogs', async () => {
  const html = '<html><body><nav>skip</nav><h2><a href="/changelog/a">Custom domains launched</a></h2><p>Now you can bind domains.</p><p>More.</p><h2>Short</h2><h3>Second entry here</h3><div>details</div></body></html>';
  const es = await extractEntries('https://example.com/changelog', html);
  expect(es.map((e) => e.title)).toEqual(['Custom domains launched', 'Second entry here']);
  expect(es[0].link).toBe('https://example.com/changelog/a'); expect(es[0].summary).toBe('Now you can bind domains. More.');
  const atom = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>e1</id><title>v1.2</title><link href="https://x/1"/><updated>2026-09-01T00:00:00Z</updated><summary>fix</summary></entry></feed>';
  const fs = await extractEntries('https://x/feed', atom);
  expect(fs).toHaveLength(1); expect(fs[0]).toMatchObject({ id: 'e1', title: 'v1.2', summary: 'fix' });
  // blog.google 的 RSS：<author> 带 xmlns 属性，xml2js 给出原型为 null 的对象，之前 String() 直接抛 TypeError 拖垮整轮
  const rss = '<?xml version="1.0"?><rss version="2.0"><channel><title>AI</title><item><title>Making data easier</title><link>https://blog.google/a/</link><description>desc</description><pubDate>Thu, 17 Sep 2026 20:00:00 +0000</pubDate><guid>https://blog.google/a/</guid><author xmlns:author="http://www.w3.org/2005/Atom"><name>Prem R</name><title>Head</title><department/></author></item></channel></rss>';
  const ph = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:ph,2005:Post/1</id><title>Zella</title><link rel="alternate" type="text/html" href="https://www.producthunt.com/products/zella"/><content type="html">&lt;p&gt;Video recorder that edits itself&lt;/p&gt;&lt;p&gt;&lt;a href="x"&gt;Discussion&lt;/a&gt; | &lt;a href="y"&gt;Link&lt;/a&gt;&lt;/p&gt;</content><author><name>NUS</name></author></entry></feed>';
  const ps = await extractEntries('https://www.producthunt.com/feed', ph);
  expect(ps[0]).toMatchObject({ title: 'Zella', link: 'https://www.producthunt.com/products/zella', author: 'NUS' }); expect(ps[0].summary).toBe('Video recorder that edits itself Discussion | Link');
  const rs = await extractEntries('https://blog.google/feed', rss);
  expect(rs).toHaveLength(1); expect(rs[0]).toMatchObject({ id: 'https://blog.google/a/', title: 'Making data easier', summary: 'desc', author: 'Prem R' });
  expect(() => String(rs[0].id)).not.toThrow();
  const md = '# Changelog\n\n## 2.1.0\n\n- Added hooks\n- Fixed crash\n\n## 2.0.9\n\n- Minor\n';
  const ms = extractMarkdownEntries('https://raw.githubusercontent.com/x/CHANGELOG.md', md);
  expect(ms.map((e) => e.title)).toEqual(['2.1.0', '2.0.9']); expect(ms[0].summary).toBe('Added hooks Fixed crash');
  expect((await extractEntries('https://x/CHANGELOG.md', md)).length).toBe(2);
});

test('redditTriggerArgs', () => {
  const [i, p] = redditTriggerArgs({ id: 'a', type: 'reddit_subreddit', name: '', enabled: true, params: { subreddit: 'lovable' }, product: 'lovable', cap: 25, schedule: 'daily', note: '', added_by: '', added_at: '' });
  expect(i[0]).toEqual({ url: 'https://www.reddit.com/r/lovable/', sort_by: 'New', sort_by_time: 'Today' }); expect(p).toMatchObject({ discover_by: 'subreddit_url', limit_per_input: 25 });
  const [i2, p2] = redditTriggerArgs({ id: 'b', type: 'reddit_keyword', name: '', enabled: true, params: { keyword: 'medo.dev' }, product: 'medo', cap: 0, schedule: 'daily', note: '', added_by: '', added_at: '' });
  expect(i2[0]).toEqual({ keyword: 'medo.dev', date: 'Today', sort_by: 'New' }); expect(p2.limit_per_input).toBe(10);
});

describe('db-backed', () => {
  let mod: TestingModule;
  const llm = new FakeLlm(() => ({ items: [] }));
  beforeAll(async () => { mod = await coreModule('radar_test_lab', llm); });
  afterAll(async () => { await mod.get(ClickHouseService).command('DROP DATABASE IF EXISTS radar_test_lab'); await mod.close(); });

  test('strategy defaults, versions, rollback, proposals', async () => {
    const st = mod.get(StrategyService);
    const s = await st.get();
    expect(s.products.find((p) => p.is_own)?.name).toBe('medo');
    expect(s.sources.length).toBeGreaterThan(40);
    expect((await st.versions()).map((v) => v.version)).toEqual([1]);
    await expect(st.set('products', [], 'u')).rejects.toThrow('is_own');
    const v2 = await st.set('budget', { ...s.budget, monthly_cap_usd: 200 }, 'u', '涨预算');
    expect(v2).toBe(2); expect((await st.budget()).monthly_cap_usd).toBe(200);
    const pid = await st.createProposal({ title: '停抓 r/SaaS', reason: 'r', evidence: 'e', changes: [{ key: 'sources', op: 'update', id: s.sources.find((x) => x.params.subreddit === 'SaaS')!.id, value: { enabled: false } }] }, 'agent:review');
    await expect(st.createProposal({ title: 'bad', reason: '', evidence: '', changes: [{ key: 'sources', op: 'remove', id: 'nope' }] }, 'agent:review')).rejects.toThrow('没有 nope');
    const d = await st.decide(pid, 'approve', 'u', 'ok');
    expect(d).toEqual({ status: 'approved', version: 3 });
    expect((await st.sources()).some((x) => x.params.subreddit === 'SaaS')).toBe(false);
    expect((await st.sources(false)).find((x) => x.params.subreddit === 'SaaS')?.enabled).toBe(false);
    await expect(st.decide(pid, 'reject', 'u')).rejects.toThrow('已经是');
    expect(await st.rollback(1, 'u')).toBe(4);
    expect((await st.budget()).monthly_cap_usd).toBe(120); expect((await st.sources()).some((x) => x.params.subreddit === 'SaaS')).toBe(true);
    expect((await st.proposals('approved')).map((p) => p.applied_version)).toEqual([3]);
    // 提示词覆盖必须保留占位符
    await expect(st.set('prompts', { enrich: 'no placeholder' }, 'u')).rejects.toThrow('{{PRODUCTS}}');
    expect(await st.prompt('enrich')).toContain('{{PRODUCTS}}');
  });

  test('reddit trigger from sources', async () => {
    const calls: [Record<string, unknown>, Record<string, unknown>][] = [];
    const fake: BdApi = { trigger: async (_ds, inputs, params = {}) => { calls.push([inputs[0], params]); return `sd${calls.length}`; }, progress: async () => 'ready', download: async () => [] };
    const sources = (await mod.get(StrategyService).sources()).filter((s) => ['r/lovable', 'r/vibecoding', 'Reddit 关键词 medo.dev'].includes(s.name));
    const out = await mod.get(BrightDataService).triggerRedditPosts(sources, fake);
    expect(out.jobs).toBe(3);
    expect(calls.filter((c) => c[1].discover_by === 'subreddit_url').map((c) => c[0].url)).toEqual(['https://www.reddit.com/r/lovable/', 'https://www.reddit.com/r/vibecoding/']);
    expect(calls.filter((c) => c[1].discover_by === 'keyword').map((c) => c[0].keyword)).toEqual(['medo.dev']);
  });

  test('reddit comments only for useful or product-subreddit posts', async () => {
    const store = mod.get(StoreService);
    const t = new Date(Date.now() - 5 * 3600_000);
    const mk = (i: string, comm: string) => mention({ platform: 'reddit', external_id: i, title: i, community: comm, url: `https://www.reddit.com/r/${comm}/comments/${i}/t/`, published_at: t, metrics: { comments: 10 } });
    await store.upsertMentions([mk('rel', 'SaaS'), mk('noise', 'cats'), mk('brand', 'lovable')]);
    await store.upsertMentions([{ ...mk('few', 'lovable'), metrics: { comments: 1 } }]);
    await store.upsertLabels([label({ platform: 'reddit', external_id: 'rel', relevant: true, useful: true, brand: 'industry', model: 't', prompt_version: 'v' }),
                              label({ platform: 'reddit', external_id: 'noise', relevant: false, brand: 'other', model: 't', prompt_version: 'v' })]);
    const calls: Record<string, unknown>[][] = [];
    const fake: BdApi = { trigger: async (_ds, inputs) => { calls.push(inputs); return 'sd_c'; }, progress: async () => 'ready', download: async () => [] };
    const bd = mod.get(BrightDataService);
    const out = await bd.triggerRedditComments(fake, 10);
    expect(out.posts).toBe(2);
    expect(calls[0].map((i) => i.url).sort()).toEqual(['https://www.reddit.com/r/SaaS/comments/rel/t/', 'https://www.reddit.com/r/lovable/comments/brand/t/']);
    expect(await bd.triggerRedditComments(fake, 10)).toEqual({ jobs: 0 });
  });

  test('labelPending writes labels, fills missing, then clusters into topics', async () => {
    const store = mod.get(StoreService);
    const now = new Date();
    await store.upsertMentions([
      mention({ platform: 'x', external_id: 'l1', text: 'lovable.dev please add custom domains', published_at: now }),
      mention({ platform: 'x', external_id: 'l2', text: 'can I bind my own domain in lovable?', published_at: now }),
      mention({ platform: 'x', external_id: 'l3', text: 'bolt.new deploy white screen again', published_at: now }),
    ]);
    llm.handler = (system, user) => {
      if (system.includes('情报分析员')) {
        const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
        return { items: ids.filter((id) => id !== 'x:l3').map((id) => (id === 'x:l1' || id === 'x:l2'
          ? { id, relevant: true, useful: true, why_useful: '需求', brand: 'lovable', products: ['lovable'], sentiment: 'neutral', signal_type: '需求', topic: '希望支持自定义域名', module: '部署与域名', impact: 3, summary_zh: '想绑域名' }
          : { id, relevant: false })) };
      }
      if (system.includes('归并')) {
        const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
        return { items: ids.map((id) => ({ id, topic_id: 'new', title: '希望支持自定义域名绑定', description: '用户想把自己的域名绑到生成的应用上' })) };
      }
      return { items: [] };
    };
    const r = await mod.get(LabelingService).labelPending();
    expect(r).toMatchObject({ batches: 1, labeled: 5, relevant: 2, useful: 2, remaining: 0 }); // 送模型 5 条（3 条新的 + 上个用例社区命中的 brand/few；rel/noise 没有领域词被规则筛掉）；x:l3 模型漏掉 → 补空标签
    const topics = mod.get(TopicsService);
    const c = await topics.clusterPending();
    expect(c).toMatchObject({ pending: 2, assigned: 2, created: 1 });
    const list = await topics.list({ kind: '需求' });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ title: '希望支持自定义域名绑定', mention_count: 2, products: ['lovable'], new_7d: 2, status: '待评估' });
    // 再跑一次：没有待归并的，不调模型
    const before = llm.calls.length;
    expect((await topics.clusterPending()).pending).toBe(0); expect(llm.calls.length).toBe(before);
    // 人工改标题 / 状态，重算不覆盖
    await topics.update(list[0].topic_id, { title: '自定义域名', status: '已排期' }, 'u');
    await topics.refresh();
    expect((await topics.get(list[0].topic_id))).toMatchObject({ title_override: '自定义域名', status: '已排期', mention_count: 2 });
  });
});

test('periodOf: daily is yesterday, weekly is the rolling 7 full days ending yesterday', () => {
  const day = new Date('2026-09-18T05:00:00Z'); // 周五
  const d = periodOf('daily', day), w = periodOf('weekly', day);
  expect([d.range.start.toISOString(), d.range.end.toISOString(), d.label]).toEqual(['2026-09-17T00:00:00.000Z', '2026-09-18T00:00:00.000Z', '今日']);
  expect([w.range.start.toISOString(), w.range.end.toISOString(), w.label]).toEqual(['2026-09-11T00:00:00.000Z', '2026-09-18T00:00:00.000Z', '近 7 天']);
  expect([w.prev.start.toISOString(), w.prev.end.toISOString()]).toEqual(['2026-09-04T00:00:00.000Z', '2026-09-11T00:00:00.000Z']);
});
