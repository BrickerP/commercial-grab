import type { TestingModule } from '@nestjs/testing';
import { PROMPT_VERSION, TRACKS } from '@medo-radar/shared';
import { DigestService, cleanHighlights } from '../src/digest/digest.service';
import { LabelingService } from '../src/labeling/labeling.service';
import { RELABEL_DAYS, StoreService } from '../src/mentions/store.service';
import { label, labelRow, mention } from '../src/mentions/types';
import { DEFAULT_SOURCES, V4_SOURCES } from '../src/strategy/defaults';
import { StrategyService, sourceKey } from '../src/strategy/strategy.service';
import { PipelineService } from '../src/tasks/pipeline.service';
import { FakeLlm, coreModule } from './helpers';

const DAY = 86400_000;

describe('赛道改版', () => {
  let mod: TestingModule;
  let store: StoreService, strategy: StrategyService;
  const llm = new FakeLlm(() => ({ items: [] }));
  beforeAll(async () => {
    mod = await coreModule('radar_test_tracks', llm);
    store = mod.get(StoreService); strategy = mod.get(StrategyService);
  });
  afterAll(async () => { await mod.close(); });

  test('换提示词只重洗近 7 天：更早的旧标签不动，从没判过的不管多老都要判', async () => {
    const at = (days: number) => new Date(Date.now() - days * DAY);
    await store.upsertMentions([
      mention({ platform: 'x', external_id: 'recent-old-label', text: 'a', published_at: at(1) }),
      mention({ platform: 'x', external_id: 'ancient-old-label', text: 'b', published_at: at(RELABEL_DAYS + 3) }),
      mention({ platform: 'x', external_id: 'ancient-never', text: 'c', published_at: at(40) }),
      mention({ platform: 'x', external_id: 'recent-current', text: 'd', published_at: at(1) }),
    ]);
    // 旧标签写在一分钟前：labels 的版本列是秒级时间，和下一条用例里的新标签落在同一秒会分不出先后
    await store.db.insert('labels', [
      label({ platform: 'x', external_id: 'recent-old-label', relevant: true, prompt_version: 'enrich_v4', model: 'm' }),
      label({ platform: 'x', external_id: 'ancient-old-label', relevant: true, prompt_version: 'enrich_v4', model: 'm' }),
      label({ platform: 'x', external_id: 'recent-current', relevant: true, prompt_version: PROMPT_VERSION, model: 'm' }),
    ].map((l) => ({ ...labelRow(l), judged_at: new Date(Date.now() - 60_000) })));
    const ids = (await store.unlabeled(50, PROMPT_VERSION)).map((r) => r.external_id).sort();
    expect(ids).toEqual(['ancient-never', 'recent-old-label']);
    expect(await store.unlabeledCount(PROMPT_VERSION)).toBe(2);
    // 不带版本：只要有标签就不算待打标
    expect((await store.unlabeled(50)).map((r) => r.external_id)).toEqual(['ancient-never']);
  });

  test('打标写入赛道：名单内的产品以名单为准，名单外的用模型判的，无关内容不带赛道', async () => {
    llm.handler = (_system, user) => ({ items: [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]).map((id) =>
      id === 'x:recent-old-label' ? { id, relevant: true, useful: true, brand: 'manus-cue', products: ['manus-cue'], signal_type: '产品动作', topic: 'Manus Cue 上线', track: 'general_agent', summary_zh: 's', quote: 'q' }
        : id === 'x:ancient-never' ? { id, relevant: true, useful: true, brand: 'other', products: ['wren'], signal_type: '产品动作', topic: 'Wren 发布', track: 'personal_agent', summary_zh: 's', quote: 'q' }
          : { id, relevant: false }) });
    await mod.get(LabelingService).labelPending(2);
    const rows = await store.db.query<{ external_id: string; track: string; prompt_version: string }>(`SELECT external_id, argMax(track, judged_at) AS track, argMax(prompt_version, judged_at) AS prompt_version FROM ${store.d}.labels WHERE platform = 'x' GROUP BY external_id ORDER BY external_id`);
    const by = Object.fromEntries(rows.map((r) => [r.external_id, r]));
    expect(by['recent-old-label']).toMatchObject({ track: 'personal_agent', prompt_version: PROMPT_VERSION });   // 模型说通用 Agent，名单说 Personal Agent
    expect(by['ancient-never'].track).toBe('personal_agent');
    expect(by['ancient-old-label']).toMatchObject({ track: '', prompt_version: 'enrich_v4' });                   // 没被重洗
    expect((await mod.get(LabelingService).systemPrompt())).toContain('manus-cue：Manus Cue（Personal Agent）');
  });

  test('简报按赛道摊开，名单外的新产品进新品区，要点可以引用新品的链接', async () => {
    const day = new Date(Date.now() - DAY);
    const mk = (id: string, brand: string, track: string, o: { products?: string[]; source_id?: string; signal?: string; impact?: number; role?: string } = {}) => {
      // 用户转述的那条放在 X 上并给足热度：这样它过得了动态的热点门槛，被挡下来只能是因为新产品自己的门槛
      const platform = o.role === 'user' ? 'x' : 'changelog';
      const m = mention({ platform, external_id: id, title: id, text: `t ${id}`, url: `https://example.com/${id}`, source_id: o.source_id ?? 'changelog-x', published_at: day, metrics: o.role === 'user' ? { followers: 500_000, likes: 5000 } : {} });
      return { m, l: label({ platform, external_id: id, relevant: true, useful: true, brand, products: o.products ?? [brand], signal_type: o.signal ?? '产品动作', topic: `topic ${id}`, summary_zh: `sum ${id}`, impact: o.impact ?? 6, source_role: o.role ?? 'official', track, prompt_version: PROMPT_VERSION, model: 'm' }) };
    };
    // 编码工具 8 条（量最大、分最高），其余赛道各 1～2 条；另有一个名单外的新产品被两个来源提到
    const rows = [
      ...Array.from({ length: 8 }, (_, i) => mk(`code-${i}`, ['cursor', 'codex', 'devin', 'amp', 'cline', 'zed', 'warp', 'kiro'][i], '', { impact: 9 })),
      mk('app-1', 'lovable', ''), mk('gen-1', 'manus', ''), mk('per-1', 'openclaw', ''), mk('per-2', 'manus-cue', 'general_agent'), mk('infra-1', 'mcp', ''),
      mk('new-1', 'other', 'personal_agent', { products: ['wren'], source_id: 'feed-a', impact: 6 }), mk('new-2', 'other', 'personal_agent', { products: ['Wren'], source_id: 'feed-b', impact: 5 }),
      mk('new-3', 'other', 'infra', { products: ['lovable', 'Solo-Tool'], source_id: 'feed-a', impact: 5 }),
      mk('new-4', 'other', 'infra', { products: ['hearsay-tool'], source_id: 'feed-a', impact: 9, role: 'user' }),   // 只有一个用户在转述：不算新产品
      mk('learn-1', 'industry', 'infra', { signal: '可学做法' }),
    ];
    await store.upsertMentions(rows.map((r) => r.m));
    await store.db.insert('labels', rows.map((r) => ({ ...labelRow(r.l), judged_at: new Date() })));
    const { brief } = await mod.get(DigestService).brief('daily', new Date());
    const byTrack = (t: string) => brief.events.filter((e) => e.track === t);
    for (const t of TRACKS) expect(byTrack(t).length).toBeGreaterThanOrEqual(1);          // 每条有内容的赛道都露出
    expect(byTrack('coding_agent').length).toBeLessThanOrEqual(4);                         // 量最大的赛道占不满版面
    expect(brief.events.find((e) => e.product === 'manus-cue')!.track).toBe('personal_agent');
    expect(brief.learnables[0]).toMatchObject({ track: 'infra' });
    expect(brief.events.some((e) => e.title === 'topic new-4')).toBe(true);   // 那条用户转述进得了动态（热度够），但不算新产品
    expect(brief.newcomers!.map((n) => [n.name, n.sources, n.track])).toEqual([['wren', 2, 'personal_agent'], ['Solo-Tool', 1, 'infra']]);   // 名单内的 lovable 不算新品；名字保留原文的写法
    const hl = cleanHighlights([{ text: 'Wren 发布', signal: '产品动作', url: brief.newcomers![0].url, topic_id: undefined }, { text: '编的', signal: '产品动作', url: 'https://nope.example/', topic_id: undefined }], brief);
    expect(hl[0].url).toBe(brief.newcomers![0].url);
    expect(hl[1].url).toBeUndefined();
  });

  test('首页的动态与做法：官方与报道排在用户转述前面，同档按价值分', async () => {
    const day = new Date('2026-08-15T05:00:00Z'), at = new Date('2026-08-14T10:00:00Z');   // 用一个没有别的数据的日子
    const put = async (id: string, role: string, impact: number, metrics: Record<string, number>, signal = '产品动作', brand = 'lovable') => {
      await store.upsertMentions([mention({ platform: 'x', external_id: id, text: `lovable ${id}`, url: `https://x.com/u/status/${id}`, metrics, published_at: at })]);
      await store.upsertLabels([label({ platform: 'x', external_id: id, relevant: true, useful: true, brand, signal_type: signal, topic: id, impact, source_role: role, summary_zh: id, model: 'm', prompt_version: PROMPT_VERSION })]);
    };
    await put('rank-user-loud', 'user', 5, { followers: 500_000, likes: 5000 }, '产品动作', 'bolt');   // 价值分最高，但是用户转述（换个产品：每个产品最多上 2 条）
    await put('rank-official-quiet', 'official', 2, {});
    await put('rank-media', 'media', 4, {});
    await put('rank-learn-user', 'user', 5, { followers: 500_000, likes: 5000 }, '可学做法');
    await put('rank-learn-official', 'official', 2, {}, '可学做法');
    const { brief } = await mod.get(DigestService).brief('daily', day);
    expect(brief.events.map((e) => e.title)).toEqual(['rank-media', 'rank-official-quiet', 'rank-user-loud']);
    expect(brief.events.map((e) => e.signal)).toEqual(['产品动作', '产品动作', '产品动作']);
    expect(brief.learnables.map((l) => l.title)).toEqual(['rank-learn-official', 'rank-learn-user']);
  });

  test('补齐出厂名单：只补这一批新增的；已有的（写法不同、被停用的）不重复、不重新启用；更早的出厂项被人删了不加回来', async () => {
    expect(await strategy.seedDefaults('u')).toEqual({ version: null, products: [], sources: [] });   // 新库本来就是出厂值
    const cur = await strategy.get();
    const dropP = 'openclaw', dropS = V4_SOURCES.find((s) => s.type === 'feed' && s.id.startsWith('feed-simonwillison'))!;
    const off = V4_SOURCES.find((s) => s.type === 'x_account' && s.params.handle === 'cognition')!;
    const sub = V4_SOURCES.find((s) => s.type === 'reddit_subreddit' && s.params.subreddit === 'LocalLLaMA')!;
    const blog = V4_SOURCES.find((s) => s.type === 'changelog' && s.params.url === 'https://zed.dev/blog.rss')!;
    const legacyS = DEFAULT_SOURCES.find((s) => s.type === 'x_search' && !V4_SOURCES.includes(s))!;   // 更早的出厂源：按条计费，人删掉就是不要了
    await strategy.setMany({ products: cur.products.filter((p) => p.name !== dropP && p.name !== 'bubble'),
      sources: cur.sources.filter((s) => s.id !== dropS.id && s.id !== legacyS.id).map((s) =>
        s.id === off.id ? { ...s, id: 'renamed-by-admin', enabled: false, params: { handle: '@Cognition' } }          // 同一个账号，带 @、大小写不同
          : s.id === sub.id ? { ...s, id: 'sub-by-admin', params: { subreddit: 'r/localllama' } }                       // 同一个社区，带 r/
            : s.id === blog.id ? { ...s, id: 'feed-by-admin', type: 'feed' as const, params: { url: 'http://www.zed.dev/blog.rss/' } } : s) }, 'u', '模拟线上的旧策略');
    const out = await strategy.seedDefaults('u');
    expect(out.products).toEqual([dropP]);          // bubble 是更早的出厂产品，不加回来
    expect(out.sources).toEqual([dropS.id]);        // 被删的旧出厂源不加回来；写法不同的三个都认得出是同一个
    const after = await strategy.get();
    expect(after.products.some((p) => p.name === 'bubble')).toBe(false);
    expect(after.sources.some((s) => s.id === legacyS.id)).toBe(false);
    expect(after.sources.filter((s) => sourceKey(s) === sourceKey(off))).toEqual([expect.objectContaining({ id: 'renamed-by-admin', enabled: false })]);
    expect(after.sources.filter((s) => sourceKey(s) === sourceKey(sub)).map((s) => s.id)).toEqual(['sub-by-admin']);
    expect(after.sources.filter((s) => sourceKey(s) === sourceKey(blog)).map((s) => s.id)).toEqual(['feed-by-admin']);
    expect((await strategy.versions(1))[0].reason).toContain('补齐出厂名单');
  });

  test('数据集：早于数据集的策略快照读出来全是产品情报；同一个账号在两个数据集里是两个源', async () => {
    const cur = await strategy.get();
    // 模拟线上的旧快照：信息源上没有 dataset 字段
    const legacy = { ...cur, sources: cur.sources.map(({ dataset: _drop, ...rest }) => rest) };
    const v = Number((await strategy.versions(1))[0].version) + 1;
    await store.db.insert('strategy_versions', [{ version: v, created_by: 'u', reason: '旧快照', changed_keys: ['sources'], snapshot: JSON.stringify(legacy), created_at: new Date() }]);
    (strategy as unknown as { cache?: unknown }).cache = undefined;
    const read = await strategy.get();
    expect(read.sources.length).toBe(cur.sources.length);
    expect(read.sources.every((s) => s.dataset === 'product_intel')).toBe(true);
    // 营销里加一个和产品情报官号同名的账号：补齐出厂名单不把它当成产品情报已有的那个
    const off = V4_SOURCES.find((s) => s.type === 'x_account' && s.params.handle === 'cognition')!;
    expect(sourceKey({ ...off, dataset: 'marketing_ugc' })).not.toBe(sourceKey(off));
    await strategy.setMany({ sources: [...read.sources.filter((s) => sourceKey(s) !== sourceKey(off)), { ...off, id: 'mkt-cognition', dataset: 'marketing_ugc' }] }, 'u', '营销也看 cognition');
    expect((await strategy.seedDefaults('u', [off], false)).sources).toEqual([off.id]);
  });

  test('启动时的自动补齐每个批次只做一次：之后人删掉的不会被加回来', async () => {
    const pipeline = mod.get(PipelineService);
    const cur = await strategy.get();
    await strategy.setMany({ products: cur.products.filter((p) => p.name !== 'hark') }, 'u', '线上还没有 hark');
    const first = await pipeline.seedOnce() as Record<string, { products: string[] }>;
    expect(first['2026-10'].products).toEqual(['hark']);
    await strategy.setMany({ products: (await strategy.get()).products.filter((p) => p.name !== 'hark') }, 'u', '人把 hark 删了');
    expect(await pipeline.seedOnce()).toEqual({ '2026-10': { skipped: 'already seeded' }, '2026-11-bloggers': { skipped: 'already seeded' }, '2026-12-bloggers': { skipped: 'already seeded' }, '2026-12-marketing': { skipped: 'already seeded' }, '2026-12-creators-1': { skipped: 'already seeded' }, '2026-12-opportunities': { skipped: 'already seeded' } });
    expect((await strategy.get()).products.some((p) => p.name === 'hark')).toBe(false);
  });

  test('没有赛道的产品写进来（旧页面、旧提案）按出厂值补，不落成应用生成', async () => {
    const cur = await strategy.get();
    const legacy = cur.products.map((p) => { const { track: _t, ...rest } = p; return p.name === 'cursor' ? { ...rest, tier: 'reference' } : rest; });
    await strategy.setMany({ products: legacy as never }, 'u', '旧页面保存');
    const after = new Map((await strategy.get()).products.map((p) => [p.name, p.track]));
    expect([after.get('cursor'), after.get('manus-cue'), after.get('mcp'), after.get('lovable')]).toEqual(['coding_agent', 'personal_agent', 'infra', 'app_builder']);
    // 旧提案加产品：只带 tier，没有 track
    const { next } = await strategy.preview([{ key: 'products', op: 'add', id: 'aider', value: { label: 'Aider', tier: 'reference' } }]);
    expect(next.products.find((p) => p.name === 'aider')!.track).toBe('coding_agent');
    // 写了赛道但写错的照常报错，不悄悄改成出厂值
    await expect(strategy.setMany({ products: cur.products.map((p) => (p.name === 'cursor' ? { ...p, track: 'personal' as never } : p)) }, 'u', '写错')).rejects.toThrow();
    await strategy.setMany({ products: cur.products }, 'u', '还原');
  });

  test('规则预筛的命中词：日常词当产品名的只认别名', async () => {
    const terms = await mod.get(LabelingService).terms();
    for (const t of ['today', 'poke', 'amp', 'factory', 'hark']) expect(terms).not.toContain(t);
    for (const t of ['today.ai', 'ampcode', 'lovable', 'openclaw', 'agent']) expect(terms).toContain(t);
  });
  test('输出被截断时一批里靠后的条目补判一次；仍没返回的写占位，之后可以手动补判', async () => {
    const labeling = mod.get(LabelingService);
    const ids = ['t1', 't2', 't3', 't4', 't5', 'never'].map((x) => `trunc-${x}`);
    const rows = ids.map((id) => ({ platform: 'x', external_id: id, text: `lovable ${id}`, published_at: new Date() }));
    let giveNever = false;
    const before = llm.calls.length;
    // 模拟服务商的输出上限：一次最多返回 4 条；另有一条模型始终不返回
    llm.handler = (_system, user) => ({ items: [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]).filter((id) => giveNever || id !== 'x:trunc-never').slice(0, 4)
      .map((id) => ({ id, relevant: true, useful: false, brand: 'lovable', summary_zh: 's' })) });
    const [labels, usage] = await labeling.judge(rows);
    expect(llm.calls.length - before).toBe(2);                                        // 第一次 6 条只回 4 条，剩下 2 条再送一次，只补这一次
    expect(usage).toMatchObject({ retried: 2, missed: 1 });
    expect(labels.filter((l) => l.model === 'fake').map((l) => l.external_id).sort()).toEqual(ids.slice(0, 5).sort());
    expect(labels.filter((l) => l.model === 'rule/model-missing').map((l) => l.external_id)).toEqual(['trunc-never']);
    // 占位标签落库之后，手动补判：这次模型返回了，占位被真实判断取代
    await store.upsertMentions([mention({ platform: 'x', external_id: 'trunc-never', text: 'lovable trunc-never', published_at: new Date() })]);
    const placeholder = labels.find((l) => l.external_id === 'trunc-never')!;
    await store.db.insert('labels', [{ ...labelRow(placeholder), judged_at: new Date(Date.now() - 60_000) }]);   // 早一分钟：标签时间只到秒，同一秒写两条分不出先后
    expect((await store.missedRecent()).map((r) => r.external_id)).toEqual(['trunc-never']);
    giveNever = true;
    expect(await labeling.relabelMissed()).toMatchObject({ found: 1, labeled: 1, still_missed: 0 });
    expect(await store.missedRecent()).toEqual([]);
  });
});
