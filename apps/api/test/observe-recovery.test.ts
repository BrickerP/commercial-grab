import { ObserveCommand } from '../src/commands/observe.command';
import {
  diagnosticDeadline, fullBusinessDays, observationLedger, observationSlot, receiptCheck, windowCohort, type DailyReview, type ObservedStep,
} from '../src/commands/observation';
import { OutreachService } from '../src/leads/outreach.service';
import type { StoredOpportunity } from '../src/leads/outreach.store';
import { StoreService } from '../src/mentions/store.service';
import { mention } from '../src/mentions/types';
import { bjDayStart } from '../src/tasks/schedule';
import { coreModule, FakeLlm } from './helpers';

const day = '2026-01-02';
const at = (time: string) => new Date(day + 'T' + time + ':00+08:00');
const review: DailyReview = { day, task:'daily-review', recovery:'retry', closedAt:at('00:21').toISOString() };
const step = (time: string, incomplete: string[] = ['outreach']): ObservedStep =>
  ({ day, at:at(time).toISOString(), run:'round-' + time, incomplete });

test('短诊断可提前封存截止，不允许跨错日期或缩短正式验收', () => {
  const start = at('12:00');
  expect(diagnosticDeadline(start,1,at('15:00').toISOString())).toBe(at('15:00').getTime());
  expect(diagnosticDeadline(start,9)).toBe(Infinity);
  expect(() => diagnosticDeadline(start,1,'invalid')).toThrow();
  expect(() => diagnosticDeadline(start,9,'2026-01-10T15:00:00+08:00')).toThrow();
  expect(() => diagnosticDeadline(start,1,at('10:00').toISOString())).toThrow();
  expect(() => diagnosticDeadline(start,2,at('15:00').toISOString())).toThrow();
});

test('社区轮只在真实调度点续查。没有新路径也能清积压，跨过多个时段不伪造缺失轮次', () => {
  expect(observationSlot(at('00:34'),review,[])).toEqual(at('01:00'));
  expect(observationSlot(at('03:40'),review,[step('01:00')])).toEqual(at('07:00'));
  expect(observationSlot(at('13:01'),review,[step('01:00')])).toEqual(at('13:00'));
  expect(observationSlot(at('13:01'),review,[step('13:00',[])])).toBeNull();
  expect(observationSlot(at('19:30'),review,[step('19:00')])).toBeNull();
  expect(observationSlot(new Date('2026-01-03T01:00:00+08:00'),review,[])).toBeNull();
  expect(observationSlot(at('00:34'),{...review,recovery:'',trialAt:at('01:00').toISOString()},[])).toEqual(at('01:00'));
  expect(observationSlot(at('00:34'),{...review,recovery:''},[])).toBeNull();
});

test('复盘已成功、父任务标记丢失时按真实回执续跑，不重做日检索，后续社区轮仍按时消费', async () => {
  jest.useFakeTimers().setSystemTime(at('01:15'));
  try {
    const states = new Map<string,unknown>([['discovery_complete:'+day,review]]);
    const store = {
      getState: async (scope: string,key: string,empty: unknown) => states.get(scope+':'+key) ?? empty,
      setState: async (scope: string,key: string,v: unknown) => { states.set(scope+':'+key,v); },
    };
    const api = { read: async (scope: string,prefix: string) => [...states].filter(([k]) => k.startsWith(scope+':'+prefix)).map(([,v]) => v) };
    const strategy = { sources:[], discovery:{channels:['web'],dailyCalls:20,exploratoryCalls:4} };
    const slots: string[] = [];
    const pipeline = {
      syncLlmPrice: async () => {},
      sleep: async (ms: number) => { jest.advanceTimersByTime(ms); },
      discover: async (_trigger: string,now: Date,resume: boolean) => {
        expect(resume).toBe(true);
        slots.push(now.toISOString());
        if (slots.length > 2) throw new Error('重复调度');
        return { incomplete:slots.length === 1 ? ['outreach'] : [] };
      },
    };
    const tasks = {
      runsSince: async (kinds: string[]) => {
        expect(kinds).toEqual(['pipe_community']);
        return [];
      },
      run: async (kind: string,_trigger: string,_input: unknown,fn: (s:{runId:string}) => Promise<unknown>) => {
        expect(kind).toBe('pipe_community');
        return { output:await fn({runId:'probe-'+slots.length}) };
      },
    };
    const deps = [store,{ pinned:async () => ({strategy}) },api,pipeline,tasks,{},{}] as unknown as ConstructorParameters<typeof ObserveCommand>;
    const cmd = new ObserveCommand(...deps);
    const policy = await cmd['identity']();
    const go = (deadline = Infinity) => cmd['observeDays'](bjDayStart(at('00:00')).getTime(),1,'fixed',policy,deadline);
    await go(at('06:59').getTime());
    expect(slots).toEqual([at('01:15').toISOString()]);
    await go();
    expect(states.get('observation_day:'+day)).toMatchObject({day,review:'daily-review',recovery:'retry'});
    await go();
    expect(slots).toEqual([at('01:15').toISOString(),at('07:00').toISOString()]);
    expect(await api.read('observation_followup',day)).toHaveLength(2);
  } finally { jest.useRealTimers(); }
});

test('日补跑预算已用完时保留真实缺口，不手工追加一次也不空等',async () => {
  jest.useFakeTimers().setSystemTime(at('11:30'));
  try {
    const strategy = { sources:[],discovery:{channels:['web'],dailyCalls:10,exploratoryCalls:2} };
    const pipeline = { syncLlmPrice:async () => {}, sleep:jest.fn(), discover:jest.fn() };
    const runs = ['00:00','00:16','00:55','02:00'].map((time) => ({
      kind:'pipe_daily',status:'failed',error:'upstream',started_at:at(time),run_id:time,
    }));
    const deps = [{ getState:async () => null },{ pinned:async () => ({strategy}) },{ read:async () => [] },
      pipeline,{ runsSince:async () => runs },{},{}] as unknown as ConstructorParameters<typeof ObserveCommand>;
    const cmd = new ObserveCommand(...deps);
    await cmd['observeDays'](bjDayStart(at('00:00')).getTime(),1,'fixed',await cmd['identity']());
    expect(pipeline.sleep).not.toHaveBeenCalled();
    expect(pipeline.discover).not.toHaveBeenCalled();
  } finally { jest.useRealTimers(); }
});

test('首尾日排除在正式盲评之外，首日同主体、旧原文、相同发布者不能经重判变为新增', () => {
  const middle = fullBusinessDays(new Date('2026-01-01T18:00:00+08:00'),9);
  expect([...middle]).toHaveLength(7);
  expect(middle.has('2026-01-01')).toBe(false);
  expect(middle.has('2026-01-09')).toBe(false);
  expect(fullBusinessDays(at('00:05'),2).size).toBe(0);
  const row = (id: string, author = id, updatedAt = at('07:00').toISOString()) => ({
    id, origin:id, updatedAt, subject:'web:'+id,
    data:{ trace:{ original:{ author,platform:'reddit',origin:id,kind:'帖子' } } },
  }) as unknown as StoredOpportunity;
  const cohort = [row('early'),row('again'),row('same','Publisher'),row('new'),row('late','late','2026-01-08T16:00:00Z')];
  const first = '2026-01-01';
  const pages = [{day:first,freshOrigins:['early']},{day,freshOrigins:['again','same','new','late']}];
  const deliveries = cohort.map(({id,subject}) => ({ id,subject,day }));
  const earlier = [{day:first,origin:'old-name',subject:'web:again',entity:'web:again'}];
  const pubs = [{origin:'early',platform:'reddit_comment',kind:'评论',author:'publisher'}];
  expect(windowCohort(cohort,middle,pages,earlier,deliveries,pubs).map((r) => r.id)).toEqual(['new']);
  expect(windowCohort(cohort,middle,pages,earlier,[...deliveries,{day:first,id:'another',subject:'web:new'}],pubs)).toEqual([]);
});

test('原帖复核也进入对账，已发未收、重复回执、费用不符均不可算结清', () => {
  const item = (scope:string,value:unknown) => ({ key:'id',scope,value:JSON.stringify(value) });
  const p = [item('post_intent',{}),item('post_run','r'),item('post_accounted',{run:'r',amount:0.001})];
  const correct = [{id:'post:r',amount:0.001}];
  expect(receiptCheck([],p,correct)).toMatchObject({settled:true,postRequests:1});
  expect(receiptCheck([],p.slice(0,2),[]).settled).toBe(false);
  expect(receiptCheck([],p,[]).mismatched).toBe(1);
  expect(receiptCheck([],p,[{...correct[0],amount:0}]).settled).toBe(false);
  expect(receiptCheck([{run:'r',amount:0.01}],p,correct).repeated).toBe(1);
  expect(receiptCheck([],[item('post_intent',{notSent:true})],[]).settled).toBe(true);
  expect(receiptCheck([],[item('post_intent',{notSent:true}),p[1]],[]).settled).toBe(false);
  expect(receiptCheck([],[{...p[0],value:''}],[]).settled).toBe(false);
});

test('只读核算分开列出拒联、无链接、失效、机械过滤和未解释项，不产生虚假的判断记录', async () => {
  const model = new FakeLlm(() => { throw new Error('只读审计不能触发模型'); });
  const mod = await coreModule('radar_test_observation_coverage',model);
  try {
    const store = mod.get(StoreService);
    const docs = ['how to run a product demo','[deleted]','do not contact me for this project','xyz','no url','missing reference'];
    await store.upsertMentions(docs.map((text,index) => mention({
      platform:'reddit', external_id:String(index), source_id:index === 5 ? '' : 'a', source_run:'b',
      title:'', text, published_at:new Date(Date.now()-86400000), url:index === 4 ? '' : 'https://example.org/p/' + index,
    })));
    const keys = [...docs.map((_,i) => 'reddit:' + i),'reddit:missing'];
    const skipped = await mod.get(OutreachService).unjudgedReasons(new Set(keys));
    expect([...skipped.values()].sort()).toEqual(['unavailable','noContact','prefilter','missingLink','missingSource','missingRecord'].sort());
    const page = {day,id:'q',path:'p',run:'r',version:1,amount:0,received:keys.length,freshOrigins:keys};
    const ledger = observationLedger([{id:'q',type:'trial'}],[page],[],[],skipped);
    expect(ledger.windows[0]).toMatchObject({fresh:7,decided:0,excluded:4,undecided:3,
      exclusions:{unavailable:1,noContact:1,prefilter:1,missingLink:1}});
    expect(model.calls).toHaveLength(0);
    expect(await store.getState('buyer_decision_v2',keys[0],null)).toBeNull();
  } finally { await mod.close(); }
});

test('只有本地原端口恢复且封存完全相同时允许按断点恢复，不制造重启或重复交付',async () => {
  const old = process.env.MEDO_CH_PORT;
  process.env.MEDO_CH_PORT='39901';
  try {
    const error = Object.assign(new Error('refused'),{code:'ECONNREFUSED',address:'127.0.0.1',port:39901});
    const data = { sources:[], discovery:{channels:['web'],dailyCalls:12,exploratoryCalls:5} };
    const values = new Map<string,unknown>();
    let unreachable=1;
    const store = {
      getState: async (_scope:string,key:string,fallback:unknown) => {
        if (unreachable>0) { unreachable--; throw error; }
        return values.get(key) ?? fallback;
      },
      setState: jest.fn(async () => {}),
    };
    const tasks = {sweepInterrupted:jest.fn(async () => 2)};
    const sleep = jest.fn(async () => {});
    const args = [store,{pinned:async () => ({strategy:data})},{},{sleep},tasks,{},{}] as unknown as ConstructorParameters<typeof ObserveCommand>;
    const cmd = new ObserveCommand(...args);
    const seal = {version:'v1',policy:await cmd['identity'](),baseline:'first',started:'start',seed:'random',days:1};
    values.set('seal',seal);
    const resume = jest.fn(async () => {}).mockRejectedValueOnce(error);
    await cmd['watch'](seal,resume);
    expect(sleep.mock.calls).toEqual([[5000],[15000]]);
    expect(resume).toHaveBeenCalledTimes(2);
    expect(store.setState).toHaveBeenCalledTimes(1);
    expect(store.setState).toHaveBeenCalledWith('observation_recovery',expect.any(String),expect.objectContaining({interrupted:2}));
    expect(tasks.sweepInterrupted).toHaveBeenCalledTimes(1);
    values.set('closed',{complete:false});
    const ended = jest.fn(async () => { throw error; });
    await cmd['watch'](seal,ended);
    expect(ended).toHaveBeenCalledTimes(1);
    values.set('seal',{...seal,baseline:'changed'});
    await expect(cmd['watch'](seal,ended)).rejects.toThrow('保留原封存');
    const remote = Object.assign(new Error('gateway'),{...error,port:443});
    await expect(cmd['watch'](seal,async () => { throw remote; })).rejects.toBe(remote);
    expect(tasks.sweepInterrupted).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledTimes(4);
    unreachable=9;
    await expect(cmd['watch'](seal,ended)).rejects.toBe(error);
    expect(sleep).toHaveBeenCalledTimes(9);
  } finally {
    if (old===undefined) delete process.env.MEDO_CH_PORT; else process.env.MEDO_CH_PORT=old;
  }
});
