// 服务端草稿渠道硬闸、公开观察邮箱边界与历史错标隔离。所有主体、域名、邮箱与链接均为合成 fixture。
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { Lead, LeadDetailView, LeadListView, LegacyDraftAuditView } from '@medo-radar/shared';
import { apiApp, FakeLlm } from './helpers';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { SessionService } from '../src/http/session.service';
import { LeadJudgeService, blankLead } from '../src/leads/lead-judge.service';
import { LeadStore } from '../src/leads/lead.store';
import { legacyDraftProjection, urlHash } from '../src/leads/lead-rules';

const DB = 'radar_test_lead_draft_channels';
let app: INestApplication;
let llm: FakeLlm;
const srv = () => app.getHttpServer();
let sales = '', admin = '';

type FakeUser = { mode?: string; material?: { id: string }; items?: { id: string; materials: { id: string }[] }[] };
const baseJudgeOut = (id: string, refs: string[], recheck: boolean) => ({
  id, is_lead: true, kind: 'company', user_type: 'b2b', name: 'Synthetic Studio', domain: 'synthetic.example', profile_urls: [] as string[],
  country: 'ID', language: 'en', org_type: 'MCN', track: 'live_avatar', tracks: ['live_avatar'], platforms: ['shopee'], markets: ['ID'], scene: '直播', target_role: '运营',
  current_tools: [] as string[], pain_points: ['排班'], fit: '高', intent: '高', reachability: '高', contact_permission: '商务联系',
  business_contacts: [] as { kind: string; value: string; url: string }[],
  reason: `公开需求 [${refs[0]}]`,
  evidence: refs.map((r) => ({ ref: r, signal: '需求', kind: '帖子', source_label: '用户自述', excerpt: 'Need a live commerce solution', language: 'en' })),
  ...(recheck ? { draft: 'Synthetic draft', draft_zh: '合成草稿', draft_channel: '商务邮件', draft_evidence: [refs[0]], draft_capability_ids: [] as string[] } : {}),
});

async function seedLead(id: string, p: Partial<Lead>, excerpt: string) {
  const store = app.get(LeadStore);
  const at = '2026-12-01 00:00:00.000';
  const url = `https://public.example.org/${id}`;
  await store.saveLeads([{ ...blankLead(id, at), kind: 'company', user_type: 'b2b', fit: '高', intent: '高', reachability: '高', contact_permission: '商务联系', ...p }]);
  await store.saveEvidence([{ lead_id: id, url, url_hash: urlHash(url), mention_id: '', observed_at: at, updated_at: at, title: 'Synthetic public need', kind: '帖子', signal: '需求',
    source_label: '用户自述', excerpt, language: 'en', added_by: '', irrelevant: false }]);
}

beforeAll(async () => {
  llm = new FakeLlm(() => ({ items: [] }));
  app = await apiApp(DB, llm);
  const db = app.get(ClickHouseService);
  const now = new Date();
  await db.insert('members', [
    { email: 'sales@x.com', role: 'sales', password_hash: '', enabled: 1, added_by: 'test', added_at: now, updated_at: now },
    { email: 'admin@x.com', role: 'admin', password_hash: '', enabled: 1, added_by: 'test', added_at: now, updated_at: now },
  ]);
  const session = app.get(SessionService);
  sales = `radar_session=${session.issue('sales@x.com')}`;
  admin = `radar_session=${session.issue('admin@x.com')}`;
});
afterAll(async () => { await app.get(ClickHouseService).command(`DROP DATABASE IF EXISTS ${DB}`); await app.close(); });

it('历史错标在读取投影中隔离，管理审计只暴露脱敏状态，不写原始行也不触发回填', async () => {
  const store = app.get(LeadStore);
  const partner = { kind: '合作入口', value: 'https://thinkbig.example/partner', url: 'https://thinkbig.example/partner' };
  const email = { kind: '商务邮箱', value: 'partner@h2h.example', url: 'https://h2h.example/contact' };
  const account = { kind: '企业公开账号', value: 'https://www.linkedin.com/company/nuwhite-synthetic', url: 'https://www.linkedin.com/company/nuwhite-synthetic' };
  const evId = (id: string) => `${id}:${urlHash(`https://public.example.org/${id}`)}`;
  const draftAt = '2026-12-01 00:00:00.000';
  await seedLead('ld_hist_thinkbig', { name: 'ThinkBig Synthetic', domain: 'thinkbig.example', business_contacts: [partner],
    draft: 'ThinkBig synthetic draft', draft_zh: 'ThinkBig 合成草稿', draft_channel: '商务邮件', draft_at: draftAt, draft_evidence_ids: [evId('ld_hist_thinkbig')] }, 'Synthetic partner form only.');
  await seedLead('ld_hist_h2h', { name: 'H2H Synthetic', domain: 'h2h.example', business_contacts: [email],
    draft: 'H2H synthetic draft', draft_zh: 'H2H 合成草稿', draft_channel: '商务邮件', draft_at: draftAt, draft_evidence_ids: [evId('ld_hist_h2h')] }, 'Synthetic public email only.');
  await seedLead('ld_hist_nuwhite', { name: 'Nuwhite Synthetic', domain: 'nuwhite.example', business_contacts: [],
    draft: 'Nuwhite synthetic draft', draft_zh: 'Nuwhite 合成草稿', draft_channel: '企业公开账号', draft_at: draftAt, draft_evidence_ids: [evId('ld_hist_nuwhite')] }, 'Synthetic enterprise account claim without entry.');
  await seedLead('ld_hist_nuwhite_real', { name: 'Nuwhite Account Synthetic', domain: 'nuwhite-account.example', business_contacts: [account],
    draft: 'Nuwhite account synthetic draft', draft_zh: 'Nuwhite 账号合成草稿', draft_channel: '企业公开账号', draft_at: draftAt, draft_evidence_ids: [evId('ld_hist_nuwhite_real')] }, 'Synthetic enterprise account entry.');
  const ids = ['ld_hist_thinkbig', 'ld_hist_h2h', 'ld_hist_nuwhite', 'ld_hist_nuwhite_real'];
  const rawBefore = new Map<string, Lead>();
  for (const id of ids) rawBefore.set(id, (await store.lead(id))!);
  const eventsBefore = await Promise.all(ids.map((id) => store.events(id)));
  const callsBefore = llm.calls.length;

  const list = (await request(srv()).get('/api/leads').set('Cookie', sales).expect(200)).body as LeadListView;
  const byId = new Map(list.items.map((item) => [item.lead_id, item]));
  expect(byId.get('ld_hist_thinkbig')?.legacy_draft).toEqual({ state: 'isolated', stored_channel: '商务邮件', allowed_channel: '', observed_channels: [], deliverable: false, reason: 'missing_business_email' });
  expect(byId.get('ld_hist_h2h')?.legacy_draft).toEqual({ state: 'unverified_email', stored_channel: '商务邮件', allowed_channel: '商务邮件', observed_channels: ['商务邮件'], deliverable: false, reason: 'observed_email_unverified' });
  expect(byId.get('ld_hist_nuwhite')?.legacy_draft).toEqual({ state: 'isolated', stored_channel: '企业公开账号', allowed_channel: '', observed_channels: [], deliverable: false, reason: 'missing_enterprise_account' });
  expect(byId.get('ld_hist_nuwhite_real')?.legacy_draft).toEqual({ state: 'supported', stored_channel: '企业公开账号', allowed_channel: '企业公开账号', observed_channels: ['企业公开账号'], deliverable: false, reason: 'enterprise_account_observed' });
  for (const item of list.items) {
    expect(item).not.toHaveProperty('draft');
    expect(item).not.toHaveProperty('draft_zh');
    expect(item).not.toHaveProperty('draft_channel');
    expect(item).not.toHaveProperty('draft_at');
    expect(item).not.toHaveProperty('draft_evidence_ids');
    expect(item).not.toHaveProperty('business_contacts');
  }
  const listText = JSON.stringify(list);
  for (const secret of ['ThinkBig synthetic draft', 'H2H synthetic draft', 'Nuwhite synthetic draft', 'partner@h2h.example', 'https://h2h.example/contact', 'https://thinkbig.example/partner']) {
    expect(listText).not.toContain(secret);
  }
  const detail = (await request(srv()).get('/api/leads/ld_hist_h2h').set('Cookie', sales).expect(200)).body as LeadDetailView;
  expect(detail.lead.legacy_draft).toMatchObject({ state: 'unverified_email', deliverable: false, reason: 'observed_email_unverified' });
  expect(detail.lead).not.toHaveProperty('draft');
  expect(detail.lead).not.toHaveProperty('business_contacts');
  const detailText = JSON.stringify(detail);
  expect(detailText).not.toContain('H2H synthetic draft');
  expect(detailText).not.toContain('partner@h2h.example');

  const audit = (await request(srv()).get('/api/admin/lead-draft-audit').set('Cookie', admin).expect(200)).body as LegacyDraftAuditView;
  expect(audit.scanned).toBe(4);
  expect(audit.counts).toEqual({ none: 0, supported: 1, unverified_email: 1, isolated: 2 });
  expect(audit.total).toBe(4);
  expect(audit.items.map((item) => item.lead_id)).toEqual(['ld_hist_nuwhite', 'ld_hist_thinkbig', 'ld_hist_h2h', 'ld_hist_nuwhite_real']);
  for (const item of audit.items) {
    expect(item.deliverable).toBe(false);
    expect(Object.keys(item).sort()).toEqual(['allowed_channel', 'contact_permission', 'deliverable', 'lead_id', 'observed_channels', 'reason', 'state', 'stored_channel']);
  }
  const auditText = JSON.stringify(audit);
  for (const secret of ['ThinkBig synthetic draft', 'H2H synthetic draft', 'Nuwhite synthetic draft', 'partner@h2h.example', 'https://h2h.example/contact', 'https://thinkbig.example/partner', 'https://www.linkedin.com/company/nuwhite-synthetic']) {
    expect(auditText).not.toContain(secret);
  }
  const filtered = (await request(srv()).get('/api/admin/lead-draft-audit?state=isolated').set('Cookie', admin).expect(200)).body as LegacyDraftAuditView;
  expect(filtered.total).toBe(2);
  expect(filtered.items.map((item) => item.lead_id)).toEqual(['ld_hist_nuwhite', 'ld_hist_thinkbig']);
  expect(filtered.counts).toEqual(audit.counts);
  await request(srv()).get('/api/admin/lead-draft-audit?state=bogus').set('Cookie', admin).expect(400);
  await request(srv()).get('/api/admin/lead-draft-audit').set('Cookie', sales).expect(403);
  await request(srv()).get('/api/admin/lead-draft-audit').expect(401);

  for (const [id, before] of rawBefore) {
    const after = (await store.lead(id))!;
    expect(after).toMatchObject({ draft: before.draft, draft_zh: before.draft_zh, draft_channel: before.draft_channel, draft_at: before.draft_at, draft_evidence_ids: before.draft_evidence_ids, business_contacts: before.business_contacts });
  }
  expect(await Promise.all(ids.map((id) => store.events(id)))).toEqual(eventsBefore);
  expect(llm.calls.length).toBe(callsBefore);
  const rows = await app.get(ClickHouseService).query<{ c: number }>(`SELECT count() AS c FROM ${DB}.leads`);
  expect(Number(rows[0].c)).toBe(4);
  expect(await app.get(ClickHouseService).tableCount('outreach_events')).toBe(0);
});

it('企业公开账号只由公开材料中的企业主页派生，模板兜底也按真实入口生成', async () => {
  const store = app.get(LeadStore);
  const judge = app.get(LeadJudgeService);
  const original = llm.handler;
  let rewriteUnavailable = false;
  try {
    await seedLead('ld_gate_nuwhite', { name: 'Nuwhite Synthetic', domain: 'nuwhite.example', business_contacts: [] },
      'We need a live commerce solution. Company page: https://www.linkedin.com/company/nuwhite-synthetic/.');
    llm.handler = (_system, user) => {
      const u = JSON.parse(user) as FakeUser;
      if (u.material) {
        if (rewriteUnavailable) throw new Error('model unavailable');
        return { draft: 'Synthetic account rewrite', draft_zh: '合成账号重写', draft_channel: '企业公开账号', draft_evidence: [u.material.id], draft_capability_ids: [] };
      }
      return { items: u.items?.map((it) => ({
        ...baseJudgeOut(it.id, it.materials.map((m) => m.id), u.mode === 'recheck'),
        name: 'Nuwhite Synthetic', domain: 'nuwhite.example',
        profile_urls: ['https://www.linkedin.com/company/nuwhite-synthetic/'],
        business_contacts: [],
        ...(u.mode === 'recheck' ? { draft: 'Synthetic account draft', draft_zh: '合成账号草稿', draft_channel: '商务邮件', draft_evidence: [it.materials[0].id], draft_capability_ids: [] } : {}),
      })) };
    };
    const judged = await judge.rejudgeLead('ld_gate_nuwhite');
    expect(judged.business_contacts).toEqual([{ kind: '企业公开账号', value: 'https://linkedin.com/company/nuwhite-synthetic', url: 'https://linkedin.com/company/nuwhite-synthetic' }]);
    expect(judged.draft_channel).toBe('企业公开账号');
    expect(legacyDraftProjection(judged)).toMatchObject({ state: 'supported', stored_channel: '企业公开账号', allowed_channel: '企业公开账号', observed_channels: ['企业公开账号'], deliverable: false, reason: 'enterprise_account_observed' });
    // 清空草稿，模拟优先档案缺草稿；模型重写不可用时模板兜底仍只能走真实企业公开账号渠道。
    await store.saveLeads([{ ...judged, draft: '', draft_zh: '', draft_channel: '', draft_at: null, draft_evidence_ids: [] }]);
    rewriteUnavailable = true;
    const before = llm.calls.length;
    const result = await judge.backfillMissingDrafts();
    expect(result).toMatchObject({ checked: 1, generated: 1, remaining: 0 });
    expect(llm.calls.slice(before).map((c) => c.opts.task)).toEqual(['lead_recheck']);
    const stored = (await store.lead('ld_gate_nuwhite'))!;
    expect(stored.draft_channel).toBe('企业公开账号');
    expect(stored.draft).toMatch(/^Hi, I’m with the Wizstar team/);
    expect(stored.draft_evidence_ids).toHaveLength(1);
    expect(stored.business_contacts).toEqual(judged.business_contacts);
    expect(legacyDraftProjection(stored)).toMatchObject({ state: 'supported', deliverable: false });
  } finally {
    llm.handler = original;
  }
});

it('模型声称商务邮件并伪造企业公开账号时，服务端不接受草稿，也不调用兜底重写', async () => {
  const judge = app.get(LeadJudgeService);
  const original = llm.handler;
  const partner = { kind: '合作入口', value: 'https://thinkbig.example/partner', url: 'https://thinkbig.example/partner' };
  try {
    await seedLead('ld_gate_thinkbig', { name: 'ThinkBig Synthetic', domain: 'thinkbig.example', business_contacts: [partner] },
      'We need a live commerce solution. Partner form: https://thinkbig.example/partner');
    llm.handler = (_system, user) => {
      const u = JSON.parse(user) as FakeUser;
      if (u.material) return { draft: 'Synthetic neutral rewrite', draft_zh: '合成重写', draft_channel: '商务邮件', draft_evidence: [u.material.id], draft_capability_ids: [] };
      return { items: u.items?.map((it) => ({
        ...baseJudgeOut(it.id, it.materials.map((m) => m.id), u.mode === 'recheck'),
        name: 'ThinkBig Synthetic', domain: 'thinkbig.example',
        profile_urls: ['https://www.linkedin.com/company/thinkbig-fabricated'],
        business_contacts: [partner,
          { kind: '商务邮箱', value: 'https://thinkbig.example/contact', url: 'https://thinkbig.example/contact' },
          { kind: '企业公开账号', value: 'https://www.linkedin.com/company/thinkbig-fabricated', url: 'https://www.linkedin.com/company/thinkbig-fabricated' },
        ],
        ...(u.mode === 'recheck' ? { draft: 'Synthetic unsupported draft', draft_zh: '合成错标草稿', draft_channel: '商务邮件', draft_evidence: [it.materials[0].id], draft_capability_ids: [] } : {}),
      })) };
    };
    const before = llm.calls.length;
    const judged = await judge.rejudgeLead('ld_gate_thinkbig');
    expect(llm.calls.slice(before).map((c) => c.opts.task)).toEqual(['lead_judge', 'lead_recheck']);
    expect(judged.business_contacts).toEqual([partner]);
    expect(judged.draft).toBe('');
    expect(judged.draft_zh).toBe('');
    expect(judged.draft_channel).toBe('');
    expect(judged.draft_evidence_ids).toEqual([]);
    expect(judged.status).toBe('待评估');
    expect(legacyDraftProjection(judged)).toMatchObject({ state: 'none', allowed_channel: '', observed_channels: [], deliverable: false, reason: 'no_draft' });
  } finally {
    llm.handler = original;
  }
});

it('公开观察邮箱只生成未核验的商务邮件草稿，不能升级成企业账号或可投递入口', async () => {
  const judge = app.get(LeadJudgeService);
  const original = llm.handler;
  try {
    await seedLead('ld_gate_h2h', { name: 'H2H Synthetic', domain: 'h2h.example', business_contacts: [] },
      'We need a live commerce solution. Public contact: partner@h2h.example at https://h2h.example/contact.');
    llm.handler = (_system, user) => {
      const u = JSON.parse(user) as FakeUser;
      if (u.material) return { draft: 'Synthetic neutral rewrite', draft_zh: '合成重写', draft_channel: '商务邮件', draft_evidence: [u.material.id], draft_capability_ids: [] };
      return { items: u.items?.map((it) => ({
        ...baseJudgeOut(it.id, it.materials.map((m) => m.id), u.mode === 'recheck'),
        name: 'H2H Synthetic', domain: 'h2h.example',
        profile_urls: ['https://www.linkedin.com/company/h2h-fabricated'],
        business_contacts: [{ kind: '商务邮箱', value: 'partner@h2h.example', url: 'https://h2h.example/contact' }],
        ...(u.mode === 'recheck' ? { draft: 'Synthetic observed email draft', draft_zh: '合成邮件草稿', draft_channel: '企业公开账号', draft_evidence: [it.materials[0].id], draft_capability_ids: [] } : {}),
      })) };
    };
    const first = await judge.rejudgeLead('ld_gate_h2h');
    expect(first.business_contacts).toEqual([{ kind: '商务邮箱', value: 'partner@h2h.example', url: 'https://h2h.example/contact' }]);
    expect(first.draft_channel).toBe('商务邮件');
    expect(first.draft).toBe('Synthetic observed email draft');
    expect(first.status).toBe('销售待领取');
    expect(legacyDraftProjection(first)).toMatchObject({ state: 'unverified_email', stored_channel: '商务邮件', allowed_channel: '商务邮件', observed_channels: ['商务邮件'], deliverable: false, reason: 'observed_email_unverified' });
    expect(await app.get(ClickHouseService).tableCount('outreach_events')).toBe(0);
    const audit = (await request(srv()).get('/api/admin/lead-draft-audit?state=unverified_email').set('Cookie', admin).expect(200)).body as LegacyDraftAuditView;
    expect(audit.items.map((item) => item.lead_id)).toEqual(expect.arrayContaining(['ld_hist_h2h', 'ld_gate_h2h']));
    expect(audit.items.find((item) => item.lead_id === 'ld_gate_h2h')).toMatchObject({ state: 'unverified_email', deliverable: false, observed_channels: ['商务邮件'] });
  } finally {
    llm.handler = original;
  }
});
