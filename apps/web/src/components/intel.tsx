// 产品情报的卡片与建议在列表里的样子，以及横向对比（用户原话 / 官方说明 / Wizstar 能力现状）。
import { useQuery } from '@tanstack/react-query';
import { CARD_KIND_LABEL, type Capability, type IntelCard, type Suggestion } from '@medo-radar/shared';
import type { ReactNode } from 'react';
import { api } from '../lib/api';
import { fmtDate } from '../lib/format';
import { useProductLabel } from '../lib/products';
import { trackName } from './wiz';

/** 卡片专有字段按中文字段名存；模型写的键可能多空格或少空格，按去空格后的名字取 */
export function pick(fields: Record<string, unknown>, ...names: string[]): unknown {
  const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase();
  const want = names.map(norm);
  for (const [k, v] of Object.entries(fields ?? {})) if (want.includes(norm(k)) && v !== '' && v != null) return v;
  return undefined;
}
export function FieldValue({ v }: { v: unknown }): ReactNode {
  if (v == null || v === '') return <span className="text-fg-quaternary">—</span>;
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (Array.isArray(v)) return v.length ? <ul className="list-disc space-y-0.5 pl-4">{v.map((x, i) => <li key={i}><FieldValue v={x} /></li>)}</ul> : <span className="text-fg-quaternary">—</span>;
  if (typeof v === 'object') return <span className="whitespace-pre-wrap">{Object.entries(v as Record<string, unknown>).map(([k, x]) => `${k}：${typeof x === 'object' ? JSON.stringify(x) : String(x)}`).join('\n')}</span>;
  const s = String(v);
  if (/^https?:\/\/\S+$/.test(s)) return <a href={s} target="_blank" rel="noopener noreferrer" className="break-all text-fg-link hover:underline">{s}</a>;
  return <span className="whitespace-pre-wrap break-words">{s}</span>;
}

export function useCapabilities() {
  const q = useQuery({ queryKey: ['capabilities'], queryFn: api.capabilities, staleTime: 5 * 60_000 });
  return q.data?.items ?? [];
}
const CAP_CLS: Record<string, string> = { 官方确认: 'text-success', 官方宣传: 'text-warning', 公开资料未观察到: 'text-fg-tertiary', 内部确认: 'text-info' };
/** 引用的能力：名称 + 状态。官方宣传要写明只是宣传口径 */
export function CapabilityRefs({ ids, caps }: { ids: string[]; caps: Capability[] }) {
  if (!ids.length) return null;
  return (
    <ul className="mt-1.5 space-y-0.5 text-xs">
      {ids.map((id) => {
        const rows = caps.filter((c) => c.capability_id === id);
        if (!rows.length) return <li key={id} className="text-fg-quaternary">{id}</li>;
        return rows.map((c) => <li key={`${id}-${c.basis}`}><span className="font-medium text-fg-secondary">{c.name}</span> · <span className={CAP_CLS[c.status] ?? ''}>{c.status}{c.status === '官方宣传' ? '（宣传口径）' : ''}</span>{c.conflict && <span className="text-danger"> · 出处冲突</span>}</li>);
      })}
    </ul>
  );
}

/** 差异点、可借鉴功能的三栏对照；官网宣传和用户正反馈分开展示 */
export function CardCompare({ c, caps }: { c: IntelCard; caps: Capability[] }) {
  const f = c.fields ?? {};
  const cols: { title: string; v: unknown; extra?: ReactNode }[] = [
    { title: '用户原话', v: pick(f, '用户原话', '用户正反馈') },
    { title: '官方说明', v: pick(f, '官方证据', '竞品功能', '官方说明') },
    { title: 'Wizstar 能力现状', v: pick(f, 'Wizstar 当前能力', 'Wizstar 当前进度'), extra: <CapabilityRefs ids={c.capability_ids} caps={caps} /> },
  ];
  return (
    <div className="grid gap-2 sm:grid-cols-3">
      {cols.map((x) => (
        <div key={x.title} className="min-w-0 rounded-xl bg-surface-l1 p-3 text-sm">
          <div className="kicker mb-1">{x.title}</div>
          <div className="line-clamp-6 text-fg-secondary"><FieldValue v={x.v} /></div>
          {x.extra}
        </div>
      ))}
    </div>
  );
}

const STATUS_CLS: Record<string, string> = { 已采纳: 'text-success', 已采用: 'text-success', 已收藏: 'text-info', 忽略: 'text-fg-quaternary line-through', 停止关注: 'text-fg-quaternary line-through', 转入固定竞品: 'text-success', 转入扩展监控: 'text-info' };
export function CardItem({ c, caps, onOpen, compare = false }: { c: IntelCard; caps: Capability[]; onOpen: () => void; compare?: boolean }) {
  const label = useProductLabel();
  const lead = (c.kind === 'narrative' ? pick(c.fields, '推广重点', '卖点') : c.kind === 'newcomer' ? pick(c.fields, '为什么值得看') : pick(c.fields, '问题', '可学点', '具体差距')) as unknown;
  return (
    <li className="card card-hover p-4 sm:p-5">
      <button type="button" className="block w-full text-left" onClick={onOpen}>
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-tertiary">
          <span className="chip chip-sm">{CARD_KIND_LABEL[c.kind] ?? c.kind}</span>
          {c.product && <span className="chip chip-sm">{label(c.product)}</span>}
          {c.track && <span>{trackName(c.track)}</span>}
          <span className={`ml-auto font-medium ${STATUS_CLS[c.status] ?? 'text-fg-secondary'}`}>{c.status}</span>
        </div>
        <p className="mt-2 font-medium leading-snug hover:underline">{c.title}</p>
        {typeof lead === 'string' && lead && <p className="mt-1 line-clamp-2 text-sm text-fg-secondary">{lead}</p>}
      </button>
      {compare && <div className="mt-3"><CardCompare c={c} caps={caps} /></div>}
      <div className="mt-2 text-xs text-fg-quaternary">{fmtDate(c.created_at)} · 证据 {c.evidence_ids.length} 条{c.status_reason ? ` · ${c.decided_by}：${c.status_reason}` : ''}</div>
    </li>
  );
}

export const SUGGESTION_QUESTIONS: [keyof Suggestion, string][] = [
  ['q_user_problem', '给哪类目标用户解决什么问题'],
  ['q_evidence', '用户证据'],
  ['q_current', 'Wizstar 当前已经能做到什么'],
  ['q_gap', '具体差在哪一步'],
  ['q_change', '该改哪个页面、流程或能力'],
  ['q_acceptance', '怎么验收是否真正解决'],
  ['q_unknown', '哪些还无法判断，需要产品或技术确认'],
];
const SUG_CLS: Record<string, string> = { 采纳: 'text-success', 不采纳: 'text-fg-quaternary line-through', 待评审: 'text-warning' };
export function SuggestionItem({ s, onOpen }: { s: Suggestion; onOpen: () => void }) {
  return (
    <li className="card card-hover p-4 sm:p-5">
      <button type="button" className="block w-full text-left" onClick={onOpen}>
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-tertiary">
          {s.track && <span className="chip chip-sm">{trackName(s.track)}</span>}
          <span className="chip chip-sm">对照：{s.verdict}</span>
          {s.single_case ? <span className="chip chip-sm border-warning/30 text-warning">单案例</span> : <span>{s.independent_users} 名独立用户</span>}
          <span className={`ml-auto font-medium ${SUG_CLS[s.status] ?? ''}`}>{s.status}</span>
        </div>
        <p className="mt-2 font-medium leading-snug hover:underline">{s.title}</p>
        <p className="mt-1 line-clamp-2 text-sm text-fg-secondary">{s.q_user_problem}</p>
      </button>
    </li>
  );
}
