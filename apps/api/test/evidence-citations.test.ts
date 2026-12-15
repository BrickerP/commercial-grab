import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { EvidenceItem, Profile } from '@medo-radar/shared';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { blankLead } from '../src/leads/lead-judge.service';
import { urlHash } from '../src/leads/lead-rules';
import { LeadStore } from '../src/leads/lead.store';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { apiApp, FakeLlm, login } from './helpers';

const dbName = 'radar_test_evidence_citations';
const at = (minutes:number) => new Date(Date.now()-minutes*60_000);
const fact = '每次更新都要重录演示';
const quote = 'We record a fresh walkthrough after each change.';
const headline = '每月更新两次操作说明';
const profileName = '教学服务团队';
let app: INestApplication;
let cookie = '';
const read = async (mode:string,q='',offset=0,limit=20):Promise<EvidenceItem[]> => (
  await request(app.getHttpServer()).get('/api/evidence').query({mode,q,offset,limit}).set('Cookie',cookie).expect(200)
).body.items;

beforeAll(async () => {
  app = await apiApp(dbName,new FakeLlm(() => ({})));
  cookie = await login(app);
  const db = app.get(ClickHouseService), store = app.get(StoreService), profiles = app.get(LeadStore);
  const now = at(0).toISOString().slice(0,23).replace('T',' ');
  await profiles.saveLeads(['main','sameName'].map((id) => ({
    ...blankLead(id,now), name:profileName, kind:'company' as const, domain:id.toLowerCase()+'.example.org',
    contact_permission:'商务联系' as const,
  })));
  await db.insert('capabilities',[{capability_id:'training',name:'课程配音',domain:'视频翻译与配音',status:'官方确认',
    conflict:0,verified_at:'2026-12-01',updated_at:at(15)}]);
  const events = ['task','author','expired','withdrawn'].map((id,i) => {
    const personal = id === 'author';
    const platform = personal ? 'reddit' : 'web', origin = platform + ':' + id;
    const url = personal ? 'https://www.reddit.com/r/example/comments/author/' : 'https://main.example.org/post/' + id;
    const original = { origin, url, text:personal ? 'Can anyone help with edits?' : quote, title:'Public announcement',
      publishedAt:at(120+i).toISOString(), fetchedAt:at(80).toISOString(), kind:personal ? '帖子' : '首发资料' };
    return { opportunity_id:id, at:at(70),revision:'r-'+id,action:'review',actor:'system',lead_id:personal?'':'main',
      source_id:'path',subject:'post:unrelated-initial-key',origin,
      snapshot:JSON.stringify({
        proposal:{who:personal ? '独立创作者' : profileName,headline:id === 'task' ? headline : id,capabilityIds:['training'],opening:'不应输出的草稿'},
        trace:{input:[original],query:'不应曝光的检索计划'}, expiresAt:at(id==='expired'?1:-1000).toISOString(),
        evidence:[{fact:personal ? '询问修改方法' : fact,quote:original.text,url,
          publishedAt:original.publishedAt,fetchedAt:original.fetchedAt}],
        route:{kind:personal ? 'reply' : 'form',source:url,url:'https://main.example.org/private-form'},
      }) };
  });
  await db.insert('outreach_events',[...events,{...events[3],revision:'closed',action:'withdraw',snapshot:'',at:at(20)}]);
  await store.upsertMentions([
    ...events.map(({origin,opportunity_id:id},i) => mention({
      platform:origin.split(':')[0],external_id:id,kind:id === 'author' ? '帖子' : '搜索摘要',
      text:id==='author' ? 'Can anyone help with edits?' : '供应商的检索片段',title:'公告标题 '+id,
      url:JSON.parse(events[i].snapshot).trace.input[0].url,published_at:at(120+i),
    })),
    mention({platform:'web',external_id:'index',kind:'搜索摘要',text:'较新的无关搜索片段',url:'https://other.example.org/',published_at:at(1)}),
    mention({platform:'x',external_id:'useful',text:'产品发布说明',url:'https://x.com/example/status/123',published_at:at(2)}),
    mention({platform:'web',external_id:'raw',text:'没有标注的普通原文',url:'https://other.example.org/news',published_at:at(3)}),
  ]);
  await store.upsertLabels([label({platform:'x',external_id:'useful',relevant:true,useful:true})]);
  const link = 'https://main.example.org/syllabus';
  await profiles.saveEvidence([{lead_id:'main',url:link,url_hash:urlHash(link),mention_id:'',title:'档案资料',
    kind:'官网',signal:'',source_label:'官方',excerpt:'过往课程说明',language:'zh',added_by:'',observed_at:now,updated_at:now,irrelevant:false}]);
});

afterAll(async () => {
  await app.get(ClickHouseService).command('DROP DATABASE IF EXISTS '+dbName);
  await app.close();
});

test('重点依据优先显示日报真实原话，个人用户与企业均保留，补证摘要仅在全部抓取中查找', async () => {
  const featured = await read('featured');
  expect(featured.map((e) => e.id)).toEqual(['web:task','reddit:author',expect.stringMatching(/^main:/),'x:useful']);
  expect(featured[0]).toMatchObject({kind:'搜索摘要',judged:false,excerpt:'供应商的检索片段',
    citations:[{who:profileName,headline,facts:[{quote,fact}]}]});
  expect(featured[1].citations[0].who).toBe('独立创作者');
  expect(JSON.stringify(featured)).not.toMatch(/不应输出的草稿|不应曝光的检索计划|private-form/);
  expect((await read('all','无关搜索片段'))[0]).toMatchObject({kind:'搜索摘要',judged:false,citations:[]});
  expect(await read('featured','无关搜索片段')).toHaveLength(0);
  expect((await read('all','没有标注的普通原文'))[0]).toMatchObject({judged:false,citations:[]});
});

test('推荐可按对象、中文事实、项目标题和未在索引摘要里出现的逐字引文查找，筛选先于分页', async () => {
  for (const query of [headline,quote,profileName,fact,'公告标题 task']) {
    expect((await read('projects',query,0,1)).map((r) => r.id)).toEqual(['web:task']);
  }
  expect((await read('projects','',1,1)).map((r) => r.id)).toEqual(['reddit:author']);
  expect(await read('projects','expired')).toEqual([]);
  expect(await read('projects','withdrawn')).toEqual([]);
});

test('档案按真实 lead_id 关联当前项目，不使用同名或已变化的主体键', async () => {
  const get = (url:string) => request(app.getHttpServer()).get(url).set('Cookie',cookie).expect(200);
  const items = (await get('/api/leads')).body.items as Profile[];
  expect(items.find((r) => r.lead_id==='main')?.citations).toMatchObject([{headline,facts:[{quote}]}]);
  expect(items.find((r) => r.lead_id==='sameName')?.citations).toBeUndefined();
  expect((await get('/api/leads/main')).body.lead.citations).toMatchObject([{headline}]);
  expect((await get('/api/leads?q='+encodeURIComponent(quote))).body.total).toBe(1);
  await request(app.getHttpServer()).post('/api/leads/main/suppress').send({suppressed:true,note:'测试禁联'}).set('Cookie',cookie).expect(200);
  expect(await read('projects',quote)).toHaveLength(0);
  expect((await get('/api/leads?q='+encodeURIComponent(quote))).body.total).toBe(0);
});
