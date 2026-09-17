import { useInfiniteQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { MentionCard } from '../components/MentionCard';
import { Empty, ErrorBox, Loading, Page, Select } from '../components/ui';
import { api, BRAND_LABEL, PLATFORM_LABEL, SIGNALS } from '../lib/api';
import { useAuth } from '../lib/auth';

const PAGE = 30;
export function Stream() {
  const [sp, setSp] = useSearchParams();
  const { user } = useAuth();
  const f = { days: sp.get('days') || '7', brand: sp.get('brand') || '', platform: sp.get('platform') || '', signal_type: sp.get('signal') || '', q: sp.get('q') || '', order: sp.get('order') || 'published_at', relevant_only: sp.get('all') !== '1' };
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const q = useInfiniteQuery({
    queryKey: ['mentions', 'stream', f],
    queryFn: ({ pageParam }) => api.mentions({ ...f, limit: PAGE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (last.items.length < PAGE ? undefined : pages.length * PAGE),
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Page title="实时流" intro="每小时更新。可以按品牌、平台、信号类型筛，管理员登录后可以直接改标签。">
      <form className="card mb-4 flex flex-wrap items-center gap-2 p-3" role="search" onSubmit={(e) => e.preventDefault()}>
        <input className="input w-full sm:w-56" type="search" placeholder="搜原文或摘要" aria-label="搜索" defaultValue={f.q} onKeyDown={(e) => { if (e.key === 'Enter') set('q', (e.target as HTMLInputElement).value); }} onBlur={(e) => set('q', e.target.value)} />
        <Select label="时间" value={f.days} onChange={(v) => set('days', v)} options={[{ value: '1', label: '24 小时' }, { value: '7', label: '7 天' }, { value: '30', label: '30 天' }, { value: '365', label: '一年' }]} />
        <Select label="品牌" value={f.brand} onChange={(v) => set('brand', v)} options={[{ value: '', label: '全部品牌' }, ...Object.entries(BRAND_LABEL).map(([value, label]) => ({ value, label }))]} />
        <Select label="平台" value={f.platform} onChange={(v) => set('platform', v)} options={[{ value: '', label: '全部平台' }, ...Object.entries(PLATFORM_LABEL).map(([value, label]) => ({ value, label }))]} />
        <Select label="信号" value={f.signal_type} onChange={(v) => set('signal', v)} options={[{ value: '', label: '全部信号' }, ...SIGNALS.map((s) => ({ value: s, label: s }))]} />
        <Select label="排序" value={f.order} onChange={(v) => set('order', v)} options={[{ value: 'published_at', label: '最新在前' }, { value: 'impact', label: '影响力在前' }]} />
        <label className="ml-auto flex items-center gap-1.5 text-xs text-fg-tertiary"><input type="checkbox" checked={!f.relevant_only} onChange={(e) => set('all', e.target.checked ? '1' : '')} />含未打标 / 无关</label>
      </form>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : items.length ? (
        <div className="space-y-3">{items.map((m) => <MentionCard key={m.platform + m.external_id} m={m} admin={user} />)}</div>
      ) : <Empty text="这个筛选条件下没有内容" />}
      {q.hasNextPage && <div className="mt-4 text-center"><button type="button" className="btn-secondary" onClick={() => q.fetchNextPage()} disabled={q.isFetchingNextPage}>{q.isFetchingNextPage ? '加载中…' : '加载更多'}</button></div>}
    </Page>
  );
}
