import { queueSummary, taskState } from '@medo-radar/shared';
import { TasksService } from '../src/tasks/tasks.service';
import { z } from 'zod';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { GlasserService } from '../src/collectors/glasser';
import type { AppConfig } from '../src/config/config';
import { IntelJobsService } from '../src/intel/intel-jobs.service';
import { BuyerInquiry } from '../src/leads/buyer-inquiry.service';
import { expiringFirst, intake, queueTotals, resumeReviews, supportingContext, type WorkState } from '../src/leads/outreach.queue';
import { ScanBatch } from '../src/leads/outreach.rules';
import { BATCH, INVESTIGATE_PARALLEL, interleaveOrigins, OutreachService, READ_PARALLEL, screenAhead } from '../src/leads/outreach.service';
import { LlmService, ModelRequestRejected, type GenArgs, type GenResult } from '../src/llm/llm.service';
import { StoreService } from '../src/mentions/store.service';
import { mention } from '../src/mentions/types';
import { StrategyService } from '../src/strategy/strategy.service';
import { PipelineService } from '../src/tasks/pipeline.service';
import { newRunState, TaskContext } from '../src/tasks/task-context';
import { coreModule, FakeGlasser, FakeLlm } from './helpers';

test('原文按检索路径轮转，补证背景只在无独立活动且有判据时单列', () => {
  const rows = Array.from({ length: 55 }, (_, i) => ({
    followup: false, group: 'actor-' + i, primary: { sourceId: i < 53 ? 'a' : 'b' },
  }));
  expect(interleaveOrigins(rows).slice(0,4)).toEqual([rows[0], rows[53], rows[1], rows[54]]);
  const trials = rows.map((r,i) => ({ ...r, freshTrial: i === 48 }));
  expect(interleaveOrigins(trials).slice(0,2)).toEqual([trials[0], trials[48]]);
  // 产品情报与商业线索同分竞争调查名额时交替取用，任何一池都不能靠量大把另一池挤到队尾。
  const mixed = Array.from({ length: 10 }, (_, i) => ({
    followup: false, group: 'g-' + i, pool: i < 5 ? 'product_intel' : 'leads', primary: { sourceId: i < 5 ? 'intel' : 'leads' },
  }));
  expect(interleaveOrigins(mixed).map((r) => r.group)).toEqual(['g-0', 'g-5', 'g-1', 'g-6', 'g-2', 'g-7', 'g-3', 'g-8', 'g-4', 'g-9']);
  const scan = ScanBatch.parse({ items: [{ id: 'a', kind: 'watch', request: '背景资料不足以判断',
    reason: '企业的常设帮助中心', evidenceOnly: true }] }).items[0];
  expect(supportingContext(true, scan)).toBe(true);
  expect(supportingContext(false, scan)).toBe(false);
  for (const detail of [{ trigger: '新版本' }, { constraint: '没法重录' }, { scale: '每周' },
    { evidenceOnly: undefined }, { reason: '' }]) {
    expect(supportingContext(true, { ...scan, ...detail })).toBe(false);
  }
  expect(supportingContext(true, { ...scan, kind: 'service' })).toBe(false);
});

test('历史抢救只允许显式到期优先排序，先处理最早过期再比较信号', () => {
  expect(intake({scope:'history',days:30,limit:5,order:'expiry'}).order).toBe('expiry');
  expect(intake({scope:'history',days:30,limit:5}).order).toBeUndefined();
  expect(() => intake({order:'expiry'})).toThrow('只有历史复核');
  expect(() => intake({scope:'history',days:30,limit:5,order:'newest'})).toThrow('未知排序方式');
  const rows = [{id:'fresh-high',at:300,score:9},{id:'urgent-low',at:100,score:1},{id:'urgent-high',at:100,score:8}];
  expect(expiringFirst(rows,(r)=>r.at,(r)=>r.score).map((r)=>r.id)).toEqual(['urgent-high','urgent-low','fresh-high']);
});

test('积压按未选、已选待查、报错三组核算，快筛和缓存命中不能抵扣未完成数', () => {
  const work: WorkState = { followup: false, arrived: false, selected: true, extracted: true, reused: true };
  const result = queueTotals([work, { ...work, outcome: 'error' }, { ...work, selected: false, extracted: false, reused: false },
    { ...work, outcome: 'reviewed', checked: true, qualified: 1 }, { ...work, followup: true, arrived: true, outcome: 'evidence' }]);
  expect(result).toMatchObject({ pending: 5, selected: 4, screened: 2, researched: 1, qualified: 1,
    unselected: 1, deferred: 1, errors: 1, remaining: 3, queue: { primary: { pending: 4, remaining: 3 },
      supplemental: { pending: 1, arrived: 1, evidenceOnly: 1, remaining: 0 } } });
});

const job = (i: number, text: string) => mention({ platform: 'jobs', kind: '招聘', external_id: 'job-' + i,
  source_id: 'job-source', source_run: 'source-run', text, url: 'https://example.org/opening/' + i,
  published_at: new Date(Date.now() - 86400000) });

test('同轮跨过旧的百条截断，深查额度不足保留恢复键，下轮不重新收费抽取', async () => {
  const model = new FakeLlm((_s,raw) => {
    const q = JSON.parse(raw);
    if (Array.isArray(q)) return { items: q.map(({ id,text }) => ({ id, request: text,
      kind: text.startsWith('Editor') ? 'watch' : 'exclude', reason:'核实工作' })) };
    return { action:'wait', reason:'待核实实际发布方' };
  });
  const name = 'radar_test_outreach_drain';
  const mod = await coreModule(name, model);
  const db = mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    await mod.get(StrategyService).set('discovery',{ maxInvestigations: 2 },'admin');
    const source = mod.get(StoreService);
    await mod.get(OutreachService).start();
    await source.upsertMentions(Array.from({ length: 123 }, (_, i) =>
      job(i,(i < 3 ? 'Editor wanted to prepare updates ' : 'Today the weather has changed ') + i)));
    const pipe = mod.get(PipelineService);
    const first = await pipe.discover('schedule',new Date(),true);
    expect(first.outreach).toMatchObject({ pending: 123, selected: 123, screened: 120, errors: 0, extracted: 123,
      waiting: 2, deferred: 1, unselected: 0, remaining: 3, incomplete: 1, researched: 0 });
    expect(first.incomplete).toEqual(['outreach']);
    const key = (first.outreach as { recovery: string }).recovery;
    const saved = await source.getState<{ids: string[] } | null>('discovery_incomplete',key,null);
    expect(saved?.ids).toHaveLength(1);
    const second = await pipe.discover('schedule',new Date(),true);
    expect(second.outreach).toMatchObject({ pending: 1, screened: 0, waiting: 1, reused: 1, remaining: 1, researched: 0 });
    // 123 条按批 20、读并行 4 分两组：前 80 条 4 批 + 后 43 条 3 批 = 7 次。
    expect(model.calls.filter((r) => r.opts.task === 'buyer_scan')).toHaveLength(7);
    expect(model.calls.filter((r) => r.opts.task === 'buyer_action')).toHaveLength(3);
    await source.upsertMentions([job(200,'Editor to update product pages'),job(201,'Editor to manage dubbing')]);
    const manual = await mod.get(OutreachService).run('manual-limit',{limit:1});
    expect(manual).toMatchObject({ pending:2, selected:1, screened:0, waiting:1, remaining:2, unselected:1 });
  } finally {
    await db.command('DROP DATABASE IF EXISTS ' + name);
    await mod.close();
  }
});

test('同轮新增的补证照常读取，背景不触发付费调查，独立路径再次命中后重新核验', async () => {
  const org = 'Orchard Workshops';
  let firstAction = true;
  const model = new FakeLlm((_s,raw) => {
    const q = JSON.parse(raw);
    if (Array.isArray(q)) return { items: q.map((v) => ({
      id: v.id, request: v.text || v.title, kind:'watch', organization:org,
      evidenceOnly: true, trigger: v.text.includes('new delivery') ? '更新上线' : '',
      reason: v.supplement ? '仅公司简介' : '核实工作',
    })) };
    if (firstAction) { firstAction = false; return { action:'identify',reason:'核实企业' }; }
    return { action:'wait',reason:'尚无独立合作证据' };
  });
  const name = 'radar_test_inquiry_queue';
  const mod = await coreModule(name,model);
  const db = mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    await mod.get(StrategyService).set('discovery',{ channels:['web'],dailyCalls:3,dailyUsd:0.02,perCompany:3 },'admin');
    const cases = jest.spyOn(mod.get(BuyerInquiry),'investigate');
    const client = new FakeGlasser(() => ({ data:{results:[
      { title:org,link:'https://example.org/company',snippet:org + ' company directory and background.' },
      { title:org,link:'https://example.org/launch',snippet:org + ' new delivery now available.' },
    ]}}));
    mod.get(GlasserService).override = Object.assign(client, { inspect:async (provider: string, endpoint: string) => ({
      provider, endpoint, price: { type:'PER_UNIT_MATRIX',amount:{value:0.00044,currency:'USD'} },
      input:{body:{properties:{query:{},gl:{},hl:{},timeframe:{},limit:{},requireDirectLinks:{},max_cost_usd:{}}}},
    }) });
    const source = mod.get(StoreService);
    await mod.get(OutreachService).start();
    await source.upsertMentions([{ ...job(1,org + ' wants to revise product videos.'), author:org }]);
    const pipe = mod.get(PipelineService);
    const first = await pipe.discover('schedule',new Date(),true);
    expect(client.calls).toHaveLength(1);
    expect(first.outreach).toMatchObject({ pending:3, arrived:2, screened:1, waiting:2, researched:0, evidenceOnly:1, remaining:2,
      queue:{ primary:{pending:1,waiting:1},supplemental:{pending:2,arrived:2,waiting:1,evidenceOnly:1,remaining:1} } });
    expect(cases.mock.calls.map((row) => !!row[4].sealedSearch)).toEqual([false,true]);
    const [{ external_id }] = await db.query<{ external_id: string }>("SELECT external_id FROM " + name +
      ".mentions FINAL WHERE platform='web' AND url='https://example.org/company'");
    const key = 'web:' + external_id;
    expect(await source.getState('buyer_decision_v2',key,null)).toMatchObject({ status:'evidence',followup:true });
    const again = await pipe.discover('schedule',new Date(),true);
    expect(again.outreach).toMatchObject({ pending:0 });
    await source.recordHits([{ post:mention({ platform:'web',external_id,source_id:'independent-path',source_run:'new-run' }),
      rank:1,reason:'known' }],'new-search');
    const current = await pipe.discover('schedule',new Date(),true);
    expect(current.outreach).toMatchObject({ pending:1, waiting:1, researched:0, evidenceOnly:0, queue:{primary:{pending:1,waiting:1}} });
    expect(cases.mock.calls.map((row) => !!row[4].sealedSearch)).toEqual([false,true,false]);
    expect(await source.getState('buyer_decision_v2',key,null)).toMatchObject({ followup:false,checked:true });
    expect(client.calls).toHaveLength(1);
  } finally {
    await db.command('DROP DATABASE IF EXISTS ' + name);
    await mod.close();
  }
});

test('定时调查容量不足只串行恢复一次，保持已抽取事实和原有额度', async () => {
  let busy = true;
  const model = new FakeLlm((_s,raw) => {
    const q = JSON.parse(raw);
    if (Array.isArray(q)) return { items: q.map((v) => ({ id:v.id, request:v.text,kind:'watch',reason:'核实工作' })) };
    if (busy) throw Object.assign(new Error('retry after 80s'),{statusCode:429});
    return { action:'wait', reason:'暂无独立佐证' };
  });
  const name = 'radar_test_queue_probe';
  const mod = await coreModule(name,model);
  const db = mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    await mod.get(OutreachService).start();
    await mod.get(StoreService).upsertMentions(Array.from({length:4},(_,i) => job(i,'Materials to re-record next quarter ' + i)));
    const waits: number[] = [];
    const round = { deadline: Date.now()+180000, sleep: async (ms: number) => { waits.push(ms); busy=false; } };
    const svc = mod.get(OutreachService);
    const result = await svc.run('probe-recovered',{},undefined,round);
    expect(result).toMatchObject({ screened:0,researched:0,waiting:4,remaining:4,errors:0,recovered:true });
    expect(waits).toEqual([80000]);
    expect(model.calls.filter((r) => r.opts.task === 'buyer_scan')).toHaveLength(1);
    busy=true;
    await mod.get(StoreService).upsertMentions([job(5,'An independent activity needs checking')]);
    const stop = { deadline:Date.now()+180000,sleep:async (ms: number) => { waits.push(ms); } };
    await expect(svc.run('probe-still-busy',{},undefined,stop)).rejects.toThrow('未完成');
    expect(waits).toEqual([80000,80000]);
    expect(await mod.get(StoreService).getState('discovery_incomplete','probe-still-busy',null)).toMatchObject({
      ids:['jobs:job-5'],pause:'模型容量不足' });
  } finally {
    await db.command('DROP DATABASE IF EXISTS ' + name);
    await mod.close();
  }
});

test('重试等待不占用档位。其他模型可用，调查超时把控制权交给业务断点，不切模型', async () => {
  const cfg = { MEDO_RADAR_LLM_API_KEY:'k', MEDO_RADAR_LLM_ENDPOINT:'https://gateway.example/v1',
    MEDO_RADAR_LLM_MODEL:'fast-primary', MEDO_RADAR_LLM_HEAVY_MODELS:'gpt-6.3-astra,another' } as AppConfig;
  const ctx = new TaskContext();
  const state = newRunState('a','outreach');
  const calls: string[] = [];
  class Stub extends LlmService {
    protected override async generate(args: GenArgs): Promise<GenResult> {
      calls.push((args.model as { modelId:string }).modelId);
      if (calls.length === 1) throw Object.assign(new Error('busy'),{statusCode:429});
      if (args.prompt === 'stall') throw Object.assign(new Error('timeout'),{name:'TimeoutError'});
      return { object:{ok:true} };
    }
  }
  const model = new Stub(cfg,ctx);
  model.limiter.setLimits({heavy:1});
  const schema = z.object({ok:z.boolean()});
  let release!: () => void;
  model.sleep = () => new Promise<void>((resolve) => { release = resolve; });
  const task = ctx.run(state,() => model.object(schema,'sys','need help',{task:'buyer_action'}));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(model.limiter.stats().heavy.inFlight).toBe(0);
  await model.object(schema,'sys','other work',{model:'another',tier:'heavy'});
  release();
  await task;
  model.sleep = async () => {};
  await expect(ctx.run(state,() => model.object(schema,'sys','stall',{task:'buyer_action'}))).rejects.toThrow('timeout');
  expect(calls).toEqual(['gpt-6.3-astra','another','gpt-6.3-astra','gpt-6.3-astra']);
  expect(state.calls.map((r) => r.outcome)).toEqual(['error','ok','error']);
  expect(state.calls.at(-1)?.warnings).toContain('usage_not_reported');
});

test('重模型停在第一项时，快速提取仍能读过第 120 项，且深查顺序与队列一致', async () => {
  const rows = Array.from({length:168},(_,i) => i);
  const read:number[] = [], deep:number[] = [];
  let end!: () => void;
  const blocked = new Promise<void>((done) => { end=done; });
  let released = false;
  const job = screenAhead(rows,async (batch) => {
    read.push(...batch);
    if (read.length === rows.length) { released = true; end(); }
  },async (batch) => {
    if (!deep.length) {
      expect(read.length).toBeLessThan(rows.length);
      await blocked;
    }
    deep.push(...batch);
  }, () => false);
  await job;
  expect(released).toBe(true);
  expect(read).toEqual(rows);
  expect(deep).toEqual(rows);
});

test('快筛故障要等在途调查收尾，不得继续派发失败组',async () => {
  const width = BATCH * READ_PARALLEL;
  const read = Array.from({length:width * 2 + BATCH},(_,i) => i);
  let finished=false;
  const investigated:number[] = [];
  const job = screenAhead(read,async (batch) => {
    if (batch[0] >= width * 2) throw new Error('保存失败');
  },async (batch) => {
    investigated.push(batch[0]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    finished = true;
  },() => false);
  await expect(job).rejects.toThrow('保存失败');
  expect(finished).toBe(true);
  expect(investigated).toEqual([0]);
});

test('拒绝的单步请求同轮不整案重发，失败余额可核对，下轮沿用抽取', async () => {
  let refused = true;
  const model = new FakeLlm((_s, raw) => {
    const data = JSON.parse(raw);
    if (Array.isArray(data)) return { items:data.map((m) => ({ id:m.id, kind:'watch', request:m.text, reason:'核对交付' })) };
    if (refused) throw Object.assign(new Error('Upstream rejected the request'), { statusCode:400 });
    return { action:'wait', reason:'待补证' };
  });
  const name = 'radar_test_outreach_rejected';
  const mod = await coreModule(name, model);
  const db = mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    const svc = mod.get(OutreachService), tasks = mod.get(TasksService);
    await svc.start();
    await mod.get(StoreService).upsertMentions([job(7,'We are preparing regular course updates.')]);
    const investigate = () => tasks.run('outreach','observation',{},({ runId }) =>
      svc.run(runId,{},undefined,{ deadline:Date.now()+60_000,sleep:jest.fn(async () => {}) }));
    await expect(investigate()).rejects.toThrow('未完成');
    expect(model.calls.filter((r) => r.opts.task === 'buyer_action')).toHaveLength(1);
    const [failed] = await tasks.list(1,'outreach');
    expect(taskState(failed)).toBe('失败');
    expect(queueSummary([failed])).toMatchObject({pending:1,screened:0,rejected:1,errors:1,remaining:1});
    expect(await mod.get(StoreService).getState('discovery_incomplete',failed.run_id,null)).toMatchObject({rejected:['jobs:job-7']});
    expect(await mod.get(StoreService).getState('buyer_decision_v2','jobs:job-7',null)).toBeNull();
    refused = false;
    expect((await investigate()).output).toMatchObject({pending:1,screened:0,waiting:1,remaining:1,rejected:0,reused:1});
    expect(model.calls.filter((r) => r.opts.task === 'buyer_scan')).toHaveLength(1);
  } finally {
    await db.command('DROP DATABASE IF EXISTS ' + name);
    await mod.close();
  }
});

test('跨任务遇到相同的上游拒绝暂停派发，次日可试一次，重复拒绝降频，请求改变即重新判断',async () => {
  let fingerprint = 'initial', rejected = true, sent = 0;
  const model = new FakeLlm((_s,raw) => {
    const data=JSON.parse(raw);
    if (Array.isArray(data)) return {items:data.map((m) => ({id:m.id,kind:'watch',request:m.text,reason:'查证'}))};
    sent++;
    if (rejected) throw new ModelRequestRejected(400,'unknown',{
      size:10, contract:'contract', inputHash:fingerprint, fingerprint:fingerprint+'-after-structure-repair',
    });
    return {action:'wait',reason:'等待另一处业务资料'};
  });
  const original = model.object.bind(model);
  model.object = (schema,system,user,opts) => {
    if (opts?.task==='buyer_action') opts.beforeRequest?.(fingerprint);
    return original(schema,system,user,opts);
  };
  const name='radar_test_no_duplicate_model_refusal';
  const mod=await coreModule(name,model);
  const db=mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    const service = mod.get(OutreachService);
    await service.start();
    await mod.get(StoreService).upsertMentions([job(11,'Production team updates lessons on every release.')]);
    const run = (id:string,day:string) => service.run(id,{},day);
    await expect(run('first','2026-12-12')).rejects.toThrow('未完成');
    const held = await run('second','2026-12-12');
    expect(held).toMatchObject({screened:0,rejectionHeld:1,deferred:1,errors:0,remaining:1});
    expect(sent).toBe(1);
    await expect(run('next','2026-12-13')).rejects.toThrow('未完成');
    expect(sent).toBe(2);
    expect(await run('held-again','2026-12-14')).toMatchObject({rejectionHeld:1,errors:0,remaining:1});
    expect(sent).toBe(2);
    fingerprint='different';
    rejected=false;
    expect(await run('changed','2026-12-14')).toMatchObject({remaining:1,waiting:1,screened:0,rejectionHeld:0});
    expect(sent).toBe(3);
    expect(model.calls.filter((r) => r.opts.task==='buyer_scan')).toHaveLength(1);
  } finally {await db.command('DROP DATABASE IF EXISTS '+name);await mod.close();}
});

test.each(['recover','deadline','policy'] as const)('短探测未恢复时只在有足够时间和原授权的时段使用新项探测，%s', async (mode) => {
  expect(INVESTIGATE_PARALLEL).toBe(4);
  const waits:number[] = [], requests:string[] = [];
  const model=new FakeLlm((_s,raw) => {
    const data=JSON.parse(raw);
    if (Array.isArray(data)) return {items:data.map((v)=>({id:v.id,kind:'watch',request:v.text,reason:'核实工作'}))};
    requests.push(data.facts[0].text);
    if (waits.length < 3) throw Object.assign(new Error('busy'),{statusCode:429});
    return {action:'wait',reason:'没有其他核实途径'};
  });
  const name='radar_test_probe_later_'+mode;
  const mod=await coreModule(name,model);
  const db=mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    const svc=mod.get(OutreachService),strategy=mod.get(StrategyService);
    await strategy.set('discovery',{maxInvestigations:32},'admin');
    await svc.start();
    await mod.get(StoreService).upsertMentions(Array.from({length:32},(_,i)=>job(i,'Contractors edit our lessons on release '+i)));
    const run = svc.run('recover-'+mode,{},undefined,{
      deadline:Date.now()+(mode==='deadline'?10:120)*60_000,
      recoveryMins:[15,30,60],
      sleep: async (ms:number) => {
        waits.push(ms);
        if (mode==='policy' && waits.length===2) await strategy.set('discovery',{ maxInvestigations:1 },'admin');
      },
    });
    if (mode==='recover') {
      const result=await run;
      expect(waits).toEqual([60_000,900_000,1800_000]);
      // 4 路在途调查各失败一次，短探测再补发一次失败；其余 27 项在恢复后完成。
      const failed = INVESTIGATE_PARALLEL + 1;
      expect(result).toMatchObject({pending:32,selected:32,recovered:true,capacityProbe:true,waiting:32 - failed,errors:failed,
        recoveryChecks:[{waitMs:900_000,recovered:false},{waitMs:1800_000,recovered:true}]});
      expect(result.waiting).toBeGreaterThan(25);
      expect(result.remaining+result.screened).toBe(32);
      expect(result.remaining).toBe(32);
      expect(result.errors).toBe(failed);
      expect(new Set(requests).size).toBe(32);
      expect(requests.length).toBeLessThanOrEqual(34);
    } else {
      await expect(run).rejects.toThrow(mode==='deadline'?'模型容量不足':'策略有变');
      expect(waits).toEqual(mode==='deadline'?[60000]:[60000,900000]);
      expect(requests.length).toBeLessThanOrEqual(INVESTIGATE_PARALLEL + 1);
    }
    // 32 条按批 20 分两批抽取。
    expect(model.calls.filter((v)=>v.opts.task==='buyer_scan')).toHaveLength(2);
  } finally { await db.command('DROP DATABASE IF EXISTS '+name);await mod.close(); }
});

test('社区检索结束后产品工作可独立完成，父任务仍等待调查和产品两边收尾',async()=>{
  const name='radar_test_community_handoff';
  const mod=await coreModule(name,new FakeLlm(()=>({})));
  const db=mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    const pipe=mod.get(PipelineService),svc=mod.get(OutreachService);
    const table=mod.get(StoreService);
    const now=new Date();
    const day=new Date(now.getTime()+8*3600_000).toISOString().slice(0,10);
    await table.setState('discovery_complete',day,{trialAt:''});
    let release!:()=>void;
    const gate=new Promise<void>((resolve)=>{release=resolve;});
    const order:string[]=[];
    let started!:()=>void;
    const entered=new Promise<void>((resolve)=>{started=resolve;});
    const run=svc.run.bind(svc);
    jest.spyOn(svc,'run').mockImplementation(async (...args)=>{
      order.push('research');
      started();
      expect(args[3]?.recoveryMins).toEqual([15,30,60]);
      await gate;
      order.push('resume');
      return run(...args);
    });
    const result=pipe.discover('schedule',now,true,Infinity,async()=>{
      order.push('product');
    });
    await entered;
    expect(order).toContain('product');
    expect(order).not.toContain('resume');
    release();
    const finished=await result;
    expect(finished.outreach).toMatchObject({remaining:0});
    expect(order.indexOf('resume')).toBeGreaterThan(order.indexOf('product'));
  }finally{await db.command('DROP DATABASE IF EXISTS '+name);await mod.close();}
});

test('优先恢复上轮停在最终核验的项目，其余位置仍轮转普通候选，不能按行业抽取',()=>{
  const q=Array.from({length:23},(_,i)=>i);
  const advanced=new Set([16,19,20]);
  const out=resumeReviews(q,(r)=>advanced.has(r));
  expect(out.slice(0,11)).toEqual([16,0,1,2,3,19,4,5,6,7,20]);
  expect(out.filter((r)=>!advanced.has(r))).toEqual(q.filter((r)=>!advanced.has(r)));
  expect(resumeReviews(q,()=>false)).toEqual(q);
  expect(resumeReviews(q,()=>true)).toEqual(q);
});

test('同一个案连续超时不能单独让其他案件全部停查',async()=>{
  const name='radar_test_isolated_timeout';
  const llm=new FakeLlm((_s,raw)=>{
    const data=JSON.parse(raw);
    if (Array.isArray(data)) return {items:data.map((v)=>({id:v.id,request:v.text,kind:'watch',reason:'核对流程'}))};
    throw new Error('same request timed out');
  });
  const mod=await coreModule(name,llm);
  const db=mod.get(ClickHouseService);
  try{
    await mod.get(IntelJobsService).seedBaseline();
    const svc=mod.get(OutreachService);
    await svc.start();
    await mod.get(StoreService).upsertMentions([job(96,'We update these guides twice every year.')]);
    const sleep=jest.fn(async()=>{});
    await expect(svc.run('one-error',{},undefined,{deadline:Date.now()+2_000_000,sleep,recoveryMins:[15]})).rejects.toThrow('有项目待恢复');
    expect(sleep).not.toHaveBeenCalled();
    expect(llm.calls.filter(r=>r.opts.task==='buyer_action')).toHaveLength(2);
  }finally{await db.command('DROP DATABASE IF EXISTS '+name);await mod.close();}
});
