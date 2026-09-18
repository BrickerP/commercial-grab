import { useInfiniteQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { MentionCard } from '../components/MentionCard';
import { Empty, ErrorBox, Loading, Page, Select } from '../components/ui';
import { api, PLATFORM_LABEL, SIGNAL_TYPES } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useProductLabel, useProducts } from '../lib/products';

const PAGE = 30;
export function Stream() {
  const [sp, setSp] = useSearchParams();
  const { user } = useAuth();
  const { products, sources } = useProducts();
  const label = useProductLabel();
  const mode = sp.get('mode') || 'useful';
  const f = { days: sp.get('days') || '7', product: sp.get('product') || '', platform: sp.get('platform') || '', signal_type: sp.get('signal') || '', source_id: sp.get('source') || '', q: sp.get('q') || '', order: sp.get('order') || 'published_at',
    relevant_only: mode !== 'all', useful_only: mode === 'useful' };
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const q = useInfiniteQuery({
    queryKey: ['mentions', 'stream', f],
    queryFn: ({ pageParam }) => api.mentions({ ...f, limit: PAGE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (last.items.length < PAGE ? undefined : pages.length * PAGE),
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const srcName = f.source_id ? sources.find((s) => s.id === f.source_id)?.name : '';
  return (
    <Page title="内容流" intro={`原始材料。默认只看 AI 判定「有用」的，也可以切到全部相关或全部抓取。${user ? '点标签可以直接改。' : ''}`}>
      <form className="card mb-4 flex flex-wrap items-center gap-2 p-3" role="search" onSubmit={(e) => e.preventDefault()}>
        <input className="input w-full sm:w-56" type="search" placeholder="搜原文、摘要或话题" aria-label="搜索" defaultValue={f.q} onKeyDown={(e) => { if (e.key === 'Enter') set('q', (e.target as HTMLInputElement).value); }} onBlur={(e) => set('q', e.target.value)} />
        <Select label="范围" value={mode} onChange={(v) => set('mode', v)} options={[{ value: 'useful', label: '只看有用' }, { value: 'relevant', label: '全部相关' }, { value: 'all', label: '全部抓取（含无关 / 未打标）' }]} />
        <Select label="时间" value={f.days} onChange={(v) => set('days', v)} options={[{ value: '1', label: '24 小时' }, { value: '7', label: '7 天' }, { value: '30', label: '30 天' }, { value: '365', label: '一年' }]} />
        <Select label="产品" value={f.product} onChange={(v) => set('product', v)} options={[{ value: '', label: '全部产品' }, ...products.map((p) => ({ value: p.name, label: p.label })), { value: 'industry', label: '领域整体' }]} />
        <Select label="平台" value={f.platform} onChange={(v) => set('platform', v)} options={[{ value: '', label: '全部平台' }, ...Object.entries(PLATFORM_LABEL).map(([value, label]) => ({ value, label }))]} />
        <Select label="信号" value={f.signal_type} onChange={(v) => set('signal', v)} options={[{ value: '', label: '全部信号' }, ...SIGNAL_TYPES.map((s) => ({ value: s, label: s }))]} />
        <Select label="排序" value={f.order} onChange={(v) => set('order', v)} options={[{ value: 'published_at', label: '最新在前' }, { value: 'impact', label: '影响力在前' }]} />
        {f.source_id && <span className="chip">信息源：{srcName || f.source_id}<button type="button" className="ml-1" aria-label="清除信息源筛选" onClick={() => set('source', '')}>✕</button></span>}
      </form>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : items.length ? (
        <div className="space-y-3">{items.map((m) => <MentionCard key={m.platform + m.external_id} m={m} admin={user} productLabel={label} />)}</div>
      ) : <Empty text="这个筛选条件下没有内容" />}
      {q.hasNextPage && <div className="mt-4 text-center"><button type="button" className="btn-secondary" onClick={() => q.fetchNextPage()} disabled={q.isFetchingNextPage}>{q.isFetchingNextPage ? '加载中…' : '加载更多'}</button></div>}
    </Page>
  );
}
