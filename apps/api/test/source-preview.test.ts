import type { INestApplication } from '@nestjs/common';
import type { Source } from '@medo-radar/shared';
import request from 'supertest';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { MonidError, MonidService, type CatalogEntry, type MonidApi, type MonidRun } from '../src/collectors/monid-client';
import { MonidCollectService } from '../src/collectors/monid.service';
import { RedditService } from '../src/collectors/reddit.service';
import { purchaseContract } from '../src/collectors/source-payment';
import { XService } from '../src/collectors/x.service';
import { StoreService } from '../src/mentions/store.service';
import { mention } from '../src/mentions/types';
import { PurseService } from '../src/sources/purse.service';
import { StrategyService } from '../src/strategy/strategy.service';
import { PipelineService } from '../src/tasks/pipeline.service';
import { ADMIN, apiApp, anyapi, FakeMonid, login, LIMITED_BUDGET, waitForTask } from './helpers';

const source = (type: Source['type'], params: Source['params'], opts: Partial<Source> = {}): Source => ({
  type, params, id: 'src-' + type, name: '测试信源', product:'', cap:10, schedule:'daily', dataset:'leads', enabled:true,
  note:'', added_at:'', added_by:'test', ...opts,
});
const catalog = (provider: string, endpoint: string, value = 0.0004, type = 'PER_CALL'): CatalogEntry => {
  const properties = { query:{},queryType:{},max_cost_usd:{},limit:{},timeframe:{},subreddit:{},sort:{},company:{},url:{},
    browserRendering:{},blockResources:{},timeout:{},super:{} };
  return { provider, endpoint, price: { type, amount:{value,currency:'USD'} }, input:{ body:{properties},queryParams:{properties} } };
};
const x = source('x_search',{query:'test activity'});
const board = source('reddit_subreddit',{subreddit:'studio'});
const page = (id: string, provider = 'anyapi', endpoint = '/twitter.search'): MonidRun => ({
  id, provider, endpoint, status:'COMPLETED', http:200, charge:0.0004, billing:'confirmed', error:'',
  output:anyapi({ items:[{ id:'2100200012345', text:'Can we automate our edits?', authorUsername:'owner',
    isReply:true, inReplyToId:'2000', createdUtc: Math.floor(Date.now()/1000) }] }),
});

test('预览按真实单价和请求量封顶，缺合同、单价升高、最低收费量超过上限时闭锁', () => {
  const lookup = (endpoint: string, price: number, rate = 'PER_ITEM') =>
    purchaseContract('anyapi', endpoint, { company:'one',limit:200 },10,catalog('anyapi',endpoint,price,rate));
  expect(lookup('/trustpilot.reviews',0.0006)).toEqual({ input:{company:'one',limit:10}, maxUsd:0.006 });
  expect(lookup('/trustpilot.reviews',0.0006,'PER_UNIT_MATRIX')).toEqual({
    input:{company:'one',limit:10,max_cost_usd:0.006}, maxUsd:0.006 });
  expect(() => lookup('/trustpilot.reviews',0.0007)).toThrow('单价');
  expect(() => lookup('/g2.reviews',0.00005)).toThrow('最低请求量');
  expect(() => lookup('/tiktok.search_keyword',0.0003)).toThrow('上限');
  expect(() => purchaseContract('anyapi','/twitter.search',{},10,{provider:'anyapi',endpoint:'/twitter.search'})).toThrow();
  expect(() => lookup('/trustpilot.reviews',0.0006,'PER_CALL')).toThrow('计费单位');
});

describe('管理试抓和常规采集同一归属与账本', () => {
  let app: INestApplication, cookie: string, db: ClickHouseService, cfg: StrategyService, store: StoreService, pipeline: PipelineService;
  const name = 'radar_test_source_preview';
  const mock = (api: MonidApi) => { app.get(MonidService).override = api; };
  const post = (s: Source) => request(app.getHttpServer()).post('/api/admin/source-test').set('Cookie',cookie).send({source:s});
  beforeAll(async () => {
    app = await apiApp(name);
    cookie = await login(app);
    db = app.get(ClickHouseService);
    cfg = app.get(StrategyService);
    store = app.get(StoreService);
    pipeline = app.get(PipelineService);
  });
  beforeEach(async () => { await cfg.set('budget',{...await cfg.budget(),...LIMITED_BUDGET},'test'); });
  afterAll(async () => { await db.command('DROP DATABASE IF EXISTS ' + name); await app.close(); });

  test('真实试抓入口先验源和预算，线索预览包含回复且保存真实费用，不写游标和原文', async () => {
    const calls: unknown[] = [];
    mock({ inspect: catalogAsync, run:async (p,e,input) => { calls.push(input); return page('reply',p,e); } });
    // 信源本身不合法的在提交时就拒绝，不排进队列
    await post({ ...x,dataset:'product_suggestions' }).expect(400);
    await post({ ...x,params:{query:' '} }).expect(400);
    // 试抓排进队列，由 worker 执行；预算在执行时检查，不够时任务失败、不发请求
    await cfg.set('budget',{...await cfg.budget(),leads_daily_usd:0},'test');
    for (const s of [x, board]) {
      const submitted = await post(s).expect(200);
      expect(calls).toEqual([]);
      const t = await waitForTask(app, cookie, submitted.body.run_id);
      expect(t).toMatchObject({ kind:'source_test', status:'failed' });
      expect(t.error).toContain('日预算');
    }
    expect(calls).toEqual([]);
    await cfg.set('budget',{...await cfg.budget(),leads_daily_usd:1},'test');
    const out = await waitForTask(app, cookie, (await post({ ...x,product:'selected-brand' }).expect(200)).body.run_id);
    expect(out).toMatchObject({ kind:'source_test', status:'done', trigger:'manual:' + ADMIN, output:{ costUsd:0.0004 } });
    expect(out.output.items).toEqual([expect.objectContaining({ platform:'x', external_id:'2100200012345', text:'Can we automate our edits?' })]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({query:expect.not.stringContaining('-is:reply')});
    const rows = await db.query("SELECT brand, dataset, records FROM " + name + ".usage FINAL WHERE source='sample' AND run_id='sample:anyapi:reply'");
    expect(rows).toEqual([{brand:'selected-brand', dataset:'leads',records:1}]);
    expect((await db.query('SELECT count() AS n FROM ' + name + '.mentions'))[0].n).toBe(0);
    expect(await store.getState('x_cursor','test',null)).toBeNull();
  });

  test('已扣费且供应商失败只发一笔，重复提交中的试抓也不能再发请求', async () => {
    let notify!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {notify=resolve;});
    const ready = new Promise<void>((resolve) => {release=resolve;});
    let sent = 0;
    mock({ inspect:catalogAsync, run:async (p,e) => {
      sent++;
      notify();
      await ready;
      return { ...page('billed-fail',p,e), status:'FAILED',http:502,output:null };
    } });
    const first = pipeline.sampleSource(board);
    await entered;
    expect(app.get(PurseService).inflight('leads')).toBeGreaterThan(0);
    await expect(pipeline.sampleSource(board)).rejects.toThrow('仍在处理');
    release();
    await expect(first).rejects.toThrow('实收');
    expect(sent).toBe(1);
    const bills = await db.query("SELECT cost_usd FROM " + name + ".usage FINAL WHERE run_id='sample:anyapi:billed-fail'");
    expect(bills).toHaveLength(1);
    expect(Number(bills[0].cost_usd)).toBeCloseTo(0.0004,6);
    expect(app.get(PurseService).inflight('leads')).toBeCloseTo(0);
  });

  test('回执延迟只读原编号，不再请求、不重复计费', async () => {
    let sent = 0, lookups = 0;
    mock({ inspect:catalogAsync, run:async (_p,_e,_args,opts) => {
      sent++;
      await opts!.onAccepted('delayed');
      throw new MonidError('尚无回执',true);
    }, receipt:async (id) => { lookups++; return page(id); } });
    await expect(pipeline.sampleSource(x)).rejects.toThrow('尚无回执');
    await expect(pipeline.sampleSource(x)).resolves.toMatchObject({costUsd:0.0004});
    expect([sent,lookups]).toEqual([1,1]);
    expect((await db.query("SELECT count() AS n FROM " + name + ".usage FINAL WHERE run_id='sample:anyapi:delayed'"))[0].n).toBe(1);
  });

  test('官方付费网页只走同一条试抓账目，无法解析时也保留一份实收', async () => {
    const official = source('changelog',{ role:'wizstar_official',url:'https://www.wizstar.com/pricing' },
      { dataset:'product_intel', product:'wizstar' });
    const calls: unknown[] = [];
    mock({ inspect:async (p,e) => catalog(p,e,0.001), run:async (p,e,input) => {
      calls.push(input);
      return { ...page('official',p,e), charge:0.001, output:{ html:'<main></main>' } };
    } });
    await expect(pipeline.sampleSource(official)).rejects.toThrow('可用的公开条目');
    expect(calls).toEqual([{body:{ url:official.params.url, browserRendering:true, blockResources:true, timeout:45, super:false }}]);
    const rows = await db.query("SELECT source,records FROM " + name + ".usage FINAL WHERE brand='wizstar'");
    expect(rows).toEqual([{source:'sample',records:0}]);
    expect(app.get(PurseService).inflight('product_intel')).toBeCloseTo(0);
  });

  test('试抓与正式采集合并计算端点每日调用次数，单价变动或无授权禁止发送', async () => {
    const profile = source('monid',{ provider:'scrapecreators',endpoint:'/linkedin/profile',platform:'linkedin',
      input:JSON.stringify({url:'https://www.linkedin.com/company/example/'}) },{cap:1});
    let calls = 0, price = 0.02;
    mock({ inspect: async (p,e) => catalog(p,e,price), run: async (p,e) => { calls++; return page('profile',p,e); } });
    await expect(pipeline.sampleSource(profile)).rejects.toThrow('单价');
    price=0.00188;
    await cfg.set('budget',{...await cfg.budget(),leads_daily_usd:0},'test');
    await expect(pipeline.sampleSource(profile)).rejects.toThrow('日预算');
    expect(calls).toBe(0);
    await cfg.set('budget',{...await cfg.budget(),leads_daily_usd:1},'test');
    await pipeline.sampleSource(profile);
    await expect(pipeline.sampleSource(profile)).rejects.toThrow('上限');
    await app.get(MonidCollectService).runSources([profile]);
    expect(calls).toBe(1);
  });

  test('常规 X 与 Reddit 按来源预算放行；两种归属请求完全相同时只买一次', async () => {
    const reddit = app.get(RedditService);
    const api = new FakeMonid(() => anyapi({posts:[],items:[]}));
    await cfg.set('budget',{...await cfg.budget(),leads_daily_usd:0},'test');
    await app.get(XService).runSources([x],api);
    await reddit.runPosts([board],api);
    expect(api.calls).toHaveLength(0);
    await cfg.set('budget',{...await cfg.budget(),leads_daily_usd:1},'test');
    await reddit.runPosts([board,{...board,id:'other-board',dataset:'product_intel'}],api);
    const exact = {...x,params:{query:'known request -is:reply'}};
    await app.get(XService).runSources([exact,{...exact,id:'other-x',dataset:'product_intel'}],api);
    expect(api.calls).toHaveLength(2);
    const rows = await db.query("SELECT dataset FROM " + name + ".usage FINAL WHERE source IN ('x_search','reddit_posts')");
    expect(rows).toEqual([{ dataset:'leads' },{ dataset:'leads' }]);
  });

  test('线索帖的评论不占产品情报预算', async () => {
    await cfg.set('sources',[board],'test');
    await cfg.set('budget',{ ...await cfg.budget(),monthly_cap_usd:0.001 },'test');
    await store.recordUsage({ provider:'glasser',source:'test',brand:'',records:0,newRecords:0,
      runId:'filled',costUsd:1,dataset:'product_intel' });
    await store.upsertMentions([mention({ platform:'reddit',external_id:'t3_studio',source_id:board.id,community:'studio',
      metrics:{comments:5}, published_at:new Date(Date.now()-8*3600000),url:'https://www.reddit.com/r/studio/comments/studio/post/' })]);
    const api = new FakeMonid(() => anyapi({ comments:[] }));
    const result = await app.get(RedditService).runComments(1,api);
    expect(result.posts).toBe(1);
    const rows = await db.query("SELECT dataset FROM " + name + ".usage FINAL WHERE source='reddit_comments'");
    expect(rows).toEqual([{ dataset:'leads' }]);
  });
});

async function catalogAsync(provider: string,endpoint: string) {
  return catalog(provider,endpoint);
}
