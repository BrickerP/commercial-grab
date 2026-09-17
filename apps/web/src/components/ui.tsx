import { useId, type ReactNode } from 'react';
import { BRAND_LABEL, SENTIMENT_LABEL, SIGNAL_COLOR } from '../lib/api';

export function Page({ title, intro, actions, children }: { title: string; intro?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 lg:px-8">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          {intro && <p className="mt-1 text-sm text-fg-secondary">{intro}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </header>
      {children}
    </div>
  );
}

export function Section({ title, aside, children, className = '' }: { title: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <section className={`card p-4 sm:p-5 ${className}`} aria-labelledby={id}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 id={id} className="text-sm font-semibold text-fg-primary">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="card p-4">
      <div className="text-xs text-fg-tertiary">{label}</div>
      <div className="mt-1 text-2xl font-semibold tracking-tight tabular-nums">{value}</div>
      {hint && <div className="mt-1 text-xs text-fg-quaternary">{hint}</div>}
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
export function BrandChip({ value }: { value: string }) {
  if (!value) return null;
  const own = value === 'medo';
  return <span className={`chip ${own ? 'border-accent/40 bg-accent/10 text-accent' : ''}`}>{BRAND_LABEL[value] ?? value}</span>;
}
export function SentimentChip({ value }: { value: string }) {
  const cls: Record<string, string> = { positive: 'text-success', negative: 'text-danger', mixed: 'text-warning', neutral: 'text-fg-tertiary' };
  if (!value) return null;
  return <span className={`text-xs font-medium ${cls[value] ?? ''}`}>{SENTIMENT_LABEL[value] ?? value}</span>;
}

export function Empty({ text = '还没有数据' }: { text?: string }) {
  return <div className="rounded-xl border border-dashed border-border-l2 p-8 text-center text-sm text-fg-tertiary">{text}</div>;
}
export function Loading() {
  return <div className="animate-pulse space-y-3" aria-busy="true" aria-label="加载中"><div className="h-4 w-1/3 rounded bg-surface-l2" /><div className="h-4 w-2/3 rounded bg-surface-l2" /><div className="h-4 w-1/2 rounded bg-surface-l2" /></div>;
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
        <li key={k} className={`grid ${wide ? 'grid-cols-[minmax(0,1fr)_minmax(4rem,30%)_auto]' : 'grid-cols-[minmax(0,7rem)_1fr_auto]'} items-center gap-2 text-sm`}>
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

/** 按天堆叠柱状图（纯 SVG）。series: 每天每品牌的条数。 */
export function DailyBars({ rows, days }: { rows: { dt: string; brand: string; c: number }[]; days: number }) {
  const byDay = new Map<string, Record<string, number>>();
  const today = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today.getTime() - i * 86400_000).toISOString().slice(0, 10);
    byDay.set(d, {});
  }
  for (const r of rows) { const day = byDay.get(r.dt); if (day) day[r.brand] = (day[r.brand] ?? 0) + r.c; }
  const cols = [...byDay.entries()];
  const max = Math.max(1, ...cols.map(([, d]) => Object.values(d).reduce((a, b) => a + b, 0)));
  const W = 100, H = 40, gap = 0.6, bw = W / cols.length - gap;
  const palette: Record<string, string> = { medo: 'var(--color-accent)', lovable: 'hsl(330 60% 55%)', bolt: 'hsl(200 70% 50%)', v0: 'hsl(30 1% 40%)', replit: 'hsl(25 90% 55%)', base44: 'hsl(262 60% 55%)', manus: 'hsl(190 70% 40%)', emergent: 'hsl(142 45% 40%)', industry: 'hsl(45 100% 40%)', other: 'hsl(30 3% 70%)' };
  return (
    <figure>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-32 w-full" role="img" aria-label={`最近 ${days} 天每日相关提及数`} preserveAspectRatio="none">
        {cols.map(([dt, d], i) => {
          let y = H;
          return Object.entries(d).map(([brand, c]) => { const h = (c / max) * (H - 2); y -= h; return <rect key={dt + brand} x={i * (bw + gap)} y={y} width={bw} height={h} fill={palette[brand] ?? palette.other}><title>{`${dt} ${brand} ${c}`}</title></rect>; });
        })}
      </svg>
      <figcaption className="mt-1 flex justify-between text-xs text-fg-quaternary"><span>{cols[0]?.[0]}</span><span>峰值 {max}</span><span>{cols.at(-1)?.[0]}</span></figcaption>
      <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-fg-tertiary">
        {Object.entries(palette).filter(([b]) => rows.some((r) => r.brand === b)).map(([b, c]) => <li key={b} className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-sm" style={{ background: c }} aria-hidden="true" />{BRAND_LABEL[b] ?? b}</li>)}
      </ul>
    </figure>
  );
}

export function Select({ label, value, onChange, options, className = '' }: { label: string; value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; className?: string }) {
  return (
    <label className={`flex items-center gap-1.5 text-xs text-fg-tertiary ${className}`}>
      <span className="sr-only sm:not-sr-only">{label}</span>
      <select aria-label={label} className="input h-8 w-auto min-w-0 pr-7 text-xs" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}
