import { X } from 'kubai-icons-react/line';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { SENTIMENT_LABEL, SIGNAL_COLOR } from '../lib/api';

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

export function Section({ title, aside, children, className = '', kicker, id }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string; kicker?: string; id?: string }) {
  const hid = useId();
  return (
    <section id={id} className={`card rise p-5 sm:p-6 ${className}`} aria-labelledby={hid}>
      <div className="mb-4 flex items-start justify-between gap-3">
        <div className="min-w-0">
          {kicker && <div className="kicker mb-1">{kicker}</div>}
          <h2 id={hid} className="text-lg font-semibold tracking-tight text-fg-primary">{title}</h2>
        </div>
        {aside && <div className="shrink-0">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

export function MoreLink({ to, children }: { to: string; children: ReactNode }) {
  return <Link to={to} className="inline-flex h-8 items-center rounded-lg px-2 text-sm text-fg-tertiary transition-colors hover:bg-button-ghost-hover hover:text-fg-primary">{children}<span aria-hidden="true" className="ml-1">→</span></Link>;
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

export function SignalDot({ value, className = '' }: { value: string; className?: string }) {
  return <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${SIGNAL_COLOR[value] ?? 'bg-neutral-300'} ${className}`} aria-hidden="true" />;
}
export function SignalChip({ value, small = false }: { value: string; small?: boolean }) {
  if (!value) return null;
  return <span className={`chip ${small ? 'chip-sm' : ''}`}><SignalDot value={value} />{value}</span>;
}
export function ProductChip({ value, label, own = false, small = false }: { value: string; label?: string; own?: boolean; small?: boolean }) {
  if (!value || value === 'other') return null;
  return <Link to={`/evidence?tab=all&product=${encodeURIComponent(value)}`} className={`chip ${small ? 'chip-sm' : ''} hover:border-border-l3 ${own || value === 'wizstar' ? 'border-accent/40 bg-accent/10 text-accent' : ''}`}>{label ?? (value === 'industry' ? '领域整体' : value)}</Link>;
}
export function SentimentChip({ value }: { value: string }) {
  const cls: Record<string, string> = { positive: 'text-success', negative: 'text-danger', mixed: 'text-warning', neutral: 'text-fg-tertiary' };
  if (!value || value === 'neutral') return null;
  return <span className={`text-xs font-medium ${cls[value] ?? ''}`}>{SENTIMENT_LABEL[value] ?? value}</span>;
}
export function StatusBadge({ value }: { value: string }) {
  const cls: Record<string, string> = { 待评估: 'bg-surface-l2 text-fg-secondary', 已确认: 'bg-info/10 text-info', 已排期: 'bg-warning/15 text-warning', 已上线: 'bg-success/15 text-success', 不做: 'bg-surface-l2 text-fg-quaternary line-through' };
  return <span className={`inline-flex h-6 items-center rounded-full px-2.5 text-xs font-medium ${cls[value] ?? 'bg-surface-l2 text-fg-secondary'}`}>{value}</span>;
}
export function NewBadge() {
  return <span className="inline-flex h-5 items-center rounded-full bg-accent/12 px-1.5 text-[11px] font-semibold text-accent">新</span>;
}

/** 趋势：近 7 天 vs 前 7 天 */
export function Delta({ now, before }: { now: number; before: number }) {
  if (!now && !before) return <span className="text-xs text-fg-quaternary">近两周没新增</span>;
  if (!before) return <span className="text-xs font-medium tabular-nums text-success" title={`近 7 天 ${now} 条，前 7 天 0 条`}>近 7 天新出现 · {now} 条</span>;
  const d = now - before;
  const cls = d > 0 ? 'text-success' : 'text-fg-tertiary';
  return <span className={`text-xs font-medium tabular-nums ${cls}`} title={`近 7 天 ${now} 条，前 7 天 ${before} 条`}>{d > 0 ? '↑' : d < 0 ? '↓' : '→'} 近 7 天 {now} 条（{d >= 0 ? '+' : ''}{d}）</span>;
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

/** 横向分布条：一行一个类别。 */
export function Distribution({ data, colorOf, labelOf, max: maxIn, wide = false, hrefOf }: { data: Record<string, number>; colorOf?: (k: string) => string; labelOf?: (k: string) => string; max?: number; wide?: boolean; hrefOf?: (k: string) => string }) {
  const entries = Object.entries(data).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return <Empty />;
  const max = maxIn ?? Math.max(...entries.map((e) => e[1]));
  return (
    <ul className="space-y-1">
      {entries.map(([k, v]) => {
        const name = labelOf ? labelOf(k) : k;
        const row = (
          <>
            <span className={`text-fg-secondary ${wide ? 'break-words' : 'truncate'}`} title={name}>{name}</span>
            <span className="h-1.5 overflow-hidden rounded-full bg-surface-l2" aria-hidden="true">
              <span className={`block h-full rounded-full ${colorOf ? colorOf(k) : 'bg-fg-secondary'}`} style={{ width: `${Math.max(4, (100 * v) / max)}%` }} />
            </span>
            <span className="tabular-nums text-fg-tertiary">{v}</span>
          </>
        );
        const cls = `grid ${wide ? 'grid-cols-[minmax(0,1fr)_minmax(4rem,30%)_auto]' : 'grid-cols-[minmax(0,7.5rem)_1fr_2.5rem]'} items-center gap-3 px-2 py-1.5 text-sm`;
        return <li key={k}>{hrefOf ? <Link to={hrefOf(k)} className={`${cls} link-row`}>{row}</Link> : <div className={cls}>{row}</div>}</li>;
      })}
    </ul>
  );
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
