import { SearchSpec, type SearchChannel } from '@medo-radar/shared';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { GlasserService, type CatalogEntry } from '../src/collectors/glasser';
import { publicationDate } from '../src/collectors/monid';
import { sha1 } from '../src/common/util';
import { catalogBlock, CONTRACTS, parsePage, searchInput } from '../src/discovery/paths';
import { DiscoveryRequests, SearchBlocked } from '../src/discovery/requests.service';
import { StrategyService } from '../src/strategy/strategy.service';
import { coreModule, FakeGlasser, FakeLlm } from './helpers';

const end = new Date('2026-12-15T08:00:00Z');
const spec = (channel: SearchChannel, target = '') => SearchSpec.parse({ channel, target,
  term:'training clips', language:'en', market:'US', sort:'new', days:30, pages:3,
  question:'归属和交付方式能否核实', stop:'没有相关材料时停止',
});
const page = (channel: SearchChannel, output: unknown, cursor = '', target = '') =>
  parsePage(spec(channel,target),output,'run','path',cursor,end);
const post = { url:'https://example.org/article',title:'A public activity',snippet:'Reviewing the revised training materials.' };

test('评论命中与嵌套回复分别保留原话、作者、日期和真实父帖，不继承已删除楼层的时间', () => {
  const result = page('comments', { posts:[], comments:[
    { id:'t1_root',post_id:'t3_abc',subreddit:{name:'example'},created_utc:1797033600,
      body:'[deleted]',replies:{items:[{ id:'first', body:'What takes the most time?', author:{handle:'@example'},
        createdUtc:'invalid', created_at_iso:'2026-12-13T06:30:00Z', replies:{items:[
          { id:'second',body:'Reviewing each revision.',createdUtc:'',created_at:'2026-12-14T09:00:00Z' },
          { id:'unknown',body:'The reply does not have a date.' },
          { id:'filtered',body:'[removed]' },{ id:'mismatch',post_id:'other',body:'Conflicting parent.' },
          { id:'archived',archived:true,body:'Cannot respond.' },
        ]} }]} },
    { id:'last', body:'Another discussion.',permalink:'/r/other/comments/xyz/title/last/',postedAt:'2026-12-12T00:00:00Z' },
  ], after:'page-two' });
  expect(result.raw).toBe(8);
  expect(result.items.map(({post:m,rank}) => [m.external_id,m.parent_id,m.community,rank,m.published_at.toISOString()])).toEqual([
    ['first','abc','example',1,'2026-12-13T06:30:00.000Z'],
    ['second','abc','example',1,'2026-12-14T09:00:00.000Z'],
    ['unknown','abc','example',1,'1970-01-01T00:00:00.000Z'],
    ['last','xyz','other',2,'2026-12-12T00:00:00.000Z'],
  ]);
  expect(result.items[0].post.author).toBe('example');
  expect(result.items[1].post.text).toBe('Reviewing each revision.');
  expect(result.items[3].post.url).toBe('https://www.reddit.com/r/other/comments/xyz/title/last/');
  expect(searchInput(spec('comments'),end,result.cursor)).toMatchObject({after:'page-two'});
});

test('版名不能当成帖号，受限讨论不可使用，未给链接的回读只核对已绑定评论', () => {
  const child = { id:'note',body:'A real reply without a date.' };
  expect(page('comments',{comments:[child]},'','example').items).toEqual([]);
  expect(page('thread',{comments:[{...child,post_id:'wrong'}]},'','abc').verificationOnly).toBeUndefined();
  expect(page('thread',{locked:true,comments:[child]},'','abc').verificationOnly).toBeUndefined();
  const thread = page('thread',{comments:[child]},'','abc');
  expect(thread.items).toEqual([]);
  expect(thread.verificationOnly).toEqual([{ origin:'reddit_comment:note',hash:sha1(child.body),published:new Date(0) }]);
});

test('按渠道读取非空结果，索引、公开采购和广告保持不同的证据资格', () => {
  const f = page('forums',{items:[], organic_results:[{ ...post, date:'',posted_at:'2 days ago' }],serpapi_pagination:{next:'next'}});
  expect(f.items[0].post).toMatchObject({kind:'搜索摘要',published_at:new Date('2026-12-13T08:00:00Z')});
  expect(searchInput(spec('forums'),end,f.cursor).start).toBe(1);
  const s = page('semantic',{ data:{ items:[],results:[{...post,createdUtc:'bad',publishedAt:'2026-12-11'}],cursor:'ignored' } });
  expect(s.items[0].post).toMatchObject({kind:'搜索摘要',published_at:new Date('2026-12-11')});
  const jobs = page('projects',{output:{data:{items:[],jobs:[{...post,jobId:'project',datePublished:null,published_at:'2026-12-09'}],nextCursor:'ignored'}}});
  expect(jobs.items[0].post).toMatchObject({kind:'采购',external_id:'project',published_at:new Date('2026-12-09')});
  const ad = { ad_archive_id:'clip',ad_url:'https://example.org/ad',page_name:'Advertiser',title:'Display text',body:'',firstShownUtc:'2026-12-10' };
  const ads = page('ads',{ rows:[],data:{ ads:[{...ad,is_active:'false'}, {...ad,is_active:true}],cursor:'ignored' } });
  expect(ads.items).toHaveLength(1);
  expect(ads.items[0].post).toMatchObject({kind:'广告',platform:'meta_ad',text:'Display text',published_at:new Date('2026-12-10')});
  expect([jobs.cursor,ads.cursor,s.cursor]).toEqual(['','','']);
});

test('SFT 与其他采集渠道使用首个可解析的原始发布时间，不用采集时间补缺', () => {
  for (const k of ['publishTime','creation_time','firstShownUtc','startTime','timestamp']) {
    expect(publicationDate({createdUtc:'',datePublished:'incomplete',[k]:'2026-12-14'},end)).toEqual(new Date('2026-12-14'));
  }
  expect(publicationDate({createdUtc:'',datePublished:'invalid',timestamp:0},end)).toBeNull();
  const reddit = page('sft_reddit',{ posts:[{ id:'abc',text:'A discussion.',subreddit:{name:'example'},createdUtc:0,published_at:'2026-12-12' }],cursor:'wrong' });
  expect(reddit.items[0].post).toMatchObject({community:'example',published_at:new Date('2026-12-12')});
  const x = page('sft_x',{tweets:[],posts:[{ id:'123',author:{handle:'example'},text:'A post.' }],nextCursor:'wrong'});
  expect(x.items[0].post.published_at.getTime()).toBe(0);
  expect([x.cursor,reddit.cursor]).toEqual(['','']);
});

test('网页分页只接受满页和后续信号，使用页码，招聘按 25 条偏移且不越界', () => {
  const results = Array.from({length:10},(_,i) => ({ ...post,url:post.url+i }));
  const response = { data: {results,nextCursor:'opaque'} };
  expect(page('web',{data:{results:results.slice(0,9),nextCursor:'never'}}).cursor).toBe('');
  expect(page('web',{data:{results}}).cursor).toBe('');
  const google = page('web',response);
  expect(google.cursor).toBe('2');
  expect(page('web',response,'2').cursor).toBe('3');
  expect(searchInput(spec('web'),end,google.cursor)).toMatchObject({page:2,max_cost_usd:CONTRACTS.web.maxUsd});
  expect(searchInput(spec('web'),end,google.cursor)).not.toHaveProperty('cursor');
  const rows = Array.from({length:25},(_,i) => ({...post,job_id:String(i),company:'Example',posted_on:'2026-12-10'}));
  expect(searchInput(spec('jobs'),end)).toEqual({query:'training clips',location:'US',posted:'month',with_description:true,timeout:90});
  expect(page('jobs',{rows:rows.slice(0,24)}).cursor).toBe('');
  const first = page('jobs',{rows,data:{meta:{warnings:[]}}});
  expect(searchInput(spec('jobs'),end,first.cursor)).toMatchObject({start:25,limit:25});
  expect(page('jobs',{rows},'975').cursor).toBe('');
  expect(page('linkedin',{posts:[post],cursor:12}).cursor).toBe('');
  expect(page('linkedin',{posts:[post],pagination:{next_cursor:2}}).cursor).toBe('2');
  expect(page('linkedin_groups',{groups:[{}],page:'2',totalPages:'10'}).cursor).toBe('3');
  expect(page('linkedin_groups',{groups:[{}],page:100,totalPages:101}).cursor).toBe('');
});

const contract: CatalogEntry = {
  provider:'crawl4ai',endpoint:'/linkedin/jobs',price:{type:'PER_CALL',amount:{currency:'USD',value:0.00013}},
  input:{body:{required:['query'],properties:{
    query:{type:'string'},location:{type:'string'},posted:{type:'string',enum:['','day','week','month']},
    with_description:{type:'boolean'},timeout:{type:'integer',minimum:5,maximum:120},
    start:{type:'integer',minimum:0,maximum:975},limit:{type:'integer',minimum:1,maximum:60},
  }}},
};

test('合同明确区分价格、计量、故障及参数问题，不携带实际输入和上游异常正文', () => {
  const c = CONTRACTS.jobs;
  const parameters = searchInput(spec('jobs'),end);
  expect(catalogBlock(contract,c,parameters)).toBeNull();
  expect(catalogBlock(contract,c,searchInput(spec('jobs'),end,'25'))).toBeNull();
  expect(catalogBlock(undefined,c,parameters)?.code).toBe('inspect_failed');
  expect(catalogBlock({...contract,endpoint:'/different'},c,parameters)?.code).toBe('identity');
  expect(catalogBlock({...contract,metrics:{status:'outage'}},c,parameters)?.code).toBe('outage');
  expect(catalogBlock({...contract,price:{type:'PER_UNIT',amount:{value:0.00013,currency:'USD'}}},c,parameters)?.code).toBe('billing');
  expect(catalogBlock({...contract,price:{type:'PER_CALL',amount:{value:0.00051,currency:'USD'}}},c,parameters)?.code).toBe('price');
  expect(catalogBlock({...contract,price:{type:'PER_CALL',amount:{value:0.00013,currency:'EUR'}}},c,parameters)?.code).toBe('currency');
  expect(catalogBlock({...contract,input:{}},c,parameters)?.code).toBe('schema');
  expect(catalogBlock(contract,c,{...parameters,query:''})).toMatchObject({code:'required',missing:['query']});
  const diagnostic = catalogBlock(contract,c,{...parameters,unsupported_key:'DO_NOT_COPY'});
  expect(diagnostic).toMatchObject({code:'unsupported',unexpected:['unsupported_key']});
  expect(JSON.stringify(diagnostic)).not.toContain('DO_NOT_COPY');
  expect(JSON.stringify(diagnostic)).not.toContain(spec('jobs').term);
  expect(catalogBlock(contract,c,{...parameters,limit:61,start:976,posted:'later'})).toMatchObject({
    code:'invalid',invalid:expect.arrayContaining(['limit','start','posted']),
  });
  const matrix = {...contract,price:{type:'PER_UNIT_MATRIX',amount:{value:0.00013,currency:'USD'}}};
  expect(catalogBlock(matrix,c,parameters)?.code).toBe('billing');
  expect(catalogBlock({...contract,price:{type:'PER_CALL',amount:{value:0,currency:'USD'}}},{...c,maxUsd:0},parameters)?.code).toBe('free');
});

test('合同拒绝不收费不派发，重查同一请求可核对恢复，重复原文不占 50 条名额，缺链接只存核对摘要', async () => {
  const name = 'radar_test_discovery_ingestion';
  const mod = await coreModule(name, new FakeLlm(() => ({})));
  const db = mod.get(ClickHouseService);
  try {
    const api = mod.get(DiscoveryRequests);
    const version = await mod.get(StrategyService).set('discovery',{
      channels:['jobs','thread'],dailyCalls:2,exploratoryCalls:1,dailyUsd:0.01,perCompany:3,
    },'admin');
    const now = new Date();
    const day = now.toISOString().slice(0,10);
    const request = {day,version,spec:spec('jobs'),end:now,page:1,cursor:'',type:'trial' as const,task:'example'};
    const rows = Array.from({length:51},(_,i) => ({
      title:'Editor', company:'Example', url:post.url+i,job_id:String(i),posted_on:new Date(now.getTime()-10_000).toISOString(),
    }));
    const client = new FakeGlasser((_provider,endpoint) => endpoint === '/linkedin/jobs'
      ? {rows:[rows[0],...rows]}
      : {data:{comments:[{id:'single',body:'An independent response.'}]}}, 0.00013);
    let blocked = true;
    mod.get(GlasserService).override = Object.assign(client,{inspect: async (provider:string,endpoint:string) => {
      if (endpoint !== '/linkedin/jobs') return {
        provider,endpoint,price:{type:'PER_UNIT_MATRIX',amount:{currency:'USD',value:0.00053}},
        input:{body:{properties:{id:{},max_cost_usd:{}}}},
      };
      return blocked ? {...contract,outage:{reason:'UPSTREAM_MESSAGE'}} : contract;
    }});
    await expect(api.page(request)).rejects.toBeInstanceOf(SearchBlocked);
    const blocks = await api.read<{request:string}>('discovery_contract_block',day + ':');
    expect(blocks).toEqual([expect.objectContaining({code:'outage',channel:'jobs',amount:0.00013,billing:'PER_CALL'})]);
    expect(JSON.stringify(blocks)).not.toContain('UPSTREAM_MESSAGE');
    expect(JSON.stringify(blocks)).not.toContain(request.spec.term);
    expect(client.calls).toHaveLength(0);
    expect(await api.read('discovery_intent',day + ':')).toHaveLength(0);
    expect(await db.tableCount('usage')).toBe(0);
    blocked = false;
    const actual = await api.page(request);
    expect(actual).toMatchObject({id:blocks[0].request,received:52,added:50,admitted:50,truncated:true});
    expect(actual.origins).toContain('jobs:49');
    expect(actual.origins).not.toContain('jobs:50');
    expect((await api.page(request)).issued).toBe(false);
    expect(client.calls).toHaveLength(1);
    const verified = await api.page({...request,type:'inquiry',spec:spec('thread','abc')});
    expect(verified).toMatchObject({ received:1,admitted:0,added:0,outcome:'undated',
      comments:{'reddit_comment:single':{hash:sha1('An independent response.'),published:null}} });
    expect(client.calls).toHaveLength(2);
    expect(await db.tableCount('mentions')).toBe(50);
    expect(await db.tableCount('usage')).toBe(2);
    const hits = await api.read<{origin:string;reason:string}>('source_hit','');
    expect(hits.filter((v) => v.origin === 'jobs:0').map((v) => v.reason).sort()).toEqual(['included','known']);
    expect(hits.find((v) => v.origin === 'jobs:50')?.reason).toBe('cap');
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_discovery_ingestion');
    await mod.close();
  }
});
