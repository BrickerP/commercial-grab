// 周报接口：成员读、下载、管理员改稿与历史版本、任务入口。
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PROMPT_VERSION } from '@medo-radar/shared';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { ADMIN, apiApp, FakeLlm, login, memberCookie } from './helpers';

const DB = 'radar_test_weekly_api';
let app: INestApplication;
let cookie = '';
let viewer = '';
const llm = new FakeLlm(() => ({ title: 'MeDo 雷达周报 · 11 月 11 日 ～ 11 月 17 日', headline: '本周一句话', body_html: '<section class="wk-sec"><h2>竞品动作</h2><p>Cursor 发布 3.0，默认模型换成 Opus 5.5。' + '这是一段用来凑够长度的正文，说明这一周对手做了什么、为什么值得注意。'.repeat(8) + '</p></section>' }));
const srv = () => app.getHttpServer();

beforeAll(async () => {
  app = await apiApp(DB, llm);
  const store = app.get(StoreService);
  await store.upsertMentions([{ ...mention({ platform: 'x', external_id: 'w1', kind: 'official', author: 'cursor_ai', text: 'Cursor 3.0', url: 'https://cursor.com/changelog/3-0', published_at: new Date('2026-11-13T10:00:00Z') }), source_id: 'x_account-cursor_ai' }]);
  await store.upsertLabels([label({ platform: 'x', external_id: 'w1', relevant: true, useful: true, brand: 'cursor', signal_type: '产品动作', summary_zh: 'Cursor 发布 3.0', source_role: 'official', impact: 7, model: 'm', prompt_version: PROMPT_VERSION })]);
  cookie = await login(app);
  viewer = await memberCookie(app, cookie, 'product@example.com', 'product');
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

test('任务生成 → 公开读列表与正文 → 下载单文件 → 管理员改稿出新版本', async () => {
  expect((await request(srv()).get('/api/weekly')).status).toBe(401);
  expect((await request(srv()).get('/api/weekly').set('Cookie', viewer)).body.items).toEqual([]);
  expect((await request(srv()).post('/api/admin/tasks/run').send({ kind: 'weekly_report', params: { week_start: '2026-11-11' } })).status).toBe(401);
  const run = await waitTask((await request(srv()).post('/api/admin/tasks/run').set('Cookie', cookie).send({ kind: 'weekly_report', params: { week_start: '2026-11-11' } })).body.run_id);
  if (run.status !== 'done') throw new Error(JSON.stringify(run));
  expect(run.output).toMatchObject({ doc_id: 'w-2026-11-11', version: 1 });

  const list = (await request(srv()).get('/api/weekly').set('Cookie', viewer)).body.items;
  expect(list).toEqual([expect.objectContaining({ doc_id: 'w-2026-11-11', headline: '本周一句话', built_by: ADMIN })]);
  const doc = (await request(srv()).get('/api/weekly/w-2026-11-11').set('Cookie', viewer)).body;
  expect(doc.body_html).toContain('Cursor 发布 3.0');
  expect(doc.data).toBeUndefined();
  expect((await request(srv()).get('/api/weekly/not-an-id').set('Cookie', viewer)).status).toBe(400);   // 不合格式的 id
  expect((await request(srv()).get('/api/weekly/w-2030-01-02').set('Cookie', viewer)).status).toBe(404);

  const dl = await request(srv()).get('/api/weekly/w-2026-11-11/download').set('Cookie', viewer);
  expect(dl.status).toBe(200);
  expect(dl.headers['content-type']).toContain('text/html');
  expect(dl.headers['content-disposition']).toContain('attachment');
  expect(dl.text).toMatch(/^<!doctype html>/);
  expect(dl.text).toContain('<style>');
  expect(dl.text).not.toMatch(/<script|<link |src="http|@import/);   // 单文件、无外链、无脚本
  expect(dl.text).toContain('Cursor 发布 3.0');

  // 管理员接口要登录
  expect((await request(srv()).put('/api/admin/weekly/w-2026-11-11').send({ body_html: '<p>改过的正文，足够长的一段文字。</p>' })).status).toBe(401);
  expect((await request(srv()).get('/api/admin/weekly/w-2026-11-11/versions')).status).toBe(401);
  expect((await request(srv()).get('/api/admin/weekly/w-2026-11-11/versions').set('Cookie', viewer)).status).toBe(403);
  const put = await request(srv()).put('/api/admin/weekly/w-2026-11-11').set('Cookie', cookie).send({ body_html: '<section class="wk-sec"><h2>竞品动作</h2><p>改过的正文，足够长的一段文字。</p></section>', note: '重写竞品动作' });
  expect(put.body).toMatchObject({ ok: true, item: { version: 2, built_by: ADMIN } });
  expect((await request(srv()).put('/api/admin/weekly/w-2026-11-11').set('Cookie', cookie).send({ body_html: '短' })).status).toBe(400);
  expect((await request(srv()).put('/api/admin/weekly/w-2030-01-02').set('Cookie', cookie).send({ body_html: '<p>改过的正文，足够长的一段文字。</p>' })).status).toBe(400);

  expect((await request(srv()).get('/api/weekly/w-2026-11-11').set('Cookie', viewer)).body.body_html).toContain('改过的正文');
  expect((await request(srv()).get('/api/weekly/w-2026-11-11?version=1').set('Cookie', viewer)).body.body_html).toContain('Cursor 发布 3.0');
  expect((await request(srv()).get('/api/weekly').set('Cookie', viewer)).body.items[0].built_by).toBe(ADMIN);   // 成员都看得到改稿人
  expect((await request(srv()).get('/api/weekly').set('Cookie', cookie)).body.items[0].built_by).toBe(ADMIN);
  expect((await request(srv()).get('/api/admin/weekly/w-2026-11-11/versions').set('Cookie', cookie)).body.items.map((m: { version: number }) => m.version)).toEqual([2, 1]);
  const data = (await request(srv()).get('/api/admin/weekly/w-2026-11-11/data').set('Cookie', cookie)).body;
  expect(data.version).toBe(2);
  expect(data.data.competitor.events[0].url).toBe('https://cursor.com/changelog/3-0');
});
