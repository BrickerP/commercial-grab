import { useInfiniteQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { MentionText } from '../components/intel';
import { Empty, ErrorBox, Loading, Select } from '../components/ui';
import { api, type Mention } from '../lib/api';
import { platformName, spaced } from '../lib/format';
import { useProductLabel, useProducts } from '../lib/products';

const dayOf = (raw: string) => {
  if (!raw) return '原文日期未知';
  const instant = Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(raw) ? raw : raw.replace(' ', 'T') + 'Z');
  if (!Number.isFinite(instant)) return '原文日期未知';
  return new Date(instant + 8 * 3600_000).toISOString().slice(0, 10);
};

function Move({ mentions }: { mentions: Mention[] }) {
  const label = useProductLabel();
  const main = mentions.find((m) => m.source_role === 'official') ?? mentions[0];
  const product = main.brand ? label(main.brand) : '';
  const heading = main.topic || main.summary_zh || main.title || main.text.slice(0, 120);
  return (
    <li className="intel-text">
      <div className="intel-meta">
        {product && <strong>{product}</strong>}<span>{main.signal_type}</span>
        <span>{[...new Set(mentions.map((m) => platformName(m.platform)))].join(' · ')}</span>
      </div>
      <h3>{spaced(heading)}</h3>
      {main.summary_zh && heading !== main.summary_zh && <p>{main.summary_zh}</p>}
      <details>
        <summary>查看 {mentions.length} 条来源与原文</summary>
        <ul className="divide-y divide-border-l1">{mentions.map((m) => (
          <li className="py-3" key={m.platform + ':' + m.external_id}><MentionText item={m} /></li>
        ))}</ul>
      </details>
    </li>
  );
}

/** 同一动态只列一次，保留已加载的各平台原始依据。 */
export function TimelinePanel() {
  const [params, setParams] = useSearchParams();
  const kind = params.get('kind') ?? '';
  const product = params.get('product') ?? '';
  const days = params.get('days') ?? '30';
  const set = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    setParams(next, { replace: true });
  };
  const { products } = useProducts();
  const q = useInfiniteQuery({
    queryKey: ['mentions', 'timeline', kind, product, days],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => Promise.all((kind ? [kind] : ['产品动作', '新品发布']).map((type) =>
      api.mentions({ days, signal_type: type, product, useful_only: 1, limit: 30, offset: pageParam }))),
    getNextPageParam: (page, _pages, offset) => page.some((result) => result.items.length === 30) ? offset + 30 : undefined,
  });
  const ordered = (q.data?.pages.flatMap((p) => p.flatMap((r) => r.items)) ?? [])
    .sort((a, b) => b.published_at.localeCompare(a.published_at));
  const seen = new Set<string>();
  const events = new Map<string, Mention[]>();
  for (const m of ordered) {
    const id = m.platform + ':' + m.external_id;
    if (seen.has(id)) continue;
    seen.add(id);
    const key = m.topic_id || m.url || id;
    const entries = events.get(key);
    if (entries) entries.push(m); else events.set(key, [m]);
  }
  const groups = new Map<string, Mention[][]>();
  for (const items of events.values()) {
    const key = dayOf(items[0].published_at);
    const day = groups.get(key);
    if (day) day.push(items); else groups.set(key, [items]);
  }
  return (
    <div className="intel-stack">
      <div className="intel-controls">
        <Select label="动态类别" value={kind} onChange={(v) => set('kind', v)}
          options={[{ value: '', label: '全部动态' }, { value: '产品动作', label: '产品动作' }, { value: '新品发布', label: '新品发布' }]} />
        <Select label="产品" value={product} onChange={(v) => set('product', v)}
          options={[{ value: '', label: '所有产品' }, ...products.map((p) => ({ value: p.name, label: p.label }))]} />
        <Select label="时间范围" value={days} onChange={(v) => set('days', v)}
          options={['7', '30', '90'].map((value) => ({ value, label: `近 ${value} 天` }))} />
      </div>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : groups.size ? [...groups].map(([day, rows]) => <section key={day}>
        <h2 className="intel-section mb-3">{day}</h2>
        <ul className="intel-list">{rows.map((list) => <Move key={list[0].platform + ':' + list[0].external_id} mentions={list} />)}</ul>
      </section>) : !q.error && <Empty text="这段时间没有匹配的产品动作或新品发布" />}
      {q.hasNextPage && <button type="button" className="btn-secondary justify-self-center" disabled={q.isFetchingNextPage}
        onClick={() => void q.fetchNextPage()}>查看更早动态</button>}
    </div>
  );
}
