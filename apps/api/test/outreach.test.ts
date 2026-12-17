import type { INestApplication } from '@nestjs/common';
import type { Capability, ContactOpportunity } from '@medo-radar/shared';
import request from 'supertest';
import { apiApp, FakeMonid, FakeLlm, login, memberCookie } from './helpers';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { LeadStore } from '../src/leads/lead.store';
import { urlHash } from '../src/leads/lead-rules';
import { blankLead } from '../src/leads/lead-judge.service';
import { BuyerResearch, postMatches, postReceipt } from '../src/leads/outreach.research';
import { OutreachService } from '../src/leads/outreach.service';
import { OutreachStore, appliesToProject, type Recommendation } from '../src/leads/outreach.store';
import { directLink, discoveryPriority, hasBusinessTask, hasCommercialContext, publicUrl, requestStrength, safePlan, validateCommercial, validateOpportunity, type Material, type Proposal, type ReviewInput } from '../src/leads/outreach.rules';
import { REDDIT_CLOSED, fromRedditPost, redditPostsFrom } from '../src/mentions/normalize';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { PipelineService } from '../src/tasks/pipeline.service';
import { MonidClient, MonidService, runOk } from '../src/collectors/monid-client';

const post = 'We have 90 videos but no product video on our listing. Any suggestions for making a demo?';
const url = 'https://www.reddit.com/r/TikTokshop/comments/abc/need_help/';
const now = new Date();
const yesterday = new Date(now.getTime() - 86400000);
const original: Material = {
  ref: 'm1', url, title: 'Need help', text: post, author: 'store', language: 'en', kind: 'longform',
  publishedAt: yesterday.toISOString(), fetchedAt: now.toISOString(), sourceId: 'buyer-source', run: 'collect-example',
  platform: 'reddit', query: 'shop', origin: 'reddit:abc', independentKey: 'post-abc',
};
const proposal: Proposal = {
  who: '护肤品店主', region: '', topic: 'catalog', project: '商品页演示', kind: 'pain',
  direct: true, blocked: '', headline: '已有 90 条视频，商品页仍缺演示', context: '店主在询问如何制作商品演示。',
  angle: '先问哪条素材已取得复用授权。', unknown: '素材是否获准复用？', existingId: '',
  deadline: '', route: 'r1', trigger: 'Any suggestions for making a demo?',
  opening: 'I work with Wizstar. Could one of your 90 videos be used on the listing?', openingZh: '已有素材中有可用于商品页的吗？',
  facts: [{ ref: 'm1', role: 'request', quote: 'Any suggestions for making a demo?', fact: '店主在征求商品演示建议。' },
    { ref: 'm1', role: 'operation', quote: post, fact: '已有 90 条视频。' }], capabilityIds: ['catalog'],
};
const input: ReviewInput = {
  materials: [original], now, subject: 'owner', routes: [{ ref: 'r1', kind: 'reply', url, source: url, verifiedAt: now.toISOString() }],
  capabilities: [{ capability_id: 'catalog', status: '官方确认', conflict: false } as Capability],
};

test('海外场景词独立召回，排除公开自荐和明确禁用生成式工具的需求', () => {
  for (const text of [post, '動画生成APIの導入を検討しています。見積もり希望', 'Buscamos proveedor de video para anuncios UGC',
    'Precisamos de dublagem para vídeos por semana', 'Looking for a multilingual kiosk for wayfinding',
    'We need a cheaper HeyGen alternative for our agency']) expect(discoveryPriority({ ...original, text, title: '' })).toBeGreaterThan(0);
  for (const text of ['[For hire] I will edit videos for your company', 'Project closed. We need help editing videos',
    'We need product videos. No generative AI allowed.']) expect(discoveryPriority({ ...original, text, title: '' })).toBe(0);
  expect(directLink({ ...original, url: 'https://www.reddit.com/r/TikTokshop/' })).toBeUndefined();
  expect(directLink({ ...original, url: 'https://crowdworks.jp/public/jobs/345' })).toBe('project');
  for (const value of ['https://127.0.0.1/x', 'http://localhost/', 'javascript:alert(1)', 'https://google.enrich/acme', 'https://www.google.com/goto?url=opaque',
    'https://user:pw@example.org/', 'https://company.org/wp-json/contact']) expect(publicUrl(value)).toBeUndefined();
});

test('起号和涨粉本身不足以推荐，保留明确的制作任务', () => {
  const draft = (text: string) => hasBusinessTask({ ...original, title: '', text });
  expect(draft('I am thinking of starting a shorts channel. Tips for getting started?')).toBe(false);
  expect(draft('I can only post 5 videos a week. Any advice on growing my following?')).toBe(false);
  expect(draft('How to grow my channel? Our shop has 30 SKUs and needs product video variations.')).toBe(true);
  expect(draft('I need a kiosk vendor for a multilingual concierge.')).toBe(true);
  expect(hasCommercialContext(['I own a small cleaning business and want to create short video ads.'])).toBe(true);
  expect(hasCommercialContext(['I sell phone accessories, 30 SKUs.'])).toBe(true);
  expect(hasCommercialContext(['I heard about a new video tool.'])).toBe(false);
});

test('直接渠道的原文按请求语气分层，不把抱怨和观望当作明确需求', () => {
  // proposal.kind 为 pain：即使模型把某句提问标成 request，也按硬闸保留为痛点反馈，不升级成直接需求。
  expect(requestStrength(proposal)).toBe('pain');
  const q = (quote: string, kind: Proposal['kind'] = 'software'): Proposal => ({ ...proposal, kind, trigger: quote,
    facts: [{ ref: 'm1', role: 'request', quote, fact: quote }] });
  expect(requestStrength(q('Looking for an alternative to HeyGen for our weekly product videos.'))).toBe('explicit');
  expect(requestStrength(q('有没有适合跨境直播的 AI 主播工具？'))).toBe('explicit');
  expect(requestStrength(q('The avatar keeps smiling when it should look impatient, terrible.'))).toBe('pain');
  expect(requestStrength(q('Why does the avatar always smile? This is frustrating.'))).toBe('pain');
  expect(requestStrength(q('The avatar keeps smiling when it should look impatient, terrible.', 'pain'))).toBe('pain');
  // 模型已归为痛点／观望时，即使某条 role=request 引文带请求措辞，也不能升级成直接需求。
  expect(requestStrength(q('Can you recommend a fix? The avatar keeps smiling when it should look impatient.', 'pain'))).toBe('pain');
  expect(requestStrength(q('Any recommendations for tools like this? Maybe I will try next year.', 'watch'))).toBe('exploratory');
  expect(requestStrength(q('I may try making short videos sometime.'))).toBe('exploratory');
  expect(requestStrength({ ...proposal, direct: false })).toBeNull();
});

test('有效需求要有原话、时效、核实渠道和能力，转载不能自证，招聘与购买成片不能晋级', () => {
  expect(validateOpportunity(proposal, input)).toMatchObject({ route: { url } });
  for (const p of [{ ...proposal, direct: false }, { ...proposal, blocked: '禁止外部 AI' }, { ...proposal, deadline: '2020-01-01' },
    { ...proposal, route: 'imaginary' }, { ...proposal, trigger: 'made up quote' }, { ...proposal, capabilityIds: ['not-confirmed'] },
    { ...proposal, headline: '预算 2000 美元' }, { ...proposal, facts: [proposal.facts[0]] },
    { ...proposal, opening: 'Are you interested?' }, { ...proposal, headline: '已有 9 条视频' }, { ...proposal, kind: 'service' as const }]) {
    expect(typeof validateOpportunity(p, input)).toBe('string');
  }
  expect(typeof validateOpportunity(proposal, { ...input, materials: [{ ...original, kind: '招聘' }] })).toBe('string');
  const dup = { ...original, ref: 'm2', url: 'https://example.org/other' };
  expect(typeof validateOpportunity({ ...proposal, direct: false, facts: [...proposal.facts, { ...proposal.facts[0], ref: 'm2' }] },
    { ...input, materials: [original, dup], routes: [{ ...input.routes[0], kind: 'account' }] })).toBe('string');
});

test('商业合格与联系可达分开判断，缺入口不抹掉已验证的商业机会', () => {
  const commercial = validateCommercial(proposal,{ ...input, routes: [] });
  expect(commercial).toMatchObject({ proposal: { route: 'r1' }, expiresAt: expect.any(String) });
  expect(validateOpportunity(proposal,{ ...input, routes: [] })).toBe('缺少允许的联系入口');
  expect(validateCommercial({ ...proposal, trigger: 'made up quote' },{ ...input, routes: [] })).toBe('时间或需求触发点缺少原话');
  const indirect = { ...proposal, direct: false, hypothesis: '需要重复制作演示', experiment: '核对一轮小样', exit: '仅需一次性成片',
    facts: [...proposal.facts, { ref:'m2', role:'constraint' as const, quote:'每周交付二十个变体', fact:'每周反复制作' }] };
  const verified = { ...original, ref:'m2', url:'https://acme.example/cases', platform:'company', kind:'官网', origin:'company:acme', independentKey:'acme-case',
    title:'客户案例', text:'每周交付二十个变体，团队制作商品视频。' };
  expect(validateCommercial(indirect,{ ...input, routes: [], lead: undefined, domain:'acme.example', materials:[original, verified] }))
    .toMatchObject({ proposal: { direct: false } });
  expect(typeof validateOpportunity(indirect,{ ...input, routes: [], domain:'acme.example', materials:[original, verified] })).toBe('string');
});

test('档案里的公开观察邮箱只是未核验线索，不能代替独立核验的投递入口', () => {
  const lead = { ...blankLead('observed-email', now.toISOString()), kind: 'company' as const, name: 'Synthetic Company', domain: 'acme.example',
    contact_permission: '商务联系' as const,
    business_contacts: [{ kind: '商务邮箱', value: 'partner@acme.example', url: 'https://acme.example/contact' }] };
  expect(validateOpportunity(proposal, { ...input, routes: [], lead })).toBe('缺少允许的联系入口');
});

test('平台或市场无关的政策不能使项目误下架，同编号的不同市场分开核对', () => {
  const data = { proposal: { ...proposal,topic:'live',region:'ID',context:'安排 Shopee 直播排期' } } as Recommendation;
  const rule = { policy_id:'ai_live',market:'ID',platform:'Shopee' };
  expect(appliesToProject(data,rule)).toBe(true);
  expect(appliesToProject(data,{...rule,market:'TH'})).toBe(false);
  expect(appliesToProject(data,{...rule,platform:'Lazada'})).toBe(false);
});

test('新增的销售可见字段不能夹带联系入口、未经证实的数字和保证', () => {
  for (const field of ['hypothesis', 'experiment', 'exit']) {
    for (const value of ['https://outside.example/path','请发到 person@example.org','原流程每月 999 个片子','保证节省一半工时']) {
      const invalid = { ...proposal,[field]:value };
      expect(safePlan(invalid,[])).toBe(false);
      expect(typeof validateOpportunity(invalid,input)).toBe('string');
    }
  }
  expect(safePlan({ ...proposal, experiment:'在 24 小时内对比两组交付结果' },[{statement:'异步执行',limits:'最多 24 小时'}])).toBe(true);
});

test('企业调查验证邮箱和表单，排除目录、个人邮箱及无表单的首页', async () => {
  const research = new BuyerResearch(...[{}, {}, {}] as ConstructorParameters<typeof BuyerResearch>);
  const lead = { ...blankLead('l', now.toISOString()), name: 'Acme', kind: 'company' as const, domain: 'acme.co', contact_permission: '商务联系' as const };
  research.fetchPage = async (target) => ({ url: target, html: target.includes('contact')
    ? '<body>Write to the partnerships team at sales@acme.co or person@gmail.com<form><input><textarea></textarea></form></body>'
    : '<body>Acme production team, commercial localization <a href="/contact-us">Contact us</a><a href="/case-studies">Our clients</a></body>' });
  const home = await research.inspect('https://acme.co/', lead.name, lead.domain, now);
  expect(home.links.map(([u]) => u)).toContain('https://acme.co/case-studies');
  const contact = await research.inspect('https://acme.co/contact-us', lead.name, lead.domain, now);
  expect(contact.routes.map((x) => x.url)).toEqual(['mailto:sales@acme.co', 'https://acme.co/contact-us']);
  research.fetchPage = async (url) => ({ url, html: '<body>Business inquiries. No solicitations. Apply for work.<form><textarea></textarea><input></form></body>' });
  expect((await research.inspect('https://acme.co/contact-us', lead.name, lead.domain, now)).routes).toEqual([]);
});

test('报道反复出现的企业名不能把第三方联系表单变成客户的商务入口', async () => {
  const research = new BuyerResearch(...[{}, {}, {}] as ConstructorParameters<typeof BuyerResearch>);
  research.fetchPage = async (url) => ({ url, html: '<title>Orchid Media expands online</title><body>Orchid Media expands online. Press and business inquiries.<form><textarea></textarea><input></form></body>' });
  expect(await research.inspect('https://newswire.example/feature','Orchid Media','',now))
    .toMatchObject({ verified:false, routes:[], links:[] });
  expect(await research.inspect('https://orchidmedia.example/contact','Orchid Media','',now)).toMatchObject({verified:true});
});

test('保留平台给出的锁帖、归档与移除状态', () => {
  const posts = redditPostsFrom({ posts: [
    { id: '123', subreddit: 'shop', selftext: post, locked: true },
    { id: '124', subreddit: 'shop', selftext: post, archived: true },
    { id: '125', subreddit: 'shop', selftext: '[removed]' },
    { id: '126', subreddit: 'shop', body: post, isLocked: true, isArchived: true },
  ] });
  const rows = posts.map((p) => JSON.parse(fromRedditPost(p, '', 'shop').raw));
  expect(rows).toMatchObject([{ locked: true }, { archived: true }, { is_removed: true }, { locked: true, archived: true }]);
});

test('只把服务商明确返回的空搜帖视为零结果，其他 404 仍报错', async () => {
  const response = (message: string) => (async () => Response.json({
    runId: 'r', status: 'COMPLETED', cost: { value: 0 }, providerResponse: { httpStatus: 404, error: { message } },
  }, { status: 404 })) as typeof fetch;
  const client = new MonidClient('fixture', response('No posts found'));
  const empty = await client.run('scrapecreators', '/linkedin/search-posts', {});
  expect(empty).toMatchObject({ http: 404, empty: true, output: { posts: [] } });
  expect(runOk(empty)).toBe(true);
  await expect(client.run('litescrape', '/linkedin/company', {})).rejects.toThrow('404');
  await expect(new MonidClient('fixture', response('resource missing')).run('scrapecreators', '/linkedin/search-posts', {})).rejects.toThrow('404');
});

test('只对明确未扣费的上游 502 检索故障重试一次', async () => {
  for (const [charge, expected] of [[0, 2], [0.01, 1], [null, 1]] as const) {
    let calls = 0;
    let reads = 0;
    const client = new MonidClient('fixture', async (_url, options) => {
      if (options?.method === 'POST') calls++; else reads++;
      return Response.json({ runId: 'err', status: 'COMPLETED', providerResponse: { httpStatus: 502, error: { code: 'provider_failure' } },
        ...(charge === null ? {} : { cost: { value: charge } }) });
    });
    const response = client.run('anyapi', '/twitter.search', { query: 'video' });
    if (charge === null) await expect(response).rejects.toThrow('费用待核对');
    else expect(runOk(await response)).toBe(false);
    expect(reads).toBe(charge === null ? 1 : 0);
    expect(calls).toEqual(expected);
  }
});

describe('联系人从原文到人工跟进', () => {
  let app: INestApplication;
  let admin: string, sales: string, product: string, other: string;
  const http = () => request(app.getHttpServer());
  const dbName = 'radar_test_contact_desk';
  const activePost = { id: 'abc', title: original.title, body: post, isLocked: false, isArchived: false };
  const details = new FakeMonid(() => ({ data: activePost }));
  const llm = new FakeLlm((_system, user) => {
    const data = JSON.parse(user);
    if (Array.isArray(data)) return { items: data.map((r: { id: string }) => ({ id: r.id, kind: 'pain', request: post, reason: '求助' })) };
    if (data.options) return { action: 'decide', reason: '原帖有本人求助和工作细节' };
    if (!data.correction) return { decision: '需要核对工作量', opportunities: [{ ...proposal, context: '制作过 999 条视频' }] };
    return { decision: '核实两项需求', opportunities: [proposal, { ...proposal, project: '短片剪辑', topic: 'ads', headline: '咨询现有素材剪辑' }] };
  });
  beforeAll(async () => {
    app = await apiApp(dbName, llm);
    app.get(MonidService).override = details;
    admin = await login(app);
    sales = await memberCookie(app, admin, 'seller@example.com', 'sales');
    other = await memberCookie(app, admin, 'seller2@example.com', 'sales');
    product = await memberCookie(app, admin, 'product@example.com', 'product');
    await app.get(ClickHouseService).insert('capabilities', [{
      capability_id: 'catalog', status: '官方确认', basis: '公开资料', name: '商品图生成视频', conflict: 0,
      domain: '视频生成', statement: '生成视频', limits: '', languages: [], entry: '', source_type: '帮助中心',
      source_url: 'https://wizstar.com/', verified_at: '2026-12-10', confirmed_by: '', note: '', updated_by: 'test', updated_at: now,
    }]);
    const store = app.get(StoreService);
    await app.get(OutreachService).start();
    await store.upsertMentions([mention({ ...original, platform: 'reddit', external_id: 'abc', source_id: 'buyer-source',
      source_run: 'collect-example', keyword: 'item', text: post, url, published_at: yesterday })]);
    await store.upsertLabels([label({ platform: 'reddit', external_id: 'abc', relevant: false, model: 'rule/no-term' })]);
  });
  afterAll(async () => { await app.get(ClickHouseService).command(`DROP DATABASE IF EXISTS ${dbName}`); await app.close(); });

  it('忽略产品相关性过滤，重放不重复，只有内部审计能读取检索和判断信息', async () => {
    await http().get('/api/brief').expect(401);
    const out = await app.get(PipelineService).runOne('outreach', 'test', { days: 30 });
    expect(out.output).toMatchObject({ screened: 1, qualified: 2 });
    expect(llm.calls.filter((c) => c.opts.task === 'buyer_review')).toHaveLength(2);
    expect(llm.calls.at(-1)?.user).toContain('使用了证据之外的数字');
    expect((await app.get(OutreachService).run('again')).screened).toBe(0);
    const cards: ContactOpportunity[] = (await http().get('/api/brief').set('Cookie', sales).expect(200)).body.items;
    expect(cards).toHaveLength(2);
    const source = app.get(LeadStore);
    const readCapabilities = source.capabilities;
    try {
      source.capabilities = async () => (await readCapabilities.call(source)).map((v) =>
        v.capability_id === 'catalog' ? { ...v, limits:'能力范围已更改' } : v);
      expect((await http().get('/api/brief').set('Cookie',sales)).body.items).toEqual([]);
      expect(await app.get(OutreachStore).all()).toHaveLength(2);
    } finally { source.capabilities = readCapabilities; }
    expect(details.calls).toHaveLength(1);
    expect(details.calls[0]).toMatchObject({ provider: 'anyapi', endpoint: '/reddit.post', input: { url } });
    const [card, second] = cards;
    expect(card.route?.url).toEqual(url);
    expect(card).not.toHaveProperty('trace');
    expect(card).toMatchObject({ direct: true, requestStrength: 'pain', hypothesis: '', stage: 'new' });
    const daily = (await http().get('/api/brief').set('Cookie',sales)).body;
    expect(daily.news).toEqual([]);
    expect(daily.items).toEqual(cards);
    expect(daily.date).toMatch(/^\d{4}-\d\d-\d\d$/);
    expect(daily.generatedAt).toBeNull();
    const proof = (await http().get(`/api/brief/contacts/${card.id}/proof`).set('Cookie', sales).expect(200)).body;
    expect(proof.evidence[0]).toMatchObject({ url, quote: proposal.trigger });
    await http().get(`/api/brief/contacts/${card.id}/trace`).set('Cookie', sales).expect(403);
    const trace = (await http().get(`/api/brief/contacts/${card.id}/trace`).set('Cookie', admin).expect(200)).body;
    expect(trace[0].snapshot.trace.input[0]).toMatchObject({ query: 'item', run: 'collect-example', sourceId: 'buyer-source' });
    expect(trace[0].snapshot.trace.runId).toBe(out.run_id);
    const set = (stage: string, revision: string, cookie = sales) => http().post(`/api/brief/contacts/${card.id}/stage`)
      .set('Cookie', cookie).send({ stage, revision });
    await set('contacted', card.revision, product).expect(403);
    const contacted = (await set('contacted', card.revision).expect(200)).body;
    await set('replied', contacted.revision, other).expect(403);
    const others = (await http().get('/api/brief').set('Cookie', other).expect(200)).body.items as ContactOpportunity[];
    expect(others.find((c) => c.id === card.id)).toMatchObject({ mine:false, next:[], opening:'', openingZh:'', route:null });
    expect(others.find((c) => c.id === second.id)?.route).toBeTruthy();
    const self = (await http().get('/api/brief').set('Cookie', sales).expect(200)).body.items as ContactOpportunity[];
    expect(self.find((c) => c.id === card.id)?.route?.url).toEqual(url);
    await set('demo', card.revision).expect(409);
    const replied = (await set('replied', contacted.revision).expect(200)).body;
    const demo = (await set('demo', replied.revision).expect(200)).body;
    const won = (await set('won', demo.revision).expect(200)).body;
    expect((await set('won', demo.revision).expect(200)).body.revision).toEqual(won.revision);
    const feed = (await http().get('/api/brief').set('Cookie', admin)).body.items as ContactOpportunity[];
    expect(feed.find((c) => c.id === card.id)?.stage).toEqual('won');
    expect(feed.find((c) => c.id === second.id)?.stage).toEqual('new');
    expect(await app.get(OutreachStore).performance()).toMatchObject([{ shown: 2, contacted: 1, replied: 1, demos: 1, won: 1 }]);
    const back = (await set('demo', won.revision).expect(200)).body;
    const paused = (await set('skipped', back.revision).expect(200)).body;
    expect(paused.next).toEqual(['demo']);
    await set('new', paused.revision).expect(409);
    await set('demo', paused.revision).expect(200);
    expect(await app.get(OutreachStore).performance()).toMatchObject([{ demos: 1, won: 0, skipped: 0 }]);
    const outreach = app.get(OutreachStore);
    await outreach.recordCheck(second.id, 'reddit:other', 'new-evidence', '另一条原文');
    expect((await outreach.inbox({ email: 'seller@example.com', role: 'sales' })).items).toHaveLength(2);
    const research = app.get(BuyerResearch);
    const stored = (await outreach.all()).find((v) => v.id === second.id)!;
    const fresh = await research.checkPost(original);
    expect(postMatches(stored.data, fresh)).toBe(true);
    await outreach.recordCheck(second.id, 'reddit:abc', 'verified', '', postReceipt(fresh));
    expect((await outreach.proof(second.id)).verifiedAt).toBe(fresh.at);
    details.handler = () => ({ data: { ...activePost, body: 'A different description' } });
    expect(postMatches(stored.data, await research.checkPost(original))).toBe(false);
    for (const change of [{ body: '[removed]' }, { isLocked: true }, { isArchived: true }]) {
      details.handler = () => ({ data: { ...activePost, ...change } });
      expect((await research.checkPost(original)).post).toBeNull();
    }
    details.handler = () => ({ data: { comments: [{ id: 'abc' }] } });
    await expect(research.checkPost(original)).rejects.toThrow('暂时无法核对原帖');
    await outreach.recordCheck(second.id, 'reddit:abc', 'new-evidence', '需求已撤回');
    await http().get(`/api/brief/contacts/${second.id}/proof`).set('Cookie', sales).expect(404);
    const events = await outreach.trace(second.id);
    expect(events.at(-1)).toMatchObject({ action: 'withdraw', snapshot: { reason: '需求已撤回' } });
    await app.get(StoreService).setState(REDDIT_CLOSED, 'abc', { locked: true });
    const closed = (await http().get('/api/brief').set('Cookie', sales)).body.items;
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ id: card.id, stage: 'demo', route: null, opening: '' });
    await app.get(LeadStore).saveEvidence([{ lead_id: 'hidden', kind: '帖子', url, url_hash: urlHash(url), mention_id: '', signal: '', source_label: '', excerpt: '', language: '', observed_at: null, added_by: '', irrelevant: true, updated_at: now.toISOString(), title: '' }]);
    expect((await http().get('/api/brief').set('Cookie', sales)).body.items).toHaveLength(0);
  });
});
