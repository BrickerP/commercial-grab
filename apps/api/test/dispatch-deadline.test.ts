import { SearchSpec } from '@medo-radar/shared';
import { z } from 'zod';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { GlasserService } from '../src/collectors/glasser';
import { DispatchDeadline } from '../src/common/dispatch-deadline';
import type { AppConfig } from '../src/config/config';
import { DiscoveryRequests } from '../src/discovery/requests.service';
import { IntelJobsService } from '../src/intel/intel-jobs.service';
import { OutreachService } from '../src/leads/outreach.service';
import { TierSemaphore } from '../src/llm/concurrency';
import { LlmService, type GenArgs, type GenResult } from '../src/llm/llm.service';
import { StoreService } from '../src/mentions/store.service';
import { mention } from '../src/mentions/types';
import { PurseService } from '../src/sources/purse.service';
import { StrategyService } from '../src/strategy/strategy.service';
import { TaskContext, newRunState } from '../src/tasks/task-context';
import { coreModule, FakeGlasser, FakeLlm } from './helpers';

const shape = z.object({ok:z.boolean()});
const cfg = { MEDO_RADAR_LLM_API_KEY:'k', MEDO_RADAR_LLM_ENDPOINT:'https://gateway.example/v1',
  MEDO_RADAR_LLM_MODEL:'light', MEDO_RADAR_LLM_HEAVY_MODELS:'gpt-6.3-astra,another' } as AppConfig;
const ok = { object:{ok:true}, usage:{ inputTokens:8, outputTokens:1 } };
class Gateway extends LlmService {
  sent: GenArgs[] = [];
  script: () => Promise<GenResult> = async () => ok;
  protected override generate(input: GenArgs) {
    this.sent.push(input);
    return this.script();
  }
}

test('退避超过可用时长时不睡过界，后续项目不能占用槽位或虚记未报告调用', async () => {
  const ctx = new TaskContext();
  const state = newRunState('deadline','outreach');
  const llm = new Gateway(cfg,ctx);
  llm.now = () => 1_000;
  llm.sleep = jest.fn(async () => {});
  llm.script = async () => { throw Object.assign(new Error('busy'),{ statusCode:429,responseHeaders:{'retry-after':'86400'} }); };
  await ctx.run(state,async () => {
    await expect(llm.object(shape,'sys','first',{task:'buyer_action',timeoutMs:1000})).rejects.toThrow('busy');
    for (const task of ['buyer_action','buyer_review','search_plan','discovery_review']) {
      await expect(llm.object(shape,'sys','next',{task,deadlineMs:5_000})).rejects.toBeInstanceOf(DispatchDeadline);
    }
    await expect(llm.object(shape,'sys','expired',{task:'buyer_scan',deadlineMs:1_000})).rejects.toBeInstanceOf(DispatchDeadline);
  });
  expect(llm.sleep).not.toHaveBeenCalled();
  expect(llm.sent).toHaveLength(1);
  expect(state.calls).toHaveLength(1);
  expect(state.calls[0].outcome).toBe('error');
  expect(llm.limiter.stats().heavy).toMatchObject({inFlight:0,waiting:0});
});

test('等待之后重新检查绝对时限。上游只剩多少时间就只给多少，不能按次重置', async () => {
  const ctx = new TaskContext();
  const state = newRunState('retry','outreach');
  const llm = new Gateway(cfg,ctx);
  let now = 1000;
  llm.now = () => now;
  llm.script = async () => {
    if (llm.sent.length === 1) throw Object.assign(new Error('upstream'),{statusCode:503});
    return ok;
  };
  llm.sleep = async (delay) => { now += delay; };
  const timeout = jest.spyOn(AbortSignal,'timeout');
  try {
    await ctx.run(state,() => llm.object(shape,'sys','work',{task:'buyer_action',deadlineMs:11_000}));
    expect(llm.sent).toHaveLength(2);
    expect(timeout.mock.calls.at(-1)?.[0]).toBe(11_000-now);
    expect(state.calls.map((r) => r.outcome)).toEqual(['error','ok']);
  } finally { timeout.mockRestore(); }
  const delayed = new Gateway(cfg,ctx);
  delayed.now = () => now;
  delayed.script = async () => { throw Object.assign(new Error('busy'),{statusCode:429}); };
  delayed.sleep = async () => { now += 61_000; };
  await expect(ctx.run(state,() => delayed.object(shape,'sys','late',{task:'buyer_action',timeoutMs:60_000})))
    .rejects.toBeInstanceOf(DispatchDeadline);
  expect(delayed.sent).toHaveLength(1);
  expect(state.calls).toHaveLength(3);
});

test('排队过期立即撤下；即使等待结束后时钟越界，也不派发', async () => {
  const slot = new TierSemaphore(1);
  let finish!: () => void;
  const held = slot.run(() => new Promise<void>((resolve) => { finish=resolve; }));
  const abort = new AbortController();
  const called = jest.fn(async () => undefined);
  const cancelled = slot.run(called,abort.signal);
  expect(slot.waiting).toBe(1);
  abort.abort(new DispatchDeadline());
  await expect(cancelled).rejects.toBeInstanceOf(DispatchDeadline);
  expect(slot.waiting).toBe(0);
  finish();
  await held;
  expect(called).not.toHaveBeenCalled();
  expect(slot.inFlight).toBe(0);

  const ctx = new TaskContext(), state = newRunState('waiting','outreach');
  const llm = new Gateway(cfg,ctx);
  llm.limiter.setLimits({heavy:1});
  let now = 1000;
  llm.now = () => now;
  const occupied = llm.limiter.run('heavy',() => new Promise<void>((resolve) => { finish=resolve; }));
  const queued = ctx.run(state,() => llm.object(shape,'s','queued',{task:'buyer_review',deadlineMs:2000}));
  expect(llm.limiter.stats().heavy.waiting).toBe(1);
  now = 2001;
  finish();
  await occupied;
  await expect(queued).rejects.toBeInstanceOf(DispatchDeadline);
  expect(llm.sent).toHaveLength(0);
  expect(state.calls).toHaveLength(0);
  expect(llm.limiter.stats().heavy).toMatchObject({inFlight:0,waiting:0});
});

test('单案超时保留断点，不作商业否决也不立即重试。下一轮可复用已有事实', async () => {
  const name = 'radar_test_case_deadline';
  let late = true;
  const llm = new FakeLlm((_s,raw) => {
    const input = JSON.parse(raw);
    if (Array.isArray(input)) return {items:input.map((m) => ({id:m.id,kind:'watch',request:m.text,reason:'确认实际交付'}))};
    if (late) throw new DispatchDeadline();
    return {action:'wait',reason:'下次更新再核实'};
  });
  const mod = await coreModule(name,llm);
  const db = mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    const svc=mod.get(OutreachService), store=mod.get(StoreService);
    await svc.start();
    await store.upsertMentions([mention({ platform:'jobs', external_id:'timed', kind:'招聘',
      title:'Editor', text:'We edit the same instructions every week.',url:'https://example.org/hiring',
      source_id:'source',source_run:'run', published_at:new Date(Date.now()-86400_000) })]);
    const round = {deadline:Date.now()+60_000, sleep:jest.fn(async () => {})};
    const first = await svc.run('first',{},undefined,round);
    expect(first).toMatchObject({screened:0,remaining:1,errors:0,deadlineHeld:1,queue:{primary:{deferred:1}}});
    expect(await store.getState('discovery_incomplete','first',null)).toMatchObject({deadlineHeld:['jobs:timed']});
    expect(await store.getState('buyer_decision_v2','jobs:timed',null)).toBeNull();
    expect(llm.calls.filter((v) => v.opts.task === 'buyer_action').map((v) => v.opts.deadlineMs)).toEqual([round.deadline]);
    expect(round.sleep).not.toHaveBeenCalled();
    late=false;
    expect(await svc.run('second')).toMatchObject({screened:0,waiting:1,reused:1,remaining:1});
  } finally {
    await db.command('DROP DATABASE IF EXISTS ' + name);
    await mod.close();
  }
});

test('写入意图时跨过截止，明确保留未发标记。稍后可按原窗口首发，已结算回读不重复扣费', async () => {
  const name = 'radar_test_paid_deadline';
  const mod = await coreModule(name,new FakeLlm(() => ({})));
  const db = mod.get(ClickHouseService);
  try {
    const store=mod.get(StoreService), api=mod.get(DiscoveryRequests);
    const version=await mod.get(StrategyService).set('discovery',{channels:['semantic'],dailyCalls:1,dailyUsd:0.004,perCompany:1},'admin');
    const client = new FakeGlasser(() => ({results:[]}),0.003);
    mod.get(GlasserService).override=Object.assign(client,{inspect:async (provider:string, endpoint:string) => ({
      provider,endpoint,price:{type:'PER_CALL',amount:{value:0.004,currency:'USD'}},
      input:{body:{properties:{query:{},published_after:{},published_before:{},max_results:{}}}},
    })});
    const spec = SearchSpec.parse({channel:'semantic',term:'product demonstrations',language:'en',market:'GB',
      sort:'relevance',days:30,pages:1,question:'复核实际生产任务',stop:'没有独立佐证'});
    const request = {day:'2026-12-15',spec,version,end:new Date(),page:1,cursor:'',type:'inquiry' as const,
      task:'new-check',subject:'fixture',deadlineMs:Date.now()+60_000};
    const persist = store.setState.bind(store);
    const spy = jest.spyOn(store,'setState').mockImplementation(async (scope,key,value) => {
      await persist(scope,key,value);
      if (scope === 'discovery_intent') request.deadlineMs = 0;
    });
    try {
      await expect(api.page(request)).rejects.toBeInstanceOf(DispatchDeadline);
    } finally { spy.mockRestore(); }
    expect(await api.read('discovery_intent','')).toEqual([]);
    expect(client.calls).toHaveLength(0);
    expect(mod.get(PurseService).inflight('leads')).toBeCloseTo(0);
    const recovered = await api.page({...request,deadlineMs:Date.now()+60_000});
    expect(recovered.issued).toBe(true);
    expect((await api.page(request)).issued).toBe(false);
    expect(client.calls).toHaveLength(1);
    expect(await api.read('discovery_intent','')).toHaveLength(1);
  } finally {
    await db.command('DROP DATABASE IF EXISTS ' + name);
    await mod.close();
  }
});
