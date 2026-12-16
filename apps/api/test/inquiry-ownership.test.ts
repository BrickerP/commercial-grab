import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { GlasserService } from '../src/collectors/glasser';
import { IntelJobsService } from '../src/intel/intel-jobs.service';
import { OutreachService } from '../src/leads/outreach.service';
import { StoreService } from '../src/mentions/store.service';
import { mention, mentionRow, type Mention } from '../src/mentions/types';
import { StrategyService } from '../src/strategy/strategy.service';
import { TasksService } from '../src/tasks/tasks.service';
import { coreModule, FakeGlasser, FakeLlm } from './helpers';

const ago = (days:number) => new Date(Date.now() - days * 86400_000);
const org = 'Fixture Workshop';
const vacancy = () => mention({platform:'jobs',kind:'招聘',external_id:'vacancy',source_id:'board',source_run:'first',
  url:'https://example.org/jobs/open',text:org + ' needs an editor for company training.',author:org,published_at:ago(2)});

async function fixture(suffix:string) {
  const name='radar_test_inquiry_ownership_' + suffix;
  let identify = true;
  const scanned: string[] = [];
  const llm = new FakeLlm((_s,raw) => {
    const data=JSON.parse(raw);
    if (Array.isArray(data)) {
      scanned.push(...data.map((v) => v.text));
      return {items:data.map((v) => ({id:v.id,request:v.text || v.title,kind:'watch',reason:'核实业务活动'}))};
    }
    if (identify && data.options.includes('identify')) {
      identify=false;
      return {action:'identify',reason:'核对雇主'};
    }
    return {action:'wait',reason:'尚无独立佐证'};
  });
  const mod=await coreModule(name,llm);
  await mod.get(IntelJobsService).seedBaseline();
  await mod.get(StrategyService).set('discovery',{channels:['web'],dailyCalls:4,dailyUsd:0.01,perCompany:3},'admin');
  const api = new FakeGlasser(() => ({data:{results:[
    {title:org,link:'https://example.org/first',snippet:org + ' operates a venue.'},
    {title:org,link:'https://example.org/second',snippet:org + ' updated the tutorials.'},
  ]}}));
  mod.get(GlasserService).override = Object.assign(api,{inspect:async (provider:string,endpoint:string) => ({
    provider,endpoint,price:{type:'PER_UNIT_MATRIX',amount:{value:0.00044,currency:'USD'}},
    input:{body:{properties:{query:{},gl:{},hl:{},timeframe:{},limit:{},requireDirectLinks:{},max_cost_usd:{}}}},
  })});
  const db=mod.get(ClickHouseService);
  return {api,scanned,svc:mod.get(OutreachService),store:mod.get(StoreService),db,tasks:mod.get(TasksService),
    close:async () => { await db.command('DROP DATABASE IF EXISTS ' + name); await mod.close(); }};
}

test.each(['history','origin','backfill'])('%s 的新补证只归母案，独立重见后仅该条恢复', async (scope) => {
  const {svc,store,db,scanned,api,close}=await fixture(scope);
  try {
    await db.insert('mentions',[{...mentionRow(vacancy()),fetched_at:ago(1)}]);
    await svc.start();
    const selection={days:3,limit:1,source_id:'board'};
    const result = scope === 'backfill' ? await svc.run('parent',selection,undefined,undefined,['board'])
      : await svc.run('parent',scope === 'origin' ? {origin:'jobs:vacancy'} : {...selection,scope});
    expect(result).toMatchObject({scope,selected:1,screened:0,waiting:1,remaining:1,restrictedSupplemental:2});
    expect(await store.getState('discovery_fact','jobs:vacancy',null)).toBeNull();
    expect(scanned).toHaveLength(1);
    const requests=await db.query("SELECT JSONExtractString(value,'intakeScope') AS kind FROM " + store.d +
      ".state FINAL WHERE scope='discovery_intent'");
    expect(requests).toEqual([{kind:scope}]);
    expect(await svc.run('automatic')).toMatchObject({pending:0,remaining:0,restrictedSupplemental:0});
    expect(scanned).toHaveLength(1);
    const row=await db.queryOne<{id:string}>("SELECT external_id AS id FROM "+store.d+".mentions FINAL WHERE url='https://example.org/first'");
    await store.recordHits([{post:mention({platform:'web',external_id:row.id,source_id:'independent',source_run:'new-page'}),
      rank:1,reason:'known'}],'independent-search');
    expect(await svc.run('independent')).toMatchObject({pending:1,screened:0,waiting:1,remaining:1,
      queue:{primary:{pending:1,waiting:1},supplemental:{pending:0}}});
    expect(scanned).toHaveLength(2);
    expect(scanned[1]).toContain('operates a venue');
    expect(api.calls).toHaveLength(1);
  } finally { await close(); }
});

test('单批上限只限制本次请求，不漏记增量调查新材料；下一轮消化一次', async () => {
  const {svc,store,scanned,close}=await fixture('incremental');
  try {
    await svc.start();
    await store.upsertMentions([vacancy()]);
    const result=await svc.run('limited',{limit:1,source_id:'board'});
    expect(result).toMatchObject({pending:3,selected:1,screened:0,waiting:1,remaining:3,restrictedSupplemental:0,
      queue:{primary:{pending:1,waiting:1},supplemental:{pending:2,arrived:2,unselected:2}}});
    expect(scanned).toHaveLength(1);
    expect(await svc.run('next')).toMatchObject({pending:2,screened:0,waiting:2,remaining:2,queue:{supplemental:{pending:2,waiting:2}}});
    expect(await svc.run('again')).toMatchObject({pending:0});
    expect(scanned).toHaveLength(3);
  } finally { await close(); }
});

test('原始回执已经接受但分页摘要尚未写完，恢复时仍按母任务输入识别历史范围',async () => {
  const {svc,store,tasks,scanned,close}=await fixture('interrupted');
  try {
    await svc.start();
    const item=mention({platform:'web',external_id:'result',url:'https://example.org/new',text:'A new activity at the venue.',
      source_id:'page',source_run:'partial-run',published_at:ago(1)});
    await tasks.run('outreach','manual:admin',{scope:'history',days:3,limit:1},async (state) => {
      await store.setState('discovery_intent','query',{type:'inquiry',task:state.runId});
      await store.setState('discovery_run','query','partial-run');
      await store.recordHits([{post:item,rank:1,reason:'included'}],'query');
      await store.upsertMentions([item],false);
      return {};
    });
    expect(await svc.run('automatic')).toMatchObject({pending:0});
    expect(scanned).toEqual([]);
    expect(await svc.run('requested',{origin:'web:result'})).toMatchObject({pending:1,screened:0,waiting:1,remaining:1});
    expect(scanned).toEqual([item.text]);
  } finally { await close(); }
});

test('缺来源、过期、重复、拒联及已排除的帖子不能唤醒同账号旧案，真正新活动仍可触发',async () => {
  const {svc,store,close}=await fixture('noise');
  try {
    const post=(id:string,text:string,edits:Partial<Mention>={}) => mention({platform:'reddit',external_id:id,
      source_id:'forum',source_run:'first',url:'https://www.reddit.com/r/shop/comments/'+id+'/',
      text,author:'public-owner',published_at:ago(1),...edits});
    const main=post('first','We have a weekly product update.',{source_id:'original'});
    await svc.start();
    await store.upsertMentions([main]);
    expect(await svc.run('initial')).toMatchObject({screened:0,waiting:1,remaining:1});
    await store.upsertMentions([
      post('old','Our earlier launch was delayed.',{published_at:ago(40)}),
      post('duplicate',main.text),post('refused','Do not contact our team.'),
      post('short','ok'),post('unknown','Announcement with no trace.',{source_run:''}),
      post('offtopic','We had rain yesterday.'),
    ]);
    await store.setState('buyer_decision_v2','reddit:offtopic',{kind:'exclude',status:'stop'});
    expect(await svc.run('quiet',{source_id:'original'})).toMatchObject({pending:0});
    await store.upsertMentions([post('news','The customer added a new language for delivery.')]);
    expect(await svc.run('fresh',{source_id:'original'})).toMatchObject({pending:1,screened:0,waiting:1,researched:0});
    await store.setState('buyer_decision_v2','reddit:news',{kind:'exclude',status:'stop'});
    expect(await svc.run('removed',{source_id:'original'})).toMatchObject({pending:0});
  } finally { await close(); }
});
