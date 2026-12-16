import type { TestingModule } from '@nestjs/testing';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { BackfillService } from '../src/collectors/backfill.service';
import { DiscoveryService } from '../src/discovery/discovery.service';
import { IntelJobsService } from '../src/intel/intel-jobs.service';
import { BuyerInquiry } from '../src/leads/buyer-inquiry.service';
import { LeadStore } from '../src/leads/lead.store';
import { intake } from '../src/leads/outreach.queue';
import { OutreachService } from '../src/leads/outreach.service';
import { OutreachStore } from '../src/leads/outreach.store';
import { LlmService } from '../src/llm/llm.service';
import { StoreService } from '../src/mentions/store.service';
import { mention, mentionRow } from '../src/mentions/types';
import { StrategyService } from '../src/strategy/strategy.service';
import { PipelineService } from '../src/tasks/pipeline.service';
import { coreModule, FakeLlm } from './helpers';

const ago = (days: number) => new Date(Date.now() - 86400_000 * days);
const job = (id: string, source = 'board-a', days = 2) => mention({
  platform:'jobs',external_id:id,source_id:source,source_run:'incoming',title:'Open position',kind:'招聘',
  text:'Editing work to check for ' + id,url:'https://example.org/jobs/' + id,published_at:ago(days),
});
function restart(mod: TestingModule) {
  return new OutreachService(mod.get(ClickHouseService),mod.get(LeadStore),mod.get(OutreachStore),
    mod.get(StrategyService),mod.get(LlmService),mod.get(BuyerInquiry),mod.get(StoreService));
}
async function fixture(suffix: string) {
  const name = 'radar_test_intake_' + suffix;
  const read: string[] = [];
  const llm = new FakeLlm((_s,raw) => {
    const input = JSON.parse(raw);
    if (!Array.isArray(input)) throw new Error('不应触发额外模型动作');
    for (const item of input) read.push(item.text);
    return { items:input.map((item) => ({id:item.id,kind:'exclude',reason:'已核实为无关项目'})) };
  });
  const mod=await coreModule(name,llm);
  const db=mod.get(ClickHouseService);
  await mod.get(IntelJobsService).seedBaseline();
  return {mod,db,read,svc:mod.get(OutreachService),store:mod.get(StoreService),pipe:mod.get(PipelineService),
    close: async () => {await db.command('DROP DATABASE IF EXISTS ' + name);await mod.close();} };
}

test('缺省和仅传天数、上限的普通操作仍属增量，历史复核只认明示范围', () => {
  expect(intake({days:30,limit:500}).scope).toBe('incremental');
  expect(intake({origin:'jobs:one'})).toMatchObject({scope:'origin',limit:1});
  expect(intake({days:2},[])).toMatchObject({scope:'backfill',limit:500});
  for (const p of [{scope:'history'}, {scope:'history',limit:3}, {scope:'history',days:30},
    {scope:'history',days:31,limit:2}, {scope:'history',days:30,limit:501}, {scope:'history',days:30,limit:0},
    {scope:'backfill'}, {scope:'history',days:1,limit:1,source_ids:[]}, {scope:'incremental',origin:'jobs:one'}]) {
    expect(() => intake(p)).toThrow();
  }
});

test('首次普通启动不会付费重判旧库，历史批只消费指定范围，旧判定、既有项目及人工状态不变', async () => {
  const {svc,db,store,read,pipe,close}=await fixture('history');
  try {
    const rows=[job('old'),job('missed'),job('older','board-a',12),job('other','board-b'),job('done'),job('delivered')];
    await db.insert('mentions',rows.map((m) => ({...mentionRow(m),fetched_at:ago(1)})));
    const saved = {fingerprint:'old-decision',kind:'watch',result:'缺少调查对象'};
    await store.setState('buyer_discovery','jobs:old',saved);
    await store.setState('buyer_decision_v2','jobs:done',{fingerprint:'different',status:'stop'});
    const item={opportunity_id:'existing',lead_id:'',source_id:'board-a',subject:'lead:existing',origin:'jobs:delivered'};
    await db.insert('outreach_events',[
      {...item,at:ago(1),action:'review',actor:'system',revision:'v1',
        snapshot:JSON.stringify({route:{kind:'form'},trace:{input:[{origin:item.origin}]}})},
      {...item,at:ago(0.5),action:'contacted',actor:'member',revision:'v2',snapshot:'{}'},
    ]);
    const first = await pipe.runOne('outreach','admin',{days:30,limit:40});
    expect(first.output).toMatchObject({scope:'incremental',pending:0,history:{pending:4,unjudged:3,previouslyJudged:1,delivered:1,remaining:4}});
    expect(read).toEqual([]);
    const approved = await svc.run('manual-history',{scope:'history',days:5,source_id:'board-a',limit:1});
    expect(approved).toMatchObject({scope:'history',pending:1,selected:1,screened:1,incomplete:0,outsideBatch:1,
      history:{pending:4,windowPending:2,selected:1,screened:1,remaining:3,windowRemaining:1}});
    expect(read).toHaveLength(1);
    expect(read[0]).toMatch(/for (old|missed)$/);
    expect(await store.getState('discovery_incomplete','manual-history',null)).toBeNull();
    expect(await svc.run('ordinary')).toMatchObject({pending:0,history:{remaining:3}});
    expect(await svc.run('named',{origin:'jobs:other'})).toMatchObject({scope:'origin',screened:1,history:{remaining:2}});
    expect(await store.getState('buyer_discovery','jobs:old',null)).toEqual(saved);
    expect(await store.getState('buyer_decision_v2','jobs:done',null)).toEqual({fingerprint:'different',status:'stop'});
    expect(await db.query('SELECT action,revision FROM '+store.d+'.outreach_events ORDER BY at'))
      .toEqual([{action:'review',revision:'v1'},{action:'contacted',revision:'v2'}]);
  } finally { await close(); }
});

test('首次采集前封存，同秒新增且较早发布的文章优先；重启、跨日及提示词更新不移动边界', async () => {
  const {mod,db,svc,read,store,close}=await fixture('restart');
  try {
    await store.upsertMentions([job('existing'),job('started')]);
    await store.setState('discovery_incomplete','interrupted',{ids:['jobs:started'],step:'outreach'});
    const [before,other] = await Promise.all([svc.start(),svc.start()]);
    expect(other).toEqual(before);
    await db.insert('mentions',[{...mentionRow(job('fresh','board-a',25)),fetched_at:new Date(before.at)}]);
    const first=await svc.run('limited',{limit:1});
    expect(first).toMatchObject({pending:2,screened:1,remaining:1,history:{pending:1}});
    expect(read).toEqual(['Editing work to check for fresh']);
    const next=restart(mod);
    expect(await next.start()).toEqual(before);
    expect(await next.run('later',{},'2026-12-16')).toMatchObject({pending:1,screened:1,history:{pending:1,activatedAt:before.at}});
    expect(read[1]).toContain('started');
    await mod.get(StrategyService).set('prompts',{buyer_scan:'新的抽取提示词',buyer_review:'新的审核提示词'},'admin');
    expect(await restart(mod).run('new-rules')).toMatchObject({pending:0,history:{remaining:1}});
    expect(read).toHaveLength(2);
    expect((await db.queryOne('SELECT count() AS n FROM '+store.d+".state FINAL WHERE scope='outreach_activation'")).n).toBe(1);
  } finally { await close(); }
});

test('仅重复命中不花钱，独立检索重见且出现同主体新材料只唤醒一次', async () => {
  const {svc,store,db,read,close}=await fixture('revival');
  try {
    const post=(id:string,text:string) => mention({platform:'reddit',external_id:id,author:'test-account',
      source_id:'forum',source_run:'forum-run',text,url:'https://www.reddit.com/r/studio/comments/'+id+'/',published_at:ago(2)});
    const old=post('a1','Our product details change every quarter.');
    await db.insert('mentions',[{...mentionRow(old),fetched_at:ago(1)}]);
    await svc.start();
    await store.recordHits([{post:old,rank:1,reason:'known'}],'repeat');
    expect(await svc.run('no-change')).toMatchObject({screened:0,history:{remaining:1,reactivated:0}});
    await store.upsertMentions([post('a2','This month we need to revise every translated version.')]);
    expect(await svc.run('with-change')).toMatchObject({screened:2,history:{pending:0,reactivated:1}});
    await store.recordHits([{post:old,rank:1,reason:'known'}],'another-repeat');
    expect(await svc.run('same-evidence')).toMatchObject({screened:0,history:{reactivated:0}});
    expect(read.filter((v) => v === old.text)).toHaveLength(1);
  } finally { await close(); }
});

test('真实任务入口在首次发现前封存；后置复核不能超出回采范围或启动全库打标', async () => {
  const {mod,db,pipe,store,read,close}=await fixture('entry');
  try {
    await store.upsertMentions([job('allowed'),job('not-requested','board-b'),job('too-early','board-a',20)]);
    const collector=jest.spyOn(mod.get(BackfillService),'backfill').mockImplementation(async (id,days) => {
      expect((await db.queryOne('SELECT count() AS n FROM '+store.d+".state FINAL WHERE scope='outreach_activation'")).n).toBe(1);
      await store.upsertMentions([job('current'),job('different','board-b')]);
      return {run_id:id,days,sources:{'board-a':{name:'source',type:'monid',dataset:'leads',records:1,new:1,cost:0}},
        total:{sources:1,records:1,new:1,cost:0},detail:{}};
    });
    await expect(pipe.runOne('backfill','admin',{days:7,limit:0,source:'board-a'})).rejects.toThrow('条数');
    expect(collector).not.toHaveBeenCalled();
    const task=await pipe.runOne('backfill','admin',{days:7,source:'board-a',dataset:'leads'});
    expect(task.output).toMatchObject({outreach:{scope:'backfill',pending:2,screened:2,history:{pending:3,windowPending:1,remaining:2}},
      label:{deferredToSchedule:true}});
    expect(read.sort()).toEqual(['Editing work to check for allowed','Editing work to check for current']);
    const search=jest.spyOn(mod.get(DiscoveryService),'search').mockImplementation(async () => {
      throw new Error('此测试不应发起检索');
    });
    const remaining = await pipe.runOne('outreach','admin',{});
    expect(remaining.output).toMatchObject({pending:1,screened:1,history:{pending:2}});
    expect(search).not.toHaveBeenCalled();
  } finally { await close(); }
});
