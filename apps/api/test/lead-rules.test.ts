// 线索底线规则：意向降级、队列、草稿条件、锁定字段、屏蔽丢弃、合并键、联系方式、支持状态与排序。纯函数，不连库。
import { needsDraft, queueOf, type Lead } from '@medo-radar/shared';
import {
  applyFloor, compareLeads, computePolicyRisk, computeSupport, draftChannelFor, isSuppressed, keepLocked, mergeKeys, normDomain, normName, normalizeUrl, planMerges,
  sanitizeContacts, similarName, suppressSetOf, urlHash,
} from '../src/leads/lead-rules';
import { blankLead } from '../src/leads/lead-judge.service';

const lead = (p: Partial<Lead>): Lead => ({ ...blankLead(p.lead_id ?? 'ld_x', '2026-12-01 00:00:00.000'), ...p });
const ev = (signal: string, kind = '帖子', irrelevant = false) => ({ signal, kind, irrelevant });

describe('评分底线', () => {
  const high = { user_type: 'b2b', fit: '高', intent: '高', reachability: '高', locked_fields: [] as string[] } as const;
  it('意向判高必须有意向证据，否则降为中、进待培育池', () => {
    expect(applyFloor(high, [ev('招聘')])).toMatchObject({ intent: '中', queue: 'nurture' });
    expect(applyFloor(high, [ev('采购意向', '招聘')]).queue).toBe('nurture');
    expect(applyFloor(high, [ev('招聘'), ev('需求')]).queue).toBe('priority');
    expect(applyFloor(high, [ev('画像匹配')])).toMatchObject({ intent: '中', queue: 'nurture' });
    expect(applyFloor(high, [])).toMatchObject({ intent: '中', queue: 'nurture' });
  });
  it('个人资料、主页和被标无关的证据不算意向证据', () => {
    expect(applyFloor(high, [ev('需求', 'LinkedIn 资料'), ev('痛点', '社媒主页')]).intent).toBe('中');
    expect(applyFloor(high, [ev('采购意向', '采购', true)]).intent).toBe('中');
    expect(applyFloor(high, [ev('采购意向', '采购')]).intent).toBe('高');
  });
  it('人工锁定的意向不降级', () => {
    expect(applyFloor({ ...high, locked_fields: ['intent'] }, [])).toMatchObject({ intent: '高', queue: 'priority' });
  });
  it('队列：三项都高进优先，画像高进培育，其余不推', () => {
    expect(queueOf({ user_type: 'b2b', fit: '高', intent: '高', reachability: '高' })).toBe('priority');
    expect(queueOf({ user_type: 'b2b', fit: '高', intent: '低', reachability: '高' })).toBe('nurture');
    expect(queueOf({ user_type: 'b2b', fit: '中', intent: '高', reachability: '高' })).toBe('none');
  });
});

describe('草稿条件与渠道', () => {
  it('B 端进优先或培育、个人可建联性不低才写；仅观察不写', () => {
    expect(needsDraft({ user_type: 'b2b', queue: 'priority', reachability: '低', contact_permission: '商务联系' })).toBe(true);
    expect(needsDraft({ user_type: 'b2b', queue: 'nurture', reachability: '中', contact_permission: '公开回复' })).toBe(true);
    expect(needsDraft({ user_type: 'b2b', queue: 'none', reachability: '高', contact_permission: '公开回复' })).toBe(false);
    expect(needsDraft({ user_type: 'individual', queue: 'none', reachability: '中', contact_permission: '公开回复' })).toBe(true);
    expect(needsDraft({ user_type: 'individual', queue: 'none', reachability: '低', contact_permission: '公开回复' })).toBe(false);
    expect(needsDraft({ user_type: 'b2b', queue: 'priority', reachability: '高', contact_permission: '仅观察' })).toBe(false);
    expect(needsDraft({ user_type: 'undetermined', queue: 'priority', reachability: '高', contact_permission: '公开回复' })).toBe(false);
  });
  it('渠道同时受 contact_permission 与真实入口约束，不把商务联系默认成商务邮件', () => {
    expect(draftChannelFor('公开回复', '商务邮件', true)).toBe('公开回复');
    expect(draftChannelFor('公开回复', '商务邮件', false)).toBe('公开回复');
    // 有已观察到的商务邮箱入口才允许商务邮件草稿；没有邮箱的官网、合作入口或空入口不能兜底。
    expect(draftChannelFor('商务联系', '商务邮件', true)).toBe('商务邮件');
    expect(draftChannelFor('商务联系', '商务邮件', false)).toBe('');
    expect(draftChannelFor('商务联系', '公开回复', true)).toBe('商务邮件');
    expect(draftChannelFor('商务联系', '公开回复', false)).toBe('');
    expect(draftChannelFor('商务联系', '', true)).toBe('商务邮件');
    expect(draftChannelFor('商务联系', '', false)).toBe('');
    expect(draftChannelFor('商务联系', '企业公开账号', false)).toBe('企业公开账号');
    expect(draftChannelFor('仅观察', '商务邮件', true)).toBe('');
  });
});

describe('锁定字段', () => {
  it('锁定的字段保留人工值，其余用模型新值', () => {
    const prev = lead({ fit: '低', intent: '中', scene: '直播带货', locked_fields: ['fit', 'scene'] });
    const next = keepLocked(prev, { ...prev, fit: '高', intent: '高', scene: '品宣' }, prev.locked_fields);
    expect(next).toMatchObject({ fit: '低', intent: '高', scene: '直播带货' });
  });
});

describe('屏蔽', () => {
  const sup = suppressSetOf([
    lead({ suppressed: true, domain: 'acme-live.com', profile_urls: ['https://www.linkedin.com/company/Acme-Live/'] }),
    lead({ suppressed: false, domain: 'other.com' }),
  ]);
  it('同域名、同主页链接、链接落在屏蔽域名上的直接丢弃', () => {
    expect(isSuppressed({ domain: 'https://www.ACME-live.com/about' }, sup)).toBe(true);
    expect(isSuppressed({ profile_urls: ['https://linkedin.com/company/acme-live?trk=x'] }, sup)).toBe(true);
    expect(isSuppressed({ urls: ['https://blog.acme-live.com/post/1'] }, sup)).toBe(false);
    expect(isSuppressed({ urls: ['https://acme-live.com/careers'] }, sup)).toBe(true);
    expect(isSuppressed({ domain: 'other.com' }, sup)).toBe(false);
  });
});

describe('合并键', () => {
  it('域名去 www 与路径；平台域名不当官网', () => {
    expect(normDomain('https://www.Acme.co.id/en')).toBe('acme.co.id');
    expect(normDomain('linkedin.com')).toBe('');
    expect(normDomain('shopee.tw')).toBe('');
    expect(normDomain('not a domain')).toBe('');
  });
  it('个人档案的域名不参与合并；公司按规范化名称加国家', () => {
    expect(mergeKeys(lead({ kind: 'person', domain: 'acme.com', name: 'Budi' }))).toEqual([]);
    expect(mergeKeys(lead({ kind: 'company', domain: 'acme.com', name: 'PT Acme Indonesia Tbk', country: 'ID' }))).toEqual(['d:acme.com', 'n:acmeindonesia|ID']);
    expect(mergeKeys(lead({ kind: 'company', name: 'Acme', country: '' }))).toEqual([]);
  });
  it('同域名、同主页、同名同国家并到最早的档案；传递合并', () => {
    const plan = planMerges([
      lead({ lead_id: 'b', kind: 'company', domain: 'acme.com', first_seen: '2026-12-02 00:00:00' }),
      lead({ lead_id: 'a', kind: 'company', name: 'Acme Ltd', country: 'TH', domain: 'acme.com', first_seen: '2026-12-01 00:00:00' }),
      lead({ lead_id: 'c', kind: 'company', name: 'ACME', country: 'TH', first_seen: '2026-12-03 00:00:00' }),
      lead({ lead_id: 'd', kind: 'person', profile_urls: ['https://linkedin.com/in/budi'], first_seen: '2026-12-01 00:00:00' }),
      lead({ lead_id: 'e', kind: 'person', profile_urls: ['https://www.linkedin.com/in/Budi/'], first_seen: '2026-12-05 00:00:00' }),
      lead({ lead_id: 'f', kind: 'company', name: 'Acme', country: 'VN', first_seen: '2026-12-01 00:00:00' }),
    ]);
    expect(plan).toEqual(expect.arrayContaining([{ keep: 'a', merge: ['b', 'c'] }, { keep: 'd', merge: ['e'] }]));
    expect(plan).toHaveLength(2);
  });
  it('名称相近列为疑似重复，太短的不比', () => {
    expect(similarName('Acme Live Studio', 'Acme Live')).toBe(true);
    expect(similarName('Livestream Pro Agency', 'Livestreem Pro Agency')).toBe(true);
    expect(similarName('ABC', 'ABC Co')).toBe(false);
    expect(similarName('Shopee Partner X', 'Totally Different')).toBe(false);
    expect(normName('星火直播有限公司')).toBe('星火直播');
  });
  it('链接规范化去跟踪参数，url_hash 是 16 位', () => {
    expect(normalizeUrl('https://WWW.Example.com/a/?utm_source=x&b=2#top')).toBe('https://example.com/a?b=2');
    expect(urlHash('https://example.com/a?utm_medium=y&b=2')).toBe(urlHash('https://www.example.com/a/?b=2'));
    expect(urlHash('https://example.com/a')).toHaveLength(16);
  });
});

describe('联系方式', () => {
  it('只收有出处的公开商务联系方式，个人邮箱和电话不收', () => {
    expect(sanitizeContacts([
      { kind: '商务邮箱', value: 'partner@acme.com', url: 'https://acme.com/contact' },
      { kind: '商务邮箱', value: 'budi.live@gmail.com', url: 'https://acme.com/contact' },
      { kind: '电话', value: '+62 812 3456 7890', url: 'https://acme.com/contact' },
      { kind: '合作表单', value: '+62 812 3456 7890', url: 'https://acme.com/contact' },
      { kind: '合作表单', value: 'https://acme.com/partner', url: 'https://acme.com/partner' },
      { kind: '企业公开账号', value: '@acmelive', url: '' },
      { kind: '商务邮箱', value: 'PARTNER@acme.com', url: 'https://acme.com/contact' },
    ])).toEqual([
      { kind: '商务邮箱', value: 'partner@acme.com', url: 'https://acme.com/contact' },
      { kind: '合作表单', value: 'https://acme.com/partner', url: 'https://acme.com/partner' },
    ]);
  });
});

describe('支持状态、政策风险与排序', () => {
  const caps = [
    { capability_id: 'cap_shopee', domain: '平台与站点', name: 'Shopee 直播（台湾、印尼、泰国站点）', statement: '接入 Shopee 开放平台', status: '官方确认' as const },
    { capability_id: 'cap_tiktok', domain: '平台与站点', name: 'TikTok 直播', statement: '帮助中心未写', status: '公开资料未观察到' as const },
    { capability_id: 'cap_avatar', domain: '数字人视频', name: 'AI Avatar', statement: 'Shopee', status: '官方确认' as const },
  ];
  it('按平台 × 市场对照能力基线的平台与站点；基线为空返回空', () => {
    expect(computeSupport(['Shopee', 'TikTok Shop'], ['ID', 'VN'], caps)).toEqual([
      { platform: 'Shopee', market: 'ID', status: '官方确认支持', capability_id: 'cap_shopee' },
      { platform: 'Shopee', market: 'VN', status: '公开资料未观察到', capability_id: '' },
      { platform: 'TikTok Shop', market: 'ID', status: '公开资料未观察到', capability_id: '' },
      { platform: 'TikTok Shop', market: 'VN', status: '公开资料未观察到', capability_id: '' },
    ]);
    expect(computeSupport(['Shopee'], ['ID'], [])).toEqual([]);
  });
  it('平台政策按平台和市场对上才列', () => {
    const policies = [
      { platform: 'TikTok Shop', market: '美国', policy_id: 'tts_us', risk: '限制' as const, statement: '禁止 AI 合成语音直播' },
      { platform: 'TikTok Shop', market: '东南亚', policy_id: 'tts_sea', risk: '有条件' as const, statement: '如实标注' },
      { platform: 'Shopee', market: 'TH', policy_id: 'shopee_th', risk: '有条件' as const, statement: '受邀申请' },
    ];
    expect(computePolicyRisk(['TikTok Shop'], ['US', 'ID'], policies).map((p) => [p.policy_id, p.market])).toEqual([['tts_us', 'US'], ['tts_sea', 'ID']]);
    expect(computePolicyRisk(['Shopee'], ['ID'], policies)).toEqual([]);
  });
  it('排序：队列 → 优先站点或官方确认支持 → 最近信号', () => {
    const a = lead({ lead_id: 'a', queue: 'priority', last_signal_at: '2026-12-09 00:00:00' });
    const b = lead({ lead_id: 'b', queue: 'priority', platforms: ['Shopee'], markets: ['TW'], last_signal_at: '2026-12-01 00:00:00' });
    const c = lead({ lead_id: 'c', queue: 'nurture', last_signal_at: '2026-12-10 00:00:00' });
    const d = lead({ lead_id: 'd', queue: 'priority', last_signal_at: '2026-12-10 00:00:00' });
    expect([c, a, d, b].sort(compareLeads).map((x) => x.lead_id)).toEqual(['b', 'd', 'a', 'c']);
  });
});
