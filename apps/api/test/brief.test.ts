// 每日简报在成员权限内交付，历史档案不能绕过联系核验。
import type { TestingModule } from '@nestjs/testing';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { DigestService } from '../src/digest/digest.service';
import { EFFORT_MID } from '../src/llm/llm.service';
import { StoreService } from '../src/mentions/store.service';
import { RULE_RELEASE_NOISE_MODEL } from '../src/labeling/labeling.service';
import { label, labelRow, mention } from '../src/mentions/types';
import { FakeLlm, coreModule } from './helpers';

let mod: TestingModule;
let digest: DigestService, db: ClickHouseService;
let reply: Record<string, unknown>[] = [];
const llm = new FakeLlm(() => reply.shift() ?? { highlights: [], sections: {}, markdown: '' });
const at = (s: string) => new Date(s);
const lead = (lead_id: string, o: Record<string, unknown>) => ({ lead_id, kind: 'company', user_type: 'b2b', name: `名 ${lead_id}`, country: 'US', track: 'live_commerce', queue: 'priority', reason: `理由 ${lead_id}`,
  status: '待跟进', merged_into: '', suppressed: 0, reachability: '中', contact_permission: '商务联系', profile_urls: [], first_seen: at('2026-12-13T05:00:00Z'), last_signal_at: at('2026-12-13T05:00:00Z'),
  judged_at: at('2026-12-13T05:00:00Z'), updated_at: at('2026-12-13T05:00:00Z'), ...o });

beforeAll(async () => {
  mod = await coreModule('radar_test_brief', llm);
  digest = mod.get(DigestService); db = mod.get(ClickHouseService);
  // 2026-12-14 的窗口：北京时间 12-13 09:00 ～ 12-14 09:00，即 UTC 12-13 01:00 ～ 12-14 01:00
  await db.insert('leads', [
    lead('A', {}),
    lead('NoUrl', {}),                                                                                   // 没有原文链接，不进
    lead('Ind', { kind: 'person', user_type: 'individual', queue: 'none', contact_permission: '公开回复', profile_urls: ['https://x.com/ind'] }),
    lead('Watch', { kind: 'person', user_type: 'individual', queue: 'none', contact_permission: '仅观察', profile_urls: ['https://x.com/watch'] }),
    lead('Old', { judged_at: at('2026-12-12T05:00:00Z') }),
  ]);
  await db.insert('lead_evidence', [
    { lead_id: 'A', kind: '帖子', url: 'https://a.example/post', url_hash: 'ha', irrelevant: 0, updated_at: at('2026-12-13T05:00:00Z') },
    { lead_id: 'Old', kind: '帖子', url: 'https://old.example/post', url_hash: 'ho', irrelevant: 0, updated_at: at('2026-12-12T05:00:00Z') },
  ]);
  await db.insert('product_suggestions', [{ suggestion_id: 'S1', track: 'live_commerce', title: '多语种口播', q_user_problem: '跨境商家要多语种', evidence_ids: ['x:m1'], status: '待评审', created_at: at('2026-12-13T06:00:00Z'), updated_at: at('2026-12-13T06:00:00Z') }]);
  await db.insert('intel_cards', [
    { card_id: 'C1', kind: 'narrative', track: 'live_commerce', product: 'heygen', title: '叙事', fields: JSON.stringify({ 为什么值得看: '对手在讲成本' }), evidence_ids: ['https://c.example/1'], status: '待评估', created_at: at('2026-12-13T06:00:00Z'), updated_at: at('2026-12-13T06:00:00Z') },
    { card_id: 'C2', kind: 'newcomer', track: 'live_commerce', product: 'newco', title: '新对手', fields: '{}', evidence_ids: ['lead_evidence:ha'], status: '待评估', created_at: at('2026-12-13T06:00:00Z'), updated_at: at('2026-12-13T06:00:00Z') },
  ]);
  const store = mod.get(StoreService);
  await store.upsertMentions([
    mention({ platform: 'x', external_id: 'm1', text: 'need multilingual avatars', url: 'https://x.com/u/status/m1', published_at: at('2026-12-13T03:00:00Z') }),
    mention({ platform: 'x', external_id: 'wz1', author:'private-author', text: 'tried Wizstar for live, user@private.example +1 212 555 0000 @case_handle', url: 'https://x.com/u/status/wz1', published_at: at('2026-12-13T03:00:00Z') }),
    mention({ platform: 'x', external_id: 'wz-off', text: 'Wizstar official post', url: 'https://x.com/wizstar/status/1', published_at: at('2026-12-13T03:00:00Z') }),
  ]);
  const lab = (id: string, source_role: string) => label({ platform: 'x', external_id: id, relevant: true, useful: true, brand: 'other', signal_type: '提及 Wizstar', summary_zh: `提及 ${id}`, source_role, model: 'm', prompt_version: 'v' });
  await store.upsertLabels([lab('wz1', 'user'), lab('wz-off', 'official')]);
});
afterAll(async () => { await mod.close(); });

test('只有核验项目可以进入日报。旧档案、模型虚构的客户和链接都不可越过准入', async () => {
  reply = [{
    highlights: [
      { title: '直接联系', body: 'https://fake.example', ref_type: 'lead', ref_id: 'A' },
      { title: '多语口播', body: '确认哪种语言修改最慢', ref_type: 'suggestion', ref_id: 'S1' },
      { title: '新对手', body: '', ref_type: 'card', ref_id: 'C2' },
    ],
    sections: { suggestions: [{ title: '多语口播', body: '请看 https://fake.example', ref_type:'suggestion',ref_id:'S1' }] },
    markdown: 'https://fake.example',
  }];
  const out = await digest.build('2026-12-14', 'tester');
  expect(out).toMatchObject({ highlights: 1, items: { contacts: 0, suggestions: 1, narratives: 1, newcomers: 1, wizstar_mentions: 1 } });
  expect(llm.calls.map((c) => [c.opts.task, c.opts.thinking])).toEqual([['digest', EFFORT_MID]]);
  expect(llm.calls[0].system).toContain('每日简报');
  const input = JSON.parse(llm.calls[0].user) as { sections: Record<string, { ref_id: string }[]> };
  expect(llm.calls[0].user).not.toMatch(/private-author|private\.example|case_handle|555 0000|https?:\/\//);
  const ids = Object.fromEntries(Object.entries(input.sections).map(([s, xs]) => [s, xs.map((x) => x.ref_id)]));
  expect(ids).toEqual({ suggestions: ['S1'], narratives: ['C1'], newcomers: ['C2'], wizstar_mentions: ['x:wz1'] });
  const b = (await digest.briefOf('2026-12-14'))!;
  expect(b.sections.suggestions[0].urls).toEqual(['https://x.com/u/status/m1']);
  expect(b.sections.narratives[0].urls).toEqual(['https://c.example/1']);
  expect(b.sections.newcomers[0].urls).toEqual(['https://a.example/post']);
  expect(b.sections.wizstar_mentions[0].urls).toEqual(['https://x.com/u/status/wz1']);
  expect(b.markdown).not.toMatch(/private-author|private\.example|case_handle|555 0000/);
  expect(b.highlights).toEqual([{ title: '多语口播', body:'确认哪种语言修改最慢', ref_type:'suggestion', ref_id:'S1', urls:['https://x.com/u/status/m1'] }]);
  expect(b.markdown).not.toMatch(/fake.example|直接联系|名 Ind/);
  expect(b.markdown.match(/https:\/\/x.com\/u\/status\/m1/g)).toHaveLength(1);
  expect(b.judged_by).toBe('fake');
  expect(await digest.briefOf('2026-12-13')).toBeNull();
});

test('报过的条目不再出现；窗口里没有新东西时不调模型，分区全空，正文写明没有新动态', async () => {
  // A 在下一个窗口里被重判，不算新进
  await db.insert('leads', [lead('A', { judged_at: at('2026-12-14T05:00:00Z'), updated_at: at('2026-12-14T05:00:00Z') })]);
  const n = llm.calls.length;
  const out = await digest.build('2026-12-15');
  expect(out).toMatchObject({ highlights: 0, note: '窗口里没有新内容，未调模型' });
  expect(llm.calls.length).toBe(n);
  const b = (await digest.briefOf('2026-12-15'))!;
  expect(Object.values(b.sections).every((xs) => xs.length === 0)).toBe(true);
  expect(b.markdown).toContain('今天没有新动态。');
  expect(b.date).toBe('2026-12-15');
});

test('外部提及服从人工改判，不收入官方、无关、已删除及无链接的原文', async () => {
  const store = mod.get(StoreService);
  const day = at('2026-11-21T03:00:00Z');
  const ids = ['official','irrelevant','removed','no-url','restored','self-promo','quoted','advert','sponsor'];
  await store.upsertMentions(ids.map((external_id) => mention({
    platform:'x',external_id,published_at:day,text:external_id === 'removed' ? '[removed]' : 'original ' + external_id,
    url:external_id === 'no-url' ? '' : 'https://x.com/source/status/' + external_id,
  })));
  await store.upsertLabels(ids.map((external_id) => label({
    platform:'x',external_id,signal_type:'提及 Wizstar',
    source_role:external_id === 'restored' ? 'official' : external_id === 'advert' ? 'ads' : external_id === 'sponsor' ? 'promo' : 'user',
    summary_zh: ['self-promo','restored'].includes(external_id) ? 'Wizstar 官方频道发布新功能' :
      external_id === 'quoted' ? '一位用户评论 Wizstar 官方频道发布的功能' : '推广活动',
    relevant:true,useful:true,model:'m',prompt_version:'test',
  })));
  await db.insert('label_overrides',[
    {external_id:'official',field:'source_role',value:'official'},
    {external_id:'irrelevant',field:'relevant',value:'0'},
    {external_id:'restored',field:'source_role',value:'user'},
  ].map((r) => ({...r,platform:'x',updated_by:'test',updated_at:new Date()})));
  const b = await digest.input('2026-11-22');
  expect(b.sections.wizstar_mentions.map((m) => m.ref_id).sort()).toEqual(['x:quoted','x:restored','x:sponsor']);
  expect(b.sections.wizstar_mentions.find((m) => m.ref_id === 'x:sponsor')?.facts.source_role).toBe('推广帖');
});

test('外部提及排除规则行；合法含“规则”的模型摘要不被当作内部规则误伤', async () => {
  const store = mod.get(StoreService);
  const day = at('2026-11-20T03:00:00Z');
  const ruleReason = '规则：预发布或子包版本，不进情报';
  await store.upsertMentions([
    mention({ platform: 'x', external_id: 'rule-noise', published_at: day, text: 'nightly internal build', url: 'https://x.com/source/status/rule-noise' }),
    mention({ platform: 'x', external_id: 'rules-post', published_at: day, text: '平台规则变化后怎么用 Wizstar', url: 'https://x.com/source/status/rules-post' }),
  ]);
  await store.upsertLabels([label({ platform: 'x', external_id: 'rules-post', signal_type: '提及 Wizstar', source_role: 'user',
    summary_zh: '规则：一位用户讨论平台规则变化对 Wizstar 使用的影响', relevant: true, useful: true, model: 'm', prompt_version: 'test' })]);
  // 历史规则行可能把理由留在 summary_zh，读取时既不能进入外部提及，也不能把这段理由当摘要。
  const historical = { ...labelRow(label({ platform: 'x', external_id: 'rule-noise', signal_type: '提及 Wizstar', source_role: 'user',
    relevant: true, useful: false, model: RULE_RELEASE_NOISE_MODEL, prompt_version: 'test' })), summary_zh: ruleReason, judged_at: new Date() };
  await db.insert('labels', [historical]);
  const b = await digest.input('2026-11-21');
  expect(b.sections.wizstar_mentions.map((m) => m.ref_id)).toEqual(['x:rules-post']);
  expect(b.sections.wizstar_mentions[0].summary).toBe('规则：一位用户讨论平台规则变化对 Wizstar 使用的影响');
  expect(JSON.stringify(b.sections.wizstar_mentions)).not.toContain(ruleReason);
});
