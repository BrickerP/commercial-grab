import type { TestingModule } from '@nestjs/testing';
import { PROMPT_VERSION } from '@medo-radar/shared';
import { LabelingService } from '../src/labeling/labeling.service';
import { RELABEL_DAYS, StoreService } from '../src/mentions/store.service';
import { label, labelRow, mention } from '../src/mentions/types';
import { WIZSTAR_SOURCES } from '../src/strategy/defaults';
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

  test('打标写入赛道：名单内的产品落在它挂的赛道里，名单外的用模型判的，无关内容不带赛道', async () => {
    llm.handler = (_system, user) => ({ items: (JSON.parse(user) as { id: string; text: string }[]).map(({ id, text }) =>
      text === 'a' ? { id, relevant: true, useful: true, brand: 'heygen', products: ['heygen'], signal_type: '产品动作', topic: 'HeyGen 上线', track: 'live_avatar', summary_zh: 's', quote: 'q' }
        : text === 'c' ? { id, relevant: true, useful: true, brand: 'other', products: ['mira'], signal_type: '新品发布', topic: 'Mira 发布', track: 'realtime_avatar', summary_zh: 's', quote: 'q' }
          : { id, relevant: false }) });
    await mod.get(LabelingService).labelPending(2);
    const rows = await store.db.query<{ external_id: string; track: string; prompt_version: string }>(`SELECT external_id, argMax(track, judged_at) AS track, argMax(prompt_version, judged_at) AS prompt_version FROM ${store.d}.labels WHERE platform = 'x' GROUP BY external_id ORDER BY external_id`);
    const by = Object.fromEntries(rows.map((r) => [r.external_id, r]));
    expect(by['recent-old-label']).toMatchObject({ track: 'avatar_video', prompt_version: PROMPT_VERSION });   // 模型说数字人直播，HeyGen 没挂这条赛道：回到主赛道
    expect(by['ancient-never'].track).toBe('realtime_avatar');
    expect(by['ancient-old-label']).toMatchObject({ track: '', prompt_version: 'enrich_v4' });                   // 没被重洗
    const prompt = await mod.get(LabelingService).systemPrompt();
    expect(prompt).toContain('heygen：HeyGen / LiveAvatar（固定竞品；数字人视频、数字人实时互动）');
    expect(prompt).toContain('wizstar：Wizstar（Wizstar 自家；');
    expect(prompt).toContain('soul-machines：Soul Machines（扩展监控；数字人实时互动）');
  });

  test('补齐出厂名单：只补这一批新增的；已有的（写法不同、被停用的）不重复、不重新启用；更早的出厂源被人删了不加回来', async () => {
    expect(await strategy.seedDefaults('u')).toEqual({ version: null, products: [], sources: [] });   // 新库本来就是出厂值
    const cur = await strategy.get();
    const dropP = 'pika', dropS = WIZSTAR_SOURCES.find((s) => s.type === 'feed' && s.params.url.includes('google-deepmind/rss'))!;
    const off = WIZSTAR_SOURCES.find((s) => s.type === 'x_account' && s.params.handle === 'HeyGen_Official')!;
    const sub = WIZSTAR_SOURCES.find((s) => s.type === 'reddit_subreddit' && s.params.subreddit === 'aivideo')!;
    const blog = WIZSTAR_SOURCES.find((s) => s.type === 'changelog' && s.params.url === 'https://www.synthesia.io/blog')!;
    await strategy.setMany({ products: cur.products.filter((p) => p.name !== dropP),
      sources: cur.sources.filter((s) => s.id !== dropS.id).map((s) =>
        s.id === off.id ? { ...s, id: 'renamed-by-admin', enabled: false, params: { handle: '@heygen_official' } }
          : s.id === sub.id ? { ...s, id: 'sub-by-admin', params: { subreddit: 'r/AIVideo' } }
            : s.id === blog.id ? { ...s, id: 'feed-by-admin', type: 'feed' as const, params: { url: 'http://synthesia.io/blog/' } } : s) }, 'u', '模拟线上的旧策略');
    const out = await strategy.seedDefaults('u');
    expect(out.products).toEqual([dropP]);
    expect(out.sources).toEqual([dropS.id]);
    const after = await strategy.get();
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
    // 线索里加一个和产品情报官号同名的账号：补齐出厂名单不把它当成产品情报已有的那个
    const off = WIZSTAR_SOURCES.find((s) => s.type === 'x_account' && s.params.handle === 'HeyGen_Official')!;
    expect(sourceKey({ ...off, dataset: 'leads' })).not.toBe(sourceKey(off));
    await strategy.setMany({ sources: [...read.sources.filter((s) => sourceKey(s) !== sourceKey(off)), { ...off, id: 'lead-heygen', dataset: 'leads' }] }, 'u', '线索也看 HeyGen');
    expect((await strategy.seedDefaults('u', [off], false)).sources).toEqual([off.id]);
  });

  test('启动时的自动补齐每个批次只做一次：之后人删掉的不会被加回来', async () => {
    const pipeline = mod.get(PipelineService);
    const cur = await strategy.get();
    await strategy.setMany({ products: cur.products.filter((p) => p.name !== 'flova') }, 'u', '线上还没有 flova');
    const first = await pipeline.seedOnce() as Record<string, { products: string[] }>;
    expect(first['2026-12-wizstar'].products).toEqual(['flova']);
    await strategy.setMany({ products: (await strategy.get()).products.filter((p) => p.name !== 'flova') }, 'u', '人把 flova 删了');
    expect(await pipeline.seedOnce()).toMatchObject({ '2026-12-wizstar': { skipped: 'already seeded' } });
    expect((await strategy.get()).products.some((p) => p.name === 'flova')).toBe(false);
  });

  test('没有主赛道的产品写进来（旧页面、旧提案）取全部赛道的第一条，都没有的归其他虚拟人', async () => {
    const cur = await strategy.get();
    const legacy = cur.products.map((p) => { const { track: _t, ...rest } = p; return rest; });
    await strategy.setMany({ products: legacy as never }, 'u', '旧页面保存');
    const after = new Map((await strategy.get()).products.map((p) => [p.name, p.track]));
    expect([after.get('heygen'), after.get('tavus'), after.get('kling'), after.get('iriam')]).toEqual(['avatar_video', 'realtime_avatar', 'video_gen', 'other_virtual']);
    // 提案加产品：只带全部赛道的取第一条；什么都没带的归其他虚拟人、档位记扩展监控
    const { next } = await strategy.preview([{ key: 'products', op: 'add', id: 'mira', value: { label: 'Mira', tracks: ['realtime_avatar', 'avatar_video'] } }, { key: 'products', op: 'add', id: 'blank', value: { label: 'Blank' } }]);
    expect(next.products.find((p) => p.name === 'mira')).toMatchObject({ track: 'realtime_avatar', tracks: ['realtime_avatar', 'avatar_video'], tier: 'extended' });
    expect(next.products.find((p) => p.name === 'blank')).toMatchObject({ track: 'other_virtual', tracks: ['other_virtual'] });
    // 写了赛道但写错的照常报错，不悄悄改成默认值
    await expect(strategy.setMany({ products: cur.products.map((p) => (p.name === 'heygen' ? { ...p, track: 'app_builder' as never } : p)) }, 'u', '写错')).rejects.toThrow();
    await strategy.setMany({ products: cur.products }, 'u', '还原');
  });

  test('规则预筛的命中词：日常词当产品名的只认别名', async () => {
    const terms = await mod.get(LabelingService).terms();
    for (const t of ['runway', 'kling', 'sora', 'captions', 'luma']) expect(terms).not.toContain(t);
    for (const t of ['runwayml', 'klingai', 'openai sora', 'heygen', 'wizstar', '百度一镜', 'ai avatar', 'digital human']) expect(terms).toContain(t);
  });
  test('输出被截断时一批里靠后的条目补判一次；仍没返回的写占位，之后可以手动补判', async () => {
    const labeling = mod.get(LabelingService);
    const ids = ['t1', 't2', 't3', 't4', 't5', 'never'].map((x) => `trunc-${x}`);
    const rows = ids.map((id) => ({ platform: 'x', external_id: id, text: `heygen ${id}`, published_at: new Date() }));
    let giveNever = false;
    const before = llm.calls.length;
    // 模拟服务商的输出上限：一次最多返回 4 条；另有一条模型始终不返回
    llm.handler = (_system, user) => ({ items: (JSON.parse(user) as { id: string; text: string }[])
      .filter(({ text }) => giveNever || text !== 'heygen trunc-never').slice(0, 4)
      .map(({ id }) => ({ id, relevant: true, useful: false, brand: 'heygen', summary_zh: 's' })) });
    const [labels, usage] = await labeling.judge(rows);
    expect(llm.calls.length - before).toBe(2);                                        // 第一次 6 条只回 4 条，剩下 2 条再送一次，只补这一次
    expect(usage).toMatchObject({ retried: 2, missed: 1 });
    expect(labels.filter((l) => l.model === 'fake').map((l) => l.external_id).sort()).toEqual(ids.slice(0, 5).sort());
    expect(labels.filter((l) => l.model === 'rule/model-missing').map((l) => l.external_id)).toEqual(['trunc-never']);
    // 占位标签落库之后，手动补判：这次模型返回了，占位被真实判断取代
    await store.upsertMentions([mention({ platform: 'x', external_id: 'trunc-never', text: 'heygen trunc-never', published_at: new Date() })]);
    const placeholder = labels.find((l) => l.external_id === 'trunc-never')!;
    expect(placeholder).toMatchObject({ summary_zh: '', rule_reason: '模型未返回该条' });
    await store.db.insert('labels', [{ ...labelRow(placeholder), judged_at: new Date(Date.now() - 60_000) }]);   // 早一分钟：标签时间只到秒，同一秒写两条分不出先后
    expect((await store.missedRecent()).map((r) => r.external_id)).toEqual(['trunc-never']);
    giveNever = true;
    expect(await labeling.relabelMissed()).toMatchObject({ found: 1, labeled: 1, still_missed: 0 });
    expect(await store.missedRecent()).toEqual([]);
  });
});
