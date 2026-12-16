import { DiscoveryPolicy, SearchSpec, type SearchPath } from '@medo-radar/shared';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { GlasserService } from '../src/collectors/glasser';
import { advance, firstRequestKey, parsePage, pathKey } from '../src/discovery/paths';
import { planningEvidence, planningScope, proposedPaths } from '../src/discovery/planning';
import { DiscoveryRequests, type PageReceipt } from '../src/discovery/requests.service';
import { BuyerInquiry, organizationQuery } from '../src/leads/buyer-inquiry.service';
import { BuyerResearch } from '../src/leads/outreach.research';
import type { Material, Scan } from '../src/leads/outreach.rules';
import { StoreService } from '../src/mentions/store.service';
import { StrategyService } from '../src/strategy/strategy.service';
import { coreModule, FakeGlasser, FakeLlm } from './helpers';

const now = new Date('2026-12-14T08:00:00Z');
const spec = SearchSpec.parse({ channel:'semantic', term:'We update a sequence of workshop guides every month',
  language:'en', market:'GB', sort:'relevance', days:30, pages:1, question:'改动如何传给各门店', stop:'没有公开事实' });
const path: SearchPath = { ...spec, id:pathKey(spec), status:'trial', successes:0, misses:1, next:'2026-12-14', reason:'' };

test('首轮按来源轮转，少数语种和目录不被同一来源挤掉，供复盘的原词与原文可对齐', () => {
  const repeated = Array.from({ length:70 },(_,i) => ({ origin:'web:post'+i,
    value:JSON.stringify({ source:path.id, operation:'Edition '+i, constraint:'public constraint', trigger:'updated' }) }));
  const other = { ...path, id:'other', channel:'linkedin' as const, term:'手順を更新', language:'ja', market:'JP' };
  const facts = [...repeated, { origin:'linkedin:task', value:JSON.stringify({ source:other.id,
    operation:'手順を更新', locale:'ja', gap:'谁负责翻译', trigger:'資料改訂' }) }];
  const pages = [{ path:path.id, origins:repeated.map((r) => r.origin), hints:[] },
    { path:other.id, origins:['linkedin:task'], hints:[] },
    { path:'directory', origins:[], hints:[{ name:'Field operations',channel:'x_groups',id:'123456789012345',
      url:'https://x.com/i/communities/123456789012345' }] }] satisfies Pick<PageReceipt,'path'|'origins'|'hints'>[];
  const seeds = planningEvidence(facts,pages);
  const scope = planningScope([path,other],seeds,new Set([path.id, other.id]));
  expect(seeds).toHaveLength(48);
  expect(scope.coverage[1]).toMatchObject({ref:'p2',term:other.term,market:'JP'});
  expect(scope.evidence[1]).toMatchObject({ref:'e2',path:'p2',work:'手順を更新',trigger:'資料改訂',gap:'谁负责翻译'});
  expect(scope.evidence[2].work).toBe('Field operations');
  expect(JSON.stringify(scope.evidence)).not.toContain('123456789012345');
  expect(JSON.stringify(scope.evidence)).not.toContain('linkedin:task');
  const ideas = Array.from({length:10},(_,i) => ({...spec, term:'local instruction '+i, parent:'e2'}));
  const accepted = proposedPaths([...ideas,{...spec,parent:'e98',term:'unseen'}, {...spec,term:'wrong venue',parent:'e2',target:'misplaced.org'}],
    [path,other], seeds, scope.byPath, now);
  expect(accepted).toHaveLength(10);
  expect(accepted.every((r) => r.parent === 'linkedin:task')).toBe(true);
});

test('检索有效参数查重，网关断点不能冒充零采集或再激活', () => {
  expect(firstRequestKey(path,now)).toBe(firstRequestKey({...spec,exact:true,market:'ID',sort:'new'},now));
  expect(firstRequestKey(path,now)).not.toBe(firstRequestKey({...spec,days:7},now));
  const query = {...spec,channel:'reddit' as const,term:'step changes',parent:'p1'};
  const plans = proposedPaths([spec,{...spec,sort:'new'},query,{...query,language:'fr'},{...query,exact:true}],
    [path],[],new Map([[path.id,'p1']]),now);
  expect(plans.map((p) => [p.channel,p.parent,p.exact])).toEqual([['reddit',path.id,false],['reddit',path.id,true]]);
  const result = { issued:1,hits:15,fresh:14,subjects:0,pending:14,failed:false,reason:'尚未调查' };
  const policy = DiscoveryPolicy.parse({});
  expect(advance(path,result,'2026-12-14',policy)).toMatchObject({misses:1,successes:0,next:'2026-12-15',status:'trial'});
  expect(advance(path,{...result,pending:0},'2026-12-14',policy)).toMatchObject({misses:2,status:'cooldown'});
});

test('独立论坛可从普通网页或语义检索发现，目录地址和实际编号应当一致', () => {
  const data = {results:[
    {url:'https://tools.example.org/threads/export/42',title:'Delivery workflows',posted_at:'2026-12-12'},
    {url:'https://news.example.org/article/34',title:'A news story'},
    {url:'https://www.linkedin.com/discussions/23',title:'Not an independent forum'},
  ]};
  const page = parsePage(spec,data,'receipt',path.id,'',now);
  expect(page.hints.map((h) => h.id)).toEqual(['tools.example.org']);
  expect(page.items[0].post.published_at.toISOString()).toBe('2026-12-12T00:00:00.000Z');
  expect(page.items[1].post.published_at.getTime()).toBe(0);
  const groups = parsePage({...spec,channel:'linkedin_groups'}, {groups:[
    {id:'10001',name:'Good',url:'https://www.linkedin.com/groups/10001/'},
    {id:'10001',name:'Mismatch',url:'https://www.linkedin.com/groups/99999/'},
    {id:'10002',name:'Wrong site',url:'https://x.com/i/communities/10002'},
  ]},'r','q','',now);
  expect(groups.hints.map((h) => h.name)).toEqual(['Good']);
  expect(groups.items).toHaveLength(0);
});

test('语义补证按同一天第一次的真实窗口复用，跨日刷新，保留母案、第二层来源和每个请求的账单', async () => {
  const mod = await coreModule('radar_test_inquiry_window',new FakeLlm(() => ({})));
  const db = mod.get(ClickHouseService);
  try {
    const api = mod.get(DiscoveryRequests), store = mod.get(StoreService);
    const cfg = mod.get(StrategyService);
    const version = await cfg.set('discovery',{channels:['semantic'],dailyCalls:4,exploratoryCalls:2,dailyUsd:0.0075,perCompany:3},'admin');
    const client = new FakeGlasser(() => ({results:[]}),0.003);
    mod.get(GlasserService).override = Object.assign(client,{inspect:async (provider:string,endpoint:string) => ({
      provider,endpoint,price:{type:'PER_CALL',amount:{value:0.004,currency:'USD'}},
      input:{body:{properties:{query:{},published_after:{},published_before:{},max_results:{}}}},
    })});
    const request = {day:'2026-12-14',spec,version,end:now,page:1,cursor:'',type:'inquiry' as const,task:'research',
      subject:'fixture',parentAttempt:'task-one',parentFollowup:false};
    const first = await api.page(request);
    const second = await api.page({...request,end:new Date(now.getTime()+120000),parentAttempt:'task-two',parentFollowup:true});
    expect(second).toMatchObject({issued:false,id:first.id,run:first.run,upper:first.upper});
    expect(await store.getState('discovery_intent',first.id,null)).toMatchObject({parentAttempt:'task-one',parentFollowup:false});
    expect(await api.read('discovery_reuse','2026-12-14:')).toEqual([
      expect.objectContaining({parentAttempt:'task-two',parentFollowup:true,request:first.id,type:'inquiry'})]);
    const trial = await api.page({day:request.day,spec,version,end:now,page:1,cursor:'',type:'trial',task:'later'});
    expect(trial).toMatchObject({issued:false,id:first.id,type:'inquiry'});
    expect(await api.read('discovery_reuse','2026-12-14:')).toContainEqual(
      expect.objectContaining({type:'trial',request:first.id,task:'later'}));
    const extra = await api.page({...request,spec:{...spec,term:'separate evidence'},parentAttempt:'task-two',parentFollowup:true});
    expect(await store.getState('discovery_intent',extra.id,null)).toMatchObject({parentAttempt:'task-two',parentFollowup:true});
    await expect(api.page({...request,spec:{...spec,term:'over budget'}})).rejects.toThrow('当日探索费用不足');
    const tomorrow = await api.page({...request,day:'2026-12-15',end:new Date(now.getTime()+86400000)});
    expect(tomorrow.id).not.toBe(first.id);
    expect(client.calls).toHaveLength(3);
    expect((await db.query("SELECT count() AS n FROM radar_test_inquiry_window.usage FINAL WHERE provider='glasser'"))[0].n).toBe(3);
    await cfg.set('discovery',{channels:['semantic'],disabled:['semantic'],dailyCalls:4,dailyUsd:0.01},'admin');
    await expect(api.page(request)).rejects.toThrow('未授权');
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_inquiry_window');
    await mod.close();
  }
});

test('首发组织自述和角色须在原文，已知同站链接不重复买官网检索，互证须落在真实正文而非摘要', async () => {
  const company = 'Orbit Maker';
  const anchor = company+' released a new set of workshop guides.';
  const support = 'The production team records each module in four languages.';
  const primary: Material = {ref:'m1',origin:'web:article',title:'Summary',kind:'搜索摘要',platform:'web',
    url:'https://orbitmaker.example.org/news/update',language:'en',text:'An index paraphrase of a product update',
    sourceId:'source',run:'initial',query:'workshop update',author:'',independentKey:'index',
    publishedAt:'2026-12-10T00:00:00Z',fetchedAt:'2026-12-14T01:00:00Z'};
  const scan: Scan = {id:'m1',kind:'watch',organization:'',operation:'workshop update',constraint:'',scale:'',current:'',
    request:primary.text,reason:'待核实',gap:'查原版发布',trigger:''};
  const model = new FakeLlm((_system,raw) => {
    const input = JSON.parse(raw);
    expect(input.searchChannels).toEqual([]);
    expect(input.options).not.toContain('search');
    expect(input.options).not.toContain('thread');
    if (input.history.length === 0) return {action:'source',reason:'先查公告'};
    if (input.history.length === 1) return {action:'identify',organization:company,roleQuote:anchor,reason:'核对职责'};
    if (input.history.length === 2) return {action:'visit',ref:'p1',reason:'查看制作业务'};
    return {action:'wait',reason:'待核合作入口',supportingRef:'m2',primaryQuote:anchor,supportingQuote:support};
  });
  const mod = await coreModule('radar_test_inquiry_owner',model);
  const db = mod.get(ClickHouseService);
  try {
    const policy = DiscoveryPolicy.parse({channels:['semantic','web'],dailyCalls:4,dailyUsd:0.04,perCompany:4});
    const version = await mod.get(StrategyService).set('discovery',policy,'admin');
    const client = jest.spyOn(mod.get(DiscoveryRequests),'page').mockRejectedValue(new Error('禁止联网'));
    const research = mod.get(BuyerResearch);
    const article = { '@type':'NewsArticle',url:primary.url,datePublished:'2026-12-11T03:15:00Z',
      publisher:{'@type':'Organization',name:company,url:'https://orbitmaker.example.org/'} };
    const body = (meta:unknown) => '<title>Orbit Maker update</title><script type="application/ld+json">'+JSON.stringify(meta)+'</script>'+
      '<article>'+anchor+' Each new edition changes the syllabus and includes a new practical assignment.</article>'+
      '<a href="/docs">Documentation</a><a href="https://third.example.org/contact">See more</a>';
    research.fetchPage = async (url) => ({url,html:url===primary.url ? body(article) :
      '<title>Orbit Maker workshops</title><main>Orbit Maker. '+support+'</main>'});
    const dossier = await mod.get(BuyerInquiry).investigate({primary,subject:'post:source',score:1},scan,[],[],
      {policy,version,action:'prompt',runId:'task',capabilities:[],pageReads:new Map(),sites:new Map(),sealedSearch:true},'one');
    expect(client).not.toHaveBeenCalled();
    expect(dossier.materials[0].publishedAt).toBe('2026-12-11T03:15:00.000Z');
    expect(dossier.support).toMatchObject({anchor,quote:support,ref:'m2'});
    expect(dossier.pages.map((p) => p.url)).toContain('https://orbitmaker.example.org/docs');
    expect(dossier.pages.some((p) => p.url.includes('third.example.org'))).toBe(false);
    expect(dossier.routes).toHaveLength(0);
    research.fetchPage = async (url) => ({url,html:body({...article,url:'https://other.example.org/news/1',
      publisher:{...article.publisher,url:'https://different.example.org/'}})});
    const third = await research.original(primary,now);
    expect(third.owners).toEqual([]);
    expect(third.material.publishedAt).toBeNull();
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_inquiry_owner');
    await mod.close();
  }
});

test('补证按语言查组织，明示的名称不会追加两次', () => {
  expect(organizationQuery('Example','', 'ja',true)).toBe('Example 公式サイト');
  expect(organizationQuery('Example','', 'zh-TW',true)).toBe('Example 官网');
  expect(organizationQuery('Example','Example modules','en',false)).toBe('Example modules');
  expect(organizationQuery('Example','', 'en',false)).toBe('');
});
