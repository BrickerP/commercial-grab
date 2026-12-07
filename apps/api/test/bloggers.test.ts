import type { TestingModule } from '@nestjs/testing';
import { BLOGGER_ID_PREFIX, autoApplyRule, isBloggerSource, type AutoApplyCtx, type Source } from '@medo-radar/shared';
import { BLOGGERS, BLOGGERS_2, BLOGGER_SOURCES, BLOGGER_SOURCES_2, DEFAULT_SOURCES, OFFICIAL_X_2, SEED_BATCHES } from '../src/strategy/defaults';
import { StrategyService, sourceKey } from '../src/strategy/strategy.service';
import { isOfficialSource, packItems } from '../src/labeling/labeling.service';
import { allocate, type PaidSource } from '../src/sources/source-rules';
import { PipelineService } from '../src/tasks/pipeline.service';
import { XService } from '../src/collectors/x.service';
import type { Row } from '../src/clickhouse/clickhouse.service';
import { StoreService } from '../src/mentions/store.service';
import { FakeGlasser, FakeLlm, anyapi, coreModule } from './helpers';

describe('行业博主', () => {
  test('名单：id 以 x_blogger- 开头、账号不重复、和已有官号不冲突、全部走 X 账号抓取', () => {
    expect(BLOGGER_SOURCES).toHaveLength(BLOGGERS.length);
    expect(new Set(BLOGGER_SOURCES.map((s) => s.id)).size).toBe(BLOGGERS.length);
    expect(BLOGGER_SOURCES.every((s) => s.id.startsWith(BLOGGER_ID_PREFIX) && s.type === 'x_account' && s.product === '' && s.params.kind === 'blogger' && s.params.handle)).toBe(true);
    const official = new Set(DEFAULT_SOURCES.map(sourceKey));
    expect(BLOGGER_SOURCES.filter((s) => official.has(sourceKey(s)))).toEqual([]);
    // 你点名的三位：宝玉、向阳乔木、歸藏
    for (const h of ['dotey', 'vista8', 'op7418']) expect(BLOGGER_SOURCES.map((s) => s.params.handle)).toContain(h);
  });

  test('第二批：同样的博主口径，和第一批、已有官号都不重复；新加的竞品官号是官方来源且各有产品', () => {
    expect(BLOGGER_SOURCES_2).toHaveLength(BLOGGERS_2.length);
    expect(BLOGGER_SOURCES_2.every((s) => s.id.startsWith(BLOGGER_ID_PREFIX) && s.type === 'x_account' && s.product === '' && s.params.kind === 'blogger')).toBe(true);
    const ids = [...BLOGGER_SOURCES, ...BLOGGER_SOURCES_2].map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    const handles = [...BLOGGER_SOURCES, ...BLOGGER_SOURCES_2].map((s) => String(s.params.handle).toLowerCase());
    expect(new Set(handles).size).toBe(handles.length);
    const official = new Set(DEFAULT_SOURCES.map(sourceKey));
    expect(BLOGGER_SOURCES_2.filter((s) => official.has(sourceKey(s)))).toEqual([]);
    expect(OFFICIAL_X_2.filter((s) => official.has(sourceKey(s)))).toEqual([]);
    expect(OFFICIAL_X_2.every((s) => s.id.startsWith('x_account-') && s.product && !isBloggerSource(s))).toBe(true);
    // 关停中的 Anything 不进任何名单
    const all = SEED_BATCHES.flatMap((b) => b.sources).map((s) => String(s.params.handle ?? '').toLowerCase());
    expect(all).not.toContain('anything');
  });

  test('博主不是官方来源：打标认官方看 id 前缀，x_blogger- 不能落进 x_account-', () => {
    expect(isOfficialSource({ platform: 'x', source_id: 'x_account-claudeai' })).toBe(true);
    expect(isOfficialSource({ platform: 'x', source_id: 'x_blogger-dotey' })).toBe(false);
    const rows = [{ platform: 'x', external_id: '1', source_id: 'x_blogger-dotey', author: 'dotey', text: 'hi', kind: 'mention' }, { platform: 'x', external_id: '2', source_id: 'x_account-claudeai', text: 'hi' }];
    expect(JSON.parse(packItems(rows)).map((x: { source: string }) => x.source)).toEqual(['blogger', 'official']);
  });

  test('预算分配：博主成本再高也不降频、不停抓；也不拉高「同类中位数」', () => {
    const src = (id: string, o: Partial<PaidSource> = {}): PaidSource => ({ id, pool: 'glasser', own: false, unitPrice: 0.0015, minBatch: 5, perItemBilling: true, itemsPerDay: 5, labeled: 100, useful: 30, cost: 0.3, manualCap: 0, failed: false, ...o });
    const today = '2026-11-18';
    const list = [src('a'), src('b'), src('c'), src('x_blogger-slow', { pinned: true, useful: 1, cost: 5, slowSince: '2026-10-01' })];
    const a = allocate(list, { glasser: 10 }, today);
    expect(a['x_blogger-slow'].quota).toBeGreaterThan(0);
    expect(a['x_blogger-slow'].cadence_days).toBe(1);
    expect(a['x_blogger-slow'].slow_since).toBe('');
    const plain = allocate([...list.slice(0, 3), { ...list[3], pinned: false }], { glasser: 10 }, today);
    expect(plain['x_blogger-slow'].quota).toBe(0);   // 不 pin 的同样数据，按老规则是停抓
  });

  test('复盘 Agent 不能自动停博主源', () => {
    const blogger: Source = { ...BLOGGER_SOURCES[0] };
    const ctx = { sources: { [blogger.id]: blogger }, ownProducts: ['medo'], budget: { monthSpendUsd: 1, monthlyCapUsd: 45 }, stats: { [blogger.id]: { labeled: 100, useful: 0 } }, clauseStats: {} } as unknown as AutoApplyCtx;
    expect(autoApplyRule([{ key: 'sources', op: 'update', id: blogger.id, field: 'enabled', value: false }], ctx)).toBeNull();
  });

  describe('补齐', () => {
    let mod: TestingModule;
    beforeAll(async () => { mod = await coreModule('radar_test_bloggers', new FakeLlm(() => ({ items: [] }))); });
    afterAll(async () => { await mod.close(); });
    test('启动补齐加入博主名单，只补一次；人删掉的不再加回', async () => {
      const strategy = mod.get(StrategyService), pipeline = mod.get(PipelineService);
      expect((await strategy.get()).sources.some((s) => isBloggerSource(s))).toBe(false);
      await pipeline.seedOnce();
      const added = (await strategy.get()).sources.filter(isBloggerSource);
      expect(added.map((s) => s.id).sort()).toEqual([...BLOGGER_SOURCES, ...BLOGGER_SOURCES_2].map((s) => s.id).sort());
      await strategy.setMany({ sources: (await strategy.get()).sources.filter((s) => s.id !== 'x_blogger-levelsio') }, 'u', '人删了一位');
      await pipeline.seedOnce();
      expect((await strategy.get()).sources.some((s) => s.id === 'x_blogger-levelsio')).toBe(false);
    });

    test('经 Glasser 抓博主：第一次回看 7 天、kind 是 mention、source_id 是博主源；官号回看 2 天、kind 是 official', async () => {
      const strategy = mod.get(StrategyService), x = mod.get(XService), store = mod.get(StoreService);
      const dotey = (await strategy.sources('product_intel', false)).find((s) => s.id === 'x_blogger-dotey')!;
      const claude = (await strategy.sources('product_intel', false)).find((s) => s.name === 'X 官号 @claudeai')!;
      const now = new Date('2026-11-18T01:00:00Z');
      const daysAgo = (d: number) => Math.floor((now.getTime() - d * 86400_000) / 1000);
      const tw = (id: string, handle: string, d: number) => ({ id, text: `post ${id}`, authorHandle: handle, authorId: 'u-' + handle, createdUtc: daysAgo(d), isReply: false, likes: 1 });
      const api = new FakeGlasser((_p, _e, input) => anyapi({ tweets: input.handle === 'dotey' ? [tw('9001', 'dotey', 1), tw('9003', 'dotey', 6)] : [tw('9002', 'claudeai', 1), tw('9004', 'claudeai', 6)] }));
      await x.runSources([dotey, claude], api, {}, now);
      const rows = await store.db.query<Row>(`SELECT external_id, source_id, kind FROM ${store.d}.mentions WHERE platform = 'x' ORDER BY external_id`);
      expect(rows).toEqual([{ external_id: '9001', source_id: 'x_blogger-dotey', kind: 'mention' }, { external_id: '9002', source_id: claude.id, kind: 'official' },
        { external_id: '9003', source_id: 'x_blogger-dotey', kind: 'mention' }]);   // 官号 6 天前的帖子不在 2 天回看里
    });
  });
});
