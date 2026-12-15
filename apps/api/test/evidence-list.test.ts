import { apiApp, FakeLlm, login } from './helpers';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { EvidenceItem, LeadEvidence } from '@medo-radar/shared';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { LeadStore } from '../src/leads/lead.store';
import { blankLead } from '../src/leads/lead-judge.service';
import { urlHash } from '../src/leads/lead-rules';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';

let app: INestApplication;
let cookie = '';
const platform = 'reddit';
const url = 'https://www.reddit.com/r/fixture/comments/one/';
const at = (minutes: number) => new Date(Date.now() - minutes * 60000);
const stamp = (minutes: number) => at(minutes).toISOString().slice(0,23).replace('T',' ');
const list = async (query: Record<string,string|number> = {}): Promise<EvidenceItem[]> =>
  (await request(app.getHttpServer()).get('/api/evidence').query(query).set('Cookie',cookie).expect(200)).body.items;

beforeAll(async () => {
  app = await apiApp('radar_test_evidence_hub',new FakeLlm(() => ({})));
  cookie = await login(app);
  const store = app.get(StoreService), profiles = app.get(LeadStore);
  await store.upsertMentions([
    mention({platform,external_id:'one',url,title:'Source announcement',text:'生产流程的详细原文',published_at:at(60)}),
    mention({platform,external_id:'other',url:url+'other',title:'另一篇真实原文',published_at:at(35)}),
    mention({platform:'web',external_id:'undated',url:'https://fixture.example.org/live',title:'没有日期的原文',published_at:new Date(0)}),
  ]);
  await store.upsertLabels([
    label({platform,external_id:'one',relevant:true,useful:true,source_role:'user',signal_type:'需求求助',summary_zh:'更新制作说明',products:['fixture']}),
    label({platform,external_id:'other',relevant:false,useful:false,source_role:'media'}),
  ]);
  await profiles.saveLeads([
    {...blankLead('keep',stamp(55)),name:'工作室甲',last_signal_at:stamp(5)},
    {...blankLead('second',stamp(50)),name:'工作室乙',queue:'priority',last_signal_at:stamp(10)},
    {...blankLead('ignore',stamp(50)),name:'不应出现在归属里',suppressed:true},
  ]);
  const base: LeadEvidence = {lead_id:'keep',url,url_hash:urlHash(url),mention_id:'reddit:one',excerpt:'',observed_at:stamp(60),
    updated_at:stamp(60),kind:'帖子',signal:'需求',source_label:'用户自述',title:'',language:'zh',added_by:'',irrelevant:false};
  const manual = 'https://fixture.example.org/docs';
  await profiles.saveEvidence([base,{...base,lead_id:'second',irrelevant:true},{...base,lead_id:'ignore'},
    {...base,url:manual,url_hash:urlHash(manual),mention_id:'',title:'补充资料',excerpt:'协作方式和手工复核的原话',
      source_label:'官方',added_by:'admin@example.com',observed_at:stamp(10)}]);
});
afterAll(async () => {
  await app.get(ClickHouseService).command('DROP DATABASE IF EXISTS radar_test_evidence_hub');
  await app.close();
});

test('全部抓取包括未判、无关与人工补充，不能把收录日期显示成发布时间', async () => {
  await request(app.getHttpServer()).get('/api/evidence').expect(401);
  const all = await list({mode:'all'});
  expect(all).toHaveLength(4);
  expect(all[0]).toMatchObject({id:'web:undated',judged:false,observed_at:null,captured_at:expect.any(String)});
  expect(all.find((r) => r.id === 'reddit:other')).toMatchObject({judged:true,relevant:false});
  expect((await list({mode:'useful'})).map((e) => e.id)).toEqual(['reddit:one']);
  expect(await list({mode:'manual'})).toEqual([expect.objectContaining({origin:'lead_evidence',source_label:'官方'})]);
  expect(await list({mode:'profile'})).toHaveLength(2);
});

test('关键词、平台和出处在分页之前过滤，跨档案引用只记一份原文', async () => {
  const [e] = await list({q:'流程',platform,source_label:'用户自述',product:'fixture',signal_type:'需求求助',limit:1});
  expect(e).toMatchObject({id:'reddit:one',judged:true,useful:true,excerpt:'生产流程的详细原文',summary:'更新制作说明'});
  expect(e.profiles.map((p) => [p.id,p.irrelevant])).toEqual([['keep',false],['second',true]]);
  expect(await list({q:'工作室乙'})).toHaveLength(1);
  expect(await list({lead_id:'ignore'})).toHaveLength(0);
  expect(await list({lead_id:'keep'})).toHaveLength(2);
  expect(await list({lead_id:'second'})).toMatchObject([{irrelevant:true,profiles:[{id:'second'}]}]);
  const first = await list({limit:2});
  const next = await list({limit:2,offset:2});
  expect([...first,...next]).toEqual(await list());
});

test('原文尚未打标也能回读人工改判，后续模型标签不能覆盖', async () => {
  const target = {target_type:'mention',target_id:'web:undated',field:'relevant',human_value:'1'};
  await request(app.getHttpServer()).post('/api/annotations').set('Cookie',cookie).send(target).expect(200);
  expect(await list({mode:'relevant',platform:'web'})).toMatchObject([{id:'web:undated',corrected:true,relevant:true}]);
  await app.get(StoreService).upsertLabels([label({platform:'web',external_id:'undated',relevant:false})]);
  expect(await list({mode:'relevant',platform:'web'})).toMatchObject([{id:'web:undated',corrected:true,relevant:true}]);
});

test('档案按最近信号核查，不按旧销售分级排序，打开即可读到原始证据', async () => {
  const res = await request(app.getHttpServer()).get('/api/leads').set('Cookie',cookie).expect(200);
  expect(res.body.items.map((row:{lead_id:string}) => row.lead_id)).toEqual(['keep','second']);
  const detail = await request(app.getHttpServer()).get('/api/leads/keep').set('Cookie',cookie).expect(200);
  expect(detail.body.evidence.find((row:{mention_id:string}) => row.mention_id === 'reddit:one')).toMatchObject({
    title:'Source announcement',excerpt:'生产流程的详细原文',
  });
});

test('无效和屏蔽事件覆盖过时的档案副本，不能通过单条档案参数或无标签原文绕过', async () => {
  const store = app.get(LeadStore);
  await store.saveLeads([
    {...blankLead('expired',stamp(30)),name:'过期样本'},
    {...blankLead('blocked',stamp(30)),name:'已屏蔽的样本',domain:'protected.example.org',profile_urls:['https://www.example.org/profile/one']},
  ]);
  await store.addEvents([
    {lead_id:'expired',action:'status',from_status:'待评估',to_status:'无效',actor:'admin@example.com',invalid_reason:'非目标',note:''},
    {lead_id:'blocked',action:'suppress',from_status:'',to_status:'suppressed',actor:'admin@example.com',invalid_reason:'',note:'主动拒绝'},
  ]);
  const source = 'https://fixture.example.org/unavailable';
  await store.saveEvidence([{lead_id:'expired',url:source,url_hash:urlHash(source),mention_id:'web:lost',excerpt:'',observed_at:stamp(10),
    updated_at:stamp(10),kind:'官网',signal:'需求',source_label:'官方',title:'',language:'zh',added_by:'',irrelevant:false}]);
  await app.get(StoreService).upsertMentions([source,'https://protected.example.org/notes','https://example.org/profile/one/?ref=page']
    .map((href,i) => mention({platform:'web',external_id:i ? 'lost'+i : 'lost',url:href,title:'不应展示的帖子',published_at:at(5)})));
  expect(await list({lead_id:'expired'})).toEqual([]);
  expect(await list({lead_id:'blocked'})).toEqual([]);
  expect(await list({q:'不应展示的帖子'})).toEqual([]);
  expect(await list({q:'生产流程'})).toHaveLength(1);
});
