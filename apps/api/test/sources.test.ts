import type { TestingModule } from '@nestjs/testing';
import type { Row } from '../src/clickhouse/clickhouse.service';
import { assertPublicUrl, isPrivateAddress } from '../src/common/safe-fetch';
import { BrightDataService, DATASET_X_POSTS, handleOf, type BdApi } from '../src/collectors/brightdata.service';
import { FreeSourcesService, PAGE_NEW_PER_RUN, absUrl, isReleaseNoise, type Fetcher } from '../src/collectors/free-sources.service';
import { XService, type XApi } from '../src/collectors/x.service';
import { dupKeys, foldDuplicates, RULE_DUP_MODEL } from '../src/labeling/labeling.service';
import { fromBdXPost } from '../src/mentions/normalize';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { COST_MIN_LABELED, DEGRADED_AFTER_FAILURES, EXPLORE_QUOTA, FAILED_AFTER_DAYS, MAX_CADENCE_DAYS, SLOW_STOP_DAYS, allocate, dueToday, healthOf, qualityOf, type PaidSource } from '../src/sources/source-rules';
import { MUTE_MIN_LABELED, SourceStateService } from '../src/sources/source-state.service';
import { StrategyService } from '../src/strategy/strategy.service';
import { PipelineService } from '../src/tasks/pipeline.service';
import { TasksService } from '../src/tasks/tasks.service';
import { coreModule } from './helpers';

const DAY = 86400_000;
const now = new Date('2026-10-12T08:00:00Z');   // 周一
const ago = (days: number) => new Date(now.getTime() - days * DAY);

describe('更新页条目：链接补全与发布噪音', () => {
  test('相对链接按所在页面补成绝对地址', () => {
    const page = 'https://docs.replit.com/updates/2026/10/11/changelog';
    expect(absUrl('#work-across-projects-from-a-chat', page)).toBe('https://docs.replit.com/updates/2026/10/11/changelog#work-across-projects-from-a-chat');
    expect(absUrl('./updates/skills', 'https://example.com/docs/changelog')).toBe('https://example.com/docs/updates/skills');
    expect(absUrl('/blog/x', page)).toBe('https://docs.replit.com/blog/x');
    expect(absUrl('https://other.dev/a', page)).toBe('https://other.dev/a');
    expect(absUrl('', page)).toBe(page);
  });

  test('预发布构建与子包补丁版本是噪音，正式版本与正经公告不是', () => {
    for (const t of ['v0.22.2+canary.20261016T065950Z', 'canary/v2026.1012.0-canary.5: perf(daytona)', 'desktop-nightly-20261016020842', 'v2026.10.10-beta.2', '0.162.0-alpha.4',
      'jetbrains/v7.1.10-rc.1: fix', 'rc.4-v0.21.7', 'langgraph-cli==0.4.32.dev0', '@ai-sdk/xai@5.0.23', '@mastra/voice-openai-realtime@0.14.5', 'stagehand-python@4.2.0: fixes',
      'Release v0.65.0-nightly.20261014.g42c518220', 'Release v0.65.0-preview.0', 'openclaw 2026.10.5-beta.1', 'Cua Spaces v0.8.1-beta.2',
      'b12111', 'b11965: llama : remove simple batch splitting for DSV4 (#31300)', 'Visual Studio Code 1.146 (Insiders)', 'Cua Spaces Nightly', 'nightly: agent_servers: Preserve initial ACP session updates (#65339)']) expect([t, isReleaseNoise(t)]).toEqual([t, true]);
    for (const t of ['v1.24.3', '2.1.302', 'v0.2.168', 'OpenCode 2.0', 'Preview: 全新的编辑器', 'Beta 测试计划开放申请', 'Introducing Replit Agent 5', '@ai-sdk/openai@4.0.0',
      'Gemini 4 Pro preview is here', 'Work across projects from a chat', 'Release v0.65.0', 'openclaw 2026.10.4', 'Gemini 4 beta 开放申请',
      'Visual Studio Code 1.146', 'build 2026: what we shipped', 'Build v2 of agents with b2b data',
      'An Nvidia insider-turned-VC on why robotics hasn’t hit its ChatGPT moment', 'Canary in the coal mine: AI agents and jobs']) expect([t, isReleaseNoise(t)]).toEqual([t, false]);
  });
});

describe('信源健康与质量', () => {
  test('健康状态：没跑过 / 正常 / 连续失败 / 长期失败 / 停更', () => {
    expect(healthOf({ consecutiveFailures: 0, publisher: true }, now)).toBe('unknown');
    expect(healthOf({ lastOkAt: ago(1), consecutiveFailures: 0, lastItemAt: ago(3), publisher: true }, now)).toBe('healthy');
    expect(healthOf({ lastOkAt: ago(5), consecutiveFailures: DEGRADED_AFTER_FAILURES - 1, failingSince: ago(2), publisher: false }, now)).toBe('healthy');
    expect(healthOf({ lastOkAt: ago(5), consecutiveFailures: DEGRADED_AFTER_FAILURES, failingSince: ago(3), publisher: false }, now)).toBe('degraded');
    expect(healthOf({ lastOkAt: ago(30), consecutiveFailures: 14, failingSince: ago(FAILED_AFTER_DAYS), publisher: false }, now)).toBe('failed');
    expect(healthOf({ consecutiveFailures: 1, failingSince: ago(1), publisher: false }, now)).toBe('degraded');   // 从来没成功过
    // 发布型的源 30 天没新内容算停更；搜索型的源没结果是正常的
    expect(healthOf({ lastOkAt: ago(1), consecutiveFailures: 0, lastItemAt: ago(31), publisher: true }, now)).toBe('degraded');
    expect(healthOf({ lastOkAt: ago(1), consecutiveFailures: 0, lastItemAt: ago(31), publisher: false }, now)).toBe('healthy');
  });

  test('质量分：有用率占一半，样本不足用先验，失效的源垫底', () => {
    const base = { lastItemAt: ago(1), itemsPerDay: 5 };
    const good = qualityOf({ ...base, health: 'healthy', labeled: 50, useful: 30 }, now);
    const bad = qualityOf({ ...base, health: 'healthy', labeled: 50, useful: 1 }, now);
    const fresh = qualityOf({ ...base, health: 'healthy', labeled: 3, useful: 0 }, now);
    const dead = qualityOf({ health: 'failed', itemsPerDay: 0, labeled: 0, useful: 0 }, now);
    expect(good).toBeGreaterThan(fresh);
    expect(fresh).toBeGreaterThan(bad);    // 前 3 条不走运的新源不该排到实测很差的源后面
    expect(bad).toBeGreaterThan(dead);
    for (const q of [good, bad, fresh, dead]) { expect(q).toBeGreaterThanOrEqual(0); expect(q).toBeLessThanOrEqual(1); }
  });

  test('降频的源按 id 错开，每 N 天轮到一次', () => {
    expect(dueToday('a', 1, now)).toBe(true);
    for (const id of ['x_search-001', 'x_account-040', 'abc']) {
      const hits = [0, 1, 2, 3, 4, 5].filter((d) => dueToday(id, 3, new Date(now.getTime() + d * DAY)));
      expect(hits).toHaveLength(2);
      expect(hits[1] - hits[0]).toBe(3);
    }
  });
});

describe('预算分配器', () => {
  const src = (id: string, o: Partial<PaidSource> = {}): PaidSource => ({ id, provider: 'x_api', own: false, unitPrice: 0.005, minBatch: 10, itemsPerDay: 10, labeled: 100, useful: 30, cost: 0.5, manualCap: 0, failed: false, ...o });
  const today = '2026-10-12';

  test('额度跟着真实新增量走，能涨也能落；不低于一次请求的最小计费量', () => {
    const a = allocate([src('busy', { itemsPerDay: 20 }), src('quiet', { itemsPerDay: 1 }), src('bd', { provider: 'brightdata', unitPrice: 0.0015, minBatch: 5, itemsPerDay: 1 })], { x_api: 10, brightdata: 10 }, today);
    expect(a.busy.quota).toBe(28);    // 20 × 1.3 + 2
    expect(a.quiet.quota).toBe(10);   // 想要 4 条，但 X 一页最少按 10 条计费
    expect(a.bd.quota).toBe(5);
    expect(a.busy.cadence_days).toBe(1);
  });

  test('自家产品不限量、不占预算；失效的源不给额度', () => {
    const a = allocate([src('own', { own: true, itemsPerDay: 500 }), src('dead', { failed: true }), src('s')], { x_api: 0.1 }, today);
    expect(a.own.quota).toBe(-1);
    expect(a.dead.quota).toBe(0);
    expect(a.s.quota).toBe(15);       // 预算 0.1 没被自家产品占掉
  });

  test('预算不够时所有源按同一比例缩，不让一个源把预算拿光；缩到不足一次最小请求的改成隔几天抓', () => {
    // 4 个源各想要 60 条 = 每个 $0.3，预算只有 $0.3：每个缩到 15 条
    const big = ['a', 'b', 'c', 'd'].map((id) => src(id, { itemsPerDay: 45 }));
    const even = allocate(big, { x_api: 0.3 }, today);
    for (const id of ['a', 'b', 'c', 'd']) { expect(even[id].quota).toBe(15); expect(even[id].cadence_days).toBe(1); expect(even[id].note).toContain('按比例缩到 15 条'); }
    const spend = (al: ReturnType<typeof allocate>, list: PaidSource[]) => list.reduce((s, x) => s + (Math.max(0, al[x.id].quota) * x.unitPrice) / al[x.id].cadence_days, 0);
    expect(spend(even, big)).toBeLessThanOrEqual(0.3 + 1e-9);
    // 10 个源各想要 15 条 = 共 $0.75，预算 $0.3：缩完是 6 条，不够一页 → 每 2 天抓 10 条，日均花费仍在预算内
    const many = Array.from({ length: 10 }, (_, i) => src(`s${i}`));
    const stretched = allocate(many, { x_api: 0.3 }, today);
    for (const s of many) { expect(stretched[s.id].quota).toBe(10); expect(stretched[s.id].cadence_days).toBe(2); }
    expect(spend(stretched, many)).toBeLessThanOrEqual(0.3 + 1e-9);
    // 预算小到要隔一周以上才轮得到：给 0 并写明原因，而不是悄悄不抓
    const starved = allocate(many, { x_api: 0.3 / (MAX_CADENCE_DAYS + 1) }, today);
    expect(starved.s0.quota).toBe(0);
    expect(starved.s0.note).toContain('预算不够');
    expect(allocate(many, { x_api: 0 }, today).s0.quota).toBe(0);
    expect(allocate(many, {}, today).s0.quota).toBe(0);   // 没配预算等于 0
  });

  test('新源和样本不足的源先给探索额度；人设的上限是封顶', () => {
    const a = allocate([src('new', { itemsPerDay: undefined, labeled: 0, useful: 0, cost: 0 }), src('few', { itemsPerDay: 1, labeled: COST_MIN_LABELED - 1 }), src('capped', { itemsPerDay: 50, manualCap: 20 }), src('tinycap', { itemsPerDay: 50, manualCap: 3 })], { x_api: 10 }, today);
    expect(a.new.quota).toBe(EXPLORE_QUOTA);
    expect(a.few.quota).toBe(EXPLORE_QUOTA);
    expect(a.capped.quota).toBe(20);
    expect(a.tinycap.quota).toBe(10);   // 人设的上限比一页还小时，仍按一页抓：反正要付 10 条的钱
  });

  test('单条成本长期高于同类 3 倍：先降到每 3 天一次，14 天不改善就停抓；改善了就恢复', () => {
    const peers = [src('a', { cost: 0.3, useful: 30 }), src('b', { cost: 0.3, useful: 30 }), src('c', { cost: 0.3, useful: 30 })];
    const bad = src('bad', { cost: 1, useful: 2 });           // 0.5 / 条，同类中位数 0.01
    const d1 = allocate([...peers, bad], { x_api: 10 }, today);
    expect(d1.bad.cadence_days).toBe(3);
    expect(d1.bad.slow_since).toBe(today);
    expect(d1.bad.quota).toBeGreaterThan(0);
    const later = (days: number) => new Date(Date.parse(today) + days * DAY).toISOString().slice(0, 10);
    const d13 = allocate([...peers, { ...bad, slowSince: today }], { x_api: 10 }, later(SLOW_STOP_DAYS - 1));
    expect(d13.bad.quota).toBeGreaterThan(0);
    expect(d13.bad.slow_since).toBe(today);                   // 起点不随每天重算漂移
    const d14 = allocate([...peers, { ...bad, slowSince: today }], { x_api: 10 }, later(SLOW_STOP_DAYS));
    expect(d14.bad.quota).toBe(0);
    const recovered = allocate([...peers, { ...bad, useful: 60, slowSince: today }], { x_api: 10 }, later(5));
    expect(recovered.bad.cadence_days).toBe(1);
    expect(recovered.bad.slow_since).toBe('');
    // 判过很多条一条有用都没有：成本算无穷大，同样先降频
    expect(allocate([...peers, src('zero', { useful: 0 })], { x_api: 10 }, today).zero.cadence_days).toBe(3);
    // 样本不足时不判
    expect(allocate([...peers, src('thin', { labeled: COST_MIN_LABELED - 1, useful: 0, cost: 1 })], { x_api: 10 }, today).thin.cadence_days).toBe(1);
  });

  test('两个计费方各用各的预算', () => {
    const a = allocate([src('x1'), src('bd1', { provider: 'brightdata', unitPrice: 0.0015, minBatch: 5 })], { x_api: 0, brightdata: 1 }, today);
    expect(a.x1.quota).toBe(0);
    expect(a.bd1.quota).toBe(15);
  });

  test('按条计费的官号按真实发帖量估花费：发帖少的不会因为探索额度把预算占满', () => {
    // 50 个官号每天只发 1 条、样本不足（额度 10）：按额度估要 50 × 10 × 0.0015 = 0.75，超出 0.4 会全被缩；按发帖量估只要 0.3
    const bd = (i: number, o: Partial<PaidSource> = {}) => src(`bd${i}`, { provider: 'brightdata', unitPrice: 0.0015, minBatch: 5, itemsPerDay: 1, labeled: 5, perItemBilling: true, ...o });
    const a = allocate(Array.from({ length: 50 }, (_, i) => bd(i)), { brightdata: 0.4 }, today);
    expect(a.bd0.quota).toBe(EXPLORE_QUOTA);
    expect(a.bd0.cadence_days).toBe(1);
    // 不按条计费时照旧按额度估，同样的源会被缩
    const b = allocate(Array.from({ length: 50 }, (_, i) => bd(i, { perItemBilling: false })), { brightdata: 0.4 }, today);
    expect(b.bd0.quota).toBeLessThan(EXPLORE_QUOTA);
  });
});

describe('打标前折叠重复', () => {
  const row = (id: string, title: string, url: string, platform = 'feed'): Row => ({ platform, external_id: id, title, url });
  test('订阅源之间同链接或同标题只留一条', () => {
    const seen = new Set<string>();
    const [keep, rules] = foldDuplicates([
      row('1', 'Cursor ships background agents for everyone', 'https://cursor.com/blog/background-agents?utm_source=rss'),
      row('2', 'Something else entirely about agents today', 'https://www.cursor.com/blog/background-agents/'),         // 同链接
      row('3', 'Cursor ships Background Agents — for everyone!', 'https://news.example.com/a/1'),                          // 同标题
      row('4', 'Short title', 'https://example.com/'),                                                                     // 标题太短、链接只有域名：没有键，不折叠
      row('5', 'Short title', 'https://example.com/'),
      row('6', 'Cursor ships background agents for everyone', 'https://news.ycombinator.com/item?id=1', 'hn'),             // HN 是另一场讨论
    ], seen);
    expect(keep.map((r) => r.external_id)).toEqual(['1', '4', '5', '6']);
    expect(rules.map((l) => l.external_id)).toEqual(['2', '3']);
    expect(rules[0]).toMatchObject({ relevant: false, model: RULE_DUP_MODEL });
    // 上一轮已经判过的也算
    expect(foldDuplicates([row('7', 'A different headline but long enough', 'https://cursor.com/blog/background-agents')], seen)[1]).toHaveLength(1);
    expect(dupKeys(row('8', 'x', 'https://example.com/post/1', 'changelog'))).toEqual([]);
    // 靠查询参数区分文章的站点不能被折成同一条：只去掉跟踪参数
    const yt = foldDuplicates([row('y1', 'v1', 'https://www.youtube.com/watch?v=aaa'), row('y2', 'v2', 'https://www.youtube.com/watch?v=bbb'), row('y3', 'v3', 'https://youtube.com/watch?utm_source=x&v=aaa')], new Set());
    expect(yt[0].map((r) => r.external_id)).toEqual(['y1', 'y2']);
    expect(yt[1].map((l) => l.external_id)).toEqual(['y3']);
  });
});

describe('抓外部地址的防护', () => {
  test('内网、回环、链路本地与元数据地址都拦；域名按解析结果判', async () => {
    for (const ip of ['10.0.0.1', '127.0.0.1', '172.16.5.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) expect(isPrivateAddress(ip)).toBe(true);
    for (const ip of ['8.8.8.8', '104.16.1.1', '172.32.0.1', '2606:4700::1111']) expect(isPrivateAddress(ip)).toBe(false);
    const resolve = async (h: string) => (h === 'evil.example.com' ? ['10.1.2.3'] : h === 'mixed.example.com' ? ['8.8.8.8', '127.0.0.1'] : ['93.184.216.34']);
    await expect(assertPublicUrl('https://evil.example.com/feed', resolve)).rejects.toThrow('内网');
    await expect(assertPublicUrl('https://mixed.example.com/feed', resolve)).rejects.toThrow('内网');
    await expect(assertPublicUrl('http://169.254.169.254/latest/meta-data/', resolve)).rejects.toThrow('内网');
    await expect(assertPublicUrl('http://[::1]:8080/', resolve)).rejects.toThrow('内网');
    await expect(assertPublicUrl('file:///etc/passwd', resolve)).rejects.toThrow('http');
    expect((await assertPublicUrl('https://example.com/feed', resolve)).hostname).toBe('example.com');
  });
});

describe('Bright Data 的 X 帖子', () => {
  const r = (o: Record<string, unknown> = {}) => ({ id: '2107897245282799864', user_posted: 'cursor_ai', user_id: '100', description: 'Claude Haiku is now available', date_posted: '2026-10-07T18:14:00.000Z', url: 'https://x.com/cursor_ai/status/2107897245282799864',
    likes: 10, replies: 2, reposts: 3, quotes: 1, views: 500, followers: 1000, is_repost: false, parent_post_details: { post_id: '2107897245282799864', profile_id: '100', profile_name: 'Cursor' }, discovery_input: { url: 'https://x.com/cursor_ai' }, ...o });
  test('原创与自己线程的续帖保留，转推与回复别人的不要', () => {
    const m = fromBdXPost(r(), 'cursor', '@cursor_ai', 'run')!;
    expect(m).toMatchObject({ platform: 'x', external_id: '2107897245282799864', kind: 'official', author: 'cursor_ai', brand_hint: 'cursor', parent_id: '' });
    expect(m.metrics).toMatchObject({ likes: 10, replies: 2, reposts: 4, views: 500, followers: 1000 });
    expect(fromBdXPost(r({ is_repost: true }), 'cursor', '', '')).toBe(null);
    expect(fromBdXPost(r({ parent_post_details: { post_id: '999', profile_id: '777', profile_name: 'someone' } }), 'cursor', '', '')).toBe(null);
    expect(fromBdXPost(r({ parent_post_details: { post_id: '999', profile_id: '100', profile_name: 'cursor_ai' } }), 'cursor', '', '')?.parent_id).toBe('999');
    expect(fromBdXPost(r({ id: 'not-a-number' }), 'cursor', '', '')).toBe(null);
    expect(handleOf('https://x.com/Cursor_AI/')).toBe('cursor_ai');
  });
});

describe('db-backed', () => {
  let mod: TestingModule;
  let store: StoreService, strategy: StrategyService, state: SourceStateService, tasks: TasksService;
  beforeAll(async () => {
    mod = await coreModule('radar_test_sources');
    store = mod.get(StoreService); strategy = mod.get(StrategyService); state = mod.get(SourceStateService); tasks = mod.get(TasksService);
  });
  afterAll(async () => { await mod.close(); });
  const byName = async (name: string) => (await strategy.sources(false)).find((s) => s.name === name)!;

  test('X 官号走 Bright Data：按额度分档触发、时间游标、按账号记账；转推计费但不入库', async () => {
    const bd = mod.get(BrightDataService);
    const lovable = await byName('X 官号 @Lovable'), bolt = await byName('X 官号 @boltdotnew'), cursor = await byName('X 官号 @cursor_ai');
    const triggers: { dataset: string; inputs: Record<string, any>[]; params: Record<string, string | number> }[] = [];
    const snapshots: Record<string, Record<string, any>[]> = {};
    const api: BdApi = {
      trigger: async (dataset, inputs, params = {}) => { const sid = `snap${triggers.length + 1}`; triggers.push({ dataset, inputs: inputs as Record<string, any>[], params }); return sid; },
      progress: async () => 'ready',
      download: async (sid) => snapshots[sid] ?? [],
    };
    const t0 = new Date('2026-10-09T16:00:00Z');
    const res = await bd.triggerXAccounts([lovable, bolt, cursor], { [lovable.id]: 4, [bolt.id]: 5, [cursor.id]: 12 }, api, t0);
    expect(res.jobs).toBe(2);                                         // 4、5 归 5 条一档，12 归 20 条一档
    expect(Object.keys(res.triggered).sort()).toEqual([lovable.id, bolt.id, cursor.id].sort());
    expect(res.sources).toEqual({});                                  // 触发成功不算抓成功：成败等收到快照才记
    expect(triggers.map((t) => t.params.limit_per_input).sort()).toEqual([20, 5]);
    expect(triggers.every((t) => t.dataset === DATASET_X_POSTS && t.params.discover_by === 'profile_url')).toBe(true);
    const five = triggers.find((t) => t.params.limit_per_input === 5)!;
    expect(five.inputs.map((i) => i.url)).toEqual(['https://x.com/Lovable', 'https://x.com/boltdotnew']);
    expect(five.inputs[0].start_date).toBe('2026-10-07T16:00:00.000Z');   // 首次回看 2 天
    const post = (id: string, handle: string, at: string, o: Record<string, unknown> = {}) => ({ id, user_posted: handle, user_id: 'u-' + handle.toLowerCase(), description: `post ${id}`, date_posted: at, url: `https://x.com/${handle}/status/${id}`, is_repost: false,
      parent_post_details: { post_id: id, profile_id: 'u-' + handle.toLowerCase() }, discovery_input: { url: `https://x.com/${handle}` }, ...o });
    snapshots.snap1 = snapshots.snap2 = [];
    const sidFive = `snap${triggers.indexOf(five) + 1}`;
    snapshots[sidFive] = [post('1001', 'Lovable', '2026-10-08T10:00:00.000Z'), post('1002', 'Lovable', '2026-10-09T09:30:00.000Z'), post('1003', 'Lovable', '2026-10-09T11:00:00.000Z', { is_repost: true })];
    const out = await bd.collect(api, 48, new Date('2026-10-09T18:00:00Z'));
    expect(out.collected).toBe(2);
    expect(out.sources[lovable.id]).toEqual({ got: 3, new: 2 });
    expect(out.sources[bolt.id]).toEqual({ got: 0, new: 0 });
    const usage = await store.db.query<Row>(`SELECT source_id, records, new_records, cost_usd FROM ${store.d}.usage FINAL WHERE provider = 'brightdata' AND source = 'x_posts' ORDER BY source_id`);
    expect(usage.find((u) => u.source_id === lovable.id)).toMatchObject({ records: 3, new_records: 2 });
    expect(Number(usage.find((u) => u.source_id === lovable.id)!.cost_usd)).toBeCloseTo(0.0045, 5);
    expect(usage).toHaveLength(3);                                    // 没有新帖的账号也记一行 0，信源状态靠它知道跑成功了
    const stored = await store.db.query<Row>(`SELECT external_id, source_id, kind FROM ${store.d}.mentions WHERE platform = 'x' ORDER BY external_id`);
    expect(stored).toEqual([{ external_id: '1001', source_id: lovable.id, kind: 'official' }, { external_id: '1002', source_id: lovable.id, kind: 'official' }]);
    // 下一次从收到的最新一条（含转推）之后 1 秒开始；没收到内容的账号起点不变
    triggers.length = 0;
    await bd.triggerXAccounts([lovable, bolt], {}, api, new Date('2026-10-10T16:00:00Z'));
    expect(triggers[0].inputs.find((i) => i.url.endsWith('/Lovable'))!.start_date).toBe('2026-10-09T11:00:01.000Z');
    expect(triggers[0].inputs.find((i) => i.url.endsWith('/boltdotnew'))!.start_date).toBe('2026-10-08T16:00:00.000Z');
    expect(triggers[0].params.limit_per_input).toBe(20);              // 没有额度时用源自己的上限（出厂 20）
  });

  test('X 官号触发失败时列出失败的源；快照失败记到各账号头上', async () => {
    const bd = mod.get(BrightDataService);
    const cursor = await byName('X 官号 @cursor_ai');
    const failing: BdApi = { trigger: async () => { throw new Error('Bright Data trigger 500: boom'); }, progress: async () => 'failed', download: async () => [] };
    const res = await bd.triggerXAccounts([cursor], {}, failing);
    expect(res.failed_ids).toEqual([cursor.id]);
    expect(res.sources[cursor.id].error).toContain('500');
    await store.setState('bd_job', 'snapF', { snapshot_id: 'snapF', dataset: 'x_posts', brand: '', keyword: '', source_id: '', run: 'r', status: 'running', triggered_at: Date.now() / 1000, accounts: { cursor_ai: { id: cursor.id, product: 'cursor', handle: 'cursor_ai' } } });
    const out = await bd.collect(failing);
    expect(out.failed).toBeGreaterThanOrEqual(1);   // 上一条用例最后那次触发留下的快照也在这里一并失败
    expect(out.sources[cursor.id].error).toContain('failed');
  });

  test('X 官方接口：按当日额度取，当日预算用完后只跑自家产品的源', async () => {
    const x = mod.get(XService);
    const search = await byName('X · Lovable 提及'), ownSearch = (await strategy.sources()).find((s) => s.type === 'x_search' && s.product === 'medo')!;
    const asked: Record<string, number> = {};
    let n = 0;
    const api: XApi = {
      search: async (query, max) => { asked[query] = max; const id = String((BigInt(Date.now() - 1288834974657) << 22n) + BigInt(++n)); return { data: [{ id, text: `t ${id}`, author_id: 'a', created_at: new Date().toISOString() }], includes: { users: [{ id: 'a', username: 'u' }] }, meta: { newest_id: id } }; },
      count: async () => 0,
    };
    const r1 = await x.runSources([search], api, { [search.id]: 12 });
    expect(Object.values(asked)[0]).toBe(12);
    // 额度比一页还小：X 一页最少按 10 条返回并计费，所以按 10 条要，拿回来的全部留下、全部记账
    const bolt = await byName('X · Base44 提及');
    const many: XApi = { search: async (_q, max) => { asked.bolt = max; return { data: Array.from({ length: 10 }, (_, i) => ({ id: String((BigInt(Date.now() - 1288834974657) << 22n) + BigInt(1000 + i)), text: `b ${i}`, author_id: 'a', created_at: new Date().toISOString() })), includes: { users: [{ id: 'a', username: 'u' }] }, meta: {} }; }, count: async () => 0 };
    const rb = await x.runSources([bolt], many, { [bolt.id]: 3 });
    expect(asked.bolt).toBe(10);
    expect((rb.sources as Record<string, any>)[bolt.id]).toEqual({ got: 10, new: 10 });
    const billed = await store.db.query<Row>(`SELECT records, cost_usd FROM ${store.d}.usage FINAL WHERE source_id = '${bolt.id}' AND provider = 'x_api'`);
    expect(billed).toHaveLength(1);
    expect(Number(billed[0].records)).toBe(10);
    expect(Number(billed[0].cost_usd)).toBeCloseTo(0.05, 5);
    expect((r1.sources as Record<string, any>)[search.id]).toEqual({ got: 1, new: 1 });
    // 把今天竞品的 X 花费记到当日预算之上
    await store.recordUsage('x_api', 'x_search', 'lovable', 100, 100, 'fill-day', 0.5, search.id);
    const r2 = await x.runSources([search, ownSearch], api);
    expect((r2.sources as Record<string, any>)[search.id]).toBe('skipped: daily budget');
    expect((r2.sources as Record<string, any>)[ownSearch.id]).toMatchObject({ got: 1 });
  });

  test('订阅源带条件请求：没变化时 304 不解析；一轮新条目有上限', async () => {
    const free = mod.get(FreeSourcesService);
    const src = { ...(await byName('latent.space/feed')), cap: 0 };
    const item = (i: number) => `<item><title>Post ${i}</title><link>https://example.com/p/${i}</link><guid>g${i}</guid><pubDate>${new Date(Date.now() - i * 60_000).toUTCString()}</pubDate><description>about ai agent ${i}</description></item>`;
    const rss = (ids: number[]) => `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${ids.map(item).join('')}</channel></rss>`;
    const seenHeaders: Record<string, string>[] = [];
    let body = rss([1, 2, 3]), status = 200;
    const f: Fetcher = async (_url, headers = {}) => { seenHeaders.push(headers); return { ok: status === 200, status, text: async () => body, json: async () => ({}), headers: { get: (k: string) => (k === 'etag' ? '"v1"' : k === 'last-modified' ? 'Fri, 09 Oct 2026 10:00:00 GMT' : null) } }; };
    const first = await free.runPages([src], f);
    expect((first.sources as Record<string, any>)[src.id]).toMatchObject({ entries: 3, new: 3, baseline: true });
    status = 304;
    const second = await free.runPages([src], f);
    expect(seenHeaders[1]).toMatchObject({ 'If-None-Match': '"v1"', 'If-Modified-Since': 'Fri, 09 Oct 2026 10:00:00 GMT' });
    expect((second.sources as Record<string, any>)[src.id]).toEqual({ entries: 0, new: 0, not_modified: true });
    // 一次冒出 40 条新的：只收 PAGE_NEW_PER_RUN 条，其余记为已见，下一轮不会再补进来
    status = 200; body = rss(Array.from({ length: 40 }, (_, i) => 100 + i));
    const third = await free.runPages([src], f);
    expect((third.sources as Record<string, any>)[src.id].new).toBe(PAGE_NEW_PER_RUN);
    const fourth = await free.runPages([src], f);
    expect((fourth.sources as Record<string, any>)[src.id].new).toBe(0);
  });

  test('重算信源状态：成败来自任务记录，额度来自预算；采集计划据此跳过', async () => {
    const hn = await byName('HN · lovable'), page = await byName('lovable.dev/changelog'), feed = await byName('dev.to/feed/tag/nocode'), search = await byName('X · Bolt 提及'), acct = await byName('X 官号 @v0');
    // 任务记录：hn 一直成功；page 先成功后连续失败 3 轮
    await tasks.run('collect_daily', 'test', {}, async () => ({ hn: { sources: { [hn.id]: { got: 3, new: 1 } } }, pages: { sources: { [page.id]: { entries: 5, new: 0 } } } }));
    for (let i = 0; i < DEGRADED_AFTER_FAILURES; i++) await tasks.run('collect_daily', 'test', {}, async () => ({ hn: { sources: { [hn.id]: { got: 1, new: 0 } } }, pages: { sources: { [page.id]: { error: 'HTTP 503' } } }, x: { sources: { [search.id]: 'skipped: budget' } } }));
    // feed：判过很多条几乎没有有用的 → 自动停用
    const ms = Array.from({ length: MUTE_MIN_LABELED }, (_, i) => mention({ platform: 'feed', external_id: `mute-${i}`, title: `t ${i}`, text: 'x', source_id: feed.id, published_at: new Date() }));
    await store.upsertMentions(ms);
    await store.upsertLabels(ms.map((m) => label({ platform: m.platform, external_id: m.external_id, relevant: true, useful: false, brand: 'other', prompt_version: 'enrich_v4', model: 'fake' })));
    // 另一个订阅源：同样多条，但都是规则预筛掉的（没花打标费）→ 不算低产出，不停
    const feed2 = await byName('dev.to/feed/tag/lowcode');
    const rs = Array.from({ length: MUTE_MIN_LABELED }, (_, i) => mention({ platform: 'feed', external_id: `rule-${i}`, title: `r ${i}`, text: 'x', source_id: feed2.id, published_at: new Date() }));
    await store.upsertMentions(rs);
    await store.upsertLabels(rs.map((m) => label({ platform: m.platform, external_id: m.external_id, relevant: false, brand: 'other', prompt_version: 'enrich_v4', model: 'rule/no-term' })));
    // Bright Data 只是触发成功、快照还没收到：不算抓成功
    const acct2 = await byName('X 官号 @Replit');
    await tasks.run('collect_daily', 'test', {}, async () => ({ x_accounts: { jobs: 1, triggered: { [acct2.id]: { snapshot: 's1', limit: 5 } }, sources: {}, failed_ids: [] } }));
    const out = await state.refresh();
    expect(out.muted).toEqual([feed.id]);
    expect((await strategy.sources(false)).find((s) => s.id === feed.id)!.enabled).toBe(false);
    expect((await strategy.sources(false)).find((s) => s.id === feed2.id)!.enabled).toBe(true);
    expect((await state.states())[acct2.id].health).toBe('unknown');
    // 人把它重新启用之后，再重算也不会又停掉
    await strategy.applyChanges([{ key: 'sources', op: 'update', id: feed.id, field: 'enabled', value: true }], 'u', '重新启用');
    expect((await state.refresh()).muted).toEqual([]);
    expect((await strategy.sources(false)).find((s) => s.id === feed.id)!.enabled).toBe(true);
    // 重算出来的状态直接喂给采集计划：正常的源照常抓，付费源带上额度
    // 预算不够时付费源会被排成隔几天抓一次，轮到哪天由源 id 决定：挑一个两个源都轮到的日子，测试才不随日期变
    const st0 = await state.states();
    let due = new Date();
    for (let i = 0; i < 60 && ![search, acct].every((x) => dueToday(x.id, st0[x.id].cadence_days, due)); i++) due = new Date(due.getTime() + DAY);
    const real = await state.plan([hn, search, acct], due);
    expect(real.run.map((s) => s.id).sort()).toEqual([hn.id, search.id, acct.id].sort());
    expect(real.quota[search.id]).toBeGreaterThanOrEqual(10);
    expect(real.quota[acct.id]).toBeGreaterThanOrEqual(5);
    const st = await state.states();
    expect(st[hn.id]).toMatchObject({ health: 'healthy', consecutive_failures: 0, quota: -1 });
    expect(st[page.id]).toMatchObject({ health: 'degraded', consecutive_failures: DEGRADED_AFTER_FAILURES, last_error: 'HTTP 503' });
    expect(st[page.id].failing_since).not.toBe('');
    expect(st[search.id].health).toBe('unknown');                    // 被预算跳过不算成功也不算失败
    expect(st[search.id].quota).toBeGreaterThan(0);                  // 付费源拿到当日额度（默认 x_daily_usd 0.3）
    expect(st[acct.id].quota).toBeGreaterThan(0);
    const own = (await strategy.sources()).find((s) => s.type === 'x_search' && s.product === 'medo')!;
    expect(st[own.id].quota).toBe(-1);

    // 采集计划：失效的源平时跳过、周一试抓；额度 0 的付费源跳过；连续失败的隔天再试
    const row = (id: string, o: Record<string, unknown>) => ({ source_id: id, health: 'healthy', consecutive_failures: 0, failing_since: '', last_error: '', last_ok_at: '', last_item_at: '', items_per_day: 0, labeled: 0, useful: 0, cost_usd: 0, quality: 0.5, quota: -1, cadence_days: 1, slow_since: '', note: '', updated_at: new Date(), ...o });
    await store.db.insert('source_stats', [row(hn.id, { health: 'failed', consecutive_failures: 20 }), row(search.id, { quota: 0, note: '当日预算已分完' }), row(acct.id, { quota: 7 }), row(page.id, { health: 'degraded', consecutive_failures: 5 })]);
    (state as any).cache = undefined;
    const tuesday = new Date('2026-10-13T16:00:00Z'), monday = new Date('2026-10-12T16:00:00Z');
    const p = await state.plan([hn, search, acct, page], tuesday);
    expect(p.skipped[hn.id]).toContain('失效');
    expect(p.skipped[search.id]).toBe('当日预算已分完');
    expect(p.quota).toEqual({ [acct.id]: 7 });
    expect(p.run.map((s) => s.id)).toContain(acct.id);
    expect((await state.plan([hn], monday)).run).toHaveLength(1);    // 周一试抓
    expect((await state.plan([hn], tuesday, true)).run).toHaveLength(1);   // 手动指定这个源：不用等周一
    // 自家产品的源从不跳过，哪怕状态是失效
    await store.db.insert('source_stats', [row(own.id, { health: 'failed', consecutive_failures: 99, quota: 0 })]);
    (state as any).cache = undefined;
    expect((await state.plan([own], tuesday)).run).toHaveLength(1);
    const pageDays = [0, 1].map((d) => new Date(tuesday.getTime() + d * DAY));
    const ran = await Promise.all(pageDays.map(async (d) => (await state.plan([page], d)).run.length));
    expect(ran.sort()).toEqual([0, 1]);                              // 两天里只抓一天
    // 没有状态的新源照常抓
    expect((await state.plan([{ ...hn, id: 'brand-new' }], tuesday)).run).toHaveLength(1);
  });

  test('采集管线：跳过的源写进任务输出，自家产品的官号不走 Bright Data；触发失败的官号这一轮回退到 X 官方接口', async () => {
    const pipeline = mod.get(PipelineService);
    const bd = mod.get(BrightDataService), x = mod.get(XService);
    const called: string[][] = [];
    let failTrigger = false;
    (bd as any).triggerXAccounts = async (srcs: { id: string }[]) => { called.push(srcs.map((s) => s.id)); return failTrigger ? { jobs: 0, triggered: {}, sources: Object.fromEntries(srcs.map((s) => [s.id, { error: 'Bright Data trigger 500' }])), failed_ids: srcs.map((s) => s.id) } : { jobs: 0, triggered: {}, sources: {}, failed_ids: [] }; };
    const xRan: string[][] = [];
    (x as any).runSources = async (srcs: { id: string }[]) => { xRan.push(srcs.map((s) => s.id)); return { sources: Object.fromEntries(srcs.map((s) => [s.id, { got: 0, new: 0 }])) }; };
    const all = await strategy.sources();
    const ownAcct = all.find((s) => s.type === 'x_account' && s.product === 'medo')!, acct = await byName('X 官号 @v0'), search = await byName('X · Bolt 提及');
    const res = await pipeline.collectSources([ownAcct, acct, search]);
    expect(called).toEqual([[acct.id]]);
    expect(xRan).toEqual([[ownAcct.id]]);                             // search 额度 0 被跳过
    expect((res.skipped as Record<string, string>)[search.id]).toBe('当日预算已分完');
    failTrigger = true; xRan.length = 0;
    const res2 = await pipeline.collectSources([ownAcct, acct]);
    expect(xRan).toEqual([[ownAcct.id, acct.id]]);
    expect(res2.x_accounts_fallback).toEqual([acct.id]);
    // 同一轮里先失败后成功：健康状态按最后的结果算，不记成失败
    const { sourceOutcomes } = await import('../src/analytics/analytics.service');
    expect(sourceOutcomes(res2).filter(([id]) => id === acct.id).map(([, err]) => err)).toEqual(['Bright Data trigger 500', null]);
  });
});
