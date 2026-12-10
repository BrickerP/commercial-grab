import type { TestingModule } from '@nestjs/testing';
import { PROMPT_VERSION } from '@medo-radar/shared';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { PipelineService } from '../src/tasks/pipeline.service';
import { WeeklyService, evidenceOf, weekDocId, weekRange, weekRangeOf } from '../src/weekly/weekly.service';
import { FakeLlm, coreModule, seedFixtures } from './helpers';
import { StrategyService } from '../src/strategy/strategy.service';

describe('周报统计范围', () => {
  test('上周三到本周二；周三当天就是它前面那一整周，周二还在写上上周的', () => {
    const r = (d: string) => { const { start, end } = weekRange(new Date(`${d}T08:30:00Z`)); return [start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)]; };
    expect(r('2026-11-18')).toEqual(['2026-11-11', '2026-11-18']);   // 周三
    expect(r('2026-11-24')).toEqual(['2026-11-11', '2026-11-18']);   // 周二：本周三还没到
    expect(r('2026-11-25')).toEqual(['2026-11-18', '2026-11-25']);   // 下一个周三
    expect(r('2026-11-15')).toEqual(['2026-11-04', '2026-11-11']);   // 周日
    expect(weekDocId(weekRangeOf('2026-11-11').start)).toBe('w-2026-11-11');
    expect(() => weekRangeOf('2026-11-12')).toThrow(/周三/);
    expect(() => weekRangeOf('not-a-date')).toThrow();
  });

  test('从数据里收集链接与原话，供入库前检查', () => {
    const { urls, quotes } = evidenceOf({ a: [{ url: 'https://a.com/1', quote: 'q1', quote_zh: '译 1', other: 'x' }], b: { url: 'ftp://no', text: 't' } });
    expect([...urls]).toEqual(['https://a.com/1']);
    expect(quotes).toEqual(['q1', '译 1', 't']);
  });
});

describe('周报生成与改稿', () => {
  let mod: TestingModule;
  let weekly: WeeklyService, store: StoreService, db: ClickHouseService;
  const good = (title = 'T') => ({
    title, headline: '本周 Cursor 把默认模型换成 Opus 5.5',
    body_html: `<section class="wk-lead"><p class="wk-headline">本周 Cursor 把默认模型换成 Opus 5.5</p><p>展开。</p></section>
      <section class="wk-sec"><h2>竞品动作</h2><article class="wk-item"><h3><span class="wk-tag">Coding Agent</span>Cursor 换默认模型</h3><p>Cursor 发布 3.0，默认模型换成 Opus 5.5。<script>alert(1)</script></p>
        <p class="wk-src">来源：<a href="https://cursor.com/changelog/3-0">更新日志</a>，<a href="https://made-up.example/x">编的链接</a></p></article></section>
      <section class="wk-sec"><h2>博主观点</h2><p>歸藏称 GPT 6.2 astra 不太行。<a href="https://x.com/op7418/status/7001">原帖</a></p></section>
      <section class="wk-sec"><h2>用户在抱怨什么</h2><blockquote class="wk-quote"><p>改几轮额度就见底，提示词没执行也照扣</p><p class="wk-who">— 用户 · Reddit</p></blockquote>
        <blockquote class="wk-quote"><p>这是模型自己编出来的一句话，原文里根本没有</p></blockquote></section>`,
  });
  const llm = new FakeLlm(() => good());
  beforeAll(async () => {
    mod = await coreModule('radar_test_weekly', llm);
    weekly = mod.get(WeeklyService); store = mod.get(StoreService); db = mod.get(ClickHouseService);
    await seedFixtures(mod.get(StrategyService), false);    // 博主名单（固定信源里的 x_blogger-op7418）
    const at = new Date('2026-11-13T10:00:00Z');   // 11-11 ～ 11-17 这一周里
    const lab = (id: string, o: Record<string, unknown>) => label({ platform: 'x', external_id: id, relevant: true, useful: true, model: 'm', prompt_version: PROMPT_VERSION, ...o });
    await store.upsertMentions([
      { ...mention({ platform: 'x', external_id: 'w1', kind: 'official', author: 'cursor_ai', text: 'Cursor 3.0', url: 'https://cursor.com/changelog/3-0', published_at: at }), source_id: 'x_account-cursor_ai' },
      { ...mention({ platform: 'x', external_id: '7001', kind: 'mention', author: 'op7418', text: 'GPT 6.2 astra 不太行', url: 'https://x.com/op7418/status/7001', metrics: { likes: 300, views: 40000, followers: 90000 }, published_at: at }), source_id: 'x_blogger-op7418' },
      mention({ platform: 'reddit', external_id: 'c1', author: 'u1', text: 'credits gone', url: 'https://reddit.com/r/lovable/c1', published_at: at }),
      mention({ platform: 'reddit', external_id: 'c2', author: 'u2', text: 'credits gone again', url: 'https://reddit.com/r/lovable/c2', published_at: at }),
      mention({ platform: 'x', external_id: 'old', text: '上一周的内容', url: 'https://x.com/o/status/old', published_at: new Date('2026-11-05T10:00:00Z') }),
    ]);
    await store.upsertLabels([
      lab('w1', { brand: 'cursor', signal_type: '产品动作', topic: 'Cursor 3.0 默认模型换成 Opus 5.5', summary_zh: 'Cursor 发布 3.0，默认模型换成 Opus 5.5', source_role: 'official', impact: 7, track: 'coding_agent' }),
      lab('7001', { brand: 'other', signal_type: '用户正反馈', summary_zh: '歸藏认为 GPT 6.2 astra 表现不行', quote: 'GPT 6.2 astra 不太行', source_role: 'media', impact: 6 }),
      lab('c1', { platform: 'reddit', brand: 'lovable', signal_type: '用户卡点', topic: '额度消耗太快', quote: '改几轮额度就见底，提示词没执行也照扣', quote_zh: '改几轮额度就见底，提示词没执行也照扣', source_role: 'user', impact: 5, track: 'app_builder' }),
      lab('c2', { platform: 'reddit', brand: 'lovable', signal_type: '用户卡点', topic: '额度消耗太快', quote: 'credits are gone after two prompts', quote_zh: '两条提示词额度就没了', source_role: 'user', impact: 5, track: 'app_builder' }),
    ]);
    await db.insert('topics', [{ topic_id: 'tp1', kind: '用户卡点', title: '额度消耗太快', title_override: '', description: '额度见底', status: '待评估', status_reason: '', merged_into: '', mention_count: 2, author_count: 2, products: ['lovable'], platforms: ['reddit'],
      first_seen: new Date('2026-11-13T10:00:00Z'), last_seen: new Date('2026-11-13T10:00:00Z'), sample_ids: [], daily: '[]', new_7d: 2, prev_7d: 0, updated_by: 't', updated_at: new Date() }]);
    await db.insert('topic_assignments', ['c1', 'c2'].map((id) => ({ platform: 'reddit', external_id: id, topic_id: 'tp1', kind: '用户卡点', assigned_by: 't', assigned_at: new Date() })));

  });
  afterAll(async () => { await mod.close(); });

  test('数据：竞品动作不含博主的帖子，博主单列，卡点带原话，只算这一周', async () => {
    const data = await weekly.weekData(weekRangeOf('2026-11-11'));
    const d = data as unknown as { period: { label: string }; counts: { relevant: number }; competitor: { events: { url: string }[] }; bloggers: { handle: string; group: string; posts: { url: string }[] }[]; complaints: { title: string; people: number; quotes: { quote: string }[] }[] };
    expect(d.period.label).toBe('11 月 11 日 ～ 11 月 17 日');
    expect(d.counts.relevant).toBe(4);   // 上一周那条不算
    expect(d.competitor.events.map((e) => e.url)).toEqual(['https://cursor.com/changelog/3-0']);
    expect(d.bloggers).toEqual([expect.objectContaining({ handle: 'op7418', name: '歸藏', group: '中文博主' })]);
    expect(d.bloggers[0].posts.map((p) => p.url)).toEqual(['https://x.com/op7418/status/7001']);
    expect(d.complaints).toHaveLength(1);
    expect(d.complaints[0]).toMatchObject({ title: '额度消耗太快', people: 2 });
    expect(d.complaints[0].quotes.map((q) => q.quote)).toEqual(expect.arrayContaining(['改几轮额度就见底，提示词没执行也照扣']));
  });

  test('生成：正文清理（脚本、编的链接、编的引用）、存成第 1 版、重复生成跳过、force 出第 2 版', async () => {
    const out = await weekly.build({ weekStart: '2026-11-11', by: 'system' });
    expect(out).toMatchObject({ doc_id: 'w-2026-11-11', version: 1 });
    expect(llm.calls[llm.calls.length - 1].system).toContain('雷达周报');   // 用的是周报提示词
    const doc = (await weekly.get('w-2026-11-11'))!;
    expect(doc).toMatchObject({ kind: 'weekly', period_start: '2026-11-11', period_end: '2026-11-17', version: 1, built_by: 'system' });
    expect(doc.body_html).toContain('https://cursor.com/changelog/3-0');
    expect(doc.body_html).toContain('https://x.com/op7418/status/7001');
    expect(doc.body_html).not.toMatch(/<script|made-up\.example|自己编出来/);
    expect(doc.body_html).toContain('改几轮额度就见底');
    expect(doc.note).toContain('去掉 1 个输入里没有的链接');
    expect(doc.note).toContain('删掉 1 段找不到出处的引用');
    expect(JSON.parse(doc.data).complaints[0].quotes.length).toBeGreaterThan(0);

    expect(await weekly.build({ weekStart: '2026-11-11' })).toMatchObject({ skipped: 'exists' });
    expect(await weekly.build({ weekStart: '2026-11-11', force: true, by: 'u' })).toMatchObject({ version: 2 });
    expect((await weekly.list()).map((m) => [m.doc_id, m.version])).toEqual([['w-2026-11-11', 2]]);
    expect((await weekly.versions('w-2026-11-11')).map((m) => m.version)).toEqual([2, 1]);
  });

  test('没有数据的一周不生成', async () => {
    expect(await weekly.build({ weekStart: '2026-01-07' })).toMatchObject({ skipped: 'no data' });
  });

  test('改稿：存成新版本、旧版本留着、正文同样清理；不存在的周报报错', async () => {
    const meta = await weekly.saveEdit('w-2026-11-11', { body_html: '<section class="wk-sec"><h2>竞品动作</h2><p onclick="x()">改过的正文，加一个<a href="https://new.example/a">新链接</a>，足够长的一段文字。</p></section>', headline: '改过的一句话', note: '重写竞品动作' }, 'zhangbaolin');
    expect(meta).toMatchObject({ version: 3, built_by: 'zhangbaolin', note: '重写竞品动作', headline: '改过的一句话' });
    const latest = (await weekly.get('w-2026-11-11'))!;
    expect(latest.body_html).toContain('改过的正文');
    expect(latest.body_html).toContain('https://new.example/a');   // 改稿人可以加链接
    expect(latest.body_html).not.toContain('onclick');
    expect((await weekly.get('w-2026-11-11', 1))!.body_html).toContain('Cursor 发布 3.0');
    await expect(weekly.saveEdit('w-2099-01-01', { body_html: '<p>x</p>'.repeat(10), note: '' }, 'u')).rejects.toThrow('没有这份周报');
  });

  test('汇总：至少两周才生成，读各周存下的数据', async () => {
    expect(await weekly.buildSummary()).toMatchObject({ skipped: 'not enough weeks' });
    const mk = (date: string) => mention({ platform: 'x', external_id: `s-${date}`, url: `https://x.com/z/status/${date}`, text: 'x', published_at: new Date(`${date}T10:00:00Z`) });
    await store.upsertMentions([mk('2026-11-06')]);
    await store.upsertLabels([label({ platform: 'x', external_id: 's-2026-11-06', relevant: true, useful: true, brand: 'lovable', signal_type: '产品动作', summary_zh: 'Lovable 上新', source_role: 'official', model: 'm', prompt_version: PROMPT_VERSION })]);
    expect(await weekly.build({ weekStart: '2026-11-04' })).toMatchObject({ doc_id: 'w-2026-11-04', version: 1 });
    const out = await weekly.buildSummary();
    expect(out).toMatchObject({ doc_id: 's-2026-11-17', version: 1 });
    const s = (await weekly.get('s-2026-11-17'))!;
    expect(s).toMatchObject({ kind: 'summary', period_start: '2026-11-04', period_end: '2026-11-17' });
    expect((JSON.parse(s.data).weeks as unknown[]).length).toBe(2);
    expect((await weekly.list()).map((m) => m.doc_id)).toEqual(['w-2026-11-11', 's-2026-11-17', 'w-2026-11-04']);   // 截止日倒序；同一截止日周报排在汇总前
  });
});
