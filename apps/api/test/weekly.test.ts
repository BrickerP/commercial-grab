import type { TestingModule } from '@nestjs/testing';
import { PROMPT_VERSION } from '@medo-radar/shared';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { UgcStore } from '../src/marketing/ugc.store';
import { OppStore, type OppLabel } from '../src/opportunities/opp.store';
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
        <blockquote class="wk-quote"><p>这是模型自己编出来的一句话，原文里根本没有</p></blockquote></section>
      <section class="wk-sec"><h2>本周营销爆款</h2><article class="wk-item"><h3>一句话做的打字小游戏起量</h3><p>同款可做。<a href="https://x.com/maker/status/h1">原帖</a>，上周那条<a href="https://x.com/maker/status/h-old">旧帖</a></p></article>
        <p>合格机会帖 1 条：<a href="https://www.reddit.com/r/smallbusiness/comments/o1/">r/smallbusiness</a></p></section>`,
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
      lab('7001', { brand: 'other', signal_type: '口碑', summary_zh: '歸藏认为 GPT 6.2 astra 表现不行', quote: 'GPT 6.2 astra 不太行', source_role: 'media', impact: 6 }),
      lab('c1', { platform: 'reddit', brand: 'lovable', signal_type: '卡点', topic: '额度消耗太快', quote: '改几轮额度就见底，提示词没执行也照扣', quote_zh: '改几轮额度就见底，提示词没执行也照扣', source_role: 'user', impact: 5, track: 'app_builder' }),
      lab('c2', { platform: 'reddit', brand: 'lovable', signal_type: '卡点', topic: '额度消耗太快', quote: 'credits are gone after two prompts', quote_zh: '两条提示词额度就没了', source_role: 'user', impact: 5, track: 'app_builder' }),
    ]);
    await db.insert('topics', [{ topic_id: 'tp1', kind: '卡点', title: '额度消耗太快', title_override: '', description: '额度见底', status: '待评估', status_reason: '', merged_into: '', mention_count: 2, author_count: 2, products: ['lovable'], platforms: ['reddit'],
      first_seen: new Date('2026-11-13T10:00:00Z'), last_seen: new Date('2026-11-13T10:00:00Z'), sample_ids: [], daily: '[]', new_7d: 2, prev_7d: 0, updated_by: 't', updated_at: new Date() }]);
    await db.insert('topic_assignments', ['c1', 'c2'].map((id) => ({ platform: 'reddit', external_id: id, topic_id: 'tp1', kind: '卡点', assigned_by: 't', assigned_at: new Date() })));

    // 营销与机会帖按「进入数据集的时间」（首次打标 / 首次判定）算进某一周，不按发布时间（见 UgcStore.hitsIn、OppStore.qualifiedIn）。
    // 11-11 这一周：h1、h2 本周打标；h-late 上周末发、本周才打标（算本周）；h-old 上周打标、本周换提示词重打（不重复算本周）；h-edge 恰好在周末界打标（算下一周）；plain 没进爆款
    // maker 是已跟踪的对标账号，可以写名字；h2 的 randomuser 不在名单里，h-late 的 cand_guy 只是候选：这两位的名字不进周报数据
    const ugc = (id: string, at: Date, likes: number, author = 'maker', name = 'Maker') => ({ platform: 'x', external_id: id, url: `https://x.com/${author}/status/${id}`, author, author_name: name, author_followers: 2000,
      title: '', text: `post ${id}`, lang: 'en', published_at: at, metrics: { likes, views: likes * 30 }, source_id: 'ugc_search-x', discovery: 'theme_search', query: 'vibe coding', fetched_at: at });
    await db.insert('creators', [{ platform: 'x', handle: 'maker', display_name: 'Maker', status: 'tracked', origin: 'seed', updated_at: new Date('2026-11-01T00:00:00Z') },
      { platform: 'x', handle: 'cand_guy', display_name: 'Candidate Guy', status: 'candidate', origin: 'discovered', updated_at: new Date('2026-11-01T00:00:00Z') }]);
    await db.insert('ugc_items', [ugc('h1', at, 900), ugc('h2', at, 300, 'randomuser', 'Random User'), ugc('plain', at, 5), ugc('h-late', new Date('2026-11-09T10:00:00Z'), 200, 'cand_guy', 'Candidate Guy'), ugc('h-old', new Date('2026-11-05T10:00:00Z'), 5000),
      ugc('h-edge', new Date('2026-11-17T20:00:00Z'), 100)]);
    await db.insert('ugc_snapshots', [
      { platform: 'x', external_id: 'h1', taken_at: new Date('2026-11-13T12:00:00Z'), age_hours: 2, metrics: { likes: 600, views: 18000 } },
      { platform: 'x', external_id: 'h1', taken_at: new Date('2026-11-14T12:00:00Z'), age_hours: 26, metrics: { likes: 900, views: 27000 } },
    ]);
    const ugcLab = (id: string, o: Record<string, unknown> = {}) => ({ platform: 'x', external_id: id, format: '小游戏', hook: 'h', hook_zh: '一句话做出打字小游戏', theme: 'typing game', replicable: 1, replicate_how: '一句话生成打字小游戏页',
      risk: 'none', fit_platforms: ['x'], summary_zh: `摘要 ${id}`, model: 'm', prompt_version: 'ugc_label_v1', ...o });
    const ugcStore = mod.get(UgcStore);
    await ugcStore.upsertLabels([ugcLab('h1')], new Date('2026-11-13T12:00:00Z'));
    await ugcStore.upsertLabels([ugcLab('h-late')], new Date('2026-11-12T08:00:00Z'));
    await ugcStore.upsertLabels([ugcLab('h-old')], new Date('2026-11-06T08:00:00Z'));
    await ugcStore.upsertLabels([ugcLab('h-old', { prompt_version: 'ugc_label_v2', hook_zh: '重打后的钩子' })], new Date('2026-11-13T08:00:00Z'));
    await ugcStore.upsertLabels([ugcLab('h-edge')], new Date('2026-11-18T00:00:00Z'));
    // h2 是首次打标时间这个字段出现之前的旧标签（没有 first_labeled_at，按 labeled_at 算），恰好在周起点打标，算本周
    await db.insert('ugc_labels', [{ ...ugcLab('h2', { replicable: 0, hook_zh: '观点帖' }), labeled_at: new Date('2026-11-11T00:00:00Z') }]);

    // 机会帖：o1 本周判合格；o-planted 疑似托帖、o-no 不合格；o-old 上周判过、本周重判（不重复算）；o-late 周二晚上发、恰好在周末界判定（算下一周）；o-only 只有它的一周（10-28）
    const post = (id: string, at: Date, community: string) => ({ platform: 'reddit', external_id: id, community, url: `https://www.reddit.com/r/${community}/comments/${id}/`, title: `need a booking page ${id}`, text: 'body',
      author: 'owner', published_at: at, comments: 4, locked: 0, archived: 0, reply_policy: 'advice_only', source_id: 'opp_search-smallbusiness', query: 'booking', first_seen_at: at, sampled_at: at, source_run: 'r' });
    await db.insert('opp_items', [post('o1', at, 'smallbusiness'), post('o-planted', at, 'nocode'), post('o-no', at, 'nocode'), post('o-old', new Date('2026-11-05T10:00:00Z'), 'nocode'),
      post('o-late', new Date('2026-11-17T20:00:00Z'), 'nocode'), post('o-only', new Date('2026-10-29T10:00:00Z'), 'nocode')]);
    const judge = (id: string, o: Partial<OppLabel> = {}): OppLabel => ({ platform: 'reddit', external_id: id, qualified: 1, scenario: 'booking', requester_type: 'owner', industry: 'salon', region_hint: '', asks_for_tool: 1,
      suspected_planted: 0, reply_angle_zh: '角度', summary_zh: `美容院要预约页 ${id}`, model: 'm', prompt_version: 'opp_judge_v1', ...o });
    const oppStore = mod.get(OppStore);
    await oppStore.upsertLabels([judge('o1'), judge('o-planted', { suspected_planted: 1 }), judge('o-no', { qualified: 0 })], new Date('2026-11-13T07:20:00Z'));
    await oppStore.upsertLabels([judge('o-old')], new Date('2026-11-06T07:20:00Z'));
    await oppStore.upsertLabels([judge('o-old', { prompt_version: 'opp_judge_v2' })], new Date('2026-11-13T07:20:00Z'));
    await oppStore.upsertLabels([judge('o-late')], new Date('2026-11-18T00:00:00Z'));
    await oppStore.upsertLabels([judge('o-only')], new Date('2026-10-29T14:20:00Z'));
    // 两张标签表每条只留最新一版：合并后旧版本就没了，首次时间只能靠写入时沿用。先合并，按线上合并后的样子测
    for (const t of ['ugc_labels', 'opp_labels']) await db.command(`OPTIMIZE TABLE ${db.database}.${t} FINAL`);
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

  test('数据：本周营销爆款按首次打标时间算、只要有营销标签的，按 UGC 分排；机会帖按首次判定时间算、只要合格且不是疑似托帖的', async () => {
    const { marketing } = (await weekly.weekData(weekRangeOf('2026-11-11'))) as unknown as { marketing: { hits: { total: number; top: Record<string, unknown>[] }; opportunities: { qualified: number; by_scenario: unknown[]; top: Record<string, unknown>[] } } };
    // h-late 上周末发、本周才打标，算本周；h-old 本周只是重打，不算；h-edge 恰好在周末界打标，不算；h2 是没有首次打标时间的旧标签，按 labeled_at（恰好在周起点）算本周
    expect(marketing.hits.total).toBe(3);
    expect(marketing.hits.top.map((h) => h.url)).toEqual(['https://x.com/maker/status/h1', 'https://x.com/randomuser/status/h2', 'https://x.com/cand_guy/status/h-late']);
    expect(marketing.hits.top[0]).toMatchObject({ platform_label: 'X', author: 'maker', hook_zh: '一句话做出打字小游戏', replicable: true, replicate_how: '一句话生成打字小游戏页', metrics: { likes: 900, views: 27000 }, dt: '2026-11-13' });
    expect(marketing.hits.top[0]).not.toHaveProperty('comments');   // 平台没给的指标不补 0
    // 不点名普通用户：不在对标名单里的（含候选）只给平台和身份，不给账号名与显示名；原文链接照给（X 的链接路径里本来就有账号名，提示词要求不从链接里取名字）
    expect(marketing.hits.top[0]).toMatchObject({ author: 'maker', author_name: 'Maker', author_role: '对标账号' });
    for (const h of marketing.hits.top.slice(1)) {
      expect(h).toMatchObject({ platform_label: 'X', author_role: '普通作者' });
      expect(h).not.toHaveProperty('author');
      expect(h).not.toHaveProperty('author_name');
      expect(JSON.stringify({ ...h, url: '' })).not.toMatch(/randomuser|Random User|cand_guy|Candidate Guy/);
    }
    expect(marketing.hits.top[2]).toMatchObject({ dt: '2026-11-09' });
    expect(Number(marketing.hits.top[0].score)).toBeGreaterThan(Number(marketing.hits.top[1].score));
    expect(marketing.opportunities).toMatchObject({ qualified: 1, by_scenario: [{ scenario: 'booking', scenario_label: '预约 / 询盘', n: 1 }] });
    expect(marketing.opportunities.top).toEqual([expect.objectContaining({ community: 'r/smallbusiness', url: 'https://www.reddit.com/r/smallbusiness/comments/o1/', reply_policy: 'advice_only', asks_for_tool: true })]);
    // 链接进了入库前的白名单；不属于这一周的不在
    const { urls } = evidenceOf({ marketing });
    expect(urls.has('https://x.com/maker/status/h1') && urls.has('https://www.reddit.com/r/smallbusiness/comments/o1/')).toBe(true);
    expect(urls.has('https://x.com/maker/status/h-old')).toBe(false);
  });

  test('标签表合并后每条只剩一行，这一行的首次时间是第一次打标 / 判定的时间', async () => {
    const one = async (table: string, id: string, col: string) => db.query<Record<string, unknown>>(`SELECT ${col} AS f FROM ${db.database}.${table} WHERE external_id = '${id}'`);
    const ugcRows = await one('ugc_labels', 'h-old', 'first_labeled_at'), oppRows = await one('opp_labels', 'o-old', 'first_judged_at');
    expect(ugcRows).toHaveLength(1);
    expect(oppRows).toHaveLength(1);
    expect(new Date(`${String(ugcRows[0].f).replace(' ', 'T')}Z`).toISOString()).toBe('2026-11-06T08:00:00.000Z');
    expect(new Date(`${String(oppRows[0].f).replace(' ', 'T')}Z`).toISOString()).toBe('2026-11-06T07:20:00.000Z');
  });

  test('数据：重打、重判沿用首次时间，每条只算进一期；恰好在周末界的算下一周；标签字段取最新一版', async () => {
    const m = async (w: string) => (await weekly.marketingOf(weekRangeOf(w))).marketing as { hits?: { total: number; top: { url: string; hook_zh: string }[] }; opportunities?: { qualified: number; top: { url: string }[] } } | undefined;
    const w1104 = await m('2026-11-04');
    expect(w1104?.hits?.top.map((h) => [h.url, h.hook_zh])).toEqual([['https://x.com/maker/status/h-old', '重打后的钩子']]);
    expect(w1104?.opportunities?.top.map((o) => o.url)).toEqual(['https://www.reddit.com/r/nocode/comments/o-old/']);
    const w1118 = await m('2026-11-18');
    expect(w1118?.hits?.top.map((h) => h.url)).toEqual(['https://x.com/maker/status/h-edge']);
    expect(w1118?.opportunities?.top.map((o) => o.url)).toEqual(['https://www.reddit.com/r/nocode/comments/o-late/']);
  });

  test('数据：只有机会帖的一周只给机会帖；两边都没有时不给 marketing', async () => {
    const only = (await weekly.marketingOf(weekRangeOf('2026-10-28'))).marketing as Record<string, { qualified?: number }>;
    expect(Object.keys(only)).toEqual(['opportunities']);
    expect(only.opportunities.qualified).toBe(1);
    expect(await weekly.marketingOf(weekRangeOf('2026-10-21'))).toEqual({});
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
    expect(doc.body_html).toContain('本周营销爆款');
    expect(doc.body_html).toContain('https://x.com/maker/status/h1');
    expect(doc.body_html).toContain('https://www.reddit.com/r/smallbusiness/comments/o1/');
    expect(doc.body_html).not.toContain('https://x.com/maker/status/h-old');   // 上一周的爆款不在这周的输入里
    expect(doc.note).toContain('去掉 2 个输入里没有的链接');
    expect(llm.calls[llm.calls.length - 1].system).toContain('本周营销爆款');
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
