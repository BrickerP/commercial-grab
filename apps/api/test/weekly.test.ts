import type { TestingModule } from '@nestjs/testing';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { bjDate } from '../src/tasks/schedule';
import { WeeklyService, conversionOf, evidenceOf, weekDocId, weekRange, weekRangeOf } from '../src/weekly/weekly.service';
import { FakeLlm, coreModule } from './helpers';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';

describe('周报统计范围', () => {
  test('上周一到本周日（北京时间）；周一 00:00 起算新的一周，周日深夜还在写上上周', () => {
    const r = (iso: string) => { const { start, end } = weekRange(new Date(iso)); return [bjDate(start), bjDate(end)]; };
    expect(r('2026-11-16T01:00:00Z')).toEqual(['2026-11-09', '2026-11-16']);   // 周一 09:00
    expect(r('2026-11-15T16:00:00Z')).toEqual(['2026-11-09', '2026-11-16']);   // 周一 00:00
    expect(r('2026-11-15T15:59:00Z')).toEqual(['2026-11-02', '2026-11-09']);   // 周日 23:59
    expect(r('2026-11-18T08:30:00Z')).toEqual(['2026-11-09', '2026-11-16']);   // 周三
    expect(weekRangeOf('2026-11-09').start.toISOString()).toBe('2026-11-08T16:00:00.000Z');
    expect(weekDocId(weekRangeOf('2026-11-09').start)).toBe('w-2026-11-09');
    expect(() => weekRangeOf('2026-11-11')).toThrow(/周一/);
    expect(() => weekRangeOf('not-a-date')).toThrow();
  });

  test('从数据里收集链接与原话，供入库前检查', () => {
    const { urls, quotes } = evidenceOf({ a: [{ url: 'https://a.com/1', quote: 'q1', quote_zh: '译 1', other: 'x' }], b: { url: 'ftp://no', reason: 't' }, c: { urls: ['https://b.com/2'] } });
    expect([...urls]).toEqual(['https://a.com/1', 'https://b.com/2']);
    expect(quotes).toEqual(['q1', '译 1', 't']);
  });

  test('线索转化：每项按去重的线索数算，按人分开算；流水线写的不算人的动作', () => {
    const e = (lead_id: string, action: string, to_status: string, actor: string) => ({ lead_id, action, to_status, actor });
    const { total, by_person } = conversionOf([
      e('L1', 'claim', '', 'alice'), e('L1', 'status', '已建联', 'alice'), e('L1', 'status', '已建联', 'alice'),
      e('L1', 'status', '已回复', 'bob'), e('L2', 'status', '已邀请体验', 'bob'), e('L2', 'status', '已体验', 'bob'), e('L2', 'status', '已加入私域', 'bob'),
      e('L3', 'status', '已约 Demo', 'alice'), e('L3', 'status', '无效', 'bob'), e('L1', 'claim', '', 'bob'),
      e('L4', 'judge', '待跟进', 'system'), e('L4', 'status', '已建联', 'system'), e('L4', 'status', '待跟进', 'alice'),
    ]);
    expect(total).toEqual({ claim: 1, contact: 2, reply: 1, demo: 1, trial: 1, private: 1, invalid: 1 });
    expect(by_person).toEqual([
      { actor: 'bob', claim: 1, contact: 1, reply: 1, demo: 0, trial: 1, private: 1, invalid: 1 },
      { actor: 'alice', claim: 1, contact: 1, reply: 0, demo: 1, trial: 0, private: 0, invalid: 0 },
    ]);
  });
});

describe('周报生成与改稿', () => {
  let mod: TestingModule;
  let weekly: WeeklyService, db: ClickHouseService;
  const good = () => ({
    title: 'Wizstar 雷达周报 · 11 月 9 日 ～ 11 月 15 日', headline: '本周新进 1 条 B 端优先线索',
    body_html: `<section class="wk-lead"><p class="wk-headline">本周新进 1 条 B 端优先线索</p><p>展开。</p></section>
      <section class="wk-sec"><h2>一周趋势</h2><p>新进优先线索 Acme 直播间，做跨境带货。<script>alert(1)</script><a href="https://acme.example/live">来源</a>，<a href="https://made-up.example/x">编的链接</a></p></section>
      <section class="wk-sec"><h2>线索转化</h2><p>领取 1、建联 1、回复 1，转无效 1 条（不是目标用户）。</p></section>
      <section class="wk-sec"><h2>团队采纳</h2><p>采纳 1 张卡片：理由是用户反复提到口播成本。</p></section>`,
    markdown: '# Wizstar 雷达周报\n\n- 新进优先线索 [Acme](https://acme.example/live)\n- 这条是 [编的](https://made-up.example/md)\n',
  });
  const llm = new FakeLlm(() => good());
  beforeAll(async () => {
    mod = await coreModule('radar_test_weekly', llm);
    weekly = mod.get(WeeklyService); db = mod.get(ClickHouseService);
    const at = (s: string) => new Date(s);
    const lead = (lead_id: string, o: Record<string, unknown>) => ({ lead_id, kind: 'company', user_type: 'b2b', name: lead_id, country: 'US', track: 'live_commerce', queue: 'priority', reason: '跨境直播带货，人手不够',
      status: '待跟进', merged_into: '', suppressed: 0, first_seen: at('2026-11-10T02:00:00Z'), last_signal_at: at('2026-11-10T02:00:00Z'), updated_at: at('2026-11-10T02:00:00Z'), ...o });
    await db.insert('leads', [
      lead('Acme', {}),
      lead('Solo', { kind: 'person', user_type: 'individual', queue: 'none' }),
      lead('Prev', { queue: 'nurture', first_seen: at('2026-11-04T02:00:00Z') }),                  // 上一周
      lead('Merged', { merged_into: 'Acme' }),
      lead('Late', { first_seen: at('2026-11-15T16:00:00Z') }),                                     // 下周一 00:00（北京），算下一周
    ]);
    await db.insert('lead_evidence', [{ lead_id: 'Acme', kind: '帖子', signal: '需求', url: 'https://acme.example/live', url_hash: 'h1', excerpt: 'we need more hosts', irrelevant: 0, updated_at: at('2026-11-10T02:00:00Z') }]);
    const store = mod.get(StoreService);
    const ids = ['one','official','filtered','deleted'];
    await store.upsertMentions(ids.map((external_id) => mention({
      platform:'x',external_id,published_at:at('2026-11-10T02:00:00Z'),author:'name-not-for-model',
      url:'https://x.com/alias/status/' + external_id,text:external_id === 'deleted' ? '[deleted]' : 'Wizstar clips',
    })));
    await store.upsertLabels(ids.map((external_id) => label({
      platform:'x',external_id,signal_type:'提及 Wizstar',source_role:'user',relevant:true,
      summary_zh:'录制商品介绍，回复 @test_handle clips@example.org',model:'m',prompt_version:'test',
    })));
    await db.insert('label_overrides',[
      {external_id:'official',field:'source_role',value:'official'},
      {external_id:'filtered',field:'relevant',value:'0'},
    ].map((r) => ({...r,platform:'x',updated_by:'test',updated_at:new Date()})));
    const ev = (lead_id: string, action: string, to_status: string, actor: string, when: string, invalid_reason = '') => ({ lead_id, action, from_status: '', to_status, invalid_reason, note: '', actor, at: at(when) });
    await db.insert('lead_events', [
      ev('Acme', 'judge', '待跟进', 'system', '2026-11-10T02:00:00Z'),
      ev('Acme', 'claim', '', 'alice@x.com', '2026-11-10T03:00:00Z'),
      ev('Acme', 'status', '已建联', 'alice@x.com', '2026-11-11T03:00:00Z'),
      ev('Acme', 'status', '已回复', 'alice@x.com', '2026-11-12T03:00:00Z'),
      ev('Solo', 'status', '无效', 'bob@x.com', '2026-11-12T03:00:00Z', '不是目标用户'),
      ev('Prev', 'claim', '', 'bob@x.com', '2026-11-05T03:00:00Z'),
    ]);
    await db.insert('intel_cards', [
      { card_id: 'c1', kind: 'narrative', track: 'live_commerce', product: 'heygen', title: '口播成本', status: '采纳', status_reason: '用户反复提到口播成本', decided_by: 'zbl', decided_at: at('2026-11-12T03:00:00Z'), created_at: at('2026-11-11T03:00:00Z'), updated_at: at('2026-11-12T03:00:00Z') },
      { card_id: 'c2', kind: 'gap', track: 'live_commerce', product: 'heygen', title: '多语种', status: '待评估', created_at: at('2026-11-12T03:00:00Z'), updated_at: at('2026-11-12T03:00:00Z') },
    ]);
    await db.insert('product_suggestions', [{ suggestion_id: 's1', track: 'live_commerce', title: '直播间多语种', verdict: '部分已有', status: '待评审', created_at: at('2026-11-12T03:00:00Z'), updated_at: at('2026-11-12T03:00:00Z') }]);
    await db.insert('annotations', [
      { target_type: 'lead', target_id: 'Acme', field: 'fit', model_value: '中', human_value: '高', annotator_email: 'alice@x.com', created_at: at('2026-11-11T03:00:00Z') },
      { target_type: 'lead', target_id: 'Solo', field: 'fit', model_value: '高', human_value: '低', annotator_email: 'bob@x.com', created_at: at('2026-11-12T03:00:00Z') },
    ]);
    await db.insert('proposals', [{ proposal_id: 'p1', created_by: 'agent:review', status: 'pending', title: '个人主播的建联门槛调高', reason: '本周两条改判都是适配度', created_at: at('2026-11-13T03:00:00Z'), updated_at: at('2026-11-13T03:00:00Z') }]);
  });
  afterAll(async () => { await mod.close(); });

  test('数据：趋势只算这一周（与上周对比），采纳、转化按人、标注与改法', async () => {
    const d = (await weekly.weekData(weekRangeOf('2026-11-09'))) as unknown as {
      period: { label: string };
      trends: { leads: { this_week: Record<string, number>; last_week: Record<string, number>; by_track: unknown[] }; cards: { this_week: Record<string, number> }; suggestions: { this_week: number }; wizstar_mentions: { this_week: number; last_week: number } };
      adoption: { cards: { kind: string; status: string; n: number; reasons: string[] }[]; backlog: { cards: number; suggestions: number } };
      conversion: { this_week: Record<string, number>; last_week: Record<string, number>; by_person: { actor: string }[]; invalid_reasons: unknown[] };
      annotations: { by_field: unknown[]; strategy_changes: { title: string }[] };
    };
    expect(d.period.label).toBe('11 月 9 日 ～ 11 月 15 日');
    expect(d.trends.leads.this_week).toEqual({ b2b_priority: 1, b2b_nurture: 0, individual: 1, undetermined: 0, all: 2 });
    expect(d.trends.leads.last_week).toMatchObject({ b2b_nurture: 1, all: 1 });
    expect(d.trends.leads.by_track).toEqual([{ track: 'live_commerce', n: 2 }]);
    expect(d.trends).not.toHaveProperty('top_priority_leads');
    expect(d.trends.wizstar_mentions).toEqual({ this_week:1, last_week:0 });
    expect(d.trends.cards.this_week).toMatchObject({ narrative: 1, gap: 1 });
    expect(d.trends.suggestions.this_week).toBe(1);
    expect(d.adoption.cards).toEqual([{ kind: 'narrative', status: '采纳', n: 1, reasons: ['用户反复提到口播成本'] }]);
    expect(d.adoption.backlog).toEqual({ cards: 1, suggestions: 1 });
    expect(d.conversion.this_week).toEqual({ claim: 1, contact: 1, reply: 1, demo: 0, trial: 0, private: 0, invalid: 1 });
    expect(d.conversion.last_week).toMatchObject({ claim: 1 });
    expect(d.conversion.by_person.map((p) => p.actor)).toEqual(['alice@x.com', 'bob@x.com']);
    expect(d.conversion.invalid_reasons).toEqual([{ reason: '不是目标用户', n: 1 }]);
    expect(d.annotations.by_field).toEqual([{ target_type: 'lead', field: 'fit', n: 2, people: 2 }]);
    expect(d.annotations.strategy_changes.map((p) => p.title)).toEqual(['个人主播的建联门槛调高']);
    expect(WeeklyService.hasData(d as never)).toBe(true);
  });

  test('生成：重活档写 HTML 与 Markdown，两份都去掉编的链接；存成第 1 版、重复生成跳过、force 出第 2 版', async () => {
    const out = await weekly.build({ weekStart: '2026-11-09', by: 'system' });
    expect(out).toMatchObject({ doc_id: 'w-2026-11-09', version: 1 });
    const call = llm.calls[llm.calls.length - 1];
    expect(call.opts.task).toBe('weekly');
    expect(call.system).toContain('雷达周报');
    expect(call.user).not.toContain('alice@x.com');
    expect(call.user).not.toContain('bob@x.com');
    expect(call.user).not.toMatch(/name-not-for-model|Acme|test_handle|clips@example\.org|https?:\/\//);
    expect(call.user).toContain('录制商品介绍');
    const doc = (await weekly.get('w-2026-11-09'))!;
    expect(doc).toMatchObject({ kind: 'weekly', period_start: '2026-11-09', period_end: '2026-11-15', version: 1, built_by: 'system' });
    expect(doc.body_html).toContain('https://x.com/alias/status/one');
    expect(doc.body_html).not.toContain('https://acme.example/live');
    expect(doc.body_html).not.toMatch(/<script|made-up\.example/);
    expect(doc.markdown).toContain('https://x.com/alias/status/one');
    expect(doc.markdown).not.toMatch(/acme\.example|name-not-for-model|test_handle|clips@example\.org/);
    expect(doc.markdown).toContain('历史档案变化');
    expect(doc.markdown).toContain('| 已联系 | 0 | 0 |');
    expect(doc.markdown).toContain('| 建联 | 1 | 0 |');
    expect(doc.markdown).not.toContain('made-up.example');
    expect(doc.note).toContain('去掉 4 个输入里没有的链接');
    expect(JSON.parse(doc.data).conversion.this_week.claim).toBe(1);

    expect(await weekly.build({ weekStart: '2026-11-09' })).toMatchObject({ skipped: 'exists' });
    expect(await weekly.build({ weekStart: '2026-11-09', force: true, by: 'u' })).toMatchObject({ version: 2 });
    expect((await weekly.list()).map((m) => [m.doc_id, m.version])).toEqual([['w-2026-11-09', 2]]);
    expect((await weekly.versions('w-2026-11-09')).map((m) => m.version)).toEqual([2, 1]);
    // 周一 09:00 跑的定时任务写的就是这一周
    expect((await weekly.latestWeek(new Date('2026-11-16T01:00:00Z')))?.doc_id).toBe('w-2026-11-09');
    expect(await weekly.latestWeek(new Date('2026-11-23T01:00:00Z'))).toBeUndefined();
  });

  test('没有数据的一周不生成', async () => {
    expect(await weekly.build({ weekStart: '2026-01-05' })).toMatchObject({ skipped: 'no data' });
  });

  test('改稿：存成新版本、旧版本留着、正文同样清理、Markdown 沿用上一版；不存在的周报报错', async () => {
    const meta = await weekly.saveEdit('w-2026-11-09', { body_html: '<section class="wk-sec"><h2>一周趋势</h2><p onclick="x()">改过的正文，加一个<a href="https://new.example/a">新链接</a>，足够长的一段文字。</p></section>', headline: '改过的一句话', note: '重写趋势' }, 'zhangbaolin');
    expect(meta).toMatchObject({ version: 3, built_by: 'zhangbaolin', note: '重写趋势', headline: '改过的一句话', period_start: '2026-11-09', period_end: '2026-11-15' });
    const latest = (await weekly.get('w-2026-11-09'))!;
    expect(latest.body_html).toContain('改过的正文');
    expect(latest.body_html).toContain('https://new.example/a');   // 改稿人可以加链接
    expect(latest.body_html).not.toContain('onclick');
    expect(latest.markdown).toContain('https://x.com/alias/status/one');
    expect((await weekly.get('w-2026-11-09', 1))!.body_html).toContain('Acme 直播间');
    await expect(weekly.saveEdit('w-2099-01-05', { body_html: '<p>x</p>'.repeat(10), note: '' }, 'u')).rejects.toThrow('没有这份周报');
  });
});
