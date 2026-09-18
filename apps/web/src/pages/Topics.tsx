import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { Delta, Empty, ErrorBox, Loading, Page, ProductChip, Select, Sparkline, StatusBadge, Tabs } from '../components/ui';
import { useAuth } from '../lib/auth';
import { api, TOPIC_KINDS, TOPIC_STATUS, type Topic } from '../lib/api';
import { fmtDate } from '../lib/format';
import { useProductLabel, useProducts } from '../lib/products';

export function TopicRow({ t }: { t: Topic }) {
  const label = useProductLabel();
  return (
    <li className="card flex flex-col gap-3 p-5 transition-colors hover:border-border-l2 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <Link to={`/topics/${t.topic_id}`} className="text-base font-medium leading-snug hover:underline">{t.title_override || t.title}</Link>
        {t.description && <p className="mt-1 text-sm text-fg-secondary line-clamp-2">{t.description}</p>}
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-fg-tertiary">
          <StatusBadge value={t.status} />
          {t.products.slice(0, 5).map((p) => <ProductChip key={p} value={p} label={label(p)} />)}
          <span>{fmtDate(t.first_seen)} ～ {fmtDate(t.last_seen)}</span>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-5 sm:flex-col sm:items-end sm:gap-1">
        <div className="text-2xl font-semibold tabular-nums leading-none">{t.mention_count}<span className="ml-1 text-xs font-normal text-fg-tertiary">条 · {t.author_count} 人</span></div>
        <Delta now={t.new_7d} before={t.prev_7d} />
        <Sparkline daily={t.daily} />
      </div>
    </li>
  );
}

export function Topics({ blockers = false }: { blockers?: boolean }) {
  const { user } = useAuth();
  const [sp, setSp] = useSearchParams();
  const kind = blockers ? '卡点' : sp.get('kind') || '需求';
  const f = { status: sp.get('status') || '', product: sp.get('product') || '', q: sp.get('q') || '', order: sp.get('order') || 'hot' };
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const { products } = useProducts();
  const q = useQuery({ queryKey: ['topics', kind, f], queryFn: () => api.topics({ kind, ...f, limit: 200 }) });
  const items = q.data?.items ?? [];
  const intro = blockers ? '用户在哪一步卡住、报什么错。同一个问题归成一条，直接当文档 / FAQ 的选题。' : '同一个意思的话归成一个话题：多少人在说、趋势往哪走、来自哪些产品的用户。';
  return (
    <Page title={blockers ? '卡点' : '需求与话题'} intro={intro}>
      {!blockers && <div className="mb-4"><Tabs value={kind} onChange={(v) => set('kind', v)} items={TOPIC_KINDS.filter((k) => k !== '卡点').map((k) => ({ value: k, label: k }))} /></div>}
      <form className="mb-4 flex flex-wrap items-center gap-2" role="search" onSubmit={(e) => e.preventDefault()}>
        <input className="input w-full sm:w-64" type="search" placeholder="搜话题" aria-label="搜索" defaultValue={f.q} onKeyDown={(e) => { if (e.key === 'Enter') set('q', (e.target as HTMLInputElement).value); }} onBlur={(e) => set('q', e.target.value)} />
        <Select label="状态" value={f.status} onChange={(v) => set('status', v)} options={[{ value: '', label: '全部状态' }, ...TOPIC_STATUS.map((s) => ({ value: s, label: s }))]} />
        <Select label="产品" value={f.product} onChange={(v) => set('product', v)} options={[{ value: '', label: '全部产品' }, ...products.map((p) => ({ value: p.name, label: p.label }))]} />
        <Select label="排序" value={f.order} onChange={(v) => set('order', v)} options={[{ value: 'hot', label: '最近最热' }, { value: 'count', label: '总量最多' }, { value: 'new', label: '最近更新' }]} />
        <span className="ml-auto text-sm text-fg-tertiary tabular-nums">{items.length} 个话题</span>
      </form>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : items.length ? <ul className="space-y-3">{items.map((t) => <TopicRow key={t.topic_id} t={t} />)}</ul> : <Empty text="还没有话题" hint={user ? '打标后由归并任务生成；可在「任务与费用」里手动跑「归并话题」' : '有用的内容会自动归并成话题，每小时更新'} />}
    </Page>
  );
}
