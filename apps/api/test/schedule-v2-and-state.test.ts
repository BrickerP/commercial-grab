import type { Lead, LeadEvent } from '@medo-radar/shared';
import {
  PIPELINES_V2,
  PendingFollowupTracker,
  buildFreshnessMarks,
  duePipelinesV2,
  needsRunV2,
  nextSlotV2,
  pipelineV2Spec,
} from '../src/tasks/schedule-v2';
import { INTERRUPTED_ERROR, bjAt } from '../src/tasks/schedule';
import {
  applyLeadEventsState,
  buildLeadTimeline,
  extractDuplicateDecisionTarget,
} from '../src/leads/lead-state';

const bj = (iso: string) => new Date(`${iso}+08:00`);

const sampleLead = (): Lead => ({
  lead_id: 'ld_1', kind: 'company', company_lead_id: '', user_type: 'b2b', name: 'PT Contoh', country: 'ID', language: 'id',
  org_type: 'MCN', track: 'live_avatar', tracks: ['live_avatar'], platforms: ['Shopee'], markets: ['ID'],
  domain: 'contoh.co.id', profile_urls: [], wizstar_support: [], policy_risk: [], scene: '直播带货', target_role: '运营负责人',
  current_tools: [], pain_points: [], fit: '高', intent: '高', reachability: '高', queue: 'priority', reason: 'test',
  contact_permission: '商务联系', business_contacts: [], draft: '', draft_zh: '', draft_channel: '', draft_at: null, draft_evidence_ids: [],
  status: '销售待领取', invalid_reason: '', invalid_note: '', owner_email: '', claimed_at: null,
  merged_into: '', suppressed: false, locked_fields: [], judged_by: '', prompt_version: '',
  first_seen: '2026-12-10 01:00:00', last_signal_at: '2026-12-10 01:00:00', judged_at: null, updated_at: '2026-12-10 01:00:00',
});

describe('schedule-v2', () => {
  test('drops 08:00 morning pipeline and schedules review on Sunday 22:00', () => {
    expect(PIPELINES_V2.map((p) => p.name)).toEqual(['daily', 'community', 'backup', 'digest', 'weekly', 'review']);
    const rev = pipelineV2Spec('review');
    expect(rev.weekday).toBe(0);
    expect(rev.hours).toEqual([22]);
    // 2026-12-13 is Sunday
    expect(duePipelinesV2(bj('2026-12-13T22:05:00'), [], () => false)).toContain('review');
    // 2026-12-14 is Monday
    expect(duePipelinesV2(bj('2026-12-14T10:05:00'), [], () => false)).not.toContain('review');
  });

  test('digest retries every 15 mins on failure up to 11:00 and stops after 11:00 or on success', () => {
    const dig = pipelineV2Spec('digest');
    const failedAt9 = [{ run_id: 'r1', kind: 'pipe_digest', status: 'failed', error: '503', started_at: bj('2026-12-10T09:00:00') }];
    expect(needsRunV2(dig, bj('2026-12-10T09:10:00'), failedAt9)).toBe(false);
    expect(needsRunV2(dig, bj('2026-12-10T09:16:00'), failedAt9)).toBe(true);
    expect(needsRunV2(dig, bj('2026-12-10T11:00:00'), failedAt9)).toBe(false);
    const okAt916 = [...failedAt9, { run_id: 'r2', kind: 'pipe_digest', status: 'ok', error: '', started_at: bj('2026-12-10T09:16:00') }];
    expect(needsRunV2(dig, bj('2026-12-10T09:40:00'), okAt916)).toBe(false);
  });

  test('community uses 15/30/60 backoff capped at 3 retries and immediately retries interrupted runs', () => {
    const comm = pipelineV2Spec('community');
    const interrupted = [{ run_id: 'r1', kind: 'pipe_community', status: 'failed', error: INTERRUPTED_ERROR, started_at: bj('2026-12-10T13:00:00') }];
    expect(needsRunV2(comm, bj('2026-12-10T13:01:00'), interrupted)).toBe(true);

    const fails4 = [
      { run_id: 'f1', kind: 'pipe_community', status: 'failed', error: 'err', started_at: bj('2026-12-10T13:00:00') },
      { run_id: 'f2', kind: 'pipe_community', status: 'failed', error: 'err', started_at: bj('2026-12-10T13:16:00') },
      { run_id: 'f3', kind: 'pipe_community', status: 'failed', error: 'err', started_at: bj('2026-12-10T13:47:00') },
      { run_id: 'f4', kind: 'pipe_community', status: 'failed', error: 'err', started_at: bj('2026-12-10T14:48:00') },
    ];
    expect(needsRunV2(comm, bj('2026-12-10T16:30:00'), fails4)).toBe(false);
  });

  test('nextSlotV2 and buildFreshnessMarks compute human-readable next update labels', () => {
    const now = bj('2026-12-10T14:00:00');
    const nextComm = nextSlotV2(pipelineV2Spec('community'), now);
    expect(nextComm.getTime()).toBe(bjAt(now, 19).getTime());
    const marks = buildFreshnessMarks(now, {
      pipe_digest: bj('2026-12-10T09:02:00').toISOString(),
      pipe_community: bj('2026-12-10T13:42:00').toISOString(),
    });
    expect(marks.digest.label).toContain('09:02 生成的快照');
    expect(marks.digest.label).toContain('明天 09:00');
    expect(marks.community.label).toContain('13:42 更新');
    expect(marks.community.label).toContain('19:00');
  });

  test('PendingFollowupTracker records and consumes single follow-up flag', () => {
    const t = new PendingFollowupTracker();
    expect(t.consume('lead_judge')).toBe(false);
    t.mark('lead_judge');
    expect(t.has('lead_judge')).toBe(true);
    expect(t.consume('lead_judge')).toBe(true);
    expect(t.consume('lead_judge')).toBe(false);
  });
});

describe('lead-state & timeline', () => {
  test('applyLeadEventsState preserves sales claim and status even if model wrote stale leads row', () => {
    const staleModelRow = sampleLead(); // owner_email = '', status = '销售待领取'
    const events: LeadEvent[] = [
      { lead_id: 'ld_1', action: 'claim', from_status: '销售待领取', to_status: '销售待领取', invalid_reason: '', note: '', actor: 'sales@x.com', at: '2026-12-10 10:05:00' },
      { lead_id: 'ld_1', action: 'status', from_status: '销售待领取', to_status: '已建联', invalid_reason: '', note: '已发邮件', actor: 'sales@x.com', at: '2026-12-10 10:15:00' },
    ];
    const resolved = applyLeadEventsState(staleModelRow, events);
    expect(resolved.owner_email).toBe('sales@x.com');
    expect(resolved.claimed_at).toBe('2026-12-10 10:05:00');
    expect(resolved.status).toBe('已建联');
  });

  test('extractDuplicateDecisionTarget parses both backend colon format and legacy web note format', () => {
    expect(extractDuplicateDecisionTarget({ field: 'duplicate', human_value: '不是:ld_abc', note: '' })).toEqual({
      decided: true, isDup: false, otherId: 'ld_abc',
    });
    expect(extractDuplicateDecisionTarget({ field: 'duplicate', human_value: '否', note: '与 ld_xyz 不是同一家' })).toEqual({
      decided: true, isDup: false, otherId: 'ld_xyz',
    });
  });

  test('buildLeadTimeline merges evidence publication/fetch timestamps with lead_events chronologically', () => {
    const tl = buildLeadTimeline(
      [{ url: 'https://fb.com/p/1', kind: '帖子', observed_at: '2026-12-09 21:10:00', updated_at: '2026-12-10 01:06:00', title: 'Cari AI Host' }],
      [{ lead_id: 'ld_1', action: 'enrich', from_status: '待评估', to_status: '待评估', invalid_reason: '', note: 'LinkedIn/官网', actor: 'system', at: '2026-12-10 01:20:00' }],
    );
    expect(tl.map((x) => x.label)).toEqual(['原文发布', '雷达抓到', '补资料']);
  });
});
