// 证据摘要与重点依据边界：规则标签理由只做内部审计，读取投影不返回、不伪造摘要，合法原文含“规则”不被误伤。
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { EVIDENCE_SUMMARY_STATUSES, type EvidenceItem } from '@medo-radar/shared';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { blankLead } from '../src/leads/lead-judge.service';
import { urlHash } from '../src/leads/lead-rules';
import { LeadStore } from '../src/leads/lead.store';
import { RULE_MISSING_MODEL, RULE_MODEL, RULE_RELEASE_NOISE_MODEL, rulePrefilter } from '../src/labeling/labeling.service';
import { StoreService } from '../src/mentions/store.service';
import { label, labelRow, mention } from '../src/mentions/types';
import { RequestLogService } from '../src/open-api/request-log.service';
import { V1Service } from '../src/open-api/v1.service';
import { apiApp, FakeLlm, login } from './helpers';

const DB = 'radar_test_evidence_summary';
const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const stamp = (minutes: number) => at(minutes).toISOString().slice(0, 23).replace('T', ' ');
const NO_TERM_REASON = '规则：正文不含任何产品或领域词';
const RELEASE_REASON = '规则：预发布或子包版本，不进情报';
const MISSING_REASON = '模型未返回该条';
const LEGACY_WRITE_REASON = '规则：旧写法也必须隔离';
const MODEL_SUMMARY = '规则：创作者讨论平台新规对分成的影响';
const INTERNAL_REASONS = [NO_TERM_REASON, RELEASE_REASON, MISSING_REASON, LEGACY_WRITE_REASON];

let app: INestApplication;
let db: ClickHouseService;
let cookie = '';
let apiKey = '';
let manualId = '';
const server = () => app.getHttpServer();
const evidence = async (query: Record<string, string | number> = {}): Promise<EvidenceItem[]> =>
  (await request(server()).get('/api/evidence').query(query).set('Cookie', cookie).expect(200)).body.items;
const rejectInternalReasons = (body: unknown) => {
  const text = JSON.stringify(body);
  for (const reason of INTERNAL_REASONS) expect(text).not.toContain(reason);
};

beforeAll(async () => {
  app = await apiApp(DB, new FakeLlm(() => ({})));
  app.get(V1Service).settleSeconds = 0;
  db = app.get(ClickHouseService);
  cookie = await login(app);
  const store = app.get(StoreService), leads = app.get(LeadStore);
  const rulesUrl = 'https://www.reddit.com/r/fixture/comments/rules-post/';
  const histUrl = 'https://www.reddit.com/r/fixture/comments/hist-rule/';
  const manualUrl = 'https://fixture.example.org/dossier-source';
  await store.upsertMentions([
    mention({ platform: 'reddit', external_id: 'rules-post', title: '平台规则更新：创作者分成怎么算', text: '新规则对直播带货的影响，大家怎么看？', url: rulesUrl, published_at: at(10) }),
    mention({ platform: 'reddit', external_id: 'model-empty', title: '模型空摘要样本', text: '原始帖子仍在，但模型没有给出摘要', url: 'https://www.reddit.com/r/fixture/comments/model-empty/', published_at: at(15) }),
    mention({ platform: 'reddit', external_id: 'hist-rule', title: '猫猫日常分享', text: '今天去公园拍了猫的照片，没有讨论任何产品', url: histUrl, published_at: at(20) }),
    mention({ platform: 'changelog', external_id: 'hist-release-noise', title: 'nightly build 20261217', text: 'internal prerelease build notes', url: 'https://fixture.example.org/changelog/nightly', published_at: at(25) }),
    mention({ platform: 'x', external_id: 'hist-missing', title: '模型漏判样本', text: '这条帖子模型没有返回标签', url: 'https://x.com/fixture/status/hist-missing', published_at: at(30) }),
    mention({ platform: 'reddit', external_id: 'new-rule', title: '周末做饭', text: '分享一道家常菜谱', url: 'https://www.reddit.com/r/fixture/comments/new-rule/', published_at: at(35) }),
    mention({ platform: 'reddit', external_id: 'legacy-shape', title: '旧写入形状样本', text: '这条原始帖子只用于验证写入口径', url: 'https://www.reddit.com/r/fixture/comments/legacy-shape/', published_at: at(40) }),
    mention({ platform: 'web', external_id: 'unlabeled', title: '尚未打标的公开原文', text: '没有标签的原文不能伪造摘要', url: 'https://fixture.example.org/unlabeled', published_at: at(45) }),
  ]);
  // 模拟库里已有的历史规则行：直接写原始 labels 行，summary_zh 仍是当年的规则理由，验证读取不改历史审计。
  const legacy = (platform: string, id: string, model: string, reason: string, extra: Record<string, unknown>) => ({
    ...labelRow(label({ platform, external_id: id, model, prompt_version: 'enrich_v4', ...extra })), summary_zh: reason, judged_at: new Date(),
  });
  await db.insert('labels', [
    legacy('reddit', 'hist-rule', RULE_MODEL, NO_TERM_REASON, { relevant: false, useful: false, brand: 'other' }),
    legacy('changelog', 'hist-release-noise', RULE_RELEASE_NOISE_MODEL, RELEASE_REASON, { relevant: true, useful: false, brand: 'heygen' }),
    legacy('x', 'hist-missing', RULE_MISSING_MODEL, MISSING_REASON, { relevant: false, useful: false, brand: 'other' }),
  ]);
  await store.upsertLabels([
    label({ platform: 'reddit', external_id: 'rules-post', relevant: true, useful: true, brand: 'fixture', products: ['fixture'], sentiment: 'neutral', signal_type: '用户卡点', topic: '平台规则变化', source_role: 'user', summary_zh: MODEL_SUMMARY, model: 'fixture-model', prompt_version: 'enrich_test', impact: 5, module: '定价与套餐' }),
    label({ platform: 'reddit', external_id: 'model-empty', relevant: true, useful: true, brand: 'fixture', products: ['fixture'], sentiment: 'neutral', signal_type: '用户卡点', source_role: 'user', summary_zh: '', model: 'fixture-model', prompt_version: 'enrich_test', impact: 4, module: '其他' }),
  ]);
  const [kept, generated] = rulePrefilter([{ platform: 'reddit', external_id: 'new-rule', title: '周末做饭', text: '分享一道家常菜谱', brand_hint: '' }], ['lovable', 'heygen']);
  expect(kept).toEqual([]);
  expect(generated).toHaveLength(1);
  expect(generated[0]).toMatchObject({ summary_zh: '', rule_reason: NO_TERM_REASON, model: RULE_MODEL });
  await store.upsertLabels(generated);
  // 旧调用形状即使仍把理由塞进 summary_zh，持久化层也必须转存到内部审计列，不能落成读者摘要。
  await store.upsertLabels([label({ platform: 'reddit', external_id: 'legacy-shape', model: RULE_MODEL, summary_zh: LEGACY_WRITE_REASON })]);
  await leads.saveLeads([{ ...blankLead('keep', stamp(50)), name: '证据边界样本工作室', last_signal_at: stamp(20) }]);
  await leads.saveEvidence([
    { lead_id: 'keep', url: histUrl, url_hash: urlHash(histUrl), mention_id: 'reddit:hist-rule', excerpt: '', observed_at: stamp(20), updated_at: stamp(20), kind: '帖子', signal: '需求', source_label: '用户自述', title: '', language: 'zh', added_by: '', irrelevant: false },
    { lead_id: 'keep', url: manualUrl, url_hash: urlHash(manualUrl), mention_id: '', excerpt: '档案里的原文摘录，不是模型摘要', observed_at: stamp(5), updated_at: stamp(5), kind: '官网', signal: '需求', source_label: '官方', title: '档案补充资料', language: 'zh', added_by: 'admin@example.com', irrelevant: false },
  ]);
  manualId = 'keep:' + urlHash(manualUrl);
  // 即使规则行仍挂在有效档案上，甚至被人工改成相关且有用，也不能进入重点依据。
  await db.insert('label_overrides', ['relevant', 'useful'].map((field) => ({ platform: 'reddit', external_id: 'hist-rule', field, value: '1', updated_by: 'admin@example.com', updated_at: new Date() })));
  const issued = await request(server()).post('/api/admin/api-keys').set('Cookie', cookie).send({ name: 'evidence-summary-contract', owner: 'test' });
  expect(issued.status).toBe(201);
  apiKey = String(issued.body.key);
});
afterAll(async () => {
  await app.get(RequestLogService).flush();
  await db.command(`DROP DATABASE IF EXISTS ${DB}`);
  await app.close();
});

test('新规则标签把理由写进内部审计列，summary_zh 为空；历史规则行原样留在 labels 表', async () => {
  const rows = await db.query<{ external_id: string; model: string; summary_zh: string; rule_reason: string }>(`SELECT external_id, model, summary_zh, rule_reason FROM ${DB}.labels FINAL ORDER BY external_id`);
  const byId = new Map(rows.map((row) => [row.external_id, row]));
  expect(byId.get('hist-rule')).toMatchObject({ model: RULE_MODEL, summary_zh: NO_TERM_REASON, rule_reason: '' });
  expect(byId.get('hist-release-noise')).toMatchObject({ model: RULE_RELEASE_NOISE_MODEL, summary_zh: RELEASE_REASON, rule_reason: '' });
  expect(byId.get('hist-missing')).toMatchObject({ model: RULE_MISSING_MODEL, summary_zh: MISSING_REASON, rule_reason: '' });
  expect(byId.get('new-rule')).toMatchObject({ model: RULE_MODEL, summary_zh: '', rule_reason: NO_TERM_REASON });
  expect(byId.get('legacy-shape')).toMatchObject({ model: RULE_MODEL, summary_zh: '', rule_reason: LEGACY_WRITE_REASON });
  expect(byId.get('rules-post')).toMatchObject({ summary_zh: MODEL_SUMMARY, rule_reason: '' });
  expect(byId.get('model-empty')).toMatchObject({ summary_zh: '', rule_reason: '' });
});

test('证据投影区分模型摘要、模型空摘要、内部规则、未打标与仅原文；合法含“规则”的帖子保留模型摘要', async () => {
  const all = await evidence({ mode: 'all' });
  expect(all).toHaveLength(9);
  rejectInternalReasons(all);
  const byId = new Map(all.map((item) => [item.id, item]));
  expect(byId.get('reddit:rules-post')).toMatchObject({ summary: MODEL_SUMMARY, summary_status: 'model', title: '平台规则更新：创作者分成怎么算' });
  expect(byId.get('reddit:model-empty')).toMatchObject({ summary: '', summary_status: 'model_empty', title: '模型空摘要样本', excerpt: '原始帖子仍在，但模型没有给出摘要' });
  expect(byId.get('reddit:hist-rule')).toMatchObject({ summary: '', summary_status: 'rule_internal', title: '猫猫日常分享', excerpt: '今天去公园拍了猫的照片，没有讨论任何产品', relevant: true, useful: true });
  expect(byId.get('changelog:hist-release-noise')).toMatchObject({ summary: '', summary_status: 'rule_internal', title: 'nightly build 20261217' });
  expect(byId.get('x:hist-missing')).toMatchObject({ summary: '', summary_status: 'rule_internal', title: '模型漏判样本' });
  expect(byId.get('reddit:new-rule')).toMatchObject({ summary: '', summary_status: 'rule_internal', title: '周末做饭' });
  expect(byId.get('reddit:legacy-shape')).toMatchObject({ summary: '', summary_status: 'rule_internal', title: '旧写入形状样本' });
  expect(byId.get('web:unlabeled')).toMatchObject({ summary: '', summary_status: 'unlabeled', judged: false, title: '尚未打标的公开原文' });
  expect(byId.get(manualId)).toMatchObject({ origin: 'lead_evidence', summary: '', summary_status: 'source_only', title: '档案补充资料', excerpt: '档案里的原文摘录，不是模型摘要' });
  const searchable = await evidence({ mode: 'all', q: '规则' });
  expect(searchable.map((item) => item.id)).toEqual(['reddit:rules-post']);
  expect(searchable[0]).toMatchObject({ summary: MODEL_SUMMARY, summary_status: 'model' });
  expect(await evidence({ mode: 'all', q: '领域词' })).toEqual([]);
  expect(await evidence({ mode: 'all', q: '旧写法' })).toEqual([]);
  const feed = await request(server()).get('/api/mentions').query({ relevant_only: '0', days: 7, limit: 200 }).set('Cookie', cookie).expect(200);
  rejectInternalReasons(feed.body);
  const feedById = new Map((feed.body.items as { platform: string; external_id: string; summary_zh: string }[]).map((item) => [`${item.platform}:${item.external_id}`, item]));
  expect(feedById.get('reddit:rules-post')).toMatchObject({ summary_zh: MODEL_SUMMARY });
  expect(feedById.get('reddit:model-empty')).toMatchObject({ summary_zh: '' });
  expect(feedById.get('reddit:hist-rule')).toMatchObject({ summary_zh: '' });
  expect(feedById.get('x:hist-missing')).toMatchObject({ summary_zh: '' });
});

test('重点依据排除历史规则行与规则写入行，不因档案关联、相关有用标记或行数占位进入；模型空摘要和仅原文证据不补造摘要', async () => {
  const featured = await evidence({ mode: 'featured' });
  expect(featured.map((item) => item.id)).toEqual([manualId, 'reddit:rules-post', 'reddit:model-empty']);
  rejectInternalReasons(featured);
  const byId = new Map(featured.map((item) => [item.id, item]));
  expect(byId.get(manualId)).toMatchObject({ summary: '', summary_status: 'source_only' });
  expect(byId.get('reddit:model-empty')).toMatchObject({ summary: '', summary_status: 'model_empty' });
  expect(byId.get('reddit:rules-post')).toMatchObject({ summary: MODEL_SUMMARY, summary_status: 'model' });
  // 规则行仍可作为外部原文在 useful 范围核对，但永远只以 rule_internal 空摘要返回，不能冒充重点依据或模型摘要。
  const useful = await evidence({ mode: 'useful' });
  expect(useful.map((item) => item.id).sort()).toEqual(['reddit:hist-rule', 'reddit:model-empty', 'reddit:rules-post'].sort());
  expect(useful.find((item) => item.id === 'reddit:hist-rule')).toMatchObject({ summary: '', summary_status: 'rule_internal' });
  rejectInternalReasons(useful);
});

test('/v1 的 items、changes、单条读取只返回模型摘要或显式缺失语义，不泄漏规则理由；OpenAPI 同步 summary_status', async () => {
  const auth = (url: string) => request(server()).get(url).set('X-API-Key', apiKey);
  const listed = await auth('/v1/items?useful=false&days=30&limit=100').expect(200);
  rejectInternalReasons(listed.body);
  const items = listed.body.data as { id: string; summary: string; summary_status: string }[];
  const byId = new Map(items.map((item) => [item.id, item]));
  expect([...byId.keys()].sort()).toEqual(['changelog:hist-release-noise', 'reddit:hist-rule', 'reddit:legacy-shape', 'reddit:model-empty', 'reddit:new-rule', 'reddit:rules-post', 'x:hist-missing'].sort());
  for (const id of ['reddit:hist-rule', 'changelog:hist-release-noise', 'x:hist-missing', 'reddit:new-rule', 'reddit:legacy-shape']) {
    expect(byId.get(id)).toMatchObject({ summary: '', summary_status: 'rule_internal' });
  }
  expect(byId.get('reddit:model-empty')).toMatchObject({ summary: '', summary_status: 'model_empty' });
  expect(byId.get('reddit:rules-post')).toMatchObject({ summary: MODEL_SUMMARY, summary_status: 'model' });
  const changes = await auth(`/v1/items/changes?limit=200&since=${encodeURIComponent(at(10).toISOString())}`).expect(200);
  rejectInternalReasons(changes.body);
  const changed = new Map((changes.body.data as { id: string; summary: string; summary_status: string }[]).map((item) => [item.id, item]));
  expect(changed.get('reddit:hist-rule')).toMatchObject({ summary: '', summary_status: 'rule_internal' });
  expect(changed.get('reddit:new-rule')).toMatchObject({ summary: '', summary_status: 'rule_internal' });
  expect(changed.get('reddit:model-empty')).toMatchObject({ summary: '', summary_status: 'model_empty' });
  expect(changed.get('reddit:rules-post')).toMatchObject({ summary: MODEL_SUMMARY, summary_status: 'model' });
  const one = await auth('/v1/items/reddit/hist-rule').expect(200);
  rejectInternalReasons(one.body);
  expect(one.body.data).toMatchObject({ id: 'reddit:hist-rule', summary: '', summary_status: 'rule_internal' });
  const spec = await auth('/v1/openapi.json').expect(200);
  expect(spec.body.components.schemas.Item.properties.summary_status.enum).toEqual([...EVIDENCE_SUMMARY_STATUSES]);
  expect(spec.body.components.schemas.Item.properties.summary.description).toContain('不返回规则理由');
});
