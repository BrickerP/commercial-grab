import type { Source } from '@medo-radar/shared';
import type { TestingModule } from '@nestjs/testing';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import type { MonidApi } from '../src/collectors/monid-client';
import { monidEndpoint, monidInput } from '../src/collectors/monid';
import { MonidCollectService } from '../src/collectors/monid.service';
import { purchaseContract } from '../src/collectors/source-payment';
import { StoreService } from '../src/mentions/store.service';
import { PurseService } from '../src/sources/purse.service';
import { StrategyService } from '../src/strategy/strategy.service';
import { coreModule, FakeMonid, LIMITED_BUDGET } from './helpers';

const source = (id:string,endpoint:string,input:Record<string,unknown>,cap:number): Source => ({
  id, type:'monid', name:id, enabled:true, dataset:'leads', cap, product:'', schedule:'daily', added_by:'test', added_at:'', note:'',
  params:{ provider:'anyapi', endpoint, platform:'web',input:JSON.stringify(input) },
});
const reviews = source('small','/trustpilot.reviews',{ company:'example.org',limit:200 },10);
const videos = source('paged','/tiktok.search_keyword',{query:'industry update',limit:200},10);

test('显式条数、来源上限和当日额度取交集，不能用历史回采、额外包装或不足最低量来绕过', () => {
  const e=monidEndpoint('anyapi','/trustpilot.reviews')!;
  expect(monidInput(e,{limit:200},{limit:10})).toEqual({limit:10});
  expect(monidInput(e,{limit:2},{limit:10})).toEqual({limit:2});
  expect(monidInput(e,{limit:400},{limit:300})).toEqual({limit:200});
  expect(() => monidInput(e,{body:{limit:200}},{limit:10})).toThrow('嵌套');
  expect(() => monidInput(e,{limit:0},{limit:10})).toThrow('最低请求量');
  expect(() => monidInput(e,{limit:1.2},{limit:10})).toThrow('数量');
  expect(MonidCollectService.limitOf(reviews,0,false)).toBe(0);
  expect(MonidCollectService.limitOf(reviews,5,true)).toBe(5);
  expect(MonidCollectService.limitOf(reviews,undefined,true)).toBe(10);
});

test('无条数字段时已验证的固定单价（含即时目录的 PER_UNIT_MATRIX）和金额上限可换算购买量，拒绝不明计费模式', () => {
  const query = { query:'activity' };
  const check = (type:string) => purchaseContract('anyapi','/tiktok.search_keyword',query,10,{
    provider:'anyapi',endpoint:'/tiktok.search_keyword',
    input:{body:{properties:{query:{},max_cost_usd:{type:'number'}}}},
    price:{ type,amount:{currency:'USD',value:0.0003} },
  });
  expect(check('PER_ITEM').maxUsd).toBeCloseTo(0.003,7);
  expect(check('PER_UNIT').input.max_cost_usd).toBeCloseTo(0.003,7);
  expect(check('PER_UNIT_MATRIX')).toMatchObject({ input:{ query:'activity', max_cost_usd:0.003 }, maxUsd:0.003 });
  expect(() => check('PER_CALL')).toThrow('上限');
});

describe('常规采集的实际请求上限与逐页预算', () => {
  const name='radar_test_monid_budget';
  let mod: TestingModule, sourceStore:StoreService, purse:PurseService, service:MonidCollectService, cfg:StrategyService;
  beforeAll(async () => {
    mod=await coreModule(name);
    sourceStore=mod.get(StoreService);
    purse=mod.get(PurseService);
    service=mod.get(MonidCollectService);
    cfg=mod.get(StrategyService);
  });
  beforeEach(async () => { await cfg.set('budget',{...await cfg.budget(),...LIMITED_BUDGET},'test'); });
  afterAll(async () => {
    await mod.get(ClickHouseService).command('DROP DATABASE IF EXISTS ' + name);
    await mod.close();
  });
  const meter = () => {
    const quantities: number[] = [], held: number[] = [];
    const inspect = jest.fn(async (provider:string,endpoint:string) => ({
      provider, endpoint, price:{type:'PER_UNIT',amount:{value:endpoint === videos.params.endpoint ? 0.0003 : 0.0006,currency:'USD'}},
      input:{body:{properties:{query:{},company:{},cursor:{},limit:{type:'integer',minimum:1,
        maximum:endpoint === videos.params.endpoint ? 6 : 200}}}},
    }));
    const api:MonidApi = {inspect, run:async (provider,endpoint,input) => {
      const count=Number(input.limit);
      const index=quantities.length;
      held.push(purse.inflight('leads'));
      quantities.push(count);
      const output={items:Array.from({length:count},(_,i) => {
        const id=endpoint + '-' + index + '-' + (index === 0 && i === 1 ? 0 : i);
        return {id,title:'Business update ' + id,url:'https://example.org/' + id};
      }),nextCursor:'next-' + index};
      return { provider,endpoint,id:'result-' + index,status:'COMPLETED',http:200,output,error:'',billing:'confirmed',
        charge:count * (endpoint === videos.params.endpoint ? 0.0003 : 0.0006) };
    }};
    return {quantities,held,api,inspect};
  };

  test('实际只发送取小后的数量；不同归属重复命中只记第一份实收', async () => {
    const m=meter();
    await service.runSources([reviews,{...reviews,id:'same',dataset:'product_intel'}], m.api, {quota:{small:7,same:7}});
    expect(m.quantities).toEqual([7]);
    expect(m.held[0]).toBeCloseTo(0.0042,7);
    expect(purse.inflight('leads')).toBeCloseTo(0);
    expect(m.inspect).toHaveBeenCalledTimes(1);
    const rows=await sourceStore.db.query("SELECT dataset,cost_usd FROM " + name + ".usage FINAL WHERE source_id IN ('small','same')");
    expect(rows).toHaveLength(1);
    expect(rows[0].dataset).toBe('leads');
    expect(Number(rows[0].cost_usd)).toBeCloseTo(0.0042,7);
  });

  test('上游重复返回也占可购买条数，第一页未入账前下一页需额外预占', async () => {
    const m=meter();
    const result=await service.runSources([videos],m.api);
    expect(m.quantities).toEqual([6,4]);
    expect(m.held[0]).toBeCloseTo(0.0018,7);
    expect(m.held[1]).toBeCloseTo(0.003,7);
    expect(m.inspect).toHaveBeenCalledTimes(1);
    expect(result.sources).toMatchObject({paged:{got:10,kept:9,calls:2}});
    expect(purse.inflight('leads')).toBeCloseTo(0);
  });

  test('剩余额度不够下一页时，保留前一页原文和费用，本轮不再派发', async () => {
    const spent=await sourceStore.daySpend('','leads');
    await cfg.set('budget',{...await cfg.budget(),leads_daily_usd:spent+0.002},'test');
    const m=meter();
    const result=await service.runSources([{...videos,id:'partial'}],m.api);
    expect(m.quantities).toEqual([6]);
    expect(result.sources).toMatchObject({ partial:{got:6,kept:5,calls:1,partial:expect.stringContaining('日预算')} });
    expect(purse.inflight('leads')).toBeCloseTo(0);
    expect(await sourceStore.daySpend('','leads')).toBeCloseTo(spent+0.0018,6);
  });

  test('没有配额、最低购买量超出上限、无法验证单价时均不购买', async () => {
    const m=meter();
    const tooSmall=source('g2','/g2.reviews',{limit:50},4);
    await service.runSources([reviews,tooSmall],m.api,{quota:{small:0}});
    expect(m.quantities).toEqual([]);
    const noCatalog=new FakeMonid(() => ({}));
    await service.runSources([reviews],noCatalog);
    expect(noCatalog.calls).toHaveLength(0);
    expect(purse.inflight('leads')).toBeCloseTo(0);
  });

  test('回执已经结算后写原文失败，依旧记实际费用并释放预占', async () => {
    const sample = { ...reviews,id:'interrupted',cap:5 };
    const m=meter();
    const failed = jest.spyOn(sourceStore,'upsertMentions').mockRejectedValueOnce(new Error('模拟入库故障'));
    try {
      const summary=await service.runSources([sample],m.api);
      expect(summary.sources).toMatchObject({interrupted:{error:expect.stringContaining('入库故障')}});
    } finally { failed.mockRestore(); }
    expect(m.quantities).toEqual([5]);
    const rows=await sourceStore.db.query("SELECT cost_usd FROM " + name + ".usage FINAL WHERE source_id='interrupted'");
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].cost_usd)).toBeCloseTo(0.003,7);
    expect(purse.inflight('leads')).toBeCloseTo(0);
  });

  test('失败回执也要对账；超出核准单价后，不再为该端点派发下一笔', async () => {
    const sample=source('paid-failure','/capterra.reviews',{product:'example',limit:10},10);
    const run = jest.fn(async (provider:string, endpoint:string) => ({
      provider,endpoint,id:'failed',status:'FAILED',http:500,output:null,error:'upstream',charge:0.01,billing:'confirmed' as const,
    }));
    const api:MonidApi = {run,inspect:async (provider,endpoint) => ({
      provider,endpoint,price:{type:'PER_ITEM',amount:{currency:'USD',value:0.00084}},
      input:{body:{properties:{product:{},limit:{type:'integer',minimum:10,maximum:500}}}},
    })};
    await service.runSources([sample],api);
    const second = await service.runSources([sample],api);
    expect(second.sources).toMatchObject({'paid-failure':expect.stringContaining('请先核账')});
    expect(run).toHaveBeenCalledTimes(1);
    const rows=await sourceStore.db.query("SELECT cost_usd FROM " + name + ".usage FINAL WHERE source_id='paid-failure'");
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].cost_usd)).toBeCloseTo(0.01,7);
    expect(purse.inflight('leads')).toBeCloseTo(0);
  });
});
