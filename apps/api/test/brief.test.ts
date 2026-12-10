// 每日简报生成：按窗口取六类素材、重活档写、清理后存 briefs；窗口里没东西不调模型；报过的条目不再出现。
import type { TestingModule } from '@nestjs/testing';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { DigestService } from '../src/digest/digest.service';
import { EFFORT_MID } from '../src/llm/llm.service';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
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
    mention({ platform: 'x', external_id: 'wz1', text: 'tried Wizstar for live', url: 'https://x.com/u/status/wz1', published_at: at('2026-12-13T03:00:00Z') }),
    mention({ platform: 'x', external_id: 'wz-off', text: 'Wizstar official post', url: 'https://x.com/wizstar/status/1', published_at: at('2026-12-13T03:00:00Z') }),
  ]);
  const lab = (id: string, source_role: string) => label({ platform: 'x', external_id: id, relevant: true, useful: true, brand: 'other', signal_type: '提及 Wizstar', summary_zh: `提及 ${id}`, source_role, model: 'm', prompt_version: 'v' });
  await store.upsertLabels([lab('wz1', 'user'), lab('wz-off', 'official')]);
});
afterAll(async () => { await mod.close(); });

test('按窗口取六类素材；重活档写，正文为空时关思考重来；要点不引用新兴竞品；编的链接去掉；存成当天的简报', async () => {
  reply = [
    { highlights: [], sections: {}, markdown: '' },
    {
      highlights: [{ title: 'Acme 要主播', body: '马上联系', ref_type: 'lead', ref_id: 'A' }, { title: '新对手', body: '', ref_type: 'card', ref_id: 'C2' }],
      sections: { b2b_leads: [{ title: 'Acme 要主播', body: '马上联系', ref_type: 'lead', ref_id: 'A' }] },
      markdown: '# 日报\n\n- [Acme](https://a.example/post) 与 [编的](https://fake.example/x)',
    },
  ];
  const out = await digest.build('2026-12-14', 'tester');
  expect(out).toMatchObject({ date: '2026-12-14', highlights: 1, removed_links: 1, items: { b2b_leads: 1, suggestions: 1, individuals: 1, narratives: 1, newcomers: 1, wizstar_mentions: 1 } });
  expect(llm.calls.map((c) => [c.opts.task, c.opts.thinking])).toEqual([['digest', EFFORT_MID], ['digest', 'off']]);
  expect(llm.calls[0].system).toContain('每日简报');
  const input = JSON.parse(llm.calls[0].user) as { sections: Record<string, { ref_id: string; urls: string[] }[]> };
  const ids = Object.fromEntries(Object.entries(input.sections).map(([s, xs]) => [s, xs.map((x) => x.ref_id)]));
  expect(ids).toEqual({ b2b_leads: ['A'], suggestions: ['S1'], individuals: ['Ind'], narratives: ['C1'], newcomers: ['C2'], wizstar_mentions: ['x:wz1'] });
  // 证据 id 的三种写法都换成原文链接
  expect(input.sections.suggestions[0].urls).toEqual(['https://x.com/u/status/m1']);
  expect(input.sections.narratives[0].urls).toEqual(['https://c.example/1']);
  expect(input.sections.newcomers[0].urls).toEqual(['https://a.example/post']);

  const b = (await digest.briefOf('2026-12-14'))!;
  expect(b.highlights).toEqual([{ title: 'Acme 要主播', body: '马上联系', ref_type: 'lead', ref_id: 'A', urls: ['https://a.example/post'] }]);
  expect(b.sections.individuals).toEqual([{ title: '名 Ind', body: '理由 Ind', ref_type: 'lead', ref_id: 'Ind', urls: ['https://x.com/ind'] }]);
  expect(b.markdown).toBe('# 日报\n\n- [Acme](https://a.example/post) 与 编的');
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
  expect((await digest.latestBrief())?.date).toBe('2026-12-15');
});
