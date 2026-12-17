import type { TestingModule } from '@nestjs/testing';
import type { Row } from '../src/clickhouse/clickhouse.service';
import { MonidService } from '../src/collectors/monid-client';
import { assertPublicUrl, isPrivateAddress } from '../src/common/safe-fetch';
import { FreeSourcesService, PAGE_NEW_PER_RUN, absUrl, isReleaseNoise, type Fetcher } from '../src/collectors/free-sources.service';
import { XService } from '../src/collectors/x.service';
import { dupKeys, foldDuplicates, RULE_DUP_MODEL } from '../src/labeling/labeling.service';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { COST_MIN_LABELED, DEGRADED_AFTER_FAILURES, EXPLORE_QUOTA, FAILED_AFTER_DAYS, MAX_CADENCE_DAYS, SLOW_STOP_DAYS, allocate, dueToday, healthOf, isUnlimited, qualityOf, type PaidSource } from '../src/sources/source-rules';
import { MUTE_MIN_LABELED, SourceStateService } from '../src/sources/source-state.service';
import { StrategyService } from '../src/strategy/strategy.service';
import { PipelineService } from '../src/tasks/pipeline.service';
import { TasksService } from '../src/tasks/tasks.service';
import { coreModule, FakeMonid, seedFixtures } from './helpers';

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
  const src = (id: string, o: Partial<PaidSource> = {}): PaidSource => ({ id, pool: 'monid', own: false, unitPrice: 0.005, minBatch: 10, itemsPerDay: 10, labeled: 100, useful: 30, cost: 0.5, manualCap: 0, failed: false, ...o });
  const today = '2026-10-12';

  test('额度跟着真实新增量走，能涨也能落；不低于一次请求的最小计费量', () => {
    const a = allocate([src('busy', { itemsPerDay: 20 }), src('quiet', { itemsPerDay: 1 }), src('bd', { pool: 'other', unitPrice: 0.0015, minBatch: 5, itemsPerDay: 1 })], { monid: 10, other: 10 }, today);
    expect(a.busy.quota).toBe(28);    // 20 × 1.3 + 2
    expect(a.quiet.quota).toBe(10);   // 想要 4 条，但 X 一页最少按 10 条计费
    expect(a.bd.quota).toBe(5);
    expect(a.busy.cadence_days).toBe(1);
  });

  test('预算 -1 表示不限：每个源按 cap 拿满，没设 cap 按真实新增量，不降频；0 仍然分不到额度', () => {
    const a = allocate([src('capped', { manualCap: 300, itemsPerDay: 5 }), src('busy', { itemsPerDay: 100, cost: 50, useful: 1 }), src('quiet', { itemsPerDay: 0 }), src('dead', { failed: true })], { monid: -1 }, today);
    expect(a.capped).toMatchObject({ quota: 300, cadence_days: 1 });
    expect(a.busy).toMatchObject({ quota: 132, cadence_days: 1 });    // 100 × 1.3 + 2，单条成本再高也不降频
    expect(a.quiet.quota).toBe(Math.max(EXPLORE_QUOTA, 10));
    expect(a.dead.quota).toBe(0);
    expect(allocate([src('z')], { monid: 0 }, today).z.quota).toBe(0);
    expect([isUnlimited(-1), isUnlimited('-1'), isUnlimited(0), isUnlimited(5)]).toEqual([true, true, false, false]);
  });

  test('每个数据集一个预算池：线索的源再多也不挤占产品情报的额度，没配预算的池分不到额度', () => {
    const pi = [src('pi1'), src('pi2')];
    const alone = allocate(pi, { product_intel: 10 }, today);
    const mkt = Array.from({ length: 40 }, (_, i) => src(`mkt${i}`, { pool: 'leads', itemsPerDay: 200 }));
    const mixed = allocate([...pi, ...mkt], { product_intel: 10, leads: 0.5 }, today);
    expect(mixed.pi1).toEqual(alone.pi1);
    expect(mixed.pi2).toEqual(alone.pi2);
    expect(mixed.mkt0.quota).toBeLessThan(Math.ceil(200 * 1.3) + 2);   // 线索池自己预算不够，按自己的比例缩
    expect(allocate(mkt.slice(0, 1), { product_intel: 10 }, today).mkt0.quota).toBe(0);
  });

  test('自家产品不限量、不占预算；失效的源不给额度', () => {
    const a = allocate([src('own', { own: true, itemsPerDay: 500 }), src('dead', { failed: true }), src('s')], { monid: 0.1 }, today);
    expect(a.own.quota).toBe(-1);
    expect(a.dead.quota).toBe(0);
    expect(a.s.quota).toBe(15);       // 预算 0.1 没被自家产品占掉
  });

  test('预算不够时所有源按同一比例缩，不让一个源把预算拿光；缩到不足一次最小请求的改成隔几天抓', () => {
    // 4 个源各想要 60 条 = 每个 $0.3，预算只有 $0.3：每个缩到 15 条
    const big = ['a', 'b', 'c', 'd'].map((id) => src(id, { itemsPerDay: 45 }));
    const even = allocate(big, { monid: 0.3 }, today);
    for (const id of ['a', 'b', 'c', 'd']) { expect(even[id].quota).toBe(15); expect(even[id].cadence_days).toBe(1); expect(even[id].note).toContain('按比例缩到 15 条'); }
    const spend = (al: ReturnType<typeof allocate>, list: PaidSource[]) => list.reduce((s, x) => s + (Math.max(0, al[x.id].quota) * x.unitPrice) / al[x.id].cadence_days, 0);
    expect(spend(even, big)).toBeLessThanOrEqual(0.3 + 1e-9);
    // 10 个源各想要 15 条 = 共 $0.75，预算 $0.3：缩完是 6 条，不够一页 → 每 2 天抓 10 条，日均花费仍在预算内
    const many = Array.from({ length: 10 }, (_, i) => src(`s${i}`));
    const stretched = allocate(many, { monid: 0.3 }, today);
    for (const s of many) { expect(stretched[s.id].quota).toBe(10); expect(stretched[s.id].cadence_days).toBe(2); }
    expect(spend(stretched, many)).toBeLessThanOrEqual(0.3 + 1e-9);
    // 预算小到要隔一周以上才轮得到：给 0 并写明原因，而不是悄悄不抓
    const starved = allocate(many, { monid: 0.3 / (MAX_CADENCE_DAYS + 1) }, today);
    expect(starved.s0.quota).toBe(0);
    expect(starved.s0.note).toContain('预算不够');
    expect(allocate(many, { monid: 0 }, today).s0.quota).toBe(0);
    expect(allocate(many, {}, today).s0.quota).toBe(0);   // 没配预算等于 0
  });

  test('新源和样本不足的源先给探索额度；人设的上限是封顶', () => {
    const a = allocate([src('new', { itemsPerDay: undefined, labeled: 0, useful: 0, cost: 0 }), src('few', { itemsPerDay: 1, labeled: COST_MIN_LABELED - 1 }), src('capped', { itemsPerDay: 50, manualCap: 20 }), src('tinycap', { itemsPerDay: 50, manualCap: 3 })], { monid: 10 }, today);
    expect(a.new.quota).toBe(EXPLORE_QUOTA);
    expect(a.few.quota).toBe(EXPLORE_QUOTA);
    expect(a.capped.quota).toBe(20);
    expect(a.tinycap.quota).toBe(10);   // 人设的上限比一页还小时，仍按一页抓：反正要付 10 条的钱
  });

  test('单条成本长期高于同类 3 倍：先降到每 3 天一次，14 天不改善就停抓；改善了就恢复', () => {
    const peers = [src('a', { cost: 0.3, useful: 30 }), src('b', { cost: 0.3, useful: 30 }), src('c', { cost: 0.3, useful: 30 })];
    const bad = src('bad', { cost: 1, useful: 2 });           // 0.5 / 条，同类中位数 0.01
    const d1 = allocate([...peers, bad], { monid: 10 }, today);
    expect(d1.bad.cadence_days).toBe(3);
    expect(d1.bad.slow_since).toBe(today);
    expect(d1.bad.quota).toBeGreaterThan(0);
    const later = (days: number) => new Date(Date.parse(today) + days * DAY).toISOString().slice(0, 10);
    const d13 = allocate([...peers, { ...bad, slowSince: today }], { monid: 10 }, later(SLOW_STOP_DAYS - 1));
    expect(d13.bad.quota).toBeGreaterThan(0);
    expect(d13.bad.slow_since).toBe(today);                   // 起点不随每天重算漂移
    const d14 = allocate([...peers, { ...bad, slowSince: today }], { monid: 10 }, later(SLOW_STOP_DAYS));
    expect(d14.bad.quota).toBe(0);
    const recovered = allocate([...peers, { ...bad, useful: 60, slowSince: today }], { monid: 10 }, later(5));
    expect(recovered.bad.cadence_days).toBe(1);
    expect(recovered.bad.slow_since).toBe('');
    // 判过很多条一条有用都没有：成本算无穷大，同样先降频
    expect(allocate([...peers, src('zero', { useful: 0 })], { monid: 10 }, today).zero.cadence_days).toBe(3);
    // 样本不足时不判
    expect(allocate([...peers, src('thin', { labeled: COST_MIN_LABELED - 1, useful: 0, cost: 1 })], { monid: 10 }, today).thin.cadence_days).toBe(1);
  });

  test('两个计费方各用各的预算', () => {
    const a = allocate([src('x1'), src('bd1', { pool: 'other', unitPrice: 0.0015, minBatch: 5 })], { monid: 0, other: 1 }, today);
    expect(a.x1.quota).toBe(0);
    expect(a.bd1.quota).toBe(15);
  });

  test('按条计费的官号按真实发帖量估花费：发帖少的不会因为探索额度把预算占满', () => {
    // 50 个官号每天只发 1 条、样本不足（额度 10）：按额度估要 50 × 10 × 0.0015 = 0.75，超出 0.4 会全被缩；按发帖量估只要 0.3
    const bd = (i: number, o: Partial<PaidSource> = {}) => src(`bd${i}`, { pool: 'other', unitPrice: 0.0015, minBatch: 5, itemsPerDay: 1, labeled: 5, perItemBilling: true, ...o });
    const a = allocate(Array.from({ length: 50 }, (_, i) => bd(i)), { other: 0.4 }, today);
    expect(a.bd0.quota).toBe(EXPLORE_QUOTA);
    expect(a.bd0.cadence_days).toBe(1);
    // 不按条计费时照旧按额度估，同样的源会被缩
    const b = allocate(Array.from({ length: 50 }, (_, i) => bd(i, { perItemBilling: false })), { other: 0.4 }, today);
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
    expect(rules[0]).toMatchObject({ relevant: false, model: RULE_DUP_MODEL, summary_zh: '', rule_reason: '规则：与另一条订阅源内容重复（同链接或同标题）' });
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

describe('db-backed', () => {
  let mod: TestingModule;
  let store: StoreService, strategy: StrategyService, state: SourceStateService, tasks: TasksService;
  beforeAll(async () => {
    mod = await coreModule('radar_test_sources');
    store = mod.get(StoreService); strategy = mod.get(StrategyService); state = mod.get(SourceStateService); tasks = mod.get(TasksService);
    await seedFixtures(strategy);
  });
  afterAll(async () => { await mod.close(); });
  const byName = async (name: string) => (await strategy.sources('product_intel', false)).find((s) => s.name === name)!;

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

  test('Wizstar 官网经 Monid 采集，同一个源 ID 进变更证据；空页记失败且照实记费', async () => {
    const free = mod.get(FreeSourcesService), monid = mod.get(MonidService);
    const url = 'https://www.wizstar.com/pricing';
    const src = { ...(await byName('lovable.dev/changelog')), id: 'wizstar-pricing-test', product: 'wizstar', params: { url, role: 'wizstar_official' } };
    const direct = jest.fn(async () => { throw new Error('不应直连'); });
    const api = new FakeMonid(() => ({ html: '<main><h1>Wizstar Pricing</h1><p>Current plan details.</p></main>' }), 0.001);
    const previous = monid.override;
    monid.override = api;
    try {
      expect((await free.runPages([src], direct)).sources).toMatchObject({ [src.id]: { entries: 1, new: 0, baseline: true } });
      expect(api.calls[0]).toMatchObject({ provider: 'mrscraper', endpoint: '/scrape/html', input: { body: { url, browserRendering: true, super: false } } });
      api.handler = () => ({ html: '<main><h1>Wizstar Biz Plan</h1><p>New team plan.</p></main>' });
      expect((await free.runPages([src], direct)).sources).toMatchObject({ [src.id]: { entries: 1, new: 1 } });
      expect(await store.db.query<Row>(`SELECT platform, source_id FROM ${store.d}.mentions WHERE source_id = '${src.id}'`))
        .toEqual([{ platform: 'changelog', source_id: src.id }]);
      api.handler = () => ({ html: '<main></main>' });
      expect((await free.runPages([src], direct)).sources).toMatchObject({ [src.id]: { error: 'Wizstar 官网未返回可用的公开条目' } });
      expect(direct).not.toHaveBeenCalled();
      expect(await store.db.query<Row>(`SELECT count() AS n FROM ${store.d}.usage WHERE provider = 'glasser' AND source_id = '${src.id}' AND cost_usd > 0`))
        .toEqual([{ n: 3 }]);
    } finally { monid.override = previous; }
  });

  test('重算信源状态：成败来自任务记录，额度来自预算；采集计划据此跳过', async () => {
    const hn = await byName('HN · lovable'), page = await byName('lovable.dev/changelog'), feed = await byName('dev.to/feed/tag/nocode'), search = await byName('X · Bolt 提及'), acct = await byName('X 官号 @v0');
    // 任务记录：hn 一直成功；page 先成功后连续失败 3 轮
    await tasks.run('collect_daily', 'test', {}, async () => ({ hn: { sources: { [hn.id]: { got: 3, new: 1 } } }, pages: { sources: { [page.id]: { entries: 5, new: 0 } } } }));
    for (let i = 0; i < DEGRADED_AFTER_FAILURES; i++) await tasks.run('collect_daily', 'test', {}, async () => ({ hn: { sources: { [hn.id]: { got: 1, new: 0 } } }, pages: { sources: { [page.id]: { error: 'HTTP 503' } } }, x: { sources: { [search.id]: 'skipped: budget' } } }));
    // feed：判过很多条几乎没有有用的 → 出停抓提案，批了才停
    const ms = Array.from({ length: MUTE_MIN_LABELED }, (_, i) => mention({ platform: 'feed', external_id: `mute-${i}`, title: `t ${i}`, text: 'x', source_id: feed.id, published_at: new Date() }));
    await store.upsertMentions(ms);
    await store.upsertLabels(ms.map((m) => label({ platform: m.platform, external_id: m.external_id, relevant: true, useful: false, brand: 'other', prompt_version: 'enrich_v4', model: 'fake' })));
    // 另一个订阅源：同样多条，但都是规则预筛掉的（没花打标费）→ 不算低产出，不停
    const feed2 = await byName('dev.to/feed/tag/lowcode');
    const rs = Array.from({ length: MUTE_MIN_LABELED }, (_, i) => mention({ platform: 'feed', external_id: `rule-${i}`, title: `r ${i}`, text: 'x', source_id: feed2.id, published_at: new Date() }));
    await store.upsertMentions(rs);
    await store.upsertLabels(rs.map((m) => label({ platform: m.platform, external_id: m.external_id, relevant: false, brand: 'other', prompt_version: 'enrich_v4', model: 'rule/no-term' })));
    // 任取一个付费源挂到自家产品上：自家的源不分额度
    const ownName = (await strategy.ownProduct())!.name;
    const cur = await strategy.get();
    const own = { ...cur.sources.find((s) => s.type === 'x_search' && s.dataset === 'product_intel' && s.id !== search.id)!, product: ownName };
    await strategy.setMany({ sources: cur.sources.map((s) => (s.id === own.id ? own : s)) }, 'u', '自家产品的源');
    const out = await state.refresh();
    expect(out.mute_proposed).toEqual([feed.id]);
    expect((await strategy.sources('product_intel', false)).find((s) => s.id === feed.id)!.enabled).toBe(true);
    const [prop] = await strategy.proposals('pending', 10, `created_by = 'system:source-quality'`);
    expect(prop.changes).toEqual([{ key: 'sources', op: 'update', id: feed.id, field: 'enabled', value: false }]);
    // 冷却期内再重算不会重复提
    expect((await state.refresh()).mute_proposed).toEqual([]);
    await strategy.decide(prop.proposal_id, 'approve', 'admin');
    expect((await strategy.sources('product_intel', false)).find((s) => s.id === feed.id)!.enabled).toBe(false);
    expect((await strategy.sources('product_intel', false)).find((s) => s.id === feed2.id)!.enabled).toBe(true);
    await strategy.applyChanges([{ key: 'sources', op: 'update', id: feed.id, field: 'enabled', value: true }], 'u', '重新启用');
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
    expect(st[search.id].quota).toBeGreaterThan(0);                  // 付费源拿到当日额度（glasser_daily_usd）
    expect(st[acct.id].quota).toBeGreaterThan(0);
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

  test('采集管线：跳过的源写进任务输出，X 的两类源都交给 Monid 采集', async () => {
    const pipeline = mod.get(PipelineService);
    const x = mod.get(XService);
    const xRan: string[][] = [];
    (x as any).runSources = async (srcs: { id: string }[]) => { xRan.push(srcs.map((s) => s.id)); return { sources: Object.fromEntries(srcs.map((s) => [s.id, { got: 0, new: 0 }])) }; };
    const all = await strategy.sources('product_intel');
    const acct = await byName('X 官号 @v0'), search = await byName('X · Bolt 提及');
    const ownAcct = { ...all.find((s) => s.type === 'x_account' && s.id !== acct.id)!, product: (await strategy.ownProduct())!.name };
    const res = await pipeline.collectSources([ownAcct, acct, search]);
    expect(xRan).toEqual([[ownAcct.id, acct.id]]);                    // search 额度 0 被跳过
    expect((res.skipped as Record<string, string>)[search.id]).toBe('当日预算已分完');
  });

  test('别的数据集的源：按数据集各自记账，额度从自己的预算池分，日预算设为 0 时分不到额度', async () => {
    const pipeline = mod.get(PipelineService);
    const x = mod.get(XService);
    await pipeline.seedOnce();   // 下面的 runOne 会先补出厂名单，对照要在补齐之后取
    await strategy.set('budget', { ...(await strategy.budget()), leads_daily_usd: 0 }, 'u', '线索日预算置 0');
    await state.refresh();
    const before = await state.states();
    await strategy.applyChanges([{ key: 'sources', op: 'add', id: 'mkt-acct', value: { type: 'x_account', dataset: 'leads', name: '线索账号 @someone', params: { handle: 'someone' } } }], 'u', '加一个线索源');
    expect((await strategy.sources('product_intel')).some((s) => s.id === 'mkt-acct')).toBe(false);
    expect((await strategy.sources('leads')).map((s) => s.id)).toContain('mkt-acct');
    const xRan: string[][] = [];
    (x as any).runSources = async (srcs: { id: string }[]) => { xRan.push(srcs.map((s) => s.id)); return { sources: {} }; };
    await pipeline.runOne('collect_daily', 'u', { type: 'x_account', force: true });
    expect(xRan.flat().length).toBeGreaterThan(0);
    await state.refresh();
    const after = await state.states();
    expect(after['mkt-acct'].quota).toBe(0);
    // 产品情报的额度和加线索源之前一样
    for (const s of await strategy.sources('product_intel')) expect([s.id, after[s.id]?.quota]).toEqual([s.id, before[s.id]?.quota]);
    await strategy.applyChanges([{ key: 'sources', op: 'remove', id: 'mkt-acct' }], 'u', '删掉');
  });
});
