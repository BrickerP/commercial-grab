// 产品情报的底线规则与出厂基线：纯函数，不连库。
import { CAPABILITY_DOMAINS, CAPABILITY_SOURCE_TYPES, CAPABILITY_STATUSES, POLICY_RISKS, type Capability, type PlatformPolicy } from '@medo-radar/shared';
import { BASELINE_VERIFIED_AT, seedCapabilities, seedPolicies } from '../src/intel/baseline-seed';
import {
  NO_USER_PRAISE, cardDecisionAnnotated, cardStatusError, checkCard, checkProposal, checkSuggestion, feedbackAccounts, feedbackAccountKeys, feedbackAccountStats, findDuplicateCard, titleSimilar,
  type CardDraft, type EvidenceRef, type SuggestionDraft,
} from '../src/intel/rules';

const NOW = new Date('2026-12-10T04:00:00Z');
const ev = (id: string, author: string, source_role: string, url = `https://example.com/${id}`): EvidenceRef => ({ id, url, author, source_role });
const EVIDENCE = new Map([
  ev('reddit:u1', 'alice', 'user'), ev('reddit:u2', 'bob', 'user'), ev('x:u3', 'alice', 'user'), ev('reddit:u1dup', 'Alice', '用户自述'),
  ev('changelog:o1', '', 'official'), ev('feed:m1', 'press', 'media'), ev('x:p1', 'kol', 'promo'), ev('reddit:nolink', 'carol', 'user', ''),
].map((e) => [e.id, e]));
const cardCtx = { evidence: EVIDENCE, capabilities: new Set(['live', 'live_promo']), knownProducts: new Set(['heygen', 'anylive']), now: NOW };
const GAP_FIELDS = { 目标用户: '东南亚 Shopee 代运营机构的直播运营', 问题: '多店铺切换', 'Wizstar 当前能力': '公开资料未观察到多账号', 具体差距: '一个账号只能管一个店', 改法: '直播控制台支持多店铺', 验收标准: '一个账号管理 5 个店铺不切换' };
const gap = (over: Partial<CardDraft> = {}): CardDraft => ({ kind: 'gap', track: 'live_avatar', product: 'anylive', title: '代运营多店铺切换麻烦', evidence_ids: ['reddit:u1', 'reddit:u2'], capability_ids: ['live', 'ghost'], fields: { ...GAP_FIELDS }, ...over });

describe('出厂能力基线与平台政策', () => {
  const caps = seedCapabilities(NOW);
  const pols = seedPolicies(NOW);
  test('条数与主键唯一', () => {
    expect(caps).toHaveLength(61);
    expect(pols).toHaveLength(9);
    expect(new Set(caps.map((c) => `${c.capability_id}|${c.basis}`)).size).toBe(caps.length);
    expect(new Set(pols.map((p) => `${p.platform}|${p.market}|${p.policy_id}`)).size).toBe(pols.length);
  });
  test('字段完整、取值在枚举里、核验日期照抄 PRD', () => {
    for (const c of caps) {
      expect(c).toMatchObject({ basis: '公开资料', verified_at: BASELINE_VERIFIED_AT, confirmed_by: '' });
      expect(c.name && c.statement && c.domain).toBeTruthy();
      expect(CAPABILITY_STATUSES).toContain(c.status);
      expect(CAPABILITY_DOMAINS).toContain(c.domain);
      expect(CAPABILITY_SOURCE_TYPES).toContain(c.source_type);
      if (c.source_url) expect(c.source_url).toMatch(/^https:\/\//);
      // 媒体报道和第三方转述不升级成官方确认
      if (c.source_type === '媒体报道' || c.source_type === '第三方转述') expect(c.status).toBe('公开资料未观察到');
    }
    for (const p of pols) {
      expect(POLICY_RISKS).toContain(p.risk);
      expect(p.statement && p.topic && p.verified_at).toBeTruthy();
      // 没给链接的出处名称记在 note 里
      if (!p.source_url) expect(p.note).toContain('出处');
    }
  });
  test('关键条目：出处冲突、Shopee 站点、平台政策的影响', () => {
    const by = new Map<string, Capability>(caps.map((c) => [c.capability_id, c]));
    expect(by.get('agent')).toMatchObject({ status: '官方确认', conflict: true });
    expect(by.get('agent_promo')).toMatchObject({ status: '官方宣传', conflict: true });
    expect(caps.filter((c) => c.conflict).map((c) => c.capability_id).sort()).toEqual(['agent', 'agent_promo']);
    for (const m of ['tw', 'id', 'th']) expect(by.get(`live_shopee_${m}`)?.status).toBe('官方确认');
    for (const m of ['vn', 'my', 'ph', 'sg']) expect(by.get(`live_shopee_${m}`)?.status).toBe('公开资料未观察到');
    for (const k of ['live_tiktok', 'live_tiktok_shop', 'live_lazada', 'cross_video_character', 'team_collab', 'live_pricing', 'changelog']) expect(by.get(k)?.status).toBe('公开资料未观察到');
    const pol = new Map<string, PlatformPolicy>(pols.map((p) => [`${p.platform}|${p.market}`, p]));
    expect(pol.get('Shopee|TH')?.risk).toBe('需申请');
    expect(pol.get('Shopee|ID')?.risk).toBe('需申请');
    expect(pol.get('Shopee|PH')?.risk).toBe('需申报');
    expect(pol.get('Shopee|TW')?.risk).toBe('公开资料未观察到');
    expect(pol.get('TikTok Shop|US')?.risk).toBe('限制');
    expect(pol.get('TikTok Shop|VN')?.risk).toBe('有条件');
    expect(pol.get('Lazada|*')?.risk).toBe('公开资料未观察到');
  });
});

describe('卡片规则', () => {
  test('合格的差异点：证据只留带链接的，能力只留基线里有的，独立用户数由代码按账号算', () => {
    const r = checkCard(gap({ evidence_ids: ['reddit:u1', 'reddit:u2', 'reddit:nolink', 'made:up', 'changelog:o1'] }), cardCtx);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.evidence_ids).toEqual(['reddit:u1', 'reddit:u2', 'changelog:o1']);
    expect(r.value.capability_ids).toEqual(['live']);
    expect(r.value.fields).toMatchObject({ 去重独立用户数: 2, 单案例标记: false });
  });
  test('缺必填字段、没有可访问链接的丢弃', () => {
    for (const k of ['目标用户', 'Wizstar 当前能力', '具体差距', '改法', '验收标准']) {
      const fields: Record<string, unknown> = { ...GAP_FIELDS, [k]: '  ' };
      expect(checkCard(gap({ fields }), cardCtx)).toEqual({ ok: false, reason: `missing:${k}` });
    }
    expect(checkCard(gap({ evidence_ids: ['reddit:nolink', 'made:up'] }), cardCtx)).toEqual({ ok: false, reason: 'no_link' });
  });
  test('差异点：同一账号多条只算一人，不足 2 人标单案例；只有官方、媒体、推广帖的不收', () => {
    const one = checkCard(gap({ evidence_ids: ['reddit:u1', 'reddit:u1dup', 'feed:m1'] }), cardCtx);
    expect(one.ok && one.value.fields).toMatchObject({ 去重独立用户数: 1, 单案例标记: true });
    expect(checkCard(gap({ evidence_ids: ['changelog:o1', 'feed:m1', 'x:p1'] }), cardCtx)).toEqual({ ok: false, reason: 'no_user_evidence' });
    // 不同平台的同名账号是两个人
    expect(feedbackAccounts([EVIDENCE.get('reddit:u1')!, EVIDENCE.get('x:u3')!])).toBe(2);
  });
  test('可借鉴功能必须有官方证据；没有用户好评写「暂无独立用户正反馈」', () => {
    const fields = { 竞品功能: '多店铺', 官方证据: '官方更新日志', 目标用户: '代运营', 'Wizstar 当前进度': '公开资料未观察到', 具体差距: '无多店铺', 可学点: '店铺分组', 改法: '加店铺分组', 验收标准: '可分组' };
    const base: CardDraft = { kind: 'learnable', track: 'live_avatar', product: 'anylive', title: 'AnyLive 多店铺分组', evidence_ids: ['changelog:o1'], capability_ids: [], fields };
    const ok = checkCard(base, cardCtx);
    expect(ok.ok && ok.value.fields['用户正反馈']).toBe(NO_USER_PRAISE);
    expect(checkCard({ ...base, evidence_ids: ['reddit:u1', 'feed:m1'] }, cardCtx)).toEqual({ ok: false, reason: 'no_official_evidence' });
  });
  test('新兴竞品：名单外、近 30 天上线、六项必填，入选日期按北京时间', () => {
    const fields = { 上线日期: '2026-12-01', 官方来源: 'https://nova.example', '与 Wizstar 重合的业务': '直播', 为什么值得看: '东南亚', 具体早期信号: '三位用户在用', 目前还不知道什么: '定价' };
    const base: CardDraft = { kind: 'newcomer', track: 'live_avatar', product: 'NovaLive', title: 'NovaLive', evidence_ids: ['changelog:o1'], capability_ids: [], fields };
    const ok = checkCard(base, { ...cardCtx, now: new Date('2026-12-10T18:00:00Z') });
    expect(ok.ok && ok.value.fields['入选日期']).toBe('2026-12-11');
    expect(checkCard({ ...base, product: 'HeyGen' }, cardCtx)).toEqual({ ok: false, reason: 'known_product' });
    expect(checkCard({ ...base, fields: { ...fields, 上线日期: '2026-10-01' } }, cardCtx)).toEqual({ ok: false, reason: 'not_recent' });
    expect(checkCard({ ...base, fields: { ...fields, 上线日期: '近期' } }, cardCtx)).toEqual({ ok: false, reason: 'not_recent' });
    expect(checkCard({ ...base, fields: { ...fields, 目前还不知道什么: '' } }, cardCtx)).toEqual({ ok: false, reason: 'missing:目前还不知道什么' });
  });
  test('去重：同类同赛道同竞品标题相近的算同一张；新兴竞品按产品名', () => {
    expect(titleSimilar('AnyLive 代运营多店铺切换麻烦', 'AnyLive：代运营多店铺切换很麻烦')).toBe(true);
    expect(titleSimilar('AnyLive 多店铺切换', 'Synthesia 企业定价')).toBe(false);
    const existing = [{ card_id: 'a', kind: 'gap', track: 'live_avatar', product: 'anylive', title: '代运营多店铺切换麻烦！' }, { card_id: 'n', kind: 'newcomer', track: 'video_gen', product: 'NovaLive', title: 'x' }];
    expect(findDuplicateCard(gap(), existing)?.card_id).toBe('a');
    expect(findDuplicateCard(gap({ track: 'video_gen' }), existing)).toBeUndefined();
    expect(findDuplicateCard(gap({ product: 'heygen' }), existing)).toBeUndefined();
    expect(findDuplicateCard({ kind: 'newcomer', track: 'live_avatar', product: 'novalive', title: '别的标题' }, existing)?.card_id).toBe('n');
  });
  test('状态流转：必须属于这类卡片，忽略与停止关注原因必填', () => {
    expect(cardStatusError('gap', '已采纳', '')).toBeNull();
    expect(cardStatusError('gap', '已收藏', 'x')).toMatch(/状态只能是/);
    expect(cardStatusError('gap', '忽略', ' ')).toMatch(/必须写原因/);
    expect(cardStatusError('narrative', '已收藏', '')).toBeNull();
    expect(cardStatusError('newcomer', '停止关注', '')).toMatch(/必须写原因/);
    expect(cardStatusError('newcomer', '转入扩展监控', '')).toBeNull();
    expect(cardStatusError('bogus', '待评估', '')).toMatch(/未知卡片类型/);
    expect([cardDecisionAnnotated('忽略'), cardDecisionAnnotated('停止关注'), cardDecisionAnnotated('已采纳')]).toEqual([true, true, false]);
  });
});

describe('产品建议规则', () => {
  const caps = new Map([
    ['live', { capability_id: 'live', name: '数字人直播', status: '官方确认' as const }],
    ['live_promo', { capability_id: 'live_promo', name: '24/7 AI 主播', status: '官方宣传' as const }],
  ]);
  const ctx = { evidence: EVIDENCE, capabilities: caps, cards: new Set(['card1']) };
  const s = (over: Partial<SuggestionDraft> = {}): SuggestionDraft => ({
    card_id: 'card1', track: 'live_avatar', title: '直播控制台支持多店铺', change_type: '新增功能', verdict: '未观察到',
    q_user_problem: '代运营管多店', q_evidence: '两位用户', evidence_ids: ['reddit:u1', 'reddit:u2'], q_current: '单店直播', capability_ids: ['live'],
    q_gap: '切店', q_change: '控制台', q_acceptance: '5 店不切换', q_unknown: '多账号公开资料未观察到', ...over,
  });
  test('七个问题都要答', () => {
    expect(checkSuggestion(s(), ctx).ok).toBe(true);
    for (const k of ['q_user_problem', 'q_evidence', 'q_current', 'q_gap', 'q_change', 'q_acceptance', 'q_unknown'] as const) expect(checkSuggestion(s({ [k]: '' }), ctx)).toEqual({ ok: false, reason: `missing:${k}` });
  });
  test('对照结论「已有」不能出新增功能，只能是体验或认知问题', () => {
    expect(checkSuggestion(s({ verdict: '已有' }), ctx)).toEqual({ ok: false, reason: 'existing_as_new_feature' });
    expect(checkSuggestion(s({ verdict: '已有', change_type: '认知问题' }), ctx).ok).toBe(true);
    expect(checkSuggestion(s({ verdict: '都有' }), ctx)).toEqual({ ok: false, reason: 'bad_verdict' });
  });
  test('反馈账号数不足 2 个标单案例，一个用户自述都没有的不收', () => {
    const one = checkSuggestion(s({ evidence_ids: ['reddit:u1', 'reddit:u1dup'] }), ctx);
    expect(one.ok && [one.value.single_case, one.value.feedback_accounts]).toEqual([true, 1]);
    const two = checkSuggestion(s(), ctx);
    expect(two.ok && [two.value.single_case, two.value.feedback_accounts]).toEqual([false, 2]);
    expect(checkSuggestion(s({ evidence_ids: ['changelog:o1', 'x:p1'] }), ctx)).toEqual({ ok: false, reason: 'no_user_evidence' });
  });
  test('模型自带的 users / independent_users / single_case 不决定结果，反馈账号数由引用证据重算', () => {
    const one = checkSuggestion({ ...s({ evidence_ids: ['reddit:u1', 'reddit:u1dup'] }), users: 99, independent_users: 99, single_case: false } as unknown as SuggestionDraft, ctx);
    expect(one.ok && [one.value.feedback_accounts, one.value.single_case]).toEqual([1, true]);
    const two = checkSuggestion({ ...s(), users: 1, independent_users: 1, single_case: true } as unknown as SuggestionDraft, ctx);
    expect(two.ok && [two.value.feedback_accounts, two.value.single_case]).toEqual([2, false]);
  });
  test('能力必须在基线里；引用官方宣传时第七问写明口径', () => {
    expect(checkSuggestion(s({ capability_ids: ['ghost'] }), ctx)).toEqual({ ok: false, reason: 'no_capability' });
    const promo = checkSuggestion(s({ capability_ids: ['live', 'live_promo'] }), ctx);
    expect(promo.ok && promo.value.q_unknown).toContain('「24/7 AI 主播」只有官方宣传口径');
    const written = checkSuggestion(s({ capability_ids: ['live_promo'], q_unknown: '24/7 只是官方宣传' }), ctx);
    expect(written.ok && written.value.q_unknown).toBe('24/7 只是官方宣传');
    // 来源卡片不存在的置空（来源卡片可空）
    const orphan = checkSuggestion(s({ card_id: 'nope' }), ctx);
    expect(orphan.ok && orphan.value.card_id).toBe('');
  });
});

describe('反馈账号数口径', () => {
  const ref = (over: Partial<EvidenceRef>): EvidenceRef => ({ id: 'reddit:r1', url: 'https://example.com/r1', author: 'alice', source_role: 'user', ...over });
  test('平台 + 稳定账号 ID：同一 author_id 改显示名只算一个账号', () => {
    const evs = [
      ref({ id: 'x:1', platform: 'x', author: 'AliceOld', author_id: '42' }),
      ref({ id: 'x:2', platform: 'x', author: 'AliceNew', author_id: '42' }),
      ref({ id: 'x:3', platform: 'x', author: 'aliceold', author_id: '42' }),
    ];
    expect(feedbackAccountKeys(evs)).toEqual(['x:42']);
    expect(feedbackAccounts(evs)).toBe(1);
  });
  test('不同平台同名账号分开计；同一平台没有 author_id 时退回公开 handle，Reddit 帖子和评论共用账号', () => {
    const evs = [
      ref({ id: 'reddit:t3_a', platform: 'reddit', author: 'Seller_A' }),
      ref({ id: 'reddit:t3_b', platform: 'reddit', author: ' seller_a ' }),
      ref({ id: 'reddit_comment:c1', platform: 'reddit_comment', author: 'seller_a' }),
      ref({ id: 'x:1', platform: 'x', author: 'seller_a', author_id: '99' }),
    ];
    expect(feedbackAccountKeys(evs)).toEqual(['reddit:seller_a', 'x:99']);
    expect(feedbackAccounts(evs)).toBe(2);
  });
  test('只计 user / 用户自述；官方、媒体、推广帖和认不出账号的不计', () => {
    const evs = [
      ref({ id: 'reddit:u1', author: 'a', source_role: 'user' }),
      ref({ id: 'reddit:u2', author: 'b', source_role: '用户自述' }),
      ref({ id: 'reddit:o1', author: 'c', source_role: 'official' }),
      ref({ id: 'reddit:m1', author: 'd', source_role: 'media' }),
      ref({ id: 'reddit:p1', author: 'e', source_role: 'promo' }),
      ref({ id: 'reddit:anon', author: '[deleted]', source_role: 'user' }),
      ref({ id: 'reddit:anon2', author: '   ', author_id: 'unknown', source_role: 'user' }),
    ];
    expect(feedbackAccounts(evs)).toBe(2);
  });
  test('同一账号一条证据带 author_id、另一条只有同名 handle 时只计一次', () => {
    const evs = [
      ref({ id: 'reddit:a', platform: 'reddit', author: 'Seller_A', author_id: 'reddit-uid-7' }),
      ref({ id: 'reddit:b', platform: 'reddit', author: 'seller_a', author_id: '' }),
    ];
    expect(feedbackAccountKeys(evs)).toEqual(['reddit:reddit-uid-7']);
  });
  test('只统计本条引用证据，缺失证据不计', () => {
    const refs = new Map([
      ['reddit:u1', ref({ id: 'reddit:u1', author: 'alice' })],
      ['reddit:u2', ref({ id: 'reddit:u2', author: 'alice' })],
      ['reddit:u3', ref({ id: 'reddit:u3', author: 'bob' })],
    ]);
    expect(feedbackAccountStats(['reddit:u1', 'reddit:u2', 'missing'], refs)).toEqual({ feedback_accounts: 1, single_case: true });
    expect(feedbackAccountStats(['reddit:u1', 'reddit:u3'], refs)).toEqual({ feedback_accounts: 2, single_case: false });
    expect(feedbackAccountStats(['missing'], refs)).toEqual({ feedback_accounts: 0, single_case: true });
  });
});

describe('变更建议规则', () => {
  const cap = seedCapabilities(NOW).find((c) => c.capability_id === 'live_pricing')!;
  const pol = seedPolicies(NOW).find((p) => p.market === 'TH')!;
  const ctx = { capabilities: new Map([[cap.capability_id, cap]]), policies: new Map([['Shopee|TH|ai_live', pol]]), pageUrls: new Set(['https://wizstar.com/pricing']), today: '2026-12-11' };
  const capAfter = { ...cap, status: '官方确认', statement: '直播订阅 99 美元/月' };
  test('改已有能力：带现状快照，核验日期补今天', () => {
    const r = checkProposal({ target: 'capability', target_key: 'live_pricing', after: { ...capAfter, verified_at: null }, source_url: 'https://wizstar.com/pricing', excerpt: 'Live $99/mo', reason: '定价页新增直播价格' }, ctx);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.before).toMatchObject({ capability_id: 'live_pricing', status: '公开资料未观察到' });
    expect(r.value.after).toMatchObject({ status: '官方确认', verified_at: '2026-12-11', basis: '公开资料' });
  });
  test('出处不在本轮页面、没有原文片段、和现状一样、模型想标内部确认的都不收', () => {
    const base = { target: 'capability', target_key: 'live_pricing', after: capAfter, source_url: 'https://wizstar.com/pricing', excerpt: 'x', reason: 'y' };
    expect(checkProposal({ ...base, source_url: 'https://elsewhere.com' }, ctx)).toEqual({ ok: false, reason: 'unknown_source' });
    expect(checkProposal({ ...base, excerpt: '' }, ctx)).toEqual({ ok: false, reason: 'missing:excerpt' });
    expect(checkProposal({ ...base, after: cap as unknown as Record<string, unknown> }, ctx)).toEqual({ ok: false, reason: 'no_change' });
    expect(checkProposal({ ...base, after: { ...capAfter, status: '内部确认' } }, ctx)).toEqual({ ok: false, reason: 'bad_status' });
    expect(checkProposal({ ...base, target_key: 'other' }, ctx)).toEqual({ ok: false, reason: 'key_mismatch' });
  });
  test('新增能力 target_key 为空；政策按平台、市场、政策 id 对照', () => {
    const add = checkProposal({ target: 'capability', target_key: '', after: { ...capAfter, capability_id: 'live_shopee_vn_new' }, source_url: 'https://wizstar.com/pricing', excerpt: 'x', reason: 'y' }, ctx);
    expect(add.ok && [add.value.target_key, add.value.before]).toEqual(['', null]);
    const p = checkProposal({ target: 'policy', target_key: 'Shopee|TH|ai_live', after: { ...pol, risk: '允许' }, source_url: 'https://wizstar.com/pricing', excerpt: 'x', reason: 'y' }, ctx);
    expect(p.ok && p.value.before).toMatchObject({ risk: '需申请' });
    expect(checkProposal({ target: 'policy', target_key: '', after: { ...pol, risk: '随便' }, source_url: 'https://wizstar.com/pricing', excerpt: 'x', reason: 'y' }, ctx)).toEqual({ ok: false, reason: 'bad_after' });
  });
});
