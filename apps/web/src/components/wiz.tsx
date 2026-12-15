// 工作台共用的小部件：评分、队列、支持状态与政策风险徽标、出处标签、改判控件、原因弹窗、复制按钮。
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { QUEUE_LABEL, TRACK_LABEL, type Annotation, type Lead, type LeadQueue } from '@medo-radar/shared';
import { Check, Copy, Lock } from 'kubai-icons-react/line';
import { useState, type ReactNode } from 'react';
import { api, type AnnotationInput } from '../lib/api';
import { Modal } from './ui';

export const NO_PERM = '当前角色没有这项权限';
export const trackName = (t: string) => (TRACK_LABEL as Record<string, string>)[t] ?? t;
export const errText = (e: unknown) => String((e as Error)?.message ?? e);

const LEVEL_CLS: Record<string, string> = { 高: 'bg-success/15 text-success', 中: 'bg-warning/15 text-warning', 低: 'bg-surface-l2 text-fg-tertiary', 待定: 'bg-surface-l2 text-fg-quaternary' };
export function LevelBadge({ label, value }: { label: string; value: string }) {
  return <span className={`inline-flex h-6 items-center gap-1 rounded-full px-2 text-xs font-medium tabular-nums ${LEVEL_CLS[value] ?? LEVEL_CLS.待定}`}><span className="opacity-70">{label}</span>{value || '待定'}</span>;
}
export function Scores({ l }: { l: Pick<Lead, 'fit' | 'intent' | 'reachability'> }) {
  return <span className="inline-flex flex-wrap gap-1"><LevelBadge label="画像" value={l.fit} /><LevelBadge label="意向" value={l.intent} /><LevelBadge label="可建联" value={l.reachability} /></span>;
}
const QUEUE_CLS: Record<string, string> = { priority: 'border-accent/40 bg-accent/10 text-accent', nurture: 'border-info/30 bg-info/10 text-info', none: '' };
export function QueueBadge({ q }: { q: string }) {
  return <span className={`chip chip-sm ${QUEUE_CLS[q] ?? ''}`}>{QUEUE_LABEL[q as LeadQueue] ?? q}</span>;
}
export function StatusPill({ value }: { value: string }) {
  const cls = value === '无效' ? 'bg-surface-l2 text-fg-quaternary line-through' : value === '待评估' ? 'bg-surface-l2 text-fg-secondary' : value === '销售待领取' ? 'bg-warning/15 text-warning' : 'bg-success/15 text-success';
  return <span className={`inline-flex h-6 items-center rounded-full px-2.5 text-xs font-medium ${cls}`}>{value}</span>;
}
const SUPPORT_CLS: Record<string, string> = { 官方确认支持: 'border-success/30 bg-success/10 text-success', 内部确认: 'border-info/30 bg-info/10 text-info', 公开资料未观察到: '' };
const RISK_CLS: Record<string, string> = { 允许: 'border-success/30 bg-success/10 text-success', 有条件: 'border-warning/30 bg-warning/10 text-warning', 限制: 'border-danger/30 bg-danger/10 text-danger', 禁止: 'border-danger/40 bg-danger/15 text-danger', 待确认: '' };
const site = (p: { platform: string; market: string }) => [p.platform, p.market].filter(Boolean).join(' ');
/** Wizstar 支持状态与平台政策风险：只展示，不过滤 */
export function SupportBadges({ l, detail = false }: { l: Pick<Lead, 'wizstar_support' | 'policy_risk'>; detail?: boolean }) {
  const support = l.wizstar_support ?? [], risk = (l.policy_risk ?? []).filter((r) => detail || r.risk !== '允许');
  if (!support.length && !risk.length) return null;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {support.map((s) => <span key={`s-${site(s)}-${s.status}`} className={`chip chip-sm ${SUPPORT_CLS[s.status] ?? ''}`} title="Wizstar 支持状态">{site(s)} · {s.status}</span>)}
      {risk.map((r) => <span key={`r-${r.policy_id}-${site(r)}`} className={`chip chip-sm ${RISK_CLS[r.risk] ?? ''}`} title={r.statement || '平台政策风险'}>{site(r)} · 政策{r.risk}</span>)}
    </span>
  );
}
const LABEL_CLS: Record<string, string> = { 官方: 'border-info/30 text-info', 媒体报道: '', 官方广告: 'border-warning/30 text-warning', 用户自述: 'border-success/30 text-success', 推广帖: 'border-danger/30 text-danger' };
export function SourceLabel({ value }: { value: string }) {
  if (!value) return null;
  return <span className={`chip chip-sm ${LABEL_CLS[value] ?? ''}`} title="出处标签">{value}</span>;
}
/** 模型判的字段标 AI；人工改判过的标「人工」并带锁 */
export function OriginTag({ human, title }: { human: boolean; title?: string }) {
  return human
    ? <span className="inline-flex h-5 items-center gap-0.5 rounded bg-accent/12 px-1 text-[11px] font-semibold text-accent" title={title}><Lock size={11} aria-hidden="true" />人工</span>
    : <span className="inline-flex h-5 items-center rounded bg-surface-l2 px-1 text-[11px] font-semibold text-fg-tertiary" title={title}>AI</span>;
}

export function CopyButton({ text, label = '复制' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="btn-secondary btn-sm" onClick={async () => { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); }}>
      {done ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{done ? '已复制' : label}
    </button>
  );
}
export function ExtLink({ href, children }: { href: string; children?: ReactNode }) {
  if (!/^https?:\/\//i.test(href)) return <span className="break-all">{children ?? href}</span>;
  return <a href={href} target="_blank" rel="noopener noreferrer" className="break-all text-fg-link hover:underline">{children ?? href}</a>;
}
export function KV({ k, children }: { k: string; children: ReactNode }) {
  return <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-2 py-1 text-sm"><dt className="text-fg-tertiary">{k}</dt><dd className="min-w-0 break-words text-fg-primary">{children}</dd></div>;
}
export function Block({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-t border-border-l1 px-5 py-4 sm:px-6">
      <div className="mb-2 flex items-center justify-between gap-2"><h3 className="text-sm font-semibold text-fg-secondary">{title}</h3>{aside}</div>
      {children}
    </section>
  );
}

/** 写标注后刷新相关缓存：线索详情、列表、标注本身 */
export function useAnnotate(onDone?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: AnnotationInput) => api.annotate(b),
    onSuccess: () => { ['lead', 'leads', 'annotations', 'evidence', 'mentions', 'topic', 'cards', 'suggestions', 'brief'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })); onDone?.(); },
  });
}

/** 某对象各字段最新一条标注 */
export function latestByField(items: Annotation[]): Record<string, Annotation> {
  const out: Record<string, Annotation> = {};
  for (const a of [...items].sort((x, y) => x.created_at.localeCompare(y.created_at))) out[a.field] = a;
  return out;
}

/**
 * 一个可改判的字段：显示当前值和 AI / 人工标记，点「改判」原地改。
 * options 为空时用文本输入（如场景）。
 */
export function AnnotateField({ label, target, field, value, options, human, last, disabled }: {
  label: string; target: { type: AnnotationInput['target_type']; id: string }; field: string; value: string;
  options?: { value: string; label: string }[]; human: boolean; last?: Annotation; disabled: boolean;
}) {
  const [edit, setEdit] = useState(false);
  const [v, setV] = useState(value);
  const [note, setNote] = useState('');
  const mut = useAnnotate(() => setEdit(false));
  const shown = options?.find((o) => o.value === value)?.label ?? (value || '—');
  const title = human && last ? `${last.annotator_email} 改判 · 模型原值：${last.model_value || '空'}` : undefined;
  return (
    <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-2 py-1.5 text-sm">
      <dt className="pt-0.5 text-fg-tertiary">{label}</dt>
      <dd className="min-w-0">
        {!edit ? (
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium">{shown}</span>
            <OriginTag human={human} title={title} />
            {human && last && <span className="text-xs text-fg-quaternary">{last.annotator_email} · 原值 {last.model_value || '空'}</span>}
            <button type="button" className="text-xs text-fg-link disabled:text-fg-quaternary" disabled={disabled} title={disabled ? NO_PERM : undefined} onClick={() => { setV(value); setEdit(true); }}>改判</button>
          </span>
        ) : (
          <form className="flex flex-wrap items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); mut.mutate({ target_type: target.type, target_id: target.id, field, human_value: v, note }); }}>
            {options ? (
              <select className="input input-sm w-auto" aria-label={label} value={v} onChange={(e) => setV(e.target.value)}>
                {!options.some((o) => o.value === v) && <option value={v}>{v || '（空）'}</option>}
                {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            ) : <input className="input input-sm w-40" aria-label={label} value={v} onChange={(e) => setV(e.target.value)} maxLength={500} />}
            <input className="input input-sm w-40" placeholder="理由（选填）" aria-label="改判理由" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
            <button type="submit" className="btn-filled btn-sm" disabled={mut.isPending}>保存</button>
            <button type="button" className="btn-ghost btn-sm" onClick={() => setEdit(false)}>取消</button>
            {mut.error && <span className="w-full text-xs text-danger">{errText(mut.error)}</span>}
          </form>
        )}
      </dd>
    </div>
  );
}

/** 需要选原因的处理（线索无效、卡片忽略、建议不采纳）。requireNote(reason) 为真时说明必填 */
export function ReasonDialog({ title, reasons, requireNote, pending, error, onSubmit, onClose }: {
  title: string; reasons?: readonly string[]; requireNote: (reason: string) => boolean; pending: boolean; error: unknown;
  onSubmit: (reason: string, note: string) => void; onClose: () => void;
}) {
  const [reason, setReason] = useState(reasons?.[0] ?? '');
  const [note, setNote] = useState('');
  const need = requireNote(reason);
  return (
    <Modal title={title} onClose={onClose}>
      <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); onSubmit(reason, note.trim()); }}>
        {reasons && (
          <fieldset>
            <legend className="mb-2 text-sm text-fg-tertiary">原因</legend>
            <div className="flex flex-wrap gap-2">
              {reasons.map((r) => (
                <label key={r} className={`chip h-8 cursor-pointer px-3 text-sm ${reason === r ? 'border-fg-primary bg-button-filled text-fg-invert' : 'hover:border-border-l3'}`}>
                  <input type="radio" name="reason" className="sr-only" checked={reason === r} onChange={() => setReason(r)} />{r}
                </label>
              ))}
            </div>
          </fieldset>
        )}
        <label className="grid gap-1.5 text-sm text-fg-tertiary">{need ? '说明（必填）' : '说明（选填）'}
          <textarea className="textarea min-h-20 font-sans" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} required={need} />
        </label>
        {Boolean(error) && <p role="alert" className="text-sm text-danger">{errText(error)}</p>}
        <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>取消</button><button type="submit" className="btn-filled" disabled={pending || (need && !note.trim())}>{pending ? '提交中…' : '确认'}</button></div>
      </form>
    </Modal>
  );
}

/** 补充来源：贴一个公开链接，后端抓正文存证据并触发该线索重判；抓不到正文的不入库 */
export function AddEvidenceForm({ leadId, disabled, onDone }: { leadId: string; disabled: boolean; onDone?: () => void }) {
  const qc = useQueryClient();
  const [url, setUrl] = useState('');
  const [note, setNote] = useState('');
  const mut = useMutation({
    mutationFn: () => api.addEvidence({ lead_id: leadId, url: url.trim(), note: note.trim() }),
    onSuccess: (data) => { setUrl(''); setNote(''); ['lead', 'leads', 'evidence'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })); if (data.rejudged) onDone?.(); },
  });
  return (
    <form className="grid gap-2" onSubmit={(e) => { e.preventDefault(); mut.mutate(); }}>
      <div className="flex flex-wrap gap-2">
        <input className="input min-w-0 flex-[1_1_12rem]" type="url" inputMode="url" placeholder="粘贴原文的公开链接" aria-label="来源链接" value={url} onChange={(e) => setUrl(e.target.value)} required maxLength={2000} disabled={disabled || mut.isPending} title={disabled ? NO_PERM : undefined} />
        <button type="submit" className="btn-secondary" disabled={disabled || mut.isPending || !url.trim()} title={disabled ? NO_PERM : undefined}>{mut.isPending ? '抓取中…' : '补充来源'}</button>
      </div>
      <input className="input" placeholder="补充说明（选填）" aria-label="补充说明" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} disabled={disabled} />
      {mut.isSuccess && (mut.data.rejudged
        ? <p role="status" className="text-sm text-success">已保存来源并重新核查档案。</p>
        : <p role="alert" className="text-sm text-warning">来源已保存，档案未能重新核查。无需重复提交链接。</p>)}
      {mut.error && <p role="alert" className="text-xs text-danger">{errText(mut.error)}</p>}
    </form>
  );
}
