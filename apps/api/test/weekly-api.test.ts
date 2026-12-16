// 周报正文与下载使用相同的成员权限，管理历史只读，重新生成只追加版本。
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { ADMIN, apiApp, FakeLlm, login, memberCookie } from './helpers';

const DB = 'radar_test_weekly_api';
let app: INestApplication;
let cookie = '';
let headline = '本周一句话';
const llm = new FakeLlm(() => ({ title: 'Wizstar 雷达周报 · 11 月 9 日 ～ 11 月 15 日', headline, markdown: '# 周报\n\n本周新进 1 条优先线索。',
  body_html: '<section class="wk-sec"><h2>一周趋势</h2><p>新进优先线索 Acme，做跨境直播带货。' + '这是一段用来凑够长度的正文，说明这一周线索和转化发生了什么、为什么值得注意。'.repeat(8) + '</p></section>' }));
const srv = () => app.getHttpServer();

beforeAll(async () => {
  app = await apiApp(DB, llm);
  const at = new Date('2026-11-10T02:00:00Z');
  await app.get(ClickHouseService).insert('leads', [{ lead_id: 'Acme', kind: 'company', user_type: 'b2b', name: 'Acme', track: 'live_commerce', queue: 'priority', status: '待跟进', merged_into: '', suppressed: 0, first_seen: at, last_signal_at: at, updated_at: at }]);
  cookie = await login(app);
});
afterAll(async () => { await app.get(ClickHouseService).command(`DROP DATABASE IF EXISTS ${DB}`); await app.close(); });

async function waitTask(runId: string) {
  for (let i = 0; i < 600; i++) {
    const t = (await request(srv()).get(`/api/admin/tasks/${runId}`).set('Cookie', cookie)).body;
    if (t.status && t.status !== 'running') return { ...t, output: typeof t.output === 'string' ? JSON.parse(t.output) : t.output };
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('任务没结束');
}

test('成员按期查看与下载，管理员按任务回执重新生成并回读历史版本', async () => {
  expect((await request(srv()).get('/api/weekly')).status).toBe(401);
  expect((await request(srv()).get('/api/weekly').set('Cookie', cookie)).body.items).toEqual([]);
  expect((await request(srv()).post('/api/admin/tasks/run').send({ kind: 'weekly_report', params: { week_start: '2026-11-09' } })).status).toBe(401);
  const run = await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'weekly_report', params: { week_start: '2026-11-09' } })).body.run_id);
  if (run.status !== 'done') throw new Error(JSON.stringify(run));
  expect(run.output).toMatchObject({ doc_id: 'w-2026-11-09', version: 1 });

  const list = (await request(srv()).get('/api/weekly').set('Cookie', cookie)).body.items;
  expect(list).toEqual([expect.objectContaining({ doc_id: 'w-2026-11-09', headline: '本周一句话', built_by: ADMIN })]);
  const doc = (await request(srv()).get('/api/weekly/w-2026-11-09').set('Cookie', cookie)).body;
  expect(doc.body_html).toContain('新进优先线索 Acme');
  expect(doc.data).toBeUndefined();
  expect((await request(srv()).get('/api/weekly/not-an-id').set('Cookie', cookie)).status).toBe(400);   // 不合格式的 id
  expect((await request(srv()).get('/api/weekly/w-2030-01-07').set('Cookie', cookie)).status).toBe(404);

  const dl = await request(srv()).get('/api/weekly/w-2026-11-09/download').set('Cookie', cookie);
  expect(dl.status).toBe(200);
  expect(dl.headers['content-type']).toContain('text/html');
  expect(dl.headers['content-disposition']).toContain('attachment');
  expect(dl.text).toMatch(/^<!doctype html>/);
  expect(dl.text).toContain('<style>');
  expect(dl.text).not.toMatch(/<script|<link |src="http|@import/);   // 单文件、无外链、无脚本
  expect(dl.text).toContain('新进优先线索 Acme');

  const member = await memberCookie(app,cookie,'sales-weekly@example.com','sales');
  const path = '/api/weekly/w-2026-11-09';
  const adminPath = '/api/admin/weekly/w-2026-11-09';
  await request(srv()).get(adminPath + '/versions').expect(401);
  await request(srv()).get(adminPath + '/versions').set('Cookie',member).expect(403);
  await request(srv()).get(adminPath + '/data').set('Cookie',cookie).expect(404);
  await request(srv()).put(adminPath).set('Cookie',cookie).send({body_html:'<p>旧改稿入口</p>'}).expect(404);
  await request(srv()).get(path + '/download').expect(401);
  await request(srv()).get(path + '/download').set('Cookie',member).expect(200);

  headline = '第二版';
  const ticket = (await request(srv()).post('/api/admin/tasks/run').set('Cookie',cookie)
    .send({kind:'weekly_report',params:{week_start:'2026-11-09',force:true}})).body;
  const regenerated = await waitTask(ticket.run_id);
  expect(regenerated).toMatchObject({run_id:ticket.run_id,status:'done',output:{doc_id:'w-2026-11-09',version:2}});
  const versions = (await request(srv()).get(adminPath + '/versions').set('Cookie',cookie).expect(200)).body.items;
  expect(versions.map((m: {version:number}) => m.version)).toEqual([2,1]);
  const latest = (await request(srv()).get(path).set('Cookie',member).expect(200)).body;
  expect(latest).toMatchObject({version:2,headline:'第二版'});
  expect(latest).not.toHaveProperty('data');
  expect(latest).not.toHaveProperty('markdown');
  expect((await request(srv()).get(path+'?version=1').set('Cookie',cookie).expect(200)).body)
    .toMatchObject({version:1,headline:'本周一句话'});
  const original = await request(srv()).get(path+'/download?version=1').set('Cookie',cookie).expect(200);
  expect(original.headers['content-disposition']).toContain('-v1.html');
  expect(original.text).toBe(dl.text);
  expect((await request(srv()).get(path+'/download').set('Cookie',member)).headers['content-disposition']).toContain('-v2.html');
  for (const route of [path,path+'/download']) {
    await request(srv()).get(route+'?version=1').set('Cookie',member).expect(403);
    await request(srv()).get(route+'?version=30').set('Cookie',cookie).expect(404);
    for (const bad of ['0','-1','2.1','wrong','4294967296','1&version=2']) {
      await request(srv()).get(route+'?version='+bad).set('Cookie',cookie).expect(400);
    }
  }
});

test('简报页要成员登录；数字员工接口只放行本机直连，经代理的请求一律拒绝', async () => {
  expect((await request(srv()).get('/api/brief')).status).toBe(401);
  const daily = await request(srv()).get('/api/brief').set('Cookie', cookie);
  expect(daily.body).toMatchObject({ items: [], news: [], generatedAt: null, newsUnavailable: false });
  expect(daily.body).not.toHaveProperty('weekly');

  const latest = await request(srv()).get('/api/digest/latest');
  expect(latest.status).toBe(200);
  expect(latest.body).toMatchObject({ markdown: '', highlights: [] });
  expect(latest.body.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect((await request(srv()).get('/api/digest/weekly')).status).toBe(200);
  for (const h of ['cf-connecting-ip', 'x-forwarded-for', 'forwarded']) {
    expect((await request(srv()).get('/api/digest/latest').set(h, '1.2.3.4')).status).toBe(403);
    expect((await request(srv()).get('/api/digest/weekly').set(h, '1.2.3.4')).status).toBe(403);
  }
  // 没配令牌时带什么令牌都不认
  expect((await request(srv()).get('/api/digest/latest').set('x-forwarded-for', '1.2.3.4').set('x-digest-token', 'anything')).status).toBe(403);
});
