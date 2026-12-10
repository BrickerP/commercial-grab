import { useQuery } from '@tanstack/react-query';
import { Lightbulb } from 'kubai-icons-react/line';
import { Link, useSearchParams } from 'react-router-dom';
import { Delta, Empty, ErrorBox, Loading, Page, Select, Sparkline, StatusBadge, Tabs } from '../components/ui';
import { api, TOPIC_KINDS, TOPIC_STATUS, TRACKS, TRACK_LABEL, type Topic } from '../lib/api';
import { useProductLabel, useProducts } from '../lib/products';
import { spaced } from '../lib/format';

export function TopicRow({ t }: { t: Topic }) {
  const label = useProductLabel();
  return (
    <li>
      <Link to={`/topics/${t.topic_id}`} className="card card-hover group flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:p-5">
        <div className="min-w-0 flex-1">
          <div className="font-medium leading-snug group-hover:underline">{spaced(t.title_override || t.title)}</div>
          {t.description && <p className="mt-1 text-sm text-fg-tertiary line-clamp-2">{spaced(t.description)}</p>}
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-fg-tertiary">
            {t.status !== '待评估' && <StatusBadge value={t.status} />}
            {t.products.slice(0, 4).map((p) => <span key={p} className="chip chip-sm">{label(p)}</span>)}
            {t.products.length > 4 && <span>等 {t.products.length} 个产品</span>}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-4 sm:w-56 sm:justify-end">
          <Sparkline daily={t.daily} className="h-8 w-24 text-fg-secondary" />
          <div className="text-right">
            <div className="text-2xl font-semibold leading-none tabular-nums">{t.mention_count}<span className="ml-1 text-xs font-normal text-fg-tertiary">条{t.author_count ? ` · ${t.author_count} 人` : ''}</span></div>
            <div className="mt-1"><Delta now={t.new_7d} before={t.prev_7d} /></div>
          </div>
        </div>
      </Link>
    </li>
  );
}

export function Topics({ blockers = false }: { blockers?: boolean }) {
  const intro = blockers ? '用户在哪一步卡住、报什么错。同一类问题归成一条，直接当文档、FAQ 或排期的选题。' : '同一个意思的话归成一个话题：多少人在说、趋势往哪走、来自哪些产品的用户。';
  return (
    <Page eyebrow={blockers ? '用户在哪里卡住' : '用户想要什么'} title={blockers ? '卡点' : '需求与话题'} intro={intro}>
      <TopicsPanel blockers={blockers} />
    </Page>
  );
}

/** 话题列表本体：产品情报页的「用户话题」页签也用它 */
export function TopicsPanel({ blockers = false }: { blockers?: boolean }) {
  const [sp, setSp] = useSearchParams();
  const kind = blockers ? '用户卡点' : sp.get('kind') || '需求求助';
  // 默认收起只有 1 条的长尾话题：它们多半还没被归并，看了也判断不了热度
  const tail = sp.get('tail') === '1';
  const f = { status: sp.get('status') || '', product: sp.get('product') || '', q: sp.get('q') || '', order: sp.get('order') || 'hot' };
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const { products } = useProducts();
  const q = useQuery({ queryKey: ['topics', kind, f, tail], queryFn: () => api.topics({ kind, ...f, limit: 200, min_count: tail ? 1 : 2 }) });
  // 话题没有自己的赛道字段：按它涉及的产品算，沾到这条赛道的产品就算
  const track = sp.get('track') || '';
  const inTrack = new Set(products.filter((p) => p.track === track).map((p) => p.name));
  const items = (q.data?.items ?? []).filter((t) => !track || t.products.some((p) => inTrack.has(p)));
  const hidden = q.data?.hidden ?? 0;
  return (
    <>
      {!blockers && <div className="mb-4"><Tabs label="话题类型" value={kind} onChange={(v) => set('kind', v)} items={TOPIC_KINDS.filter((k) => k !== '用户卡点').map((k) => ({ value: k, label: k }))} /></div>}
      <form className="mb-4 flex flex-wrap items-center gap-2" role="search" onSubmit={(e) => e.preventDefault()}>
        <input className="input w-full sm:w-64" type="search" placeholder="搜话题，回车搜索" aria-label="搜索话题" defaultValue={f.q} key={f.q} onKeyDown={(e) => { if (e.key === 'Enter') set('q', (e.target as HTMLInputElement).value.trim()); }} />
        <Select label="状态" value={f.status} onChange={(v) => set('status', v)} options={[{ value: '', label: '全部状态' }, ...TOPIC_STATUS.map((s) => ({ value: s, label: s }))]} />
        <Select label="赛道" value={track} onChange={(v) => set('track', v)} options={[{ value: '', label: '全部赛道' }, ...TRACKS.map((t) => ({ value: t, label: TRACK_LABEL[t] }))]} />
        <Select label="产品" value={f.product} onChange={(v) => set('product', v)} options={[{ value: '', label: '全部产品' }, ...products.filter((p) => !track || p.track === track).map((p) => ({ value: p.name, label: p.label }))]} />
        <Select label="排序" value={f.order} onChange={(v) => set('order', v)} options={[{ value: 'hot', label: '近 7 天最热' }, { value: 'count', label: '累计最多' }, { value: 'new', label: '最近有新提及' }]} />
        <span className="ml-auto text-sm text-fg-tertiary tabular-nums">{items.length} 个话题</span>
      </form>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <div className="card p-6"><Loading lines={6} /></div> : items.length ? <ul className="space-y-2.5">{items.map((t) => <TopicRow key={t.topic_id} t={t} />)}</ul>
        : <Empty icon={<Lightbulb size={18} />} text={hidden ? '还没有被 2 条以上内容提到的话题' : '还没有话题'} hint="打标后由归并任务生成；每天早上还会自动去重合并" />}
      {(hidden > 0 || tail) && (
        <div className="mt-4 text-center">
          <button type="button" className="btn-ghost" onClick={() => set('tail', tail ? '' : '1')}>{tail ? '收起只有 1 条的话题' : `还有 ${hidden} 个只被提到 1 次的话题，展开看看`}</button>
        </div>
      )}
    </>
  );
}
