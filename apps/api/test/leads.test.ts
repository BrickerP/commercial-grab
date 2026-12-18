// 历史档案的重判、草稿、人工状态、锁和屏蔽。自动商机与原文幂等由 discovery 和 outreach 套件验证。
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { apiApp, claimQueued, FakeLlm } from './helpers';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { SessionService } from '../src/http/session.service';
import { isTaskPending, type Lead } from '@medo-radar/shared';
import { LeadJudgeService, blankLead } from '../src/leads/lead-judge.service';
import { urlHash } from '../src/leads/lead-rules';
import { LeadStore } from '../src/leads/lead.store';
import { LeadsService } from '../src/leads/leads.service';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { TasksService } from '../src/tasks/tasks.service';

const DB = 'radar_test_leads';
let app: INestApplication;
const srv = () => app.getHttpServer();
let sales = '', admin = '';
/** 首判和复核都按同一份口径回；intent 由 nextIntent 控制，用来验证锁定 */
let nextIntent = '高';
const judgeOut = (id: string, refs: string[], recheck: boolean) => ({
  id, is_lead: true, kind: 'company', user_type: 'b2b', name: 'Acme Live Studio', domain: 'https://www.acme-live.co.id/', profile_urls: ['https://www.linkedin.com/company/acme-live/'],
  country: 'id', language: 'id', org_type: 'MCN', track: 'live_avatar', tracks: ['live_avatar'], platforms: ['shopee'], markets: ['ID'], scene: '直播带货', target_role: '直播运营',
  current_tools: [], pain_points: ['主播排班不够'], fit: '高', intent: nextIntent, reachability: '高', contact_permission: '商务联系',
  business_contacts: [{ kind: '商务邮箱', value: 'partner@acme-live.co.id', url: 'https://acme-live.co.id/contact' }, { kind: '商务邮箱', value: 'budi@gmail.com', url: 'https://acme-live.co.id/contact' }, { kind: '电话', value: '+62 812 0000 1111', url: 'https://acme-live.co.id/contact' }],
  reason: `在招 Shopee 直播运营 [${refs[0]}]`,
  evidence: refs.map((r) => ({ ref: r, signal: '需求', kind: '帖子', source_label: '用户自述', excerpt: 'Kami butuh solusi untuk jadwal live Shopee', language: 'id' })),
  ...(recheck ? { draft: 'Halo tim Acme, ...', draft_zh: '你好 Acme 团队……', draft_channel: '公开回复', draft_evidence: [refs[0]], draft_capability_ids: ['cap_shopee'] } : {}),
});
const llm = new FakeLlm((_system, user) => {
  const u = JSON.parse(user) as { mode: string; items: { id: string; materials: { id: string }[] }[] };
  return { items: u.items.map((it) => judgeOut(it.id, it.materials.map((m) => m.id), u.mode === 'recheck')) };
});

async function seedMention(id: string, url: string, signal = '招聘采购') {
  const store = app.get(StoreService);
  await store.upsertMentions([mention({ platform: 'reddit', external_id: id, author: 'acme_hr', title: 'Solusi live Shopee', text: 'Kami butuh solusi untuk jadwal live Shopee', url, published_at: new Date() })]);
  await store.upsertLabels([label({ platform: 'reddit', external_id: id, relevant: true, signal_type: signal, source_role: 'user', summary_zh: '印尼 MCN 招 Shopee 直播运营', model: 'm', prompt_version: 'enrich_test' })]);
}

async function historicalProfile(id: string, url: string) {
  await seedMention(id, url);
  const leadId = 'ld_' + id;
  const store = app.get(LeadStore);
  const at = new Date().toISOString().slice(0, 23).replace('T',' ');
  await store.saveLeads([blankLead(leadId,at)]);
  await store.saveEvidence([{ lead_id: leadId, url, url_hash: urlHash(url), mention_id: 'reddit:' + id,
    observed_at: at, updated_at: at, title: 'Solusi live Shopee', kind: '帖子', signal: '需求', source_label: '用户自述',
    excerpt: '', language: 'id', added_by: '', irrelevant: false }]);
  await store.addEvents([{ lead_id: leadId, action: 'created', from_status: '', to_status: '待评估', invalid_reason: '', note: '旧档案', actor: 'system' }]);
  return leadId;
}

beforeAll(async () => {
  app = await apiApp(DB, llm);
  const db = app.get(ClickHouseService);
  const now = new Date();
  await db.insert('members', [{ email: 'sales@x.com', role: 'sales', password_hash: '', enabled: 1, added_by: 'test', added_at: now, updated_at: now },
    { email: 'admin@x.com', role: 'admin', password_hash: '', enabled: 1, added_by: 'test', added_at: now, updated_at: now }]);
  await db.insert('capabilities', [{ capability_id: 'cap_shopee', basis: '公开资料', domain: '平台与站点', name: 'Shopee 直播（台湾、印尼、泰国站点）', statement: '接入 Shopee 开放平台一键授权', limits: '', languages: [], entry: '',
    status: '官方确认', source_type: '帮助中心', source_url: 'https://wizstar.com/help-guide/live-operation-manual', verified_at: '2026-12-10', confirmed_by: '', conflict: 0, note: '', updated_by: 'test', updated_at: now }]);
  const session = app.get(SessionService);
  sales = `radar_session=${session.issue('sales@x.com')}`;
  admin = `radar_session=${session.issue('admin@x.com')}`;
});
afterAll(async () => { await app.get(ClickHouseService).command(`DROP DATABASE IF EXISTS ${DB}`); await app.close(); });

it('判定 → 复核 → 历史档案 → 标记和撤销无效 → 标注锁定 → 补充来源重判 → 屏蔽', async () => {
  const original = await historicalProfile('m1', 'https://www.reddit.com/r/ShopeeID/comments/m1/');
  await seedMention('noise', 'https://www.reddit.com/r/x/comments/noise/', '产品动作');   // 信号不在线索口径里，不进候选
  const judge = app.get(LeadJudgeService);

  const r = await judge.rejudgeLead(original);
  expect(r.lead_id).toBe(original);
  expect(llm.calls.map((c) => [c.opts.task, (c.opts as { tier?: string }).tier])).toEqual([['lead_judge', 'fast'], ['lead_recheck', 'heavy']]);
  expect(llm.calls[1].system).toContain('[cap_shopee]');
  expect(await app.get(ClickHouseService).tableCount('outreach_events')).toEqual(0);

  const list = (await request(srv()).get('/api/leads').set('Cookie', sales)).body;
  expect(list.total).toBe(1);
  const lead = list.items[0];
  expect(lead).toMatchObject({
    name: 'Acme Live Studio', domain: 'acme-live.co.id', country: 'ID', platforms: ['Shopee'], queue: 'priority', status: '销售待领取', judged_by: 'heavy:fake', prompt_version: 'lead_judge_v1',
    wizstar_support: [{ platform: 'Shopee', market: 'ID', status: '官方确认支持', capability_id: 'cap_shopee' }],
  });
  expect(lead).not.toHaveProperty('draft');
  expect(lead).not.toHaveProperty('business_contacts');
  const archived = await app.get(LeadStore).lead(lead.lead_id);
  expect(archived?.draft_evidence_ids).toHaveLength(1);
  expect(archived).toMatchObject({ draft:'Halo tim Acme, ...', draft_channel:'商务邮件',
    business_contacts:[{ kind:'商务邮箱', value:'partner@acme-live.co.id', url:'https://acme-live.co.id/contact' }] });
  expect(lead.reason).toMatch(/^在招 Shopee 直播运营 \[[0-9a-f]{16}\]$/);
  expect(list.facets.queue).toEqual([{ value: 'priority', count: 1 }]);
  expect((await request(srv()).get('/api/leads')).status).toBe(401);

  const id = lead.lead_id as string;
  let detail = (await request(srv()).get(`/api/leads/${id}`).set('Cookie', sales)).body;
  expect(detail.evidence).toHaveLength(1);
  expect(detail.evidence[0]).toMatchObject({ mention_id: 'reddit:m1', signal: '需求', kind: '帖子', title: 'Solusi live Shopee' });
  expect(detail.events.map((e: { action: string; to_status: string }) => [e.action, e.to_status])).toEqual([
    ['created', '待评估'],
    ['evidence', '销售待领取'],
    ['review', '销售待领取'],
    ['queue', 'priority'],
    ['draft', '销售待领取'],
    ['status', '销售待领取'],
  ]);
  expect(detail.timeline.length).toBeGreaterThanOrEqual(detail.events.length);

  for (const route of ['claim','status']) {
    await request(srv()).post(`/api/leads/${id}/${route}`).set('Cookie', sales).send({ status:'已建联' }).expect(404);
  }
  const mark = (body: object) => request(srv()).post(`/api/leads/${id}/validity`).set('Cookie', sales).send(body);
  await mark({ invalid: true }).expect(400);
  await mark({ invalid: true, invalid_reason:'其他' }).expect(400);
  await mark({ invalid:false, status:'已建联' }).expect(400);
  expect((await mark({ invalid:true, invalid_reason:'无需求' }).expect(200)).body.lead.status).toBe('无效');
  expect((await mark({ invalid:false }).expect(200)).body.lead).toMatchObject({status:'销售待领取',invalid_reason:''});

  const ann = (await request(srv()).post('/api/annotations').set('Cookie', sales).send({ target_type: 'lead', target_id: id, field: 'intent', human_value: '低', note: '只是在招人' })).body;
  expect(ann.annotation).toMatchObject({ model_value: '高', human_value: '低', model_tier: 'heavy', prompt_version: 'lead_judge_v1', track: 'live_avatar', user_type: 'b2b', annotator_email: 'sales@x.com' });
  expect((await request(srv()).post('/api/annotations').set('Cookie', sales).send({ target_type: 'lead', target_id: id, field: 'fit', human_value: '很高' })).status).toBe(400);

  // 补充来源后排队重新核查，由 worker 调模型：模型仍判意向高，人工锁定的「低」不被覆盖；撤销无效后的状态仍受保护
  nextIntent = '高';
  app.get(LeadsService).fetcher = async () => ({ title: 'Acme Live Studio — Agency live streaming Shopee', text: 'Kami adalah agency live streaming untuk brand di Shopee Indonesia. Hubungi partner@acme-live.co.id untuk kerja sama.' });
  const calls = llm.calls.length;
  const addEvidence = async () => (await request(srv()).post('/api/evidence').set('Cookie', sales).send({ lead_id: id, url: 'https://acme-live.co.id/about' }).expect(200)).body;
  const added = await addEvidence();
  expect(added).toMatchObject({ ok: true, evidence: { added_by: 'sales@x.com', title: 'Acme Live Studio — Agency live streaming Shopee' } });
  expect(llm.calls.length).toBe(calls);
  const rejudge = async () => (await request(srv()).get(`/api/leads/${id}/rejudge`).set('Cookie', sales).expect(200)).body.item;
  expect(await rejudge()).toEqual({ status: 'queued', finished_at: null });
  // 还在排队时再补一次，开始时会读到全部证据，不重复排
  await addEvidence();
  const queued = (await app.get(TasksService).list(50, 'lead_rejudge')).filter((t) => JSON.parse(t.input).lead_id === id);
  expect(queued.map((t) => [t.status, t.trigger])).toEqual([['queued', 'manual:sales@x.com']]);
  for (let i = 0; i < 600 && isTaskPending((await rejudge())?.status); i++) {
    await claimQueued(app);
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(await rejudge()).toMatchObject({ status: 'done', finished_at: expect.any(String) });
  expect(llm.calls.length).toBeGreaterThan(calls);
  detail = (await request(srv()).get(`/api/leads/${id}`).set('Cookie', sales)).body;
  expect(detail.lead).toMatchObject({ intent: '低', queue: 'nurture', status: '销售待领取', locked_fields: ['status', 'intent'] });
  expect(detail.evidence).toHaveLength(2);
  expect(detail.annotations.map((a: { field: string }) => a.field).sort()).toEqual(['intent', 'invalid_reason', 'invalid_reason']);

  // 证据标无关；证据库能按档案查到两条
  const evId = `${id}:${detail.evidence.find((e: { url: string }) => e.url.includes('about')).url_hash}`;
  await request(srv()).post('/api/annotations').set('Cookie', sales).send({ target_type: 'evidence', target_id: evId, field: 'irrelevant', human_value: 'true' }).expect(200);
  const evs = (await request(srv()).get(`/api/evidence?lead_id=${id}`).set('Cookie', sales)).body.items;
  expect(evs.map((e: { id: string; irrelevant: boolean }) => [e.id === evId, e.irrelevant]).sort()).toEqual([[false, false], [true, true]]);
  const lib = (await request(srv()).get('/api/evidence?days=3').set('Cookie', sales)).body.items;
  expect(lib.find((e: { id: string }) => e.id === 'reddit:m1')).toMatchObject({ origin: 'mention', lead_id: id, source_label: '用户自述' });

  // 屏蔽与可撤销无效是两种操作。旧布尔开关既不能解除禁联，也不能被剥掉后误当作屏蔽请求。
  const block = (body: object) => request(srv()).post(`/api/leads/${id}/suppress`).set('Cookie', admin).send(body);
  await request(srv()).post(`/api/leads/${id}/suppress`).set('Cookie', sales).send({ note: '本人要求' }).expect(403);
  await block({ note: '   ' }).expect(400);
  await block({ suppressed: false, note: '错误操作' }).expect(400);
  expect((await app.get(LeadStore).lead(id))?.suppressed).toBe(false);
  expect((await block({ note: '  本人要求  ' }).expect(200)).body).toEqual({ ok: true });
  await block({ suppressed: false, note: '请求解除' }).expect(400);
  await mark({invalid:false}).expect(400);
  expect((await app.get(LeadStore).events(id)).filter((e) => e.action === 'suppress')).toMatchObject([
    { actor:'admin@x.com', note:'屏蔽：本人要求', to_status:'suppressed' },
  ]);
  expect((await request(srv()).get('/api/leads').set('Cookie', sales)).body.total).toBe(0);
  await request(srv()).get(`/api/leads/${id}`).set('Cookie', sales).expect(404);
  await request(srv()).post('/api/annotations').set('Cookie', sales)
    .send({target_type:'evidence',target_id:evId,field:'irrelevant',human_value:'false'}).expect(400);
  await seedMention('m2', 'https://www.reddit.com/r/ShopeeID/comments/m2/');
  const n = llm.calls.length;
  await expect(judge.rejudgeLead(id)).rejects.toThrow('不可重判');
  expect(llm.calls).toHaveLength(n);
  expect(await app.get(ClickHouseService).tableCount('leads')).toBeGreaterThan(0);
  const all = await app.get(ClickHouseService).query<{ c: number }>(`SELECT count() AS c FROM ${DB}.leads FINAL`);
  expect(Number(all[0].c)).toBe(1);
});

it('自动合并同域名档案、证据迁到最早的那条；名称相近的列疑似重复，人工合并或否认', async () => {
  const store = app.get(LeadStore);
  const mk = (id: string, p: Partial<Lead>) => ({ ...blankLead(id, '2026-12-01 00:00:00.000'), kind: 'company' as const, user_type: 'b2b' as const, ...p });
  await store.saveLeads([
    mk('ld_a', { name: 'Bintang Live', domain: 'bintang.id', first_seen: '2026-12-01 00:00:00.000' }),
    mk('ld_b', { name: 'Bintang Live Agency', domain: 'bintang.id', first_seen: '2026-12-03 00:00:00.000', platforms: ['Shopee'] }),
    mk('ld_c', { name: 'Bintang Live Studio', country: 'MY', first_seen: '2026-12-04 00:00:00.000' }),
    mk('ld_p', { kind: 'person', name: 'Siti', company_lead_id: 'ld_b' }),
  ]);
  await store.saveEvidence([{ lead_id: 'ld_b', url: 'https://bintang.id/karir', url_hash: urlHash('https://bintang.id/karir'), mention_id: '', title: '', signal: '招聘', kind: '招聘', source_label: '官方',
    excerpt: 'Dicari host live', language: 'id', observed_at: null, added_by: '', irrelevant: false, updated_at: '' }]);

  expect(await app.get(LeadJudgeService).mergeDuplicates()).toBe(1);
  const [a, b, p] = await store.leadsByIds(['ld_a', 'ld_b', 'ld_p']).then((ls) => ['ld_a', 'ld_b', 'ld_p'].map((id) => ls.find((l) => l.lead_id === id)!));
  expect(b.merged_into).toBe('ld_a');
  expect(a.platforms).toEqual(['Shopee']);
  expect(p.company_lead_id).toBe('ld_a');
  expect((await store.evidence(['ld_a'])).map((e) => e.url)).toEqual(['https://bintang.id/karir']);

  const detail = (await request(srv()).get('/api/leads/ld_a').set('Cookie', sales)).body;
  expect(detail.duplicates.map((l: Lead) => l.lead_id)).toEqual(['ld_c']);
  expect(detail.people.map((l: Lead) => l.lead_id)).toEqual(['ld_p']);
  await request(srv()).post('/api/annotations').set('Cookie', sales).send({ target_type: 'lead', target_id: 'ld_a', field: 'duplicate', human_value: '不是:ld_c' }).expect(200);
  expect((await request(srv()).get('/api/leads/ld_a').set('Cookie', sales)).body.duplicates).toEqual([]);
  expect((await request(srv()).get('/api/leads/ld_c').set('Cookie', sales)).body.duplicates).toEqual([]);

  const merged = (await request(srv()).post('/api/leads/merge').set('Cookie', sales).send({ keep: 'ld_a', merge: ['ld_c'] })).body;
  expect(merged.lead.markets).toEqual([]);
  expect((await store.lead('ld_c'))!.merged_into).toBe('ld_a');
  expect((await request(srv()).post('/api/leads/merge').set('Cookie', sales).send({ keep: 'ld_a', merge: ['ld_c'] })).status).toBe(400);
  const events = (await request(srv()).get('/api/leads/ld_a').set('Cookie', sales)).body.events.map((e: { action: string; actor: string }) => [e.action, e.actor]);
  expect(events).toEqual([['merge', 'system'], ['merge', 'sales@x.com']]);
});

it('拒收未确认能力的草稿并重写，补跑只补活跃优先档案的草稿', async () => {
  const store = app.get(LeadStore);
  const judge = app.get(LeadJudgeService);
  const source = 'https://www.reddit.com/r/ShopeeID/comments/draft_recheck/';
  const original = llm.handler;
  let modelUnavailable = false;
  const trustedDraft = { draft: 'Halo, apakah kita bisa berdiskusi tentang kebutuhan tim Anda?', draft_zh: '您好，能聊聊贵团队的需求吗？', draft_channel: '商务邮件' };
  llm.handler = (_system, user) => {
    const u = JSON.parse(user) as { mode?: string; material?: { id: string }; items?: { id: string; materials: { id: string }[] }[] };
    if (u.material) {
      if (modelUnavailable) throw new Error('model unavailable');
      return { ...trustedDraft, draft_evidence: [u.material.id], draft_capability_ids: [] };
    }
    return { items: u.items?.map((it) => ({
      ...judgeOut(it.id, it.materials.map((m) => m.id), u.mode === 'recheck'),
      name: 'Example Live Studio', domain: 'example-live.co.id', profile_urls: [],
      business_contacts: [{ kind: '商务邮箱', value: 'team@example-live.co.id', url: 'https://example-live.co.id/contact' }],
      ...(u.mode === 'recheck' ? { draft: 'Unsupported platform claim', draft_capability_ids: ['cap_unconfirmed'] } : {}),
    })) };
  };
  try {
    const existing = await historicalProfile('draft_recheck', source);
    const from = llm.calls.length;
    await judge.rejudgeLead(existing);
    const calls = llm.calls.slice(from);
    expect(calls.map((c) => c.opts.task)).toEqual(['lead_judge', 'lead_recheck', 'lead_recheck']);
    expect(calls[1].system).toContain('禁止填未确认');
    expect(JSON.parse(calls[2].user)).toMatchObject({ material: { url: source } });
    const lead = (await store.activeLeads()).find((l) => l.domain === 'example-live.co.id')!;
    expect(lead).toMatchObject({ ...trustedDraft, queue: 'priority', status: '销售待领取', draft_evidence_ids: [`${lead.lead_id}:${urlHash(source)}`] });

    // 模拟历史上缺草稿的优先档案和一条已合并档案。
    const cleared = { ...lead, draft: '', draft_zh: '', draft_channel: '', draft_at: null, draft_evidence_ids: [] };
    await store.saveLeads([{ ...cleared, locked_fields: ['intent'] }, { ...cleared, lead_id: 'ld_merged_draft', merged_into: lead.lead_id }]);
    const beforeBackfill = llm.calls.length;
    modelUnavailable = true;
    expect(await judge.backfillMissingDrafts()).toMatchObject({ checked: 1, generated: 1, remaining: 0 });
    expect(llm.calls.slice(beforeBackfill).map((c) => c.opts.task)).toEqual(['lead_recheck']);
    const detail = (await request(srv()).get(`/api/leads/${lead.lead_id}`).set('Cookie', sales).expect(200)).body;
    expect(detail.lead).not.toHaveProperty('draft');
    expect(detail.lead).not.toHaveProperty('business_contacts');
    expect(await store.lead(lead.lead_id)).toMatchObject({ draft: expect.stringMatching(/^Halo, saya dari tim Wizstar/), draft_zh: expect.stringContaining('Wizstar 团队'), draft_channel: '商务邮件', status: '销售待领取', locked_fields: ['intent'], judged_at: lead.judged_at });
    expect((await store.lead('ld_merged_draft'))?.draft).toBe('');
    expect(await judge.backfillMissingDrafts()).toMatchObject({ checked: 0, generated: 0, remaining: 0 });

    // 人工升档保留评分，公开证据足够时同步生成草稿，缺证据则留在待培育池。
    const unsupported = 'ld_no_material';
    await store.saveLeads([
      { ...cleared, queue: 'nurture', fit: '中' },
      { ...cleared, lead_id: unsupported, domain: 'other-live.co.id', queue: 'nurture', fit: '中' },
    ]);
    const beforeAnnotations = llm.calls.length;
    for (const id of [lead.lead_id, unsupported]) {
      await request(srv()).post('/api/annotations').set('Cookie', sales).send({ target_type: 'lead', target_id: id, field: 'fit', human_value: '高' }).expect(200);
    }
    expect(await store.lead(lead.lead_id)).toMatchObject({ fit: '高', locked_fields: ['fit'], queue: 'priority', draft: expect.stringMatching(/^Halo, saya dari tim Wizstar/) });
    expect(await store.lead(unsupported)).toMatchObject({ fit: '高', locked_fields: ['fit'], queue: 'nurture', draft: '' });
    expect(llm.calls).toHaveLength(beforeAnnotations);
  } finally {
    llm.handler = original;
  }
});


it('历史取消记录仍按时间生效，后续明确禁联不会被旧档案副本重新开启', async () => {
  const store = app.get(LeadStore);
  const id = 'ld_prior_suppression';
  const lead = blankLead(id, '2026-12-01 00:00:00.000');
  await store.saveLeads([{ ...lead, suppressed:true }]);
  const base = { lead_id:id, actor:'admin@x.com', action:'suppress', from_status:lead.status, to_status:lead.status, invalid_reason:'' };
  await store.addEvents([{ ...base, note:'屏蔽：历史记录' }, { ...base, note:'取消屏蔽：历史记录' }]);
  expect((await store.lead(id))?.suppressed).toBe(false);
  await request(srv()).post(`/api/leads/${id}/suppress`).set('Cookie',admin).send({note:'对方要求停止联系'}).expect(200);
  await store.saveLeads([lead]);
  expect((await store.lead(id))?.suppressed).toBe(true);
  expect((await store.events(id)).map((e) => e.note)).toEqual(['屏蔽：历史记录','取消屏蔽：历史记录','屏蔽：对方要求停止联系']);
  await request(srv()).get(`/api/leads/${id}`).set('Cookie',admin).expect(404);
});
