import type { TestingModule } from '@nestjs/testing';
import { coreModule } from './helpers';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { BrandsService } from '../src/brands/brands.service';
import { BrightDataService, type BdApi } from '../src/collectors/brightdata.service';
import { extractEntries } from '../src/collectors/free-sources.service';
import { parseLabels, rulePrefilter, RULE_MODEL } from '../src/labeling/labeling.service';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { formatMentionMd } from '../src/notify/infoflow.service';

test('parseLabels validates enums and ignores unknown ids', () => {
  const rows = [{ platform: 'x', external_id: '1' }, { platform: 'reddit', external_id: '2' }];
  const raw = '思考过程...\n' + JSON.stringify([
    { id: 'x:1', relevant: true, brand: 'LOVABLE', sentiment: 'angry', signal_type: '乱写', direction: 'bull', impact: '7', module: '计费与额度', summary_zh: 'x'.repeat(200) },
    { id: 'reddit:9', relevant: true },
  ]);
  const out = parseLabels(raw, rows, 'm');
  expect(out).toHaveLength(1);
  expect(out[0]).toMatchObject({ brand: 'lovable', sentiment: 'neutral', signal_type: '', impact: 7 }); expect(out[0].summary_zh).toHaveLength(120);
  expect(parseLabels('no json here', rows, 'm')).toEqual([]);
});

test('rulePrefilter only drops reddit / youtube without terms', () => {
  const rows = [
    { platform: 'reddit', external_id: 'a', title: 'My cat', text: 'cute', community: 'cats' },
    { platform: 'reddit', external_id: 'b', title: 'Which AI app builder?', text: '', community: 'nocode' },
    { platform: 'youtube', external_id: 'c', title: 'Cooking', text: '', community: '' },
    { platform: 'x', external_id: 'd', title: '', text: 'random', community: '' },
    { platform: 'changelog', external_id: 'e', title: 'v1.2', text: '', community: '' },
    { platform: 'reddit_comment', external_id: 'f', title: '', text: 'same here, deploy broke', community: 'lovable' },
  ];
  const [keep, rules] = rulePrefilter(rows);
  expect(keep.map((r) => r.external_id)).toEqual(['b', 'd', 'e', 'f']);
  expect(new Set(rules.map((r) => r.external_id))).toEqual(new Set(['a', 'c'])); expect(rules.every((r) => r.model === RULE_MODEL && !r.relevant)).toBe(true);
});

test('infoflow message format', () => {
  const md = formatMentionMd({ sentiment: 'negative', signal_type: '使用受阻', platform: 'x', impact: 6, summary_zh: 'MeDo 部署失败', author: 'bob', url: 'https://x.com/bob/status/1' });
  expect(md).toContain('😟'); expect(md).toContain('使用受阻'); expect(md).toContain('[原文](https://x.com/bob/status/1)');
});

test('extractEntries parses HTML headings and Atom feeds', async () => {
  const html = '<html><body><nav>skip</nav><h2><a href="/changelog/a">Custom domains launched</a></h2><p>Now you can bind domains.</p><p>More.</p><h2>Short</h2><h3>Second entry here</h3><div>details</div></body></html>';
  const es = await extractEntries('https://example.com/changelog', html);
  expect(es.map((e) => e.title)).toEqual(['Custom domains launched', 'Second entry here']);
  expect(es[0].link).toBe('https://example.com/changelog/a'); expect(es[0].summary).toBe('Now you can bind domains. More.');
  const atom = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>e1</id><title>v1.2</title><link href="https://x/1"/><updated>2026-09-01T00:00:00Z</updated><summary>fix</summary></entry></feed>';
  const fs = await extractEntries('https://x/feed', atom);
  expect(fs).toHaveLength(1); expect(fs[0]).toMatchObject({ id: 'e1', title: 'v1.2', summary: 'fix' });
});

describe('bright data planning (db)', () => {
  let mod: TestingModule;
  beforeAll(async () => { mod = await coreModule('radar_test_bd'); });
  afterAll(async () => { await mod.get(ClickHouseService).command('DROP DATABASE IF EXISTS radar_test_bd'); await mod.close(); });

  test('reddit trigger plan uses subreddits and precise keywords', async () => {
    const brands = mod.get(BrandsService);
    await brands.setConfig('brands', [
      { name: 'lovable', label: 'Lovable', enabled: true, reddit_keywords: ['lovable.dev'], reddit_subreddits: ['lovable'] },
      { name: 'medo', label: 'MeDo', enabled: true, reddit_keywords: ['medo.dev'], reddit_subreddits: [] },
    ]);
    await brands.setConfig('industry_subreddits', ['vibecoding']);
    const calls: [Record<string, unknown>, Record<string, unknown>][] = [];
    const fake: BdApi = { trigger: async (_ds, inputs, params = {}) => { calls.push([inputs[0], params]); return `sd${calls.length}`; }, progress: async () => 'ready', download: async () => [] };
    const out = await mod.get(BrightDataService).triggerRedditPosts(fake);
    expect(out.jobs).toBe(4);
    const subs = calls.filter((c) => c[1].discover_by === 'subreddit_url'), kws = calls.filter((c) => c[1].discover_by === 'keyword');
    expect(subs.map((c) => c[0].url)).toEqual(['https://www.reddit.com/r/lovable/', 'https://www.reddit.com/r/vibecoding/']);
    expect(subs.every((c) => c[0].sort_by === 'New' && c[0].sort_by_time === 'Today' && c[1].limit_per_input === 25)).toBe(true);
    expect(kws.map((c) => c[0].keyword)).toEqual(['lovable.dev', 'medo.dev']); expect(kws.every((c) => c[0].date === 'Today')).toBe(true);
  });

  test('reddit comments only for relevant or brand-subreddit posts', async () => {
    const store = mod.get(StoreService);
    const t = new Date(Date.now() - 5 * 3600_000);
    const mk = (i: string, comm: string) => mention({ platform: 'reddit', external_id: i, title: i, community: comm, url: `https://www.reddit.com/r/${comm}/comments/${i}/t/`, published_at: t, metrics: { comments: 10 } });
    await store.upsertMentions([mk('rel', 'SaaS'), mk('noise', 'cats'), mk('brand', 'lovable')]);
    await store.upsertMentions([{ ...mk('few', 'lovable'), metrics: { comments: 1 } }]); // 品牌社区但互动太少，不抓
    await store.upsertLabels([label({ platform: 'reddit', external_id: 'rel', relevant: true, brand: 'industry', model: 't', prompt_version: 'v' }),
                              label({ platform: 'reddit', external_id: 'noise', relevant: false, brand: 'other', model: 't', prompt_version: 'v' })]);
    const calls: Record<string, unknown>[][] = [];
    const fake: BdApi = { trigger: async (_ds, inputs) => { calls.push(inputs); return 'sd_c'; }, progress: async () => 'ready', download: async () => [] };
    const bd = mod.get(BrightDataService);
    const out = await bd.triggerRedditComments(fake, 10);
    expect(out.posts).toBe(2);
    expect(calls[0].map((i) => i.url).sort()).toEqual(['https://www.reddit.com/r/SaaS/comments/rel/t/', 'https://www.reddit.com/r/lovable/comments/brand/t/']);
    expect(await bd.triggerRedditComments(fake, 10)).toEqual({ jobs: 0 }); // 已抓过的不重复触发
  });
});
