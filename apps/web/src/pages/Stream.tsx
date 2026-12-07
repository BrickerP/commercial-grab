import { useInfiniteQuery } from '@tanstack/react-query';
import { Rss } from 'kubai-icons-react';
import { X } from 'kubai-icons-react/line';
import { useSearchParams } from 'react-router-dom';
import { MentionCard } from '../components/MentionCard';
import { Empty, ErrorBox, Loading, Page, Select } from '../components/ui';
import { api, MODULES, PLATFORM_LABEL, SIGNAL_TYPES } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useStreamDatasets, useProductLabel, useProducts, useSources } from '../lib/products';

const PAGE = 30;
const md = (day: string) => `${Number(day.slice(5, 7))} 月 ${Number(day.slice(8, 10))} 日`;

export function Stream() {
  const [sp, setSp] = useSearchParams();
  const { user } = useAuth();
  const { products } = useProducts();
  const label = useProductLabel();
  const datasets = useStreamDatasets();
  const mode = sp.get('mode') || 'useful';
  const start = sp.get('start') || '', end = sp.get('end') || '';
  const f = { dataset: sp.get('dataset') || '', days: sp.get('days') || '7', start, end, product: sp.get('product') || '', platform: sp.get('platform') || '', signal_type: sp.get('signal') || '', module: sp.get('module') || '', source_id: sp.get('source') || '', q: sp.get('q') || '', order: sp.get('order') || 'published_at',
    relevant_only: mode !== 'all', useful_only: mode === 'useful' };
  const { sources } = useSources(Boolean(f.source_id));
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); if (k === 'days') { n.delete('start'); n.delete('end'); } setSp(n, { replace: true }); };
  const clear = (...ks: string[]) => { const n = new URLSearchParams(sp); ks.forEach((k) => n.delete(k)); setSp(n, { replace: true }); };
  const q = useInfiniteQuery({
    queryKey: ['mentions', 'stream', f],
    queryFn: ({ pageParam }) => api.mentions({ ...f, limit: PAGE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (last.items.length < PAGE ? undefined : pages.length * PAGE),
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const srcName = f.source_id ? sources.find((s) => s.id === f.source_id)?.name : '';
  const active: { key: string[]; text: string }[] = [
    ...(start && end ? [{ key: ['start', 'end'], text: start === end ? md(start) : `${md(start)} – ${md(end)}` }] : []),
    ...(f.module ? [{ key: ['module'], text: `模块：${f.module}` }] : []),
    ...(f.source_id ? [{ key: ['source'], text: `信息源：${srcName || f.source_id}` }] : []),
    ...(f.q ? [{ key: ['q'], text: `搜索：${f.q}` }] : []),
  ];
  return (
    <Page eyebrow="原始材料" title="内容流" intro={`雷达抓回来的每一条内容和 AI 的判断。默认只看「有用」的。${user ? '点标签可以直接改。' : ''}`}>
      <form className="card rise mb-4 p-3" role="search" onSubmit={(e) => e.preventDefault()}>
        <div className="flex flex-wrap items-center gap-2">
          <input className="input w-full sm:w-60" type="search" placeholder="搜原文、摘要或话题，回车搜索" aria-label="搜索内容" defaultValue={f.q} key={f.q} onKeyDown={(e) => { if (e.key === 'Enter') set('q', (e.target as HTMLInputElement).value.trim()); }} />
          {/* 只开放了一个数据集时不显示：选项只有一个的筛选器没有意义。第一个是默认值，不写进地址 */}
          {datasets.length > 1 && <Select label="数据集" value={f.dataset || datasets[0].id} onChange={(v) => set('dataset', v === datasets[0].id ? '' : v)} options={datasets.map((d) => ({ value: d.id, label: d.name }))} />}
          <Select label="范围" value={mode} onChange={(v) => set('mode', v)} options={[{ value: 'useful', label: '只看有用' }, { value: 'relevant', label: '全部相关' }, { value: 'all', label: '全部抓取' }]} />
          {!(start && end) && <Select label="时间" value={f.days} onChange={(v) => set('days', v)} options={[{ value: '1', label: '24 小时' }, { value: '7', label: '7 天' }, { value: '30', label: '30 天' }, { value: '365', label: '一年' }]} />}
          <Select label="产品" value={f.product} onChange={(v) => set('product', v)} options={[{ value: '', label: '全部产品' }, ...products.map((p) => ({ value: p.name, label: p.label })), { value: 'industry', label: '领域整体' }]} />
          <Select label="信号" value={f.signal_type} onChange={(v) => set('signal', v)} options={[{ value: '', label: '全部信号' }, ...SIGNAL_TYPES.map((s) => ({ value: s, label: s }))]} />
          <Select label="模块" value={f.module} onChange={(v) => set('module', v)} options={[{ value: '', label: '全部模块' }, ...MODULES.map((m) => ({ value: m, label: m }))]} />
          <Select label="平台" value={f.platform} onChange={(v) => set('platform', v)} options={[{ value: '', label: '全部平台' }, ...Object.entries(PLATFORM_LABEL).map(([value, l]) => ({ value, label: l }))]} />
          <Select label="排序" value={f.order} onChange={(v) => set('order', v)} options={[{ value: 'published_at', label: '最新在前' }, { value: 'impact', label: '影响力在前' }]} />
        </div>
        {active.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border-l1 pt-2">
            {active.map((a) => <span key={a.key.join()} className="chip">{a.text}<button type="button" className="-mr-1 grid h-5 w-5 place-items-center rounded-full hover:bg-button-ghost-hover" aria-label={`清除「${a.text}」`} onClick={() => clear(...a.key)}><X size={12} /></button></span>)}
          </div>
        )}
      </form>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <div className="card p-6"><Loading lines={6} /></div> : items.length ? (
        <div className="space-y-3">{items.map((m) => <MentionCard key={m.platform + m.external_id} m={m} admin={user} productLabel={label} />)}</div>
      ) : <Empty icon={<Rss size={18} />} text="这个筛选条件下没有内容" hint="换个时间范围，或者切到「全部相关」看看" />}
      {q.hasNextPage && <div className="mt-5 text-center"><button type="button" className="btn-secondary" onClick={() => q.fetchNextPage()} disabled={q.isFetchingNextPage}>{q.isFetchingNextPage ? '加载中…' : '加载更多'}</button></div>}
    </Page>
  );
}
