import { useId, useMemo, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { SENTIMENT_LABEL, SIGNAL_COLOR } from '../lib/api';

export function Page({ title, intro, actions, children, wide = false }: { title: ReactNode; intro?: ReactNode; actions?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <div className={`mx-auto w-full ${wide ? 'max-w-[1400px]' : 'max-w-[1200px]'} px-4 py-6 sm:px-6 lg:px-8 lg:py-8`}>
      <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          {intro && <p className="mt-1 text-base text-fg-secondary">{intro}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </header>
      {children}
    </div>
  );
}

export function Section({ title, aside, children, className = '', kicker }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string; kicker?: string }) {
  const id = useId();
  return (
    <section className={`card p-5 sm:p-6 ${className}`} aria-labelledby={id}>
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          {kicker && <div className="kicker mb-1">{kicker}</div>}
          <h2 id={id} className="text-lg font-semibold tracking-tight text-fg-primary">{title}</h2>
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Stat({ label, value, hint, accent = false }: { label: string; value: ReactNode; hint?: ReactNode; accent?: boolean }) {
  return (
    <div className="card p-5">
      <div className="text-sm text-fg-tertiary">{label}</div>
      <div className={`mt-1 text-2xl font-semibold tracking-tight tabular-nums ${accent ? 'text-accent' : ''}`}>{value}</div>
      {hint && <div className="mt-1 text-sm text-fg-quaternary">{hint}</div>}
    </div>
  );
}

export function SignalChip({ value }: { value: string }) {
  if (!value) return null;
  return (
    <span className="chip">
      <span className={`h-2 w-2 rounded-full ${SIGNAL_COLOR[value] ?? 'bg-neutral-300'}`} aria-hidden="true" />
      {value}
    </span>
  );
}
export function ProductChip({ value, label, own = false }: { value: string; label?: string; own?: boolean }) {
  if (!value || value === 'other') return null;
  return <Link to={`/stream?product=${encodeURIComponent(value)}`} className={`chip hover:border-border-l3 ${own || value === 'medo' ? 'border-accent/40 bg-accent/10 text-accent' : ''}`}>{label ?? (value === 'industry' ? '领域整体' : value)}</Link>;
}
export function SentimentChip({ value }: { value: string }) {
  const cls: Record<string, string> = { positive: 'text-success', negative: 'text-danger', mixed: 'text-warning', neutral: 'text-fg-tertiary' };
  if (!value || value === 'neutral') return null;
  return <span className={`text-xs font-medium ${cls[value] ?? ''}`}>{SENTIMENT_LABEL[value] ?? value}</span>;
}
export function StatusBadge({ value }: { value: string }) {
  const cls: Record<string, string> = { 待评估: 'bg-surface-l2 text-fg-secondary', 已确认: 'bg-info/10 text-info', 已排期: 'bg-warning/15 text-warning', 已上线: 'bg-success/15 text-success', 不做: 'bg-surface-l2 text-fg-quaternary line-through' };
  return <span className={`inline-flex h-7 items-center rounded-full px-2.5 text-xs font-medium ${cls[value] ?? 'bg-surface-l2 text-fg-secondary'}`}>{value}</span>;
}

/** 趋势：近 7 天 vs 前 7 天 */
export function Delta({ now, before }: { now: number; before: number }) {
  if (!now && !before) return <span className="text-xs text-fg-quaternary">近两周没新增</span>;
  const d = now - before;
  const cls = d > 0 ? 'text-success' : d < 0 ? 'text-fg-tertiary' : 'text-fg-tertiary';
  return <span className={`text-xs font-medium tabular-nums ${cls}`} title={`近 7 天 ${now} 条，前 7 天 ${before} 条`}>{d > 0 ? '↑' : d < 0 ? '↓' : '→'} 7 天 {now} 条{before ? `（${d >= 0 ? '+' : ''}${d}）` : ''}</span>;
}

/** 迷你折线：近 30 天每日条数 */
export function Sparkline({ daily, days = 30, className = 'h-8 w-24' }: { daily: { dt: string; c: number }[]; days?: number; className?: string }) {
  const pts = useMemo(() => {
    const map = new Map(daily.map((d) => [d.dt, d.c]));
    const today = Date.now();
    const out: number[] = [];
    for (let i = days - 1; i >= 0; i--) out.push(map.get(new Date(today - i * 86400_000).toISOString().slice(0, 10)) ?? 0);
    return out;
  }, [daily, days]);
  const max = Math.max(1, ...pts);
  const W = 100, H = 30;
  const d = pts.map((v, i) => `${(i / (days - 1)) * W},${H - (v / max) * (H - 2) - 1}`).join(' ');
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className={className} preserveAspectRatio="none" role="img" aria-label={`近 ${days} 天走势，峰值 ${max}`}>
      <polyline points={d} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" className="text-fg-secondary" />
    </svg>
  );
}

export function Empty({ text = '还没有数据', hint }: { text?: string; hint?: ReactNode }) {
  return <div className="rounded-xl border border-dashed border-border-l2 p-8 text-center text-sm text-fg-tertiary">{text}{hint && <div className="mt-1 text-xs text-fg-quaternary">{hint}</div>}</div>;
}
export function Loading() {
  return <div className="animate-pulse space-y-3 py-2" aria-busy="true" aria-label="加载中"><div className="h-4 w-1/3 rounded bg-surface-l2" /><div className="h-4 w-2/3 rounded bg-surface-l2" /><div className="h-4 w-1/2 rounded bg-surface-l2" /></div>;
}
export function ErrorBox({ error }: { error: unknown }) {
  return <div role="alert" className="rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-danger">加载失败：{String((error as Error)?.message ?? error)}</div>;
}

/** 横向分布条：一行一个类别。 */
export function Distribution({ data, colorOf, labelOf, max: maxIn, wide = false }: { data: Record<string, number>; colorOf?: (k: string) => string; labelOf?: (k: string) => string; max?: number; wide?: boolean }) {
  const entries = Object.entries(data).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return <Empty />;
  const max = maxIn ?? Math.max(...entries.map((e) => e[1]));
  return (
    <ul className="space-y-2">
      {entries.map(([k, v]) => (
        <li key={k} className={`grid ${wide ? 'grid-cols-[minmax(0,1fr)_minmax(4rem,30%)_auto]' : 'grid-cols-[minmax(0,8rem)_1fr_auto]'} items-center gap-3 text-sm`}>
          <span className={`text-fg-secondary ${wide ? 'break-words' : 'truncate'}`} title={labelOf ? labelOf(k) : k}>{labelOf ? labelOf(k) : k}</span>
          <span className="h-2 overflow-hidden rounded-full bg-surface-l2" aria-hidden="true">
            <span className={`block h-full rounded-full ${colorOf ? colorOf(k) : 'bg-fg-primary'}`} style={{ width: `${(100 * v) / max}%` }} />
          </span>
          <span className="tabular-nums text-fg-tertiary">{v}</span>
        </li>
      ))}
    </ul>
  );
}

export function Select({ label, value, onChange, options, className = '' }: { label: string; value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; className?: string }) {
  return (
    <label className={`flex items-center gap-2 text-sm text-fg-tertiary ${className}`}>
      <span className="sr-only sm:not-sr-only">{label}</span>
      <select aria-label={label} className="input h-9 w-auto min-w-0 pr-7 text-sm" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}

export function Tabs({ value, onChange, items }: { value: string; onChange: (v: string) => void; items: { value: string; label: string; count?: number }[] }) {
  return (
    <div role="tablist" className="flex flex-wrap gap-1 rounded-xl bg-button-secondary p-1">
      {items.map((t) => (
        <button key={t.value} role="tab" aria-selected={value === t.value} type="button" onClick={() => onChange(t.value)}
          className={`h-9 rounded-lg px-3.5 text-sm font-medium transition-colors ${value === t.value ? 'bg-surface-elevated text-fg-primary shadow-sm' : 'text-fg-secondary hover:text-fg-primary'}`}>
          {t.label}{t.count !== undefined && <span className="ml-1.5 text-xs text-fg-tertiary tabular-nums">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-overlay p-4 sm:items-center" onClick={onClose} role="presentation">
      <div role="dialog" aria-modal="true" aria-label={title} className="card max-h-[90vh] w-full max-w-2xl overflow-y-auto p-5 sm:p-6" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between"><h2 className="text-lg font-semibold">{title}</h2><button type="button" className="btn-ghost btn-sm" onClick={onClose} aria-label="关闭">✕</button></div>
        {children}
      </div>
    </div>
  );
}
