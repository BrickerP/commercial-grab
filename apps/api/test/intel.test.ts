// 产品情报的主流程：出厂基线 → 卡片 → 建议 → 人工处理（接口），以及能力变更建议的审批。模型用假实现。
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { apiApp, FakeLlm } from './helpers';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { SessionService } from '../src/http/session.service';
import { IntelStore } from '../src/intel/intel.store';
import { AnalyticsService } from '../src/analytics/analytics.service';
import { IntelJobsService } from '../src/intel/intel-jobs.service';
import { PROMPT_VERSION } from '../src/labeling/labeling.service';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { StrategyService } from '../src/strategy/strategy.service';

const DB = 'radar_test_intel';
const day = (offset: number) => new Date(Date.now() + offset * 86400_000).toISOString().slice(0, 10);
const GAP = { 目标用户: '东南亚 Shopee 代运营机构的直播运营', 问题: '一个账号只能开一个店的直播', 用户原话: 'switching accounts for every shop', 'Wizstar 当前能力': '多店铺管理公开资料未观察到', 具体差距: '切店要重新授权', 下一步: '改产品', 改法: '直播控制台支持多店铺', 验收标准: '一个账号管理 5 个店铺不切换' };
const LEARN = { 竞品功能: '多店铺分组', 用法: '按品牌分组', 适用场景: '代运营', 官方证据: '更新日志写明支持分组', 目标用户: '代运营', 'Wizstar 当前进度': '公开资料未观察到', 具体差距: '没有分组', 可学点: '分组', 改法: '加分组', 验收标准: '可分组' };

const llm = new FakeLlm((system, user) => {
  const input = JSON.parse(user);
  if (system.includes('竞品分析员')) {
    return {
      cards: [
        { kind: 'gap', product: 'heygen', title: '代运营多店铺切换麻烦', evidence_ids: ['reddit:p1', 'reddit:p2'], capability_ids: ['live', 'team_collab'], fields: GAP },
        { kind: 'gap', product: 'heygen', title: '缺验收标准的卡', evidence_ids: ['reddit:p1'], capability_ids: [], fields: { ...GAP, 验收标准: '' } },
        { kind: 'learnable', product: 'heygen', title: '没有官方证据的可借鉴', evidence_ids: ['reddit:p1'], capability_ids: [], fields: LEARN },
        { kind: 'learnable', product: 'heygen', title: '多店铺分组', evidence_ids: ['changelog:c1'], capability_ids: ['live'], fields: LEARN },
      ],
      newcomers: [{ name: 'NovaLive', title: 'NovaLive 东南亚 AI 直播', evidence_ids: ['changelog:c1'],
        fields: { 上线日期: day(-5), 官方来源: 'https://novalive.example', '与 Wizstar 重合的业务': '数字人直播', 为什么值得看: '主打 Shopee', 具体早期信号: '两位卖家在用', 目前还不知道什么: '定价' } }],
    };
  }
  if (system.includes('产品经理助理')) {
    const gapCard = input.cards.find((c: { kind: string }) => c.kind === 'gap');
    return {
      suggestions: [
        { card_id: gapCard?.card_id ?? '', title: '直播控制台支持多店铺', change_type: '新增功能', verdict: '未观察到', q_user_problem: '代运营管多店', q_evidence: '两位用户', evidence_ids: ['reddit:p1', 'reddit:p2'], users: 99, independent_users: 99, single_case: true,
          q_current: '单店直播', capability_ids: ['live', 'live_promo'], q_gap: '切店', q_change: '控制台', q_acceptance: '5 店不切换', q_unknown: '多账号公开资料未观察到' },
        { card_id: gapCard?.card_id ?? '', title: '已有能力却出成新功能', change_type: '新增功能', verdict: '已有', q_user_problem: 'a', q_evidence: 'b', evidence_ids: ['reddit:p1'],
          q_current: 'c', capability_ids: ['live'], q_gap: 'd', q_change: 'e', q_acceptance: 'f', q_unknown: 'g' },
      ],
    };
  }
  if (system.includes('维护助理')) {
    const cap = input.capabilities.find((c: { capability_id: string }) => c.capability_id === 'live_pricing');
    return { proposals: [{ target: 'capability', target_key: 'live_pricing', after: { ...cap, status: '官方确认', source_type: '定价页', statement: '直播订阅 99 美元/月' }, source_url: 'https://wizstar.com/pricing', excerpt: 'AI Live $99/month', reason: '定价页新增直播价格' }] };
  }
  return { items: [] };
});

let app: INestApplication;
let cookie = '';
let jobs: IntelJobsService;
beforeAll(async () => {
  app = await apiApp(DB, llm);
  jobs = app.get(IntelJobsService);
  const db = app.get(ClickHouseService);
  // 成员表预先放一条管理员：会话守卫按成员查角色时也能认出这个会话
  await db.insert('members', [{ email: 'pm@example.com', role: 'admin', password_hash: '', enabled: 1, added_by: 'test', added_at: new Date(), updated_at: new Date() }]);
  cookie = `radar_session=${app.get(SessionService).issue('pm@example.com')}`;
  const store = app.get(StoreService);
  await store.upsertMentions([
    mention({ platform: 'reddit', external_id: 'p1', author: 'seller_a', title: 'multi shop pain', text: 'switching accounts for every shop is painful', url: 'https://reddit.com/r/Shopee/comments/p1/' }),
    mention({ platform: 'reddit', external_id: 'p2', author: 'seller_b', title: 'same here', text: 'I run 4 shops and re-auth every time', url: 'https://reddit.com/r/Shopee/comments/p2/' }),
    mention({ platform: 'changelog', external_id: 'c1', title: 'Shop groups', text: 'You can now group shops by brand', url: 'https://competitor.example/changelog#groups' }),
    mention({ platform: 'reddit', external_id: 'p3', author: 'x', text: 'no link here', url: '' }),
  ]);
  const base = { relevant: true, useful: true, brand: 'heygen', products: ['heygen'], track: 'live_avatar', model: 'm', prompt_version: PROMPT_VERSION, impact: 6 };
  await store.upsertLabels([
    label({ ...base, platform: 'reddit', external_id: 'p1', signal_type: '用户卡点', source_role: 'user' }),
    label({ ...base, platform: 'reddit', external_id: 'p2', signal_type: '用户卡点', source_role: 'user' }),
    label({ ...base, platform: 'changelog', external_id: 'c1', signal_type: '产品动作', source_role: 'official' }),
    label({ ...base, platform: 'reddit', external_id: 'p3', signal_type: '用户卡点', source_role: 'user' }),
  ]);
});
afterAll(async () => { await app.get(ClickHouseService).command(`DROP DATABASE IF EXISTS ${DB}`); await app.close(); });
const srv = () => app.getHttpServer();

test('出厂基线只写一次', async () => {
  expect(await jobs.seedBaseline()).toEqual({ capabilities: 61, policies: 9 });
  expect(await jobs.seedBaseline()).toEqual({ capabilities: 0, policies: 0 });
  expect((await request(srv()).get('/api/capabilities').set('Cookie', cookie)).body.items).toHaveLength(61);
  expect((await request(srv()).get('/api/policies').set('Cookie', cookie)).body.items).toHaveLength(9);
  expect((await request(srv()).get('/api/cards')).status).toBe(401);
});

test('卡片 → 建议 → 评审', async () => {
  const r = await jobs.cards({ runId: 't1' });
  expect(r).toMatchObject({ cards: 3, newcomers: 1 });
  // 模型输入里没有无链接的内容
  const cardsCall = llm.calls.find((c) => c.opts.task === 'cards')!;
  expect(cardsCall.user).not.toContain('reddit:p3');
  let items = (await request(srv()).get('/api/cards').set('Cookie', cookie)).body.items as { card_id: string; kind: string; title: string; status: string; fields: Record<string, unknown>; evidence_ids: string[] }[];
  expect(items.map((c) => c.kind).sort()).toEqual(['gap', 'learnable', 'newcomer']);
  const gap = items.find((c) => c.kind === 'gap')!;
  expect(gap).toMatchObject({ status: '待评估', fields: { 去重独立用户数: 2, 单案例标记: false } });
  expect(items.find((c) => c.kind === 'learnable')!.fields['用户正反馈']).toBe('暂无独立用户正反馈');
  expect(items.find((c) => c.kind === 'newcomer')!.status).toBe('观察中');

  // 再跑一轮：输入没有新标注时不再调用重模型，不新建、不空写卡片。
  const cardCalls = () => llm.calls.filter((c) => c.opts.task === 'cards').length;
  const callsAfterFirst = cardCalls();
  expect(await jobs.cards({ runId: 't2' })).toMatchObject({ cards: 0, cost: 0 });
  expect(cardCalls()).toBe(callsAfterFirst);
  items = (await request(srv()).get('/api/cards').set('Cookie', cookie)).body.items;
  expect(items).toHaveLength(3);

  const s = await jobs.suggest({ runId: 't3' });
  expect(s.suggestions).toBe(1);
  const sugg = (await request(srv()).get('/api/suggestions').set('Cookie', cookie)).body.items;
  expect(sugg).toHaveLength(1);
  expect(sugg[0]).toMatchObject({ card_id: gap.card_id, verdict: '未观察到', change_type: '新增功能', single_case: false, feedback_accounts: 2, status: '待评审' });
  expect(sugg[0]).not.toHaveProperty('independent_users');
  expect(sugg[0].q_unknown).toContain('只有官方宣传口径');
  const detail = (await request(srv()).get('/api/suggestions/' + sugg[0].suggestion_id).set('Cookie',cookie).expect(200)).body;
  expect(detail.card.card_id).toBe(gap.card_id);
  expect(detail.unresolved).toBe(0);
  expect(detail.evidence).toHaveLength(2);
  expect(detail.suggestion).toMatchObject({ feedback_accounts: 2, single_case: false });
  expect(detail.evidence[0]).toMatchObject({ platform:'reddit',source_label:'用户自述',url:expect.stringContaining('reddit.com') });
  await request(srv()).get('/api/cards/' + gap.card_id).expect(401);
  await request(srv()).get('/api/cards/missing').set('Cookie',cookie).expect(404);
  expect((await request(srv()).get('/api/cards/' + gap.card_id).set('Cookie',cookie).expect(200)).body.evidence).toHaveLength(2);
  const second = (await request(srv()).get('/api/cards?offset=1&limit=1').set('Cookie',cookie)).body.items;
  expect(second.map((r: {card_id:string}) => r.card_id)).toEqual([items[1].card_id]);
  // 卡片没再变化，下一轮不重复出
  expect((await jobs.suggest({ runId: 't4' })).suggestions).toBe(0);

  // 卡片状态：不在流转里的、忽略不写原因的都拒绝
  expect((await request(srv()).post(`/api/cards/${gap.card_id}/status`).set('Cookie', cookie).send({ status: '已收藏' })).status).toBe(400);
  expect((await request(srv()).post(`/api/cards/${gap.card_id}/status`).set('Cookie', cookie).send({ status: '忽略' })).status).toBe(400);
  const ign = await request(srv()).post(`/api/cards/${gap.card_id}/status`).set('Cookie', cookie).send({ status: '忽略', reason: '只是个别店铺的配置问题' });
  expect(ign.status).toBe(200);
  expect(ign.body.card).toMatchObject({ status: '忽略', status_reason: '只是个别店铺的配置问题', decided_by: 'pm@example.com' });
  expect((await request(srv()).get('/api/cards?status=忽略').set('Cookie', cookie)).body.items).toHaveLength(1);

  // 建议评审：不采纳要写原因
  const sid = sugg[0].suggestion_id;
  expect((await request(srv()).post(`/api/suggestions/${sid}/review`).set('Cookie', cookie).send({ status: '不采纳' })).status).toBe(400);
  const rev = await request(srv()).post(`/api/suggestions/${sid}/review`).set('Cookie', cookie).send({ status: '不采纳', reason: '和路线图冲突' });
  expect(rev.body.item).toMatchObject({ status: '不采纳', reviewed_by: 'pm@example.com', feedback_accounts: 2, single_case: false });

  const ann = await app.get(ClickHouseService).query<{ target_type: string; field: string; model_value: string; human_value: string; note: string }>(
    `SELECT target_type, field, model_value, human_value, note FROM ${DB}.annotations ORDER BY created_at`);
  expect(ann).toEqual([
    { target_type: 'card', field: 'suggestion_quality', model_value: '待评估', human_value: '忽略', note: '只是个别店铺的配置问题' },
    { target_type: 'suggestion', field: 'suggestion_quality', model_value: '待评审', human_value: '不采纳', note: '和路线图冲突' },
  ]);

  const comp = (await request(srv()).get('/api/competitors').set('Cookie', cookie)).body.items as { name: string; tier: string; mentions_7d: number; cards: number }[];
  expect(comp.find((c) => c.name === 'heygen')).toMatchObject({ tier: 'fixed', mentions_7d: 4, cards: 2 });
  expect(comp.find((c) => c.tier === 'newcomer')).toMatchObject({ name: 'NovaLive' });
});

test('卡片生成只把新增或内容变化的已判原文送给重模型，已处理证据不重复计费', async () => {
  const store = app.get(StoreService);
  const before = llm.calls.filter((c) => c.opts.task === 'cards').length;
  expect(await jobs.cards({ runId: 'dedupe-check' })).toMatchObject({ cards: 0, cost: 0 });
  expect(llm.calls.filter((c) => c.opts.task === 'cards').length).toBe(before);

  await store.upsertMentions([mention({ platform: 'reddit', external_id: 'p4', author: 'seller_c', title: 'new voice pain', text: 'Our team keeps reshooting tutorial videos after every UI change', url: 'https://reddit.com/r/Shopee/comments/p4/' })]);
  await store.upsertLabels([label({ relevant: true, useful: true, brand: 'other-brand', products: ['other-brand'], track: 'video_gen', signal_type: '用户卡点', source_role: 'user', model: 'm', prompt_version: PROMPT_VERSION, impact: 5, platform: 'reddit', external_id: 'p4', quote: 'keeps reshooting tutorial videos after every UI change', summary_zh: '界面变化后反复重录教程' })]);
  await jobs.cards({ runId: 'incremental-check' });
  const calls = llm.calls.filter((c) => c.opts.task === 'cards');
  expect(calls.length).toBe(before + 1);
  expect(calls.at(-1)!.user).toContain('reddit:p4');
  expect(calls.at(-1)!.user).not.toContain('reddit:p1');
  expect(calls.at(-1)!.user).not.toContain('reddit:p2');
});

test('能力变更建议：批准前基线不变，批准后写新行并记标注', async () => {
  const strategy = app.get(StrategyService);
  const s = await strategy.get();
  await strategy.set('sources', [...s.sources, { id: 'changelog-wizstar-pricing', type: 'changelog', name: 'Wizstar 定价页', enabled: true, dataset: 'product_intel', params: { url: 'https://wizstar.com/pricing', role: 'wizstar_official' }, product: '', cap: 0, schedule: 'daily', note: '', added_by: 'test', added_at: '' }], 'test');
  await app.get(StoreService).upsertMentions([mention({ platform: 'changelog', external_id: 'w1', source_id: 'changelog-wizstar-pricing', title: 'Pricing', text: 'AI Live $99/month', url: 'https://wizstar.com/pricing' })]);
  expect((await jobs.capabilityDiff({ runId: 'd1' })).proposals).toBe(1);
  // 游标往前走了：没有新页面就不再调模型
  const calls = llm.calls.length;
  expect((await jobs.capabilityDiff({ runId: 'd2' })).proposals).toBe(0);
  expect(llm.calls.length).toBe(calls);

  const pending = (await request(srv()).get('/api/change-proposals?status=pending').set('Cookie', cookie)).body.items;
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({ target: 'capability', target_key: 'live_pricing', before: { status: '公开资料未观察到' }, after: { status: '官方确认' } });
  const capOf = async () => ((await request(srv()).get('/api/capabilities').set('Cookie', cookie)).body.items as { capability_id: string; status: string; updated_by: string }[]).find((c) => c.capability_id === 'live_pricing');
  expect((await capOf())?.status).toBe('公开资料未观察到');

  const dec = await request(srv()).post(`/api/change-proposals/${pending[0].proposal_id}/decide`).set('Cookie', cookie).send({ decision: 'accepted' });
  expect(dec.body).toEqual({ ok: true });
  expect(await capOf()).toMatchObject({ status: '官方确认', updated_by: 'pm@example.com' });
  expect((await request(srv()).post(`/api/change-proposals/${pending[0].proposal_id}/decide`).set('Cookie', cookie).send({ decision: 'rejected' })).status).toBe(409);
  const ann = await app.get(ClickHouseService).query<{ human_value: string }>(`SELECT human_value FROM ${DB}.annotations WHERE target_type = 'capability_diff'`);
  expect(ann).toEqual([{ human_value: 'accepted' }]);

  // 人工维护：内部确认单独一条，记确认人
  const up = await request(srv()).post('/api/capabilities').set('Cookie', cookie).send({ capability_id: 'team_collab', basis: '内部确认', domain: '企业与 API', name: '团队协作', statement: '内部版本支持 3 人协作', status: '内部确认' });
  expect(up.body.item).toMatchObject({ confirmed_by: 'pm@example.com', basis: '内部确认' });
  expect((await request(srv()).post('/api/capabilities').set('Cookie', cookie).send({ capability_id: 'x', basis: '公开资料', domain: '其他', name: 'x', status: '内部确认' })).status).toBe(400);
  const teams = ((await request(srv()).get('/api/capabilities').set('Cookie', cookie)).body.items as { capability_id: string }[]).filter((c) => c.capability_id === 'team_collab');
  expect(teams).toHaveLength(2);
});

test('同一来源的直接链接和编号均受人工排除限制，删除原文不再凭过期 URL 重现', async () => {
  const db = app.get(ClickHouseService);
  const store = app.get(IntelStore);
  const url = 'https://www.publisher.example/story';
  const at = new Date();
  await app.get(StoreService).upsertMentions([mention({platform:'x', external_id:'hidden-story',title:'案例',text:'案例说明',url,published_at:at})]);
  const ids = ['x:hidden-story','https://publisher.example/story/?src=a','https://public.example/story'];
  const citations = () => store.citations(ids,app.get(AnalyticsService).labeledViewSql());
  expect((await citations()).unresolved).toBe(0);
  await db.insert('label_overrides',[{platform:'x',external_id:'hidden-story',field:'relevant',value:'0',updated_at:new Date()}]);
  const view = await citations();
  expect(view.unresolved).toBe(2);
  expect(view.evidence.map((e) => e.url)).toEqual(['https://public.example/story']);
});

test('反馈账号数由服务端按原始证据重算，不采信库里的旧快照或模型数字', async () => {
  const db = app.get(ClickHouseService);
  const stored = await db.query<{ independent_users: number }>(`SELECT independent_users FROM ${DB}.product_suggestions FINAL`);
  expect(stored[0]?.independent_users).toBe(2);
  // 同一 Reddit 账号改名但 author_id 不变：历史快照仍是 2，读取接口应重算为 1 个反馈账号。
  const at = new Date(Date.now() + 1000);
  await db.insert('mentions', [
    { ...mention({ platform: 'reddit', external_id: 'p1', author: 'seller_a_renamed', author_id: 'reddit-acct-1', title: 'multi shop pain', text: 'switching accounts for every shop is painful', url: 'https://reddit.com/r/Shopee/comments/p1/' }), fetched_at: at },
    { ...mention({ platform: 'reddit', external_id: 'p2', author: 'seller_b_renamed', author_id: 'reddit-acct-1', title: 'same here', text: 'I run 4 shops and re-auth every time', url: 'https://reddit.com/r/Shopee/comments/p2/' }), fetched_at: at },
  ]);
  const list = (await request(srv()).get('/api/suggestions').set('Cookie', cookie)).body.items;
  expect(list[0]).toMatchObject({ feedback_accounts: 1, single_case: true });
  expect(list[0]).not.toHaveProperty('independent_users');
  const detail = (await request(srv()).get('/api/suggestions/' + list[0].suggestion_id).set('Cookie', cookie).expect(200)).body;
  expect(detail.suggestion).toMatchObject({ feedback_accounts: 1, single_case: true });
});
