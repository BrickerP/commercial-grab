import { useInfiniteQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { Empty, ErrorBox, Loading, Select, StatusBadge } from '../components/ui';
import { api, TOPIC_KINDS, TOPIC_STATUS, TRACKS, TRACK_LABEL, type Topic } from '../lib/api';
import { useProductLabel, useProducts } from '../lib/products';
import { fmtDate, spaced } from '../lib/format';
import { TopicDetail } from './TopicDetail';

function TopicRow({ t, onOpen }: { t: Topic; onOpen: () => void }) {
  const label = useProductLabel();
  return (
    <li className="intel-entry">
      <div className="intel-text">
        <div className="intel-meta">
          <span>{t.kind}</span><StatusBadge value={t.status} />
          {t.products.length > 0 && <span>{t.products.slice(0, 3).map(label).join(' · ')}{t.products.length > 3 && ' 等'}</span>}
        </div>
        <h3>{spaced(t.title_override || t.title)}</h3>
        {t.description && <p className="line-clamp-2">{spaced(t.description)}</p>}
        <div className="intel-meta mt-2">
          <span>{t.mention_count === 1 ? '单条提及' : `${t.mention_count} 条提及`}</span>
          <span>近 7 天新增 {t.new_7d} 条</span>
          <time>最近提及 {fmtDate(t.last_seen)}</time>
        </div>
      </div>
      <button type="button" className="btn-secondary" onClick={onOpen} aria-label={`核对话题 ${t.title_override || t.title}`}>查看话题</button>
    </li>
  );
}

export function TopicsPanel() {
  const [params, setParams] = useSearchParams();
  const kind = params.get('kind') || '';
  const tail = params.get('tail') === '1';
  const selected = params.get('topic') || '';
  const criteria = {
    kind, status: params.get('status') ?? '', product: params.get('product') ?? '',
    q: params.get('q') ?? '', order: params.get('order') ?? 'hot', track: params.get('track') ?? '', min_count: tail ? 1 : 2,
  };
  const set = (k: string, v: string, push = false) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v); else next.delete(k);
    if (k === 'track') next.delete('product');
    setParams(next, { replace: !push });
  };
  const { products } = useProducts();
  const q = useInfiniteQuery({
    queryKey: ['topics', criteria], queryFn: ({ pageParam }) => api.topics({ ...criteria, limit: 30, offset: pageParam }),
    initialPageParam: 0, getNextPageParam: (last, _pages, offset) => last.items.length === 30 ? offset + 30 : undefined,
  });
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];
  const items = [...new Map(rows.map((t) => [t.topic_id, t])).values()];
  const hidden = q.data?.pages[0]?.hidden ?? 0;
  return (
    <section className="intel-stack">
      <form className="intel-controls" role="search" onSubmit={(e) => {
        e.preventDefault();
        set('q', String(new FormData(e.currentTarget).get('q') ?? '').trim());
      }}>
        <input className="input" name="q" type="search" placeholder="搜索话题或说明" aria-label="搜索话题" defaultValue={criteria.q} key={criteria.q} />
        <button className="btn-secondary" type="submit">搜索</button>
        <Select label="话题类型" value={kind} onChange={(v) => set('kind', v)}
          options={[{ value: '', label: '所有话题' }, ...TOPIC_KINDS.map((v) => ({ value: v, label: v }))]} />
        <Select label="处理进度" value={criteria.status} onChange={(v) => set('status', v)}
          options={[{ value: '', label: '所有进度' }, ...TOPIC_STATUS.map((v) => ({ value: v, label: v }))]} />
        <Select label="排序方式" value={criteria.order} onChange={(v) => set('order', v)}
          options={[{ value: 'hot', label: '近 7 天最热' }, { value: 'count', label: '累计最多' }, { value: 'new', label: '最近提及' }]} />
        <Select label="赛道" value={criteria.track} onChange={(v) => set('track', v)}
          options={[{ value: '', label: '所有赛道' }, ...TRACKS.map((t) => ({ value: t, label: TRACK_LABEL[t] }))]} />
        <Select label="涉及产品" value={criteria.product} onChange={(v) => set('product', v)} options={[
          { value: '', label: '所有产品' }, ...products.filter((p) => !criteria.track || p.track === criteria.track || p.tracks.some((t) => t === criteria.track))
            .map((p) => ({ value: p.name, label: p.label })),
        ]} />
        <button className="btn-ghost btn-sm" type="button" onClick={() => setParams({ view: 'topics' }, { replace: true })}>重置</button>
      </form>
      {(hidden > 0 || tail) && <label className="flex items-center gap-2 text-sm text-fg-secondary">
        <input type="checkbox" checked={tail} onChange={(e) => set('tail', e.target.checked ? '1' : '')} />
        同时显示只有一次提及的话题{!tail && `（${hidden} 个）`}
      </label>}
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : items.length ? <ul className="intel-list">
        {items.map((t) => <TopicRow key={t.topic_id} t={t} onOpen={() => set('topic', t.topic_id, true)} />)}
      </ul> : !q.error && <Empty text="没有匹配的话题" hint={hidden ? '可勾选单次提及，查看较早的线索。' : '试试搜索其他说法或清空筛选。'} />}
      {q.hasNextPage && <button type="button" className="btn-secondary justify-self-center" disabled={q.isFetchingNextPage}
        onClick={() => void q.fetchNextPage()}>查看更多话题</button>}
      {selected && <TopicDetail id={selected} key={selected} onClose={() => set('topic', '')} onSelect={(id) => set('topic', id)} />}
    </section>
  );
}
