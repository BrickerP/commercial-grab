import { X } from 'kubai-icons-react/line';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';

export function Page({ title, eyebrow, intro, actions, children, wide = false }: { title: ReactNode; eyebrow?: ReactNode; intro?: ReactNode; actions?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <div className={`mx-auto w-full ${wide ? 'max-w-[1344px]' : 'max-w-[1152px]'} px-4 pb-14 pt-6 sm:px-7 lg:px-9 lg:pt-9 xl:px-12`}>
      <header className="page-header mb-6 flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          {eyebrow && <div className="kicker mb-1.5">{eyebrow}</div>}
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{title}</h1>
          {intro && <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-fg-secondary">{intro}</p>}
        </div>
        {actions && <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{actions}</div>}
      </header>
      {children}
    </div>
  );
}

export function StatusBadge({ value }: { value: string }) {
  const cls: Record<string, string> = { 待评估: 'bg-surface-l2 text-fg-secondary', 已确认: 'bg-info/10 text-info', 已排期: 'bg-warning/15 text-warning', 已上线: 'bg-success/15 text-success', 不做: 'bg-surface-l2 text-fg-quaternary line-through' };
  return <span className={`inline-flex h-6 items-center rounded-full px-2.5 text-xs font-medium ${cls[value] ?? 'bg-surface-l2 text-fg-secondary'}`}>{value}</span>;
}
/** 迷你折线：近 30 天每日条数 */
export function Sparkline({ daily, days = 30, className = 'h-8 w-24' }: { daily: { dt: string; c: number }[]; days?: number; className?: string }) {
  const [today] = useState(() => Date.now());
  const pts = useMemo(() => {
    const map = new Map(daily.map((d) => [d.dt, d.c]));
    const out: number[] = [];
    for (let i = days - 1; i >= 0; i--) out.push(map.get(new Date(today - i * 86400_000).toISOString().slice(0, 10)) ?? 0);
    return out;
  }, [daily, days, today]);
  const max = Math.max(1, ...pts);
  const W = 100, H = 30;
  const line = pts.map((v, i) => `${(i / (days - 1)) * W},${H - (v / max) * (H - 4) - 2}`).join(' ');
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className={className} preserveAspectRatio="none" role="img" aria-label={`近 ${days} 天走势，单日最多 ${max} 条`}>
      <polygon points={`0,${H} ${line} ${W},${H}`} className="fill-fg-primary/5" />
      <polyline points={line} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" strokeLinejoin="round" className="text-fg-secondary" />
    </svg>
  );
}

export function Empty({ text = '还没有数据', hint, icon }: { text?: string; hint?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="rounded-xl border border-dashed border-border-l2 px-6 py-10 text-center">
      {icon && <div className="mx-auto mb-3 grid h-10 w-10 place-items-center rounded-full bg-surface-l2 text-fg-tertiary">{icon}</div>}
      <p className="text-sm text-fg-secondary">{text}</p>
      {hint && <div className="mt-1 text-xs text-fg-quaternary">{hint}</div>}
    </div>
  );
}
export function Loading({ lines = 3 }: { lines?: number }) {
  return (
    <div className="animate-pulse space-y-3 py-2" aria-busy="true" aria-label="加载中">
      {Array.from({ length: lines }, (_, i) => <div key={i} className="h-4 rounded bg-surface-l2" style={{ width: `${[38, 72, 56, 64, 44][i % 5]}%` }} />)}
    </div>
  );
}
export function ErrorBox({ error }: { error: unknown }) {
  return <div role="alert" className="rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-danger">加载失败：{String((error as Error)?.message ?? error)}</div>;
}

export function Select({ label, value, onChange, options, className = '' }: { label: string; value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; className?: string }) {
  return (
    <label className={`flex min-w-0 max-w-full items-center gap-2 text-sm text-fg-tertiary ${className}`}>
      <span className="sr-only">{label}</span>
      <select aria-label={label} className="input h-9 w-auto min-w-0 pr-7 text-sm" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}

/** 分段切换（语义上是一组互斥按钮，用 aria-pressed，不冒充 tablist）。 */
export function Tabs({ value, onChange, items, label = '切换视图' }: { value: string; onChange: (v: string) => void; items: { value: string; label: string; count?: number }[]; label?: string }) {
  return (
    <div role="group" aria-label={label} className="inline-flex max-w-full flex-wrap gap-1 rounded-xl bg-button-secondary p-1">
      {items.map((t) => (
        <button key={t.value} aria-pressed={value === t.value} type="button" onClick={() => onChange(t.value)}
          className={`h-8 rounded-lg px-3 text-sm font-medium transition-colors ${value === t.value ? 'bg-surface-elevated text-fg-primary shadow-sm' : 'text-fg-secondary hover:text-fg-primary'}`}>
          {t.label}{t.count ? <span className="ml-1.5 rounded-full bg-accent/15 px-1.5 text-xs font-semibold text-accent tabular-nums">{t.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

/** 原生 dialog：浏览器负责焦点圈定、Esc 关闭与关闭后焦点归还。点遮罩关闭。 */
export function Modal({ title, onClose, children, description }: { title: string; onClose: () => void; children: ReactNode; description?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const hid = useId();
  // 不在清理函数里 close()：那会触发 close 事件回调 onClose（StrictMode 的二次挂载会让弹窗刚开就关）。组件卸载时元素移出文档，浏览器自己会关闭它。
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog ref={ref} className="modal" aria-labelledby={hid} onClose={onClose} onCancel={(e) => { e.preventDefault(); onClose(); }} onClick={(e) => { if (e.target === ref.current) onClose(); }}>
      <div className="max-h-[85dvh] overflow-y-auto p-5 sm:p-6">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 id={hid} className="text-lg font-semibold tracking-tight">{title}</h2>
            {description && <p className="mt-1 text-sm text-fg-secondary">{description}</p>}
          </div>
          <button type="button" className="btn-icon -mr-2 -mt-1" onClick={onClose} aria-label="关闭"><X size={18} /></button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
