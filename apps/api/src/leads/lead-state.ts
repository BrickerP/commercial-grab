// 线索状态与领取人的事件真源派生（PRD PR 3「状态流水 lead_events」）：
// 避免模型重判写 leads 新行时把并发发生的销售领取/状态变更覆盖掉。
// 规则：status / invalid_reason / invalid_note / owner_email / claimed_at / merged_into / suppressed
// 一律以 lead_events 里最新对应动作覆盖 leads 里的副本字段；同时补齐时间线所需的全部事件动作枚举。
import type { Lead, LeadEvent } from '@medo-radar/shared';

/** 完整线索事件动作枚举（含 PRD PR 3 新增的 created / evidence / enrich / review / queue）。 */
export const LEAD_EVENT_ACTIONS = [
  'created',
  'evidence',
  'judge',
  'enrich',
  'review',
  'queue',
  'draft',
  'claim',
  'status',
  'merge',
  'suppress',
] as const;
export type LeadEventAction = (typeof LEAD_EVENT_ACTIONS)[number];

export const LEAD_EVENT_LABEL: Record<LeadEventAction, string> = {
  created: '建档',
  evidence: '挂上新证据',
  judge: '初判',
  enrich: '补资料',
  review: '重活复核',
  queue: '队列变化',
  draft: '生成草稿',
  claim: '销售领取',
  status: '状态流转',
  merge: '合并档案',
  suppress: '屏蔽档案',
};

/**
 * 用 lead_events 重建线索的权威状态和领取人（覆盖 leads 表上的副本字段）。
 * events 必须按 at 升序（如不确定，内部先排一次序）。
 */
export function applyLeadEventsState(lead: Lead, events: readonly LeadEvent[]): Lead {
  if (!events.length) return lead;
  const sorted = [...events].sort((a, b) => a.at.localeCompare(b.at));
  const next: Lead = { ...lead };
  for (const ev of sorted) {
    if (ev.action === 'claim' && ev.actor && ev.actor !== 'system') {
      next.owner_email = ev.actor;
      next.claimed_at = ev.at;
    } else if (ev.action === 'status' && ev.to_status) {
      next.status = ev.to_status;
      if (ev.to_status === '无效') {
        if (ev.invalid_reason) next.invalid_reason = ev.invalid_reason;
        if (ev.note) next.invalid_note = ev.note;
      } else {
        next.invalid_reason = '';
        next.invalid_note = '';
      }
    } else if (ev.action === 'suppress') {
      if (ev.to_status === 'unsuppressed' || ev.note.startsWith('取消屏蔽')) next.suppressed = false;
      else if (ev.to_status === 'suppressed' || ev.note.startsWith('屏蔽')) next.suppressed = true;
    }
  }
  return next;
}

/**
 * 解析「不是重复」标注的兼容函数：
 * 既支持后端约定的 `不是:<lead_id>` / `是:<lead_id>`，也兼容前端旧写法 `human_value='否', note='与 <lead_id> 不是同一家'`。
 */
export function extractDuplicateDecisionTarget(a: { field: string; human_value: string; note: string }): { decided: boolean; isDup: boolean; otherId: string } | null {
  if (a.field !== 'duplicate') return null;
  const hv = String(a.human_value ?? '').trim();
  const m1 = /^(是|不是):([a-z0-9_-]+)$/i.exec(hv);
  if (m1) return { decided: true, isDup: m1[1] === '是', otherId: m1[2] };
  const m2 = /(ld_[a-z0-9]+)/i.exec(String(a.note ?? ''));
  if (m2 && (hv === '否' || hv === '不是' || hv === '是')) {
    return { decided: true, isDup: hv === '是', otherId: m2[1] };
  }
  return null;
}

export type TimelineEntry = {
  at: string;
  label: string;
  detail: string;
  actor: string;
  source: 'evidence' | 'event';
};

/** 拼出抽屉里的完整时间线：把证据的原文发布时间与 lead_events 合并排序，让销售一眼看清滞后发生在哪一步。 */
export function buildLeadTimeline(
  evidence: readonly { url: string; kind: string; observed_at: string | null; updated_at: string; title?: string }[],
  events: readonly LeadEvent[],
): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  for (const e of evidence) {
    if (e.observed_at) {
      out.push({
        at: e.observed_at,
        label: '原文发布',
        detail: `${e.kind}${e.title ? ` · ${e.title.slice(0, 60)}` : ''}`,
        actor: e.url,
        source: 'evidence',
      });
    }
    out.push({
      at: e.updated_at,
      label: '雷达抓到',
      detail: `${e.kind}入库`,
      actor: 'system',
      source: 'evidence',
    });
  }
  for (const ev of events) {
    const label = LEAD_EVENT_LABEL[ev.action as LeadEventAction] ?? ev.action;
    const statusText = ev.from_status && ev.to_status && ev.from_status !== ev.to_status ? `${ev.from_status} → ${ev.to_status}` : ev.to_status;
    const detail = [statusText, ev.invalid_reason, ev.note].filter(Boolean).join(' · ');
    out.push({ at: ev.at, label, detail, actor: ev.actor, source: 'event' });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}
