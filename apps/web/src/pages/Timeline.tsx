import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { Empty, ErrorBox, Loading, Page, ProductChip, Select, SignalChip, Tabs } from '../components/ui';
import { api, type Mention } from '../lib/api';
import { platformName } from '../lib/format';
import { useProductLabel, useProducts } from '../lib/products';

/** 产品动作 + 新品发布，按天排；同一话题只留影响力最高的一条。 */
export function Timeline() {
  const [sp, setSp] = useSearchParams();
  const kind = sp.get('kind') || '';
  const product = sp.get('product') || '';
  const days = sp.get('days') || '30';
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const { products } = useProducts();
  const label = useProductLabel();
  const moves = useQuery({ queryKey: ['mentions', 'tl', '产品动作', product, days], queryFn: () => api.mentions({ days, signal_type: '产品动作', product, useful_only: 1, order: 'impact', limit: 200 }) });
  const events = useQuery({ queryKey: ['mentions', 'tl', '新品发布', product, days], queryFn: () => api.mentions({ days, signal_type: '新品发布', product, useful_only: 1, order: 'impact', limit: 200 }) });
  const all: Mention[] = [...(kind === '新品发布' ? [] : moves.data?.items ?? []), ...(kind === '产品动作' ? [] : events.data?.items ?? [])];
  const seen = new Set<string>();
  const items = all.filter((m) => { const k = m.topic_id || `${m.platform}:${m.external_id}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => b.published_at.localeCompare(a.published_at));
  const byDay = new Map<string, Mention[]>();
  for (const m of items) byDay.set(m.published_at.slice(0, 10), [...(byDay.get(m.published_at.slice(0, 10)) ?? []), m]);
  const loading = moves.isLoading || events.isLoading;
  return (
    <Page eyebrow="各家在做什么" title="产品动态" intro="各家发了什么、改了什么价、谁出了新品。来自更新日志、官号、广告库和社区讨论，AI 判定为「产品动作」或「新品发布」的内容。"
      actions={<>
        <Tabs value={kind} onChange={(v) => set('kind', v)} items={[{ value: '', label: '全部' }, { value: '产品动作', label: '产品动作' }, { value: '新品发布', label: '新品发布' }]} />
        <Select label="产品" value={product} onChange={(v) => set('product', v)} options={[{ value: '', label: '全部产品' }, ...products.map((p) => ({ value: p.name, label: p.label }))]} />
        <Select label="时间" value={days} onChange={(v) => set('days', v)} options={[{ value: '7', label: '7 天' }, { value: '30', label: '30 天' }, { value: '90', label: '90 天' }]} />
      </>}>
      {(moves.error || events.error) && <ErrorBox error={moves.error ?? events.error} />}
      {loading ? <Loading /> : !items.length ? <Empty text="这段时间没有产品动作或新品发布" /> : (
        <ol className="relative border-l border-border-l2 pl-6">
          {[...byDay.entries()].map(([day, ms]) => (
            <li key={day} className="mb-8">
              <span className="absolute -left-1.5 mt-1.5 h-3 w-3 rounded-full border-2 border-surface-base bg-fg-secondary" aria-hidden="true" />
              <h2 className="mb-3 text-sm font-semibold tabular-nums text-fg-tertiary">{Number(day.slice(5, 7))} 月 {Number(day.slice(8, 10))} 日 · {['周日', '周一', '周二', '周三', '周四', '周五', '周六'][new Date(day + 'T00:00:00Z').getUTCDay()]}</h2>
              <ul className="space-y-3">
                {ms.map((m) => (
                  <li key={m.platform + m.external_id} className="card card-hover p-4 sm:p-5">
                    <div className="flex flex-wrap items-center gap-2"><ProductChip value={m.brand} label={label(m.brand)} /><SignalChip value={m.signal_type} /><span className="ml-auto text-xs text-fg-quaternary">{platformName(m.platform)} · 影响 {m.impact}</span></div>
                    <a href={m.url} target="_blank" rel="noopener noreferrer" className="mt-2 block text-base font-medium leading-snug hover:underline">{m.topic || m.summary_zh || m.title}</a>
                    {m.summary_zh && m.summary_zh !== m.topic && <p className="mt-1 text-sm text-fg-secondary">{m.summary_zh}</p>}
                    {m.why_useful && <p className="mt-1 text-xs text-fg-tertiary">有用在：{m.why_useful}</p>}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
      )}
    </Page>
  );
}
