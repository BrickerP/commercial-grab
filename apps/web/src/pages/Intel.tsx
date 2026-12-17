import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { CARD_KIND_LABEL, CARD_STATUSES, FEEDBACK_ACCOUNTS_SCOPE_NOTE, SUGGESTION_STATUSES, TRACKS, type CardKind } from '@medo-radar/shared';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { EntityDrawer } from '../components/Drawer';
import { useDrawer } from '../lib/views';
import { CardItem, MentionText, SuggestionItem } from '../components/intel';
import { Empty, ErrorBox, Loading, Page, Select, Tabs } from '../components/ui';
import { ExtLink } from '../components/wiz';
import { api, type AdItem, type Competitor } from '../lib/api';
import { fmtDate, fmtDateTime, trackName } from '../lib/format';
import { useProductLabel, useProducts } from '../lib/products';
import { TimelinePanel } from './Timeline';
import { TopicsPanel } from './Topics';

const views = [
  { value: 'review', label: '建议评审' }, { value: 'signals', label: '产品信号' },
  { value: 'topics', label: '用户话题' }, { value: 'market', label: '竞品动态' }, { value: 'ads', label: '广告观察' },
];
const tracks = [{ value: '', label: '所有赛道' }, ...TRACKS.map((v) => ({ value: v, label: trackName(v) }))];
const signalKinds: CardKind[] = ['gap', 'learnable', 'narrative'];

function useFilters() {
  const [params, setParams] = useSearchParams();
  const set = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    if (key === 'kind') next.delete('status');
    setParams(next, { replace: true });
  };
  return { params, set };
}

function More({ hasNextPage, isFetchingNextPage, fetchNextPage }: {
  hasNextPage: boolean; isFetchingNextPage: boolean; fetchNextPage: () => Promise<unknown>;
}) {
  if (!hasNextPage) return null;
  return (
    <button type="button" className="btn-secondary justify-self-center" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
      {isFetchingNextPage ? '读取中…' : '继续查看'}
    </button>
  );
}

function Review() {
  const { params, set } = useFilters();
  const { show } = useDrawer();
  const status = params.get('status') ?? '待评审';
  const track = params.get('track') || '';
  const q = useInfiniteQuery({
    queryKey: ['suggestions', 'review', status, track], initialPageParam: 0,
    queryFn: ({ pageParam }) => api.suggestions({ status: status === 'all' ? '' : status, track, limit: 30, offset: pageParam }),
    getNextPageParam: (last, _pages, offset) => last.items.length === 30 ? offset + 30 : undefined,
  });
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];
  const items = [...new Map(rows.map((s) => [s.suggestion_id, s])).values()];
  items.sort((a, b) => Number(b.status === '待评审') - Number(a.status === '待评审')
    || Number(a.single_case) - Number(b.single_case) || b.feedback_accounts - a.feedback_accounts || b.updated_at.localeCompare(a.updated_at));
  return (
    <section className="intel-stack">
      <div className="intel-controls">
        <Select label="建议状态" value={status} onChange={(v) => set('status', v)}
          options={[...SUGGESTION_STATUSES.map((v) => ({ value: v, label: v })), { value: 'all', label: '全部状态' }]} />
        <Select label="建议赛道" value={track} onChange={(v) => set('track', v)} options={tracks} />
        {items.length > 0 && <span className="intel-note" title={FEEDBACK_ACCOUNTS_SCOPE_NOTE}>当前结果按反馈账号数优先排列；各条只按自身引用证据去重，请勿相加</span>}
      </div>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : items.length ? <ul className="intel-list">
        {items.map((s) => <SuggestionItem key={s.suggestion_id} item={s} onOpen={() => show('suggestion', s.suggestion_id)} />)}
      </ul> : !q.error && <Empty text={status === '待评审' ? '暂无待评审的建议' : '没有匹配的建议'}
        hint={status !== 'all' && <button type="button" className="text-sm text-fg-link" onClick={() => set('status', 'all')}>查看全部状态</button>} />}
      <More {...q} />
    </section>
  );
}

function Signals({ newcomers = false }: { newcomers?: boolean }) {
  const { show } = useDrawer();
  const { params, set } = useFilters();
  const track = params.get('track') || '';
  const kind = newcomers ? 'newcomer' : signalKinds.find((k) => k === params.get('kind')) || '';
  const status = params.get('status') || (newcomers ? '观察中' : '待评估');
  const states = kind ? CARD_STATUSES[kind] : [...new Set(signalKinds.flatMap((k) => CARD_STATUSES[k]))];
  const q = useInfiniteQuery({
    queryKey: ['cards', 'signals', kind, status, track], initialPageParam: 0,
    queryFn: ({ pageParam }) => api.cards({ kind, track, status: status === 'all' ? '' : status, limit: 30, offset: pageParam }),
    getNextPageParam: (last, _pages, offset) => last.items.length === 30 ? offset + 30 : undefined,
  });
  const rows = q.data?.pages.flatMap((p) => p.items).filter((c) => newcomers === (c.kind === 'newcomer')) ?? [];
  const items = [...new Map(rows.map((c) => [c.card_id, c])).values()];
  const label: Record<string, string> = { 转入固定竞品: '已标记固定竞品', 转入扩展监控: '已标记扩展观察' };
  return (
    <section className="intel-stack">
      <div className="intel-controls">
        {!newcomers && <Select label="信号类别" value={kind} onChange={(v) => set('kind', v)}
          options={[{ value: '', label: '全部信号' }, ...signalKinds.map((k) => ({ value: k, label: CARD_KIND_LABEL[k] }))]} />}
        <Select label={newcomers ? '观察状态' : '信号状态'} value={status} onChange={(v) => set('status', v)}
          options={[...states.map((v) => ({ value: v, label: label[v] ?? v })), { value: 'all', label: '全部状态' }]} />
        <Select label="赛道" value={track} onChange={(v) => set('track', v)} options={tracks} />
      </div>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : items.length ? <ul className="intel-list">
        {items.map((c) => <CardItem key={c.card_id} card={c} onOpen={() => show('card', c.card_id)} />)}
      </ul> : !q.error && <Empty text={newcomers ? '暂无匹配的新品记录' : '暂无匹配的产品信号'}
        hint={status !== 'all' && <button type="button" className="text-sm text-fg-link" onClick={() => set('status', 'all')}>查看全部状态</button>} />}
      <More {...q} />
    </section>
  );
}

function CompetitorMaterials({ item }: { item: Competitor }) {
  const { show } = useDrawer();
  const materials = useQuery({
    queryKey: ['mentions', 'competitor', item.name],
    queryFn: () => api.mentions({ product: item.name, days: 30, limit: 6 }),
  });
  const cards = useQuery({
    queryKey: ['cards', 'competitor', item.name], queryFn: () => api.cards({ product: item.name, limit: 5 }),
  });
  return (
    <div className="intel-inset mt-2">
      {cards.error ? <ErrorBox error={cards.error} /> : cards.isLoading ? <Loading lines={1} /> : !!cards.data?.items.length &&
        <section className="mb-4">
          <h4 className="font-medium">最近产品信号</h4>
          {cards.data.items.map((c) => <p key={c.card_id}>
            <button type="button" className="py-1 text-left text-sm text-fg-link" onClick={() => show('card', c.card_id)}>{c.title}</button>
          </p>)}
        </section>}
      <h4 className="font-medium">近 30 天公开材料</h4>
      {materials.error ? <ErrorBox error={materials.error} /> : !materials.data ? <Loading lines={2} /> : !materials.data.items.length
        ? <p className="intel-note">这段时间没有匹配的公开提及。</p>
        : <ul className="divide-y divide-border-l1">
          {materials.data.items.map((m) => <li key={m.platform + ':' + m.external_id} className="py-3"><MentionText item={m} /></li>)}
        </ul>}
    </div>
  );
}

function CompetitorLine({ item }: { item: Competitor }) {
  const [open, setOpen] = useState(false);
  const website = /^https?:\/\//i.test(item.website) ? item.website : `https://${item.website}`;
  return (
    <li className="intel-text">
      <div className="intel-meta">
        <strong className="text-fg-primary">{item.label || item.name}</strong>
        <span>{item.tier === 'fixed' ? '固定竞品' : '扩展观察'}</span>
        <span>{[...new Set([item.track, ...item.tracks])].filter(Boolean).map(trackName).join(' · ')}</span>
        {item.website && <ExtLink href={website}>官网 ↗</ExtLink>}
      </div>
      {item.note && <p>{item.note}</p>}
      <details onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>核对近期信号与原文 · 近 7 天 {item.mentions_7d} 条提及</summary>
        {open && <CompetitorMaterials item={item} />}
      </details>
    </li>
  );
}

function Competitors() {
  const [term, setTerm] = useState('');
  const [tier, setTier] = useState('');
  const [track, setTrack] = useState('');
  const q = useQuery({ queryKey: ['competitors'], queryFn: api.competitors });
  const rows = (q.data?.items ?? []).filter((item) => item.tier !== 'newcomer' && (!tier || item.tier === tier)
      && (!track || item.track === track || item.tracks.includes(track))
      && [item.name, item.label, item.note].join(' ').toLowerCase().includes(term.trim().toLowerCase()))
    .sort((a, b) => b.mentions_7d - a.mentions_7d || a.label.localeCompare(b.label));
  return (
    <div className="intel-stack">
      <div className="intel-controls">
        <input type="search" value={term} className="input" placeholder="搜索竞品或跟踪重点" aria-label="竞品搜索" onChange={(e) => setTerm(e.target.value)} />
        <Select label="跟踪范围" value={tier} onChange={setTier} options={[
          { value: '', label: '全部竞品' }, { value: 'fixed', label: '固定竞品' }, { value: 'extended', label: '扩展观察' },
        ]} />
        <Select label="赛道" value={track} onChange={setTrack} options={tracks} />
      </div>
      {q.error ? <ErrorBox error={q.error} /> : q.isLoading ? <Loading /> : rows.length
        ? <ul className="intel-list">{rows.map((c) => <CompetitorLine key={c.name} item={c} />)}</ul>
        : <Empty text="没有匹配的竞品档案" />}
    </div>
  );
}

function Market() {
  const [params, setParams] = useSearchParams();
  const mode = params.get('mode') || 'timeline';
  return (
    <section className="intel-stack">
      <Tabs label="竞品动态" items={[
        { value: 'timeline', label: '近期动态' }, { value: 'competitors', label: '竞品档案' }, { value: 'newcomers', label: '新品观察' },
      ]} value={mode} onChange={(value) => setParams({ view: 'market', mode: value })} />
      {mode === 'timeline' && <TimelinePanel />}
      {mode === 'competitors' && <Competitors />}
      {mode === 'newcomers' && <Signals newcomers />}
      {!['timeline', 'competitors', 'newcomers'].includes(mode) && <Empty text="请选择上方竞品视图" />}
    </section>
  );
}

function AdLine({ ad }: { ad: AdItem }) {
  const label = useProductLabel();
  const title = ad.title || ad.advertiser || (ad.product && label(ad.product)) || '广告创意';
  const publisher = ad.product ? label(ad.product) : ad.advertiser;
  const format = ({ text: '文字素材', image: '图片素材', video: '视频素材' } as Record<string, string>)[ad.format ?? ''] ?? ad.format ?? '';
  const [open, setOpen] = useState(false);
  return (
    <li className="intel-text">
      <div className="intel-meta">
        <strong>{ad.network === 'meta' ? 'Meta' : ad.network === 'google' ? 'Google' : ad.network}</strong>
        {publisher && publisher !== title && <span>{publisher}</span>}
        {ad.advertiser_name && ad.advertiser_name !== publisher && <span>广告主 {ad.advertiser_name}</span>}
        {format && <span>{format}</span>}
        <span>{ad.active ? '采集时在投' : '采集时已停'}</span>
        {ad.started_at && <span>开始投放 {fmtDate(ad.started_at)}</span>}
      </div>
      <h3>{title}</h3>
      {ad.text && ad.text !== title && <p className={open ? 'whitespace-pre-wrap' : 'line-clamp-4'}>{ad.text}</p>}
      <div className="intel-meta mt-2">
        {ad.text && ad.text.length > 90 && <button type="button" className="text-fg-link" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? '收起文案' : '展开文案'}
        </button>}
        {ad.cta && <span>引导动作　{ad.cta}</span>}
        {ad.landing_url && <ExtLink href={ad.landing_url}>落地页 ↗</ExtLink>}
        {ad.media_url && <ExtLink href={ad.media_url}>原始素材 ↗</ExtLink>}
        {ad.ad_url && /^https?:\/\//i.test(ad.ad_url) && <ExtLink href={ad.ad_url}>透明度中心来源 ↗</ExtLink>}
        {!ad.landing_url && !ad.media_url && !ad.ad_url && <span>未取得可打开的素材链接</span>}
        {ad.fetched_at && <time>采集于 {fmtDateTime(ad.fetched_at)}</time>}
      </div>
    </li>
  );
}

function Ads() {
  const { params, set } = useFilters();
  const days = params.get('days') || '30';
  const product = params.get('product') || '';
  const { products } = useProducts();
  const q = useInfiniteQuery({
    queryKey: ['ads', 'observed', days, product], initialPageParam: 0,
    queryFn: ({ pageParam }) => api.ads({ days, product, offset: pageParam, limit: 30 }),
    getNextPageParam: (last, _pages, offset) => last.items.length === 30 ? offset + 30 : undefined,
  });
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];
  const items = [...new Map(rows.map((a) => [a.network + ':' + a.ad_id, a])).values()]
    .filter((a) => a.ad_url || a.media_url || a.title || a.text);
  return (
    <section className="intel-stack">
      <div className="intel-controls">
        <Select label="广告时间范围" value={days} onChange={(v) => set('days', v)}
          options={['7', '30', '90'].map((v) => ({ value: v, label: `近 ${v} 天` }))} />
        <Select label="广告所属产品" value={product} onChange={(v) => set('product', v)}
          options={[{ value: '', label: '全部产品' }, ...products.map((p) => ({ value: p.name, label: p.label }))]} />
        <span className="intel-note">按采集时间筛选，广告说法仅代表投放方。</span>
      </div>
      {items.some((a) => a.network === 'google') && <div className="manage-inset text-sm text-fg-secondary" role="note">
        <strong>Google 数据范围说明：</strong>广告透明度中心只返回广告主、创意编号、素材格式、首末展示时间、素材图和来源链接，不提供广告文案、投放地区、受众或可打开的落地页；页面不推断投放策略。“采集时在投”按最近展示时间判断，不等于确认当前仍在投放。
      </div>}
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : items.length ? <ul className="intel-list">
        {items.map((item) => <AdLine key={item.network + ':' + item.ad_id} ad={item} />)}
      </ul> : !q.error && <Empty text="这段时间没有匹配的广告记录" />}
      <More {...q} />
    </section>
  );
}

export function Intel() {
  const [params, setParams] = useSearchParams();
  const view = views.find((v) => v.value === params.get('view'))?.value ?? 'review';
  const freshness = useQuery({ queryKey: ['freshness'], queryFn: api.freshness });
  const drawer = params.get('open') ?? '';
  const times = [freshness.data?.community?.label, freshness.data?.daily?.label].filter(Boolean);
  return (
    <Page title="产品情报">
      <div className="intel-stack">
        <Tabs label="产品情报" items={views} value={view} onChange={(v) => setParams(v === 'review' ? {} : { view: v })} />
        {view === 'review' && <Review />}
        {view === 'signals' && <Signals />}
        {view === 'topics' && <TopicsPanel />}
        {view === 'market' && <Market />}
        {view === 'ads' && <Ads />}
        {!views.some((item) => item.value === view) && <Empty text="此视图不可用" hint="请从上方选择一个视图。" />}
        {times.length > 0 && <p className="intel-note">{times.join(' · ')}</p>}
      </div>
      {/^(?:card|suggestion):/.test(drawer) && !(view === 'topics' && params.get('topic')) && <EntityDrawer />}
    </Page>
  );
}
