import { DiscoveryPolicy, SearchSpec, type SearchPath } from '@medo-radar/shared';
import { MonidClient } from '../src/collectors/monid-client';
import { advance, allowed, catalogBlock, CONTRACTS, parsePage, parsePath, pathKey, searchInput } from '../src/discovery/paths';
import { directLink, discoveryPriority, jobOnly, type Material } from '../src/leads/outreach.rules';
import { displayOrder, type StoredOpportunity } from '../src/leads/outreach.store';
import { expiredBackups } from '../src/tasks/backup.service';
import { effortOf } from '../src/llm/llm.service';
import { DispatchDeadline } from '../src/common/dispatch-deadline';

const now = new Date('2026-12-14T08:00:00Z');
const spec = SearchSpec.parse({ channel: 'reddit', term: 'product demonstrations', language: 'en', market: 'GB',
  sort: 'relevance', days: 30, pages: 1, question: '反复制片的环节', stop: '只能实拍就停止' });

test('常规搜索不强制短语，原生参数分开，执行日期和理由不产生第二条路径', () => {
  expect(searchInput(spec, now)).toMatchObject({ query: spec.term, timeframe: 'month' });
  expect(searchInput({ ...spec, exact: true }, now)).toMatchObject({ query: '"' + spec.term + '"' });
  expect(searchInput({ ...spec, channel: 'x' }, now).query).toContain('since:');
  expect(searchInput({ ...spec, channel: 'sft_x' }, now).query).toContain('after:');
  expect(searchInput({ ...spec, channel: 'forums' }, now)).toMatchObject({ start_date: '20261114', gl: 'gb' });
  expect(parsePath({ ...spec, target: 'https://internal.invalid' })).toBeUndefined();
  expect(parsePath({ ...spec, term: 'site:another.net video' })).toBeUndefined();
  expect(pathKey(spec)).toBe(pathKey({ ...spec, question: '另一个核对理由', pages: 3 }));
  expect(pathKey(spec)).not.toBe(pathKey({ ...spec, exact: true }));
});

test('零授权与涨价均不能执行，按日降频和再探测不会抹掉历史', () => {
  expect(allowed(spec, DiscoveryPolicy.parse({}))).toBe(false);
  const policy = DiscoveryPolicy.parse({ channels: ['reddit'], dailyUsd: 0.1, dailyCalls: 10, exploratoryCalls: 2 });
  expect(allowed(spec, { ...policy, disabled: [pathKey(spec)] })).toBe(false);
  const entry = { provider: 'sft', endpoint: '/free/reddit/search', tags: ['free'],
    price: { type: 'PER_CALL', amount: { value: 0, currency: 'USD' } }, input: { body: { properties: { query: {} } } } };
  expect(catalogBlock(entry, CONTRACTS.sft_reddit, { query: 'editing' })).toBeNull();
  entry.price.amount.value = 0.001;
  expect(catalogBlock(entry, CONTRACTS.sft_reddit, { query: 'editing' })?.code).toBe('price');
  const original: SearchPath = { ...spec, id: pathKey(spec), successes: 0, misses: 1, status: 'trial', next: '', reason: '' };
  const result = { issued: 1, hits: 4, fresh: 0, subjects: 0, failed: false, reason: '重复' };
  const timed = advance(original, result, '2026-12-14', policy);
  expect(timed).toMatchObject({ status: 'cooldown', next: '2026-12-21' });
  expect(original.status).toBe('trial');
  expect(advance({ ...timed, status: 'probe' }, { ...result, fresh: 1, subjects: 1 }, timed.next, policy).status).toBe('trial');
});

test('目录不冒充商机，未知时间与真实发布时间可区分', () => {
  const data = { posts: [{ id: 'abc', url: 'https://www.reddit.com/r/shop/comments/abc/', title: 'How to shoot?', subreddit: 'shop' }] };
  const page = parsePage({ ...spec, channel: 'sft_reddit' }, data, 'r', 's', '', now);
  expect(page.items[0].post.published_at.getTime()).toBe(0);
  const groups = parsePage({ ...spec, channel: 'x_groups' }, { results: [{ id: '1234567', name: 'Store',
    url: 'https://x.com/i/communities/1234567' }] }, 'r', 's', '', now);
  expect(groups.items).toEqual([]);
  expect(groups.hints[0].id).toBe('1234567');
});

test('缺失费用按原编号 GET，实际为零与未取得金额不同', async () => {
  const calls: string[] = [];
  const api = new MonidClient('fixture', async (input, init) => {
    calls.push(init?.method ?? 'GET');
    const reply = { runId: 'abc', provider: 'sft', endpoint: '/free/reddit/search',
      providerResponse: { httpStatus: 200 }, status: 'COMPLETED', output: { posts: [] } };
    return Response.json(String(input).endsWith('abc') ? { ...reply, cost: { value: 0 } } : reply);
  });
  expect(await api.run('sft','/free/reddit/search',{ query: 'product' })).toMatchObject({ billing: 'confirmed', charge: 0 });
  expect(calls).toEqual(['POST','GET']);
});

test('否定性招聘表达保留原帖入口，没有领域词的岗位仍可调查', () => {
  const m = { kind: 'longform', platform: 'reddit', url: 'https://www.reddit.com/r/shop/comments/abc/',
    title: 'Making catalog clips instead of hiring a camera crew', text: 'How can we keep the pattern accurate?' } as Material;
  expect(jobOnly(m)).toBe(false);
  expect(directLink(m)).toBe('reply');
  expect(discoveryPriority({ ...m, title: 'Coordinador de catálogo', text: 'Actualiza fichas y revisa devoluciones', platform: 'jobs' })).toBeGreaterThan(0);
});

test('非空展示集可切换偏好，个人与企业适用同一种事实加分，输入与资格不变', () => {
  const card = (id: string, quote: string) => ({ id, data: { expiresAt: '2026-12-30', proposal: { facts: [{ quote, role: 'operation' }] } } } as StoredOpportunity);
  const list = [card('a','Choosing a tool'), card('b','I edit videos weekly for my shop'), card('c','A partner integration with our SDK')];
  const copy = JSON.stringify(list);
  for (const weight of [0, 1, -1]) {
    const ordered = displayOrder(list, { production: weight, recurring: weight, pressure: weight, integration: weight, agency: weight });
    expect(ordered.map((x) => x.id).sort()).toEqual(['a','b','c']);
    expect(JSON.stringify(list)).toEqual(copy);
  }
  expect(displayOrder(list)[0].id).toBe('b');
  const producer = card('d','Our creative agency supplies several clients.');
  expect(displayOrder([list[0],producer,list[1]]).map((x) => x.id)).toEqual(['b','d','a']);
});

test('备份轮转只匹配每日归档，不匹配切换前永久恢复点', () => {
  const old = '2026-10-30-' + 'a'.repeat(32) + '.zip';
  expect(expiredBackups([old, 'wizstar-before-20260101.zip'], now)).toEqual([old]);
});


test('三次独立业务日从公开信号生成下一版、实际请求且同日重启不重扣', async () => {
  const { coreModule, FakeMonid, FakeLlm } = await import('./helpers');
  const { DiscoveryService } = await import('../src/discovery/discovery.service');
  const { MonidService } = await import('../src/collectors/monid-client');
  const { StoreService } = await import('../src/mentions/store.service');
  const { StrategyService } = await import('../src/strategy/strategy.service');
  const { ClickHouseService } = await import('../src/clickhouse/clickhouse.service');
  const fake = new FakeLlm((_prompt, user) => {
    const context = JSON.parse(user);
    const expand = context.evidence.filter((v: { venue: string }) => v.venue === 'PublicStudio').map((v: { ref: string }) => v.ref);
    return { paths: [spec], expand, discover: ['search regional business posts'] };
  });
  const mod = await coreModule('radar_test_discovery_cycle', fake);
  const db = mod.get(ClickHouseService);
  try {
    const svc = mod.get(DiscoveryService), cfg = mod.get(StrategyService), store = mod.get(StoreService);
    const mock = new FakeMonid(() => ({ data: { posts: [{ id: 'ab12', subreddit: 'PublicStudio', title: 'Editing for our clients',
      selftext: 'Can a small team revise every version before the monthly delivery?', createdUtc: Math.floor(now.getTime()/1000) }] } }), 0.0003);
    let interrupted = false;
    mod.get(MonidService).override = Object.assign(mock, {
      discover: async (query: string) => {
        if (!interrupted && query === 'search regional business posts') {
          interrupted = true;
          throw new Error('catalog interrupted');
        }
        return [];
      },
      inspect: async (provider: string, endpoint: string) => ({ provider, endpoint, price: { type: 'PER_UNIT_MATRIX', amount: { value: 0.0003, currency: 'USD' } },
        input: { body: { properties: { subreddit: {}, query: {}, timeframe: {}, sort: {}, max_cost_usd: {} } } } }),
    });
    await cfg.set('discovery', { channels: ['reddit','subreddit'], dailyCalls: 8, dailyUsd: 0.1, exploratoryCalls: 5 }, 'admin');
    const day = (i: number) => new Date(now.getTime()+i*86400000);
    await expect(svc.search('s1',day(0))).rejects.toThrow('catalog interrupted');
    await svc.search('s1-resume',day(0));
    expect(fake.calls.filter((x) => x.opts.task === 'search_plan')).toHaveLength(1);
    expect(mock.calls).toHaveLength(1);
    const firstVersion = await cfg.currentVersion();
    expect(firstVersion).toBeGreaterThan(2);
    await svc.review('r1',day(0));
    expect((await cfg.get()).paths).toHaveLength(1);
    await svc.search('s2',day(1));
    // 截止时段内已有核准路径。次日直接采集，不依赖新一笔规划调用。
    expect(fake.calls.filter((x) => x.opts.task === 'search_plan')).toHaveLength(1);
    expect(mock.calls).toHaveLength(2);
    await store.setState('discovery_fact','reddit:t3_ab12',{ venue: 'PublicStudio', source: pathKey(spec), operation: 'monthly client revisions' });
    await store.setState('discovery_fact','reddit:t3_other',{ venue: 'OtherForum', source: pathKey(spec), operation: 'unrelated event' });
    await svc.review('r2',day(1));
    const first = (await cfg.get()).paths!;
    expect(first.some((v) => v.target === 'OtherForum')).toBe(false);
    expect(first.find((v) => v.channel === 'subreddit')).toMatchObject({ target: 'PublicStudio', parent: pathKey(spec) });
    await svc.search('s3',day(2));
    const before = mock.calls.length;
    expect(mock.calls.some((v) => v.endpoint === '/reddit.subreddit_search' && v.input.subreddit === 'PublicStudio')).toBe(true);
    await svc.review('r3',day(2));
    await svc.search('s3-retry',day(2));
    expect((await svc.review('r3-retry',day(2)))).toMatchObject({ replay: true });
    expect(mock.calls).toHaveLength(before);
    expect((await svc.audit('2026-12-16')).requests).toHaveLength(1);
    expect(first.find((v) => v.channel === 'reddit')?.status).toBe('cooldown');
    expect((await db.query('SELECT count() AS n FROM ' + store.d + '.mentions FINAL'))[0].n).toEqual(1);
    expect((await db.query("SELECT count() AS n FROM " + store.d + ".state FINAL WHERE scope='source_hit'"))[0].n).toBeGreaterThan(1);
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_discovery_cycle');
    await mod.close();
  }
});


test.each(['none','deadline','timeout'])('无档案招聘取得独立证据可交付间接项目。复核中断 %s，已完成动作不重买', async (mode) => {
  const interruptReview = mode !== 'none';
  const { coreModule, FakeMonid, FakeLlm } = await import('./helpers');
  const { BuyerResearch } = await import('../src/leads/outreach.research');
  const { OutreachService } = await import('../src/leads/outreach.service');
  const { OutreachStore } = await import('../src/leads/outreach.store');
  const { StoreService } = await import('../src/mentions/store.service');
  const { mention } = await import('../src/mentions/types');
  const { MonidService } = await import('../src/collectors/monid-client');
  const { ClickHouseService } = await import('../src/clickhouse/clickhouse.service');
  const { StrategyService } = await import('../src/strategy/strategy.service');
  const org = 'Fixture Orchard', hiring = 'We need an editor for social campaigns.';
  const workflow = 'Our producers re-record training modules for every new client.';
  let interruption = mode !== 'timeout', hold = interruptReview;
  const model = new FakeLlm((_sys, user) => {
    const input = JSON.parse(user);
    if (Array.isArray(input)) return { items: input.map((r) => r.supplement ?
      { id: r.id, kind: 'watch', request: r.text, evidenceOnly:true, reason: '本案背景' } :
      { id: r.id, kind: 'watch', organization: org, request: hiring, reason: '核实制作流程' }) };
    if (input.options) {
      if (input.history.length === 1 && interruption) { interruption = false; throw new Error('simulated timeout'); }
      const action = ['identify','visit','contact','decide'][input.history.length];
      return { action, ref: action === 'visit' ? 'p1' : action === 'contact' ? 'p2' : '', reason: '确认入口与版本工作' };
    }
    if (hold) {
      hold = false;
      if (mode === 'timeout') throw Object.assign(new Error('timeout'),{name:'TimeoutError'});
      throw new DispatchDeadline();
    }
    return { decision: '可询问', opportunities: [{
      kind: 'partner', direct: false, topic: 'presenter', project: '培训更新', route: 'r1', who: org,
      headline: '团队在招募制作人员', context: '按客户重复制作培训内容', angle: '问改稿后需不需要重录', unknown: '讲师许可',
      hypothesis: '可能适合口播样片', experiment: '比较一次更新', exit: '禁止生成内容时放弃',
      opening: 'Wizstar here. Which modules do you record again?', openingZh: '哪些模块需要重新录制？',
      trigger: hiring, capabilityIds: ['voice'], facts: [
        { ref: 'm1', role: 'operation', quote: hiring, fact: '招募剪辑人员' },
        { ref: 'm2', role: 'constraint', quote: workflow, fact: '按客户重录' },
      ],
    }] };
  });
  const mod = await coreModule('radar_test_company_inquiry', model);
  const db = mod.get(ClickHouseService);
  try {
    const strategy = mod.get(StrategyService);
    await strategy.set('discovery', { channels: ['web'], dailyCalls: 3, dailyUsd: 0.02, perCompany: 4 }, 'admin');
    const api = new FakeMonid(() => ({ data: { results: [{ title: org, link: 'https://fixtureorchard.co/', snippet: org + ' services' }] } }));
    mod.get(MonidService).override = Object.assign(api, { inspect: async (provider: string, endpoint: string) => ({
      provider, endpoint, price: { type: 'PER_UNIT_MATRIX', amount: { value: 0.00044, currency: 'USD' } },
      input: { body: { properties: { query: {}, gl: {}, hl: {}, timeframe: {}, limit: {}, requireDirectLinks: {}, max_cost_usd: {} } } },
    }) });
    mod.get(BuyerResearch).fetchPage = async (url) => ({ url, html: url.includes('/contact')
      ? '<body>External partnerships and business inquiries. <form><input><textarea></textarea></form></body>'
      : '<title>Fixture Orchard</title><body><main>Fixture Orchard. ' + workflow + '</main><a href="/contact">Partnerships</a></body>' });
    await db.insert('capabilities', [{ capability_id: 'voice', name: '授权口播', domain: '数字人视频', status: '官方确认', basis: '公开资料',
      entry: '', statement: '口播预览', limits: '', conflict: 0, source_url: 'https://wizstar.com/', source_type: '帮助中心',
      languages: [], verified_at: '2026-12-01', updated_at: new Date() }]);
    await mod.get(OutreachService).start();
    await mod.get(StoreService).upsertMentions([mention({ platform: 'jobs', external_id: 'job1', source_id: 'new-board',
      source_run: 'source-run', url: 'https://example.org/jobs/job1', author: org, text: hiring, title: 'Editor', kind: '招聘',
      published_at: new Date(Date.now() - 86400000) })]);
    const run = (id: string) => mod.get(OutreachService).run(id,{},undefined,{ deadline:Date.now()+60_000,sleep:async () => {} });
    const first = await run('isolated-inquiry');
    expect(first).toMatchObject({ resumed:mode==='timeout'?0:1, evidenceOnly:1, queue:{supplemental:{arrived:1,screened:1}} });
    if (interruptReview) {
      expect(first).toMatchObject({ deadlineHeld:mode==='deadline'?1:0,remaining:1,qualified:0,awaitingReview:1 });
      expect(model.calls.filter((a) => a.opts.task === 'buyer_review')).toHaveLength(1);
      expect(await mod.get(OutreachStore).all()).toHaveLength(0);
    }
    const stats = interruptReview ? await run('resume-after-attach') : first;
    expect(stats).toMatchObject({ qualified: 1, researched: 1, incomplete: 0 });
    expect(api.calls).toHaveLength(1);
    expect(model.calls.filter((a) => a.opts.task === 'buyer_action')).toHaveLength(mode==='timeout'?4:5);
    expect(model.calls.filter((a) => a.opts.task === 'buyer_review')).toHaveLength(interruptReview ? 2 : 1);
    const output = await mod.get(OutreachStore).all();
    expect(output[0].data.proposal.direct).toBe(false);
    expect(output[0].data.trace.actions?.map((a) => a.action)).toEqual(['identify','visit','contact','decide']);
    expect(output[0].data.route.url).toBe('https://fixtureorchard.co/contact');
    expect(output[0].leadId).toBeTruthy();
    expect(model.calls.filter((a) => a.opts.task === 'buyer_action').every((v) => effortOf(v.opts) === 'high')).toBe(true);
    expect(model.calls.filter((a) => a.opts.task === 'buyer_review').every((v) => effortOf(v.opts) === 'max')).toBe(true);
    expect(model.calls.filter((a) => a.opts.task === 'buyer_scan').map((v) => effortOf(v.opts))).toContain('high');
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_company_inquiry');
    await mod.close();
  }
});


test('历史采集冻结发布时间，跨四页断点续抓。常规增量不改变历史位置', async () => {
  const { coreModule, FakeMonid } = await import('./helpers');
  const { RedditService, postSteps } = await import('../src/collectors/reddit.service');
  const { StrategyService, SourceSchema } = await import('../src/strategy/strategy.service');
  const { ClickHouseService } = await import('../src/clickhouse/clickhouse.service');
  const mod = await coreModule('radar_test_history_month');
  const db = mod.get(ClickHouseService);
  try {
    const cfg = mod.get(StrategyService);
    const source = SourceSchema.parse({ id: 'test_public', type: 'reddit_subreddit', dataset: 'leads', name: 'Public examples',
      params: { subreddit: 'public_examples' }, cap: 20 });
    const broad = { ...source, type: 'reddit_keyword' as const, params: { keyword: 'catalog updates' } };
    expect(postSteps(broad)[0].input.query).toBe('catalog updates');
    await cfg.set('sources', [source], 'admin');
    const service = mod.get(RedditService);
    const api = new FakeMonid((_p,_e,input) => {
      const i = Number(input.cursor ?? 1);
      const createdUtc = Math.floor(now.getTime() / 1000) - [0,1,6,13,20,27,31][i] * 86400;
      return { data: { posts: [{ id: 'z' + i, subreddit: 'public_examples', selftext: 'weekly product education', createdUtc }],
        nextCursor: String(i + 1) } };
    });
    const run = async () => (await service.runPosts([source], api, now, 30) as any).sources[source.id];
    expect(await run()).toMatchObject({ page: 4, stop: 'page_cap', gap: true, thisRun: 4 });
    await service.runPosts([source], new FakeMonid(() => ({ data: { posts: [] } })), now);
    const final = await run();
    expect(final).toMatchObject({ page: 6, stop: 'boundary', gap: false, valid: 5, thisRun: 2 });
    expect(api.calls[4].input).toMatchObject({ cursor: '5' });
    expect((await run()).thisRun).toBe(0);
    expect(api.calls).toHaveLength(6);
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_history_month');
    await mod.close();
  }
});

test('边界必须由可识别、按时间排序的帖子证明', async () => {
  const { boundary } = await import('../src/collectors/reddit-history.service');
  expect(boundary([2000, 3000, 900],1000,0)).toBe(false);
  expect(boundary([3000, 900],1000,1)).toBe(false);
  expect(boundary([],1000,0)).toBe(false);
  expect(boundary([3000, 900],1000,0)).toBe(true);
});

test('独立行业讨论区可派生限定站点的语义搜索，不能把摘要当首发证据', () => {
  const index = parsePage({ ...spec, channel: 'forums' }, { organic_results: [
    { title: 'Production training', link: 'https://community.example.org/t/training/22', snippet: 'Version changes require new training assets.' },
  ] }, 'forum-receipt', 'forum', '', now);
  expect(index.items[0].post.kind).toBe('搜索摘要');
  expect(index.hints[0].id).toBe('community.example.org');
  const child = parsePath({ ...spec, channel: 'semantic', target: index.hints[0].id });
  expect(searchInput(child!, now)).toMatchObject({ site: 'community.example.org', query: spec.term });
  expect(parsePath({ ...spec, channel: 'semantic', target: 'intranet.local' })).toBeUndefined();
  expect(parsePath({ ...spec, channel: 'comments', target: 'other.domain' })).toBeUndefined();
});

test('回滚策略不会重新授权已禁用的路径，补证遇到人工更改必须停止', async () => {
  const { coreModule, FakeLlm } = await import('./helpers');
  const { StrategyService } = await import('../src/strategy/strategy.service');
  const { LeadStore } = await import('../src/leads/lead.store');
  const { blankLead } = await import('../src/leads/lead-judge.service');
  const { ClickHouseService } = await import('../src/clickhouse/clickhouse.service');
  const mod = await coreModule('radar_test_discovery_revocation', new FakeLlm(() => ({})));
  const db = mod.get(ClickHouseService);
  try {
    const cfg = mod.get(StrategyService);
    const first = await cfg.set('discovery', { channels: ['reddit','web'], dailyCalls: 4, dailyUsd: 0.1, exploratoryCalls: 3 }, 'admin');
    await cfg.set('discovery', { channels: ['reddit'], disabled: [pathKey(spec)], dailyCalls: 1, dailyUsd: 0.01,
      perCompany:1, maxSeconds:20, maxActions:2, maxInvestigations:2 }, 'admin');
    const learned = { ...spec,id:pathKey(spec),status:'paused' as const,successes:0,misses:1,next:'2027-01-01',reason:'保留动态路径' };
    await cfg.publishPaths((await cfg.pinned()).version,[learned],'2026-12-14');
    await cfg.rollback(first, 'admin');
    expect((await cfg.pinned()).strategy.paths).toEqual([learned]);
    expect((await cfg.pinned()).strategy.discovery).toMatchObject({ dailyCalls: 1, dailyUsd: 0.01, channels: ['reddit'], disabled: [pathKey(spec)],
      perCompany:1, maxSeconds:20, maxActions:2, maxInvestigations:2 });
    const store = mod.get(LeadStore);
    await store.saveLeads([{ ...blankLead('org','2026-12-10 01:00:00'), kind: 'company', name: 'Studio' }]);
    const company = (await store.lead('org'))!;
    const contacts = [{ kind: '商务邮箱' as const, value: 'business@studio.example.org', url: 'https://studio.example.org/contact' }];
    const ok = await store.verifyBusiness(company, 'studio.example.org', contacts);
    expect(ok).toMatchObject({ domain: 'studio.example.org', contact_permission: '商务联系' });
    await store.saveLeads([{ ...ok!, contact_permission: '仅观察', locked_fields: ['contact_permission'] }]);
    expect(await store.verifyBusiness(company,'studio.example.org',contacts)).toBeUndefined();
    expect(await store.verifyBusiness((await store.lead('org'))!, 'studio.example.org',contacts)).toBeUndefined();
    expect((await store.lead('org'))?.contact_permission).toBe('仅观察');
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_discovery_revocation');
    await mod.close();
  }
});

test('核对独立主体和新路径贡献，历史命中和多来源重复不能计入独有增量', async () => {
  const { digest, evaluate, pathProof, crossSource, comparisons } = await import('../src/discovery/evaluation');
  const row = (id: string, subject: string, origin: string, sourceId: string) => ({ id, subject, origin, sourceId, revision: id,
    data: { proposal: { who: 'Business', direct: false }, trace: { scan: { organization: '' },
      original: { title: 'Workflow', text: 'Current operating detail', url: 'https://jobs.example.org/' + id, author: '' } } },
  }) as unknown as StoredOpportunity;
  const rows = [row('a','web:one.org','jobs:100','child'),row('b','web:one.org','jobs:101','child'),
    row('c','web:two.org','jobs:102','child'),row('d','web:known.org','jobs:103','child')];
  const base = { keys: [], subjects: [], texts: [], hosts: [digest('known.org')], actors: [], names: [], communities: [] };
  const hits = rows.map((r) => ({ origin: r.origin, source: r.sourceId, request: 'r2' }));
  hits.push({ origin: 'jobs:102', source: 'original', request: 'r0' });
  const paths = [{ ...spec, target: 'Workshop', id: 'child', parent: 'parent' } as SearchPath];
  const receipt = { rank: 1, issued: true, version: 2, amount: 0.001, status: 'charged' as const, outcome: 'ok' as const,
    received: 1, admitted: 1, added: 1, missingDate: 0, oldest: '', lower: '', upper: '', origins: ['reddit:t3_abc'],
    freshOrigins: ['reddit:t3_abc'], hints: [], cursor: '', truncated: false };
  const requests: Parameters<typeof pathProof>[2] = [
    { ...receipt, id: 'r1', day: '2026-12-10', path: 'parent', run: 'receipt1' },
    { ...receipt, id: 'r2', day: '2026-12-11', path: 'child', run: 'receipt2', received: 5, added: 4, freshOrigins: rows.map((r) => r.origin) },
  ];
  const facts = new Map([['reddit:t3_abc',{ source: 'parent', venue: 'Workshop', anchor: 'quote-hash' }]]);
  const proof = pathProof(paths,[{ path: 'child', pages: ['r2'], hits: 5, fresh: 4, stage: 'ok', error: '', cutoff: '' }],
    requests, facts);
  expect(proof).toHaveLength(1);
  expect(proof[0]).toMatchObject({ trigger: 'r1', request: 'r2', run: 'receipt2' });
  const reused = [{ path:'child', pages:['r2'], hits:5, fresh:0, stage:'shared', error:'',cutoff:'' }];
  expect(pathProof(paths,reused,[requests[0],{...requests[1],type:'inquiry'}],facts)).toEqual([]);
  expect(crossSource([]).ratio).toBeNull();
  const second = { ...paths[0], exact: !paths[0].exact, id: 'alternative' };
  const pair = [requests[1], { ...requests[1], id: 'r3', path: 'alternative', run: 'alt' }];
  expect(comparisons([...paths,second],pair,[])).toMatchObject([{ parameter: 'exact', overlap: 1, comparable: true }]);
  expect(comparisons([...paths,second],[pair[0],{ ...pair[1],run: pair[0].run }],[])).toEqual([]);
  expect(comparisons([...paths,second],[pair[0],{ ...pair[1],upper: 'different' }],[])).toEqual([]);
  const result = evaluate(rows, base, 'fixed', proof, [], hits, true);
  expect(result).toMatchObject({ companiesFromLearnedScope: 1, indirectFromLearnedScope: 1 });
  expect(result.learnedProjects).toHaveLength(2);
  expect(evaluate(rows,base,'fixed',proof,[],hits.map((h) => ({...h,request:'stale'})),true).uniqueToLearnedScope).toBe(0);
  expect(evaluate(rows,base,'fixed',[{...proof[0],first:[]}],[],hits,true).uniqueToLearnedScope).toBe(0);
  expect(result).toMatchObject({ eligible: 4, uniqueSubjects: 3, priorSubjects: 1, freshSubjects: 2, indirect: 3, uniqueToLearnedScope: 1, willingness: null });
  expect(result.sample).toHaveLength(2);
  const earlier = { subject:'web:one.org',entity:'web:one.org',origin:'jobs:other',sourceId:'other',
    checked:true,cross:true,corroborated:false,status:'wait',opportunities:[] };
  expect(evaluate(rows,base,'fixed',proof,[earlier],hits,true).uniqueToLearnedScope).toBe(0);
  expect(evaluate(rows,base,'fixed',proof,[{...earlier,followup:true}],hits,true).uniqueToLearnedScope).toBe(1);
  const knownPublisher = { platform:'jobs', author:'Publisher Example', kind:'招聘', origin:'jobs:other' };
  const samePublisher = structuredClone(rows);
  Object.assign(samePublisher[0].data.trace.original,knownPublisher);
  expect(evaluate(samePublisher,base,'fixed',proof,[],[...hits,{origin:'jobs:other',source:'older',request:'r1'}],true,[knownPublisher]).uniqueToLearnedScope).toBe(0);
  expect(evaluate([...rows].reverse(),base,'fixed',proof,[],hits,true).sample).toEqual(result.sample);
  expect(evaluate(rows,base,'fixed',proof,[],hits,false).sample).toEqual([]);
});

test('免费索引缺发布时间时核对原帖，进程恢复只回读原回执', async () => {
  const { coreModule, FakeMonid, FakeLlm } = await import('./helpers');
  const { StrategyService } = await import('../src/strategy/strategy.service');
  const { BuyerResearch } = await import('../src/leads/outreach.research');
  const { MonidService } = await import('../src/collectors/monid-client');
  const { ClickHouseService } = await import('../src/clickhouse/clickhouse.service');
  const mod = await coreModule('radar_test_public_receipt', new FakeLlm(() => ({})));
  const db = mod.get(ClickHouseService);
  try {
    const cfg = mod.get(StrategyService);
    await cfg.set('budget',{ ...await cfg.budget(), leads_daily_usd: -1, leads_monthly_usd: -1 },'admin');
    const reply = { data: { id: 'abc', createdUtc: 1797200000, isLocked: false, isArchived: false,
      title: 'Regular production', body: 'How do we handle new versions?' } };
    const api = new FakeMonid(() => reply);
    let reads = 0;
    mod.get(MonidService).override = Object.assign(api, { receipt: async (id: string) => {
      reads++;
      return { provider: 'anyapi', endpoint: '/reddit.post', id, status: 'COMPLETED', http: 200, charge: 0.0005,
        error: '', output: reply };
    } });
    const m = { ref: 'm1', origin: 'reddit:t3_abc', sourceId: 'public-search', platform: 'reddit',
      url: 'https://www.reddit.com/r/studio/comments/abc/', title: 'Regular production', text: '', publishedAt: null } as Material;
    const research = mod.get(BuyerResearch);
    const first = await research.checkPost(m,'2026-12-14');
    const next = await research.checkPost(m,'2026-12-14');
    expect(first.post?.publishedAt).toEqual(new Date(1797200000000).toISOString());
    expect(next).toEqual(first);
    expect(api.calls).toHaveLength(1);
    expect(reads).toBe(1);
    expect((await db.query("SELECT count() AS n FROM radar_test_public_receipt.usage FINAL WHERE provider='glasser'"))[0].n).toBe(1);
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_public_receipt');
    await mod.close();
  }
});

test('招聘精确匹配真的改变请求，未知响应不能算零结果', () => {
  const job = { ...spec, channel: 'jobs' as const };
  expect(searchInput(job,now).query).toBe(spec.term);
  expect(searchInput({ ...job, exact: true },now).query).toBe('"' + spec.term + '"');
  expect(parsePage(job,{ rows: [] },'r','s','',now).recognized).toBe(true);
  expect(parsePage(job,{ message: 'temporary issue' },'r','s','',now).recognized).toBe(false);
});

test('访问补证页不会淹没新的独立信号，第二组仍有探测位置且没有丢项', async () => {
  const { interleaveOrigins } = await import('../src/leads/outreach.service');
  const rows = Array.from({ length: 30 },(_,id) => ({ id, followup: id < 20 }));
  const result = interleaveOrigins(rows);
  expect(result.slice(0,5).map((r) => r.id)).toEqual([20,21,22,23,0]);
  expect(result.map((v) => v.id).sort((a,b) => a-b)).toEqual(rows.map((v) => v.id));
  expect(interleaveOrigins(rows.slice(0,10))).toEqual(rows.slice(0,10));
});

test('周治理模型也不接收商机展示、跳过与销售转化', async () => {
  const { coreModule, FakeLlm } = await import('./helpers');
  const { ReviewService } = await import('../src/review/review.service');
  const { OutreachStore } = await import('../src/leads/outreach.store');
  const { ClickHouseService } = await import('../src/clickhouse/clickhouse.service');
  const mod = await coreModule('radar_test_discovery_separation', new FakeLlm(() => ({})));
  const db = mod.get(ClickHouseService);
  try {
    const calls = jest.spyOn(mod.get(OutreachStore),'performance');
    const data = await mod.get(ReviewService).input();
    expect(data).not.toHaveProperty('outreach');
    expect(calls).not.toHaveBeenCalled();
    calls.mockRestore();
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_discovery_separation');
    await mod.close();
  }
});

test('开放论坛只接受原作者的正文、真实发布时间和仍允许回复的入口', async () => {
  const { BuyerResearch } = await import('../src/leads/outreach.research');
  const research = new BuyerResearch(...[{}, {}, {}] as ConstructorParameters<typeof BuyerResearch>);
  const source = { platform: 'web', kind: '搜索摘要', url: 'https://community.example.org/t/training/391',
    text: 'An index summary', title: 'Index', ref: 'm1', publishedAt: null, fetchedAt: now.toISOString() } as Material;
  const purpose = 'We repeatedly record a new set of lessons for each market as our printed instructions change.';
  const check = (extra: string) => {
    research.fetchPage = async (url) => ({ url, html: '<title>Our process</title><main><article><time datetime="2026-12-13"></time>'
      + purpose + '</article><article>Another author offering services</article>' + extra + '</main>' });
    return research.investigate({ primary: source, score: 1, subject: 'post:fixture' },[],[],now);
  };
  expect((await check('<span>Comments 41</span>')).routes).toEqual([]);
  expect((await check('<button>Reply</button><span>Thread closed</span>')).routes).toEqual([]);
  const open = await check('<button>Reply</button>');
  expect(open.routes).toMatchObject([{ kind: 'reply', url: source.url }]);
  expect(open.materials[0]).toMatchObject({ text: purpose, publishedAt: '2026-12-13T00:00:00.000Z', kind: '原帖' });
});

test('对已知评论核对正文摘要和父帖状态，撤下锁帖，缺楼层不伪造删除', async () => {
  const { BuyerInquiry } = await import('../src/leads/buyer-inquiry.service');
  const { sha1 } = await import('../src/common/util');
  const primary = { origin: 'reddit_comment:abcd', url: 'https://www.reddit.com/r/work/comments/abc0/brief/abcd/',
    platform: 'reddit_comment', author: 'fixture', title: '', text: 'Our versions' } as Material;
  const ctx = { version: 1, action: '', runId: 'task', capabilities: [], pageReads: new Map(), sites: new Map(), day: '2026-12-14',
    policy: DiscoveryPolicy.parse({ channels: ['thread'] }) };
  let locked = false;
  const threads = { page: async () => ({ run: 'comments-receipt', comments: {
    [primary.origin]: { hash: sha1('Our versions'), published: '2026-12-13T00:00:00.000Z' },
  } }) };
  const post = { checkPost: async (root: Material) => {
    expect(root.origin).toBe('reddit:t3_abc0');
    return { run:'root-receipt', post:locked ? null : root, at: now.toISOString() };
  } };
  const inquiry = new BuyerInquiry(...[post,threads,{},{},{},{}] as unknown as ConstructorParameters<typeof BuyerInquiry>);
  expect(await inquiry.verifyPost(primary,ctx)).toMatchObject({ run:'comments-receipt', parentRun:'root-receipt', post: { text:'Our versions' } });
  locked = true;
  expect((await inquiry.verifyPost(primary,ctx)).post).toBeNull();
  await expect(inquiry.verifyPost({ ...primary, origin: 'reddit_comment:missing' },ctx)).rejects.toThrow('暂无法核实');
});

test('论坛明确空结果与限流或未知结构分开，不能靠 200 断言成功', () => {
  const forums = { ...spec, channel: 'forums' as const };
  const empty = { search_information: { organic_results_state: 'Fully empty' }, error: "Google hasn't returned any results for this query." };
  expect(parsePage(forums, empty, 'run', 'path','', now)).toMatchObject({ raw: 0, recognized: true });
  expect(parsePage(forums, { ...empty, error: 'credential invalid' }, 'run','path','',now).recognized).toBe(false);
  expect(parsePage(forums, { error: empty.error }, 'run','path','',now).recognized).toBe(false);
});

test('当地语言商务链接只打开实际合作表单，拒联和订单必填场景仍然拦截', async () => {
  const { BuyerResearch } = await import('../src/leads/outreach.research');
  const { isBusinessSection } = await import('../src/leads/lead-enrich.service');
  const research = new BuyerResearch(...[{}, {}, {}] as ConstructorParameters<typeof BuyerResearch>);
  const domain = 'example-workshop.org';
  const url = new URL('/ติดต่อ', 'https://' + domain).toString();
  expect(isBusinessSection(url)).toBe(true);
  const check = (fields: string) => {
    research.fetchPage = async (u) => ({ url: u, html: '<html><title>Workshop</title><body>Workshop พันธมิตร ความร่วมมือ'
      + '<form><input name="name"><textarea name="message"></textarea>' + fields + '<button>ส่ง</button></form></body></html>' });
    return research.inspect(url,'Workshop',domain,now);
  };
  expect((await check('')).routes[0]?.kind).toBe('form');
  expect((await check('เลขที่คำสั่งซื้อ<input name="order_id" required>')).routes).toEqual([]);
  expect((await check('ไม่รับเสนอขาย')).routes).toEqual([]);
});

test('按真实回执时间接住规划结束前的新帖，不把它们当作冻结窗内命中', async () => {
  const { timeBucket } = await import('../src/discovery/paths');
  const at = (time: string) => new Date('2026-12-14T' + time + 'Z');
  const lower = at('01:00:00'), upper = at('15:19:55'), seen = at('15:36:43');
  expect(timeBucket(at('15:32:54'),lower,upper,seen)).toBe('incremental');
  expect(timeBucket(at('15:36:18'),lower,upper,seen)).toBe('incremental');
  expect(timeBucket(upper,lower,upper,seen)).toBe('incremental');
  expect(timeBucket(at('15:15:20'),lower,upper,seen)).toBe('window');
  expect(timeBucket(at('00:59:59'),lower,upper,seen)).toBe('outside');
  expect(timeBucket(at('15:36:44'),lower,upper,seen)).toBe('outside');
  expect(timeBucket(new Date(0),lower,upper,seen)).toBe('undated');
});

test('按公开账号读取 SFT，不把对象本身或显示名当作客户键', () => {
  const rows = [{ id: 'abc', url: 'https://www.reddit.com/r/studio/comments/abc/', title: 'Planning weekly videos',
    author: { handle: 'u/one_reader', displayName:'Same Name' }, subreddit: 'studio', text: 'What would work for a team?' },
    { id: 'def', url: 'https://www.reddit.com/r/studio/comments/def/', author: { displayName:'Same Name' }, title: 'Another task' }];
  const page = parsePage({ ...spec,channel: 'sft_reddit' },{posts:rows},'run','s','',now);
  expect(page.items.map((r) => r.post.author)).toEqual(['one_reader','']);
  const social = parsePage({ ...spec,channel: 'sft_x' },{posts:[
    {id:'87002001',url:'https://x.com/studio/status/87002001',author:{handle:'@studio'},text:'Working on a catalogue'}
  ]},'run','s','',now);
  expect(social.items[0].post.author).toBe('studio');
});

test('同一主体的重复原文不占满调查队列，其他客户先各得到一次机会', async () => {
  const { interleaveOrigins } = await import('../src/leads/outreach.service');
  const rows = ['a','a','a','b','c','a','c'].map((group,i) => ({ group,i,followup:false }));
  const result = interleaveOrigins(rows);
  expect(result.map((x) => x.group)).toEqual(['a','b','c','a','c','a','a']);
  expect(new Set(result.map((x) => x.i)).size).toBe(rows.length);
});

test('慢调查不会阻断其他批次，失败退避仍保留尚未启动的键', async () => {
  const { readBatches, BATCH, READ_PARALLEL } = await import('../src/leads/outreach.service');
  expect([BATCH, READ_PARALLEL]).toEqual([20, 4]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started: number[] = [];
  let inflight = 0, peak = 0, stop = false;
  const stopAt = BATCH * READ_PARALLEL;
  const ids = Array.from({ length: stopAt + BATCH * 2 + 5 },(_,i) => i);
  const ready = readBatches(ids,async (batch) => {
    inflight++; peak = Math.max(inflight,peak);
    started.push(batch[0]);
    if (batch[0] === 0) await gate;
    if (batch[0] === stopAt) stop = true;
    inflight--;
  },() => stop);
  await Promise.resolve();
  expect(started).toContain(stopAt);
  release();
  expect(await ready).toEqual(ids.slice(stopAt + BATCH));
  expect(started).toEqual(Array.from({ length: READ_PARALLEL + 1 }, (_, i) => i * BATCH));
  expect(peak).toBeLessThanOrEqual(READ_PARALLEL);
});

test('跨日的单条调用失败只补该项，已完成决定按原业务日复盘一次，未完成键可恢复', async () => {
  const { coreModule, FakeMonid, FakeLlm } = await import('./helpers');
  const { StoreService } = await import('../src/mentions/store.service');
  const { mention } = await import('../src/mentions/types');
  const { MonidService } = await import('../src/collectors/monid-client');
  const { ClickHouseService } = await import('../src/clickhouse/clickhouse.service');
  const { PipelineService } = await import('../src/tasks/pipeline.service');
  const { IntelJobsService } = await import('../src/intel/intel-jobs.service');
  const brief = 'How should we revise our product demonstrations?';
  let outage = true;
  const model = new FakeLlm((_s, raw) => {
    const v = JSON.parse(raw);
    if (Array.isArray(v)) return { items: v.map((q) => ({ id: q.id, kind: q.text === brief ? 'pain' : 'exclude',
      request: q.text, reason: '逐项查证' })) };
    if (v.options) {
      if (outage) throw new Error('simulated timeouts');
      return { action: 'wait', reason: '缺少可验证的渠道' };
    }
    return { paths: [] };
  });
  const mod = await coreModule('radar_test_partial_daily',model);
  const db = mod.get(ClickHouseService);
  try {
    mod.get(MonidService).override = new FakeMonid(() => ({}));
    await mod.get(IntelJobsService).seedBaseline();
    const journal = mod.get(StoreService);
    await mod.get((await import('../src/leads/outreach.service')).OutreachService).start();
    await journal.upsertMentions([brief,'An unrelated public statement about the weather.'].map((text,i) =>
      mention({ platform: 'jobs', external_id: 'job'+i, source_id: 'first', source_run: 'provider', text, kind: '招聘',
        url: 'https://example.org/jobs/'+i, published_at: new Date(Date.now()-86400000) })));
    const pipeline = mod.get(PipelineService);
    const cutoff = new Date('2026-12-13T15:59:00Z');
    const first = await pipeline.discover('observation',cutoff);
    expect(first.incomplete).toEqual(['outreach']);
    expect(first.outreach).toMatchObject({ screened: 1, resumed: 1, incomplete: 1 });
    const report = await journal.getState<{ recovery: string } | null>('discovery_complete','2026-12-13',null);
    expect(report?.recovery).toBeTruthy();
    expect(await journal.getState('discovery_incomplete',report!.recovery,null)).toMatchObject({ids:['jobs:job0']});
    expect(await journal.getState('buyer_decision_v2','jobs:job1',null)).toMatchObject({ day:'2026-12-13',status:'stop' });
    outage = false;
    const second = await pipeline.discover('observation',cutoff,true);
    expect(second.incomplete).toEqual([]);
    expect(second.outreach).toMatchObject({ screened: 0, waiting: 1, remaining: 1, resumed: 0 });
    expect(model.calls.filter((c) => c.opts.task === 'buyer_scan')).toHaveLength(1);
    expect(model.calls.filter((c) => c.opts.task === 'discovery_review')).toHaveLength(1);
    expect(await journal.getState('buyer_decision_v2','jobs:job0',null)).toMatchObject({status:'wait'});
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_partial_daily');
    await mod.close();
  }
});

test('官网长导航之后的合作链接仍进入动作候选，不能仅凭锚点判定可联系', async () => {
  const { BuyerResearch } = await import('../src/leads/outreach.research');
  const research = new BuyerResearch(...[{}, {}, {}] as ConstructorParameters<typeof BuyerResearch>);
  const entries = Array.from({length:42},(_,i) => '<a href="/services/' + i + '">Our portfolio</a>');
  research.fetchPage = async (url) => ({ url, html: '<title>Studio</title><body><main>Studio produces commercial videos</main>' +
    entries.join('') + '<footer><a href="/get-in-touch">Get in touch</a></footer></body>' });
  const page = await research.inspect('https://studio.example.org','Studio','studio.example.org',now);
  expect(page.links).toContainEqual(['https://studio.example.org/get-in-touch','Get in touch']);
  expect(page.links.some(([url]) => url.includes('/services/'))).toBe(true);
  expect(page.routes).toEqual([]);
});

test('复盘后只在下一个社区时段试抓新版本，旧路径不重扣，之后按实际业务日结算', async () => {
  const { coreModule, FakeMonid, FakeLlm } = await import('./helpers');
  const { DiscoveryService, nextTrialSlot } = await import('../src/discovery/discovery.service');
  const { MonidService } = await import('../src/collectors/monid-client');
  const { StoreService } = await import('../src/mentions/store.service');
  const { StrategyService } = await import('../src/strategy/strategy.service');
  const { PipelineService } = await import('../src/tasks/pipeline.service');
  const { IntelJobsService } = await import('../src/intel/intel-jobs.service');
  const { ClickHouseService } = await import('../src/clickhouse/clickhouse.service');
  const { pathProof } = await import('../src/discovery/evaluation');
  const model = new FakeLlm(() => ({ paths: [] }));
  const mod = await coreModule('radar_test_discovery_community',model);
  const db = mod.get(ClickHouseService);
  try {
    const cfg = mod.get(StrategyService), journal = mod.get(StoreService), service = mod.get(DiscoveryService);
    await mod.get(IntelJobsService).seedBaseline();
    const pipe = mod.get(PipelineService);
    const mock = new FakeMonid(() => ({ data: { posts: [] } }),0.0003);
    mod.get(MonidService).override = Object.assign(mock, {
      inspect: async (provider: string, endpoint: string) => ({ provider, endpoint,
        price: {type:'PER_UNIT_MATRIX',amount:{value:0.0003,currency:'USD'}},
        input:{ body:{ properties:{ subreddit:{}, query:{}, timeframe:{}, sort:{},max_cost_usd:{} } } } }),
    });
    const pinned = await cfg.set('discovery',{ channels:['reddit','subreddit'], dailyCalls:4, dailyUsd:0.02, exploratoryCalls:4 },'admin');
    const original = { ...spec, id:pathKey(spec), last:'2026-12-14',status:'active' as const, successes:2,misses:0,
      next:'2026-12-15',reason:'previous' };
    const proposal = { ...spec, channel:'subreddit' as const, target:'ForumExamples',parent:original.id };
    const child: SearchPath = { ...proposal,id:pathKey(proposal),status:'candidate',next:'2026-12-14',successes:0,misses:0,reason:'proposal' };
    const version = await cfg.publishPaths(pinned,[original,child],'2026-12-14');
    const trialAt = nextTrialSlot('2026-12-14',new Date('2026-12-14T04:30:00.000Z'));
    expect(trialAt).toBe('2026-12-14T05:00:00.000Z');
    expect(nextTrialSlot('2026-12-14',new Date('2026-12-14T12:25:00.000Z'))).toBe('');
    await journal.setState('discovery_complete','2026-12-14',{version,ready:[child.id],trialAt});
    await pipe.discover('schedule',new Date('2026-12-14T04:59:00Z'),true);
    expect(mock.calls).toHaveLength(0);
    await pipe.discover('schedule',new Date(trialAt),true);
    await pipe.discover('schedule',new Date('2026-12-14T11:00:00Z'),true);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0].endpoint).toBe('/reddit.subreddit_search');
    expect(model.calls).toHaveLength(0);
    const audit = await service.audit('2026-12-14');
    expect(audit.followup).toMatchObject({attempted:1,version});
    const at = new Date('2026-12-15T04:30:00Z');
    await service.search('second',at);
    const review = await service.review('review',at);
    expect(review).toMatchObject({carried:1});
    expect((await cfg.pinned()).strategy.paths?.find((r) => r.id===child.id)?.status).toBe('cooldown');
    const page = audit.requests[0] as Parameters<typeof pathProof>[2][number];
    const origin = { ...page,id:'first-request',run:'first-receipt',path:original.id,version:pinned,
      receivedAt:'2026-12-14T03:30:00Z',origins:['reddit:t3_abc'] };
    const facts = new Map([['reddit:t3_abc',{source:original.id,venue:child.target,anchor:'evidence'}]]);
    const trials = audit.attempts as Parameters<typeof pathProof>[1];
    expect(pathProof([child],trials,[origin,page],facts)).toHaveLength(1);
    expect(pathProof([child],trials,[{...origin,version:page.version},page],facts)).toEqual([]);
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_discovery_community');
    await mod.close();
  }
});

test('无公司名的网页摘要先读原文，再凭可核组织及职责发起调查，阻止反查个人', async () => {
  const { BuyerInquiry, originalOperator, businessName } = await import('../src/leads/buyer-inquiry.service');
  const { BuyerResearch, canReadOriginal } = await import('../src/leads/outreach.research');
  const { FakeLlm } = await import('./helpers');
  const { coreModule } = await import('./helpers');
  const { ClickHouseService } = await import('../src/clickhouse/clickhouse.service');
  const { StrategyService } = await import('../src/strategy/strategy.service');
  const { DiscoveryRequests } = await import('../src/discovery/requests.service');
  const original = { ref:'m1',origin:'web:article',title:'Index title',kind:'搜索摘要',platform:'web',url:'https://publication.example.org/news/update',
    language:'en', text:'Our training clips are due for an update',sourceId:'public',run:'index-run',
    query:'course updates',author:'',independentKey:'index',publishedAt:'2026-12-11T11:00:00Z',fetchedAt:'2026-12-13T11:00:00Z' };
  const operator = 'Workshop North';
  const quote = operator + ' records revised training courses in two languages.';
  expect(canReadOriginal(original)).toBe(true);
  expect(canReadOriginal({ ...original, url:'http://127.0.0.1/test' })).toBe(false);
  expect(canReadOriginal({ ...original, url:'https://publication.example.org/profile/one' })).toBe(false);
  expect(canReadOriginal({ ...original, url:'https://publication.example.org/news?token=value' })).toBe(false);
  expect(canReadOriginal({ ...original, platform:'reddit' })).toBe(false);
  const scan = { id:'m1', kind:'watch' as const, organization:'Index', operation:'course update', constraint:'', scale:'',current:'',
    request:original.text, reason:'核实在发生的工作', gap:'实际运营主体',trigger:'' };
  expect(businessName(original,scan)).toBe('');
  const model = new FakeLlm((_s,body) => {
    const input = JSON.parse(body);
    expect(body).not.toContain('private-name@example.org');
    if (!input.history.length) {
      expect(input.options).toContain('source');
      expect(input.options).not.toContain('identify');
      return {action:'source', reason:'回到原始公告'};
    }
    if (input.history.length === 1) {
      expect(input.organizations).toEqual([operator]);
      expect(input.options).toContain('identify');
      return {action:'identify', organization:operator, roleQuote:quote, reason:'核实组织官网'};
    }
    return {action:'wait',reason:'还没有独立证据'};
  });
  const mod = await coreModule('radar_test_source_read',model);
  const db = mod.get(ClickHouseService);
  try {
    const cfg = mod.get(StrategyService);
    const policy = DiscoveryPolicy.parse({ channels:['web'],dailyCalls:5,dailyUsd:0.05,perCompany:4 });
    const version = await cfg.set('discovery',policy,'admin');
    const research = mod.get(BuyerResearch);
    research.fetchPage = async (url) => ({ url, html: '<title>Updated materials</title><script type="application/ld+json">' +
      JSON.stringify({ '@type':'Organization',name:operator }) + '</script><article><time datetime="2026-12-10"></time>' +
      quote + ' Every release has to be validated after editing. private-name@example.org</article>' });
    const req = mod.get(DiscoveryRequests);
    const calls = jest.spyOn(req,'page').mockRejectedValue(new Error('offline'));
    const dossier = await mod.get(BuyerInquiry).investigate({ primary:original, subject:'post:one', score:1 },scan,[],[],
      { policy, version, action:'instruction', runId:'run', capabilities:[], pageReads:new Map(), sites:new Map() },'isolated-source');
    expect(dossier.materials[0]).toMatchObject({kind:'首发资料',publishedAt:'2026-12-10T00:00:00.000Z'});
    expect(dossier.company).toBe(operator);
    expect(calls.mock.calls[0][0].spec.term).toBe(operator + ' official website');
    expect(dossier.routes).toHaveLength(0);
    expect(originalOperator(dossier.materials[0],[],operator,quote)).toBe('');
    expect(originalOperator(dossier.materials[0],[operator],operator,'not on the page')).toBe('');
    expect(originalOperator(original,[operator],operator,quote)).toBe('');
    expect(dossier.actions.map((a) => a.action)).toEqual(['source','identify','wait']);
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_source_read');
    await mod.close();
  }
});

test('模型容量已耗尽时停止提取更多原文，保存整批未完成键，下轮只补剩余项目', async () => {
  const { coreModule, FakeLlm } = await import('./helpers');
  const { ClickHouseService } = await import('../src/clickhouse/clickhouse.service');
  const { StoreService } = await import('../src/mentions/store.service');
  const { mention } = await import('../src/mentions/types');
  const { OutreachService, BATCH, INVESTIGATE_PARALLEL } = await import('../src/leads/outreach.service');
  const { IntelJobsService } = await import('../src/intel/intel-jobs.service');
  let busy = true;
  const model = new FakeLlm((_sys,raw) => {
    const input = JSON.parse(raw);
    if (Array.isArray(input)) return { items: input.map((q) => ({ id:q.id, request:q.text, kind:'watch', reason:'核实实际工作' })) };
    if (busy) throw Object.assign(new Error('sub-pool at safe physical concurrency capacity, retry after 15s'),{statusCode:503});
    return { action:'wait', reason:'尚无其他事实' };
  });
  const mod = await coreModule('radar_test_capacity_hold',model);
  const db = mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    const journal = mod.get(StoreService);
    const svc = mod.get(OutreachService);
    await svc.start();
    await journal.upsertMentions(Array.from({length:12},(_,i) => mention({ platform:'jobs',external_id:'job'+i,source_id:'public-jobs',
      source_run:'provider',url:'https://example.org/jobs/'+i,kind:'招聘',published_at:new Date(Date.now()-86400000),
      text:'New editing workflow for reporting period '+i })));
    await expect(svc.run('capacity-hold')).rejects.toThrow('未完成');
    const pending = await journal.getState<{ ids:string[];pause:string } | null>('discovery_incomplete','capacity-hold',null);
    expect(pending?.pause).toBe('模型容量不足');
    expect(new Set(pending?.ids).size).toBe(12);
    expect([BATCH, INVESTIGATE_PARALLEL]).toEqual([20, 4]);
    expect(model.calls.filter((r) => r.opts.task === 'buyer_action').length).toBeLessThanOrEqual(INVESTIGATE_PARALLEL);
    busy = false;
    expect(await svc.run('capacity-recovered')).toMatchObject({screened:0,waiting:12,remaining:12,errors:0});
    // 12 条在批 20 内一次抽取完成；恢复轮复用已抽取事实，不重新收费。
    expect(model.calls.filter((r) => r.opts.task === 'buyer_scan')).toHaveLength(1);
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_capacity_hold');
    await mod.close();
  }
});

test('网站拒绝访问时本轮停止，单页失效、主体不符和超时分列，下一轮仍可重新核对', async () => {
  const { trackSiteFailure } = await import('../src/leads/outreach.research');
  const sites = new Map();
  const host = 'public.example.org';
  expect(trackSiteFailure(sites,host,new Error('HTTP 404'))).toContain('此页');
  expect(trackSiteFailure(sites,host,new Error('页面没有主体证据'))).toContain('主体');
  expect(sites.has(host)).toBe(false);
  expect(trackSiteFailure(sites,host,new Error('fetch failed'))).toContain('连接失败');
  expect(sites.get(host).blocked).toBe(false);
  expect(trackSiteFailure(sites,host,new Error('HTTP 503'))).toContain('连续不可达');
  expect(sites.get(host).blocked).toBe(true);
  for(const hint of ['HTTP 403','HTTP 429','页面拒绝访问','登录后访问']){
    const fresh = new Map();
    expect(fresh.has(host)).toBe(false);
    expect(trackSiteFailure(fresh,host,new Error(hint))).toContain('限制访问');
    expect(fresh.get(host).blocked).toBe(true);
  }
});

test('同页有售后和合作渠道时按各自栏目核实用途，不给客户报价或招聘入口放行', async () => {
  const { BuyerResearch } = await import('../src/leads/outreach.research');
  const svc = new BuyerResearch(...[{}, {}, {}] as ConstructorParameters<typeof BuyerResearch>);
  const host = 'studio-roles.example.org';
  const read = (markup: string) => {
    svc.fetchPage = async (url) => ({url, html:'<title>Studio Roles</title><body>'+markup+'</body>'});
    return svc.inspect('https://' + host + '/contact','Studio Roles',host,now);
  };
  const landing = '<section>Customer support, order number <a href="mailto:contact@' + host + '">Help</a></section>';
  const partner = '<section>General inquiries and partnerships <a href="mailto:hello@' + host + '">Write</a></section>';
  const matched = await read(landing + partner);
  expect(matched.routes.map((r) => r.url)).toEqual(['mailto:hello@' + host]);
  expect(matched.purposeCheck).toBe('已验证渠道用途');
  const no = await read(landing + '<section>Partnerships</section><section>Job application<form><textarea></textarea><button>Apply</button></form></section>');
  expect(no.routes).toEqual([]);
  expect(no.purposeCheck).toBe('渠道只适用于其他用途');
  expect((await read('<section>Business inquiries<form>Request a quote <input required name="project_budget"><textarea></textarea></form></section>')).routes).toEqual([]);
  expect((await read('<section>We do not accept sales proposals</section>'+partner)).routes).toEqual([]);
});
