// 线索与建联：B 端线索 / 个人用户建联 / 待判定三个页签，筛选 + 列表；旁边挂竞品叙事卡片。点一条在右侧抽屉里一屏处理。
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { LEVELS, ORG_TYPES, QUEUES, QUEUE_LABEL, TRACKS, statusesFor, type Lead, type UserType } from '@medo-radar/shared';
import { Users, X } from 'kubai-icons-react/line';
import { useSearchParams } from 'react-router-dom';
import { EntityDrawer, useDrawer } from '../components/Drawer';
import { CardItem, useCapabilities } from '../components/intel';
import { Empty, ErrorBox, Loading, Page, Select, Tabs } from '../components/ui';
import { QueueBadge, Scores, StatusPill, SupportBadges, trackName } from '../components/wiz';
import { api, type LeadFilters } from '../lib/api';
import { useAuth } from '../lib/auth';
import { timeAgo } from '../lib/format';

const PAGE = 100;
const TABS: { value: UserType; label: string }[] = [{ value: 'b2b', label: 'B 端线索' }, { value: 'individual', label: '个人用户建联' }, { value: 'undetermined', label: '待判定' }];
const SUPPORT = ['官方确认支持', '公开资料未观察到', '内部确认'];
const FILTER_KEYS = ['track', 'country', 'platform', 'org_type', 'fit', 'intent', 'reachability', 'queue', 'status', 'owner', 'support', 'q'] as const;

function LeadRow({ l, onOpen }: { l: Lead; onOpen: () => void }) {
  return (
    <li>
      <button type="button" onClick={onOpen} className="card card-hover block w-full p-4 text-left sm:p-5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 font-medium leading-snug">{l.name || l.domain || l.lead_id}</span>
          {l.org_type && <span className="chip chip-sm">{l.org_type}</span>}
          <QueueBadge q={l.queue} />
          <span className="ml-auto"><StatusPill value={l.status} /></span>
        </div>
        <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-fg-tertiary">
          {l.track && <span>{trackName(l.track)}</span>}
          {l.country && <span>{l.country}</span>}
          {l.platforms.length > 0 && <span>{l.platforms.join('、')}</span>}
          <span>{l.owner_email ? `领取：${l.owner_email}` : '未领取'}</span>
          {l.last_signal_at && <span>最近信号 {timeAgo(l.last_signal_at)}</span>}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5"><Scores l={l} /><SupportBadges l={l} /></div>
        {l.reason && <p className="mt-2 line-clamp-2 text-sm text-fg-secondary">{l.reason}</p>}
      </button>
    </li>
  );
}

function Narratives() {
  const { show } = useDrawer();
  const caps = useCapabilities();
  const q = useQuery({ queryKey: ['cards', 'narrative'], queryFn: () => api.cards({ kind: 'narrative', limit: 20 }) });
  const items = (q.data?.items ?? []).filter((c) => c.status !== '忽略');
  return (
    <aside aria-labelledby="nar" className="space-y-3">
      <h2 id="nar" className="text-base font-semibold">竞品叙事</h2>
      <p className="text-xs text-fg-tertiary">各家怎么推、打给谁、用户怎么吐槽，建联时可以借来当话术和选题。</p>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : items.length ? <ul className="space-y-2.5">{items.map((c) => <CardItem key={c.card_id} c={c} caps={caps} onOpen={() => show('card', c.card_id)} />)}</ul> : <Empty text="还没有竞品叙事卡片" />}
    </aside>
  );
}

export function Leads() {
  const [sp, setSp] = useSearchParams();
  const { user } = useAuth();
  const { show } = useDrawer();
  const fq = useQuery({ queryKey: ['freshness'], queryFn: api.freshness, staleTime: 60_000 });
  const tab = (TABS.find((t) => t.value === sp.get('type'))?.value ?? 'b2b') as UserType;
  const f: LeadFilters = Object.fromEntries(FILTER_KEYS.map((k) => [k, sp.get(k) || ''])) as LeadFilters;
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const setTab = (v: string) => { const n = new URLSearchParams(); if (v !== 'b2b') n.set('type', v); setSp(n, { replace: true }); };
  const q = useInfiniteQuery({
    queryKey: ['leads', tab, f],
    queryFn: ({ pageParam }) => api.leads({ ...f, user_type: tab, limit: PAGE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (pages.length * PAGE < last.total ? pages.length * PAGE : undefined),
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const total = q.data?.pages[0]?.total ?? 0;
  const facets = q.data?.pages[0]?.facets ?? {};
  const opts = (key: string, all: string, fallback: readonly string[] = [], label: (v: string) => string = (v) => v) => {
    const fc = facets[key];
    const values = fc?.length ? fc.map((x) => ({ value: x.value, label: `${label(x.value)}（${x.count}）` })) : fallback.map((v) => ({ value: v, label: label(v) }));
    return [{ value: '', label: all }, ...values.filter((o) => o.value !== '')];
  };
  const owners = opts('owner', '全部领取人');
  if (user && !owners.some((o) => o.value === user)) owners.splice(1, 0, { value: user, label: '我领取的' });
  const active = FILTER_KEYS.filter((k) => f[k]);
  return (
    <Page eyebrow={fq.data ? `${fq.data.community?.label ?? ""} · ${fq.data.daily?.label ?? ""}` : "销售与用户运营"} title="线索与建联" wide intro="按档案（一家公司或一个人）汇总公开证据。领取、推进状态、改判和补充来源都在右侧抽屉里完成；系统不自动发消息。">
      <div className="mb-4"><Tabs label="线索类型" value={tab} onChange={setTab} items={TABS.map((t) => ({ value: t.value, label: t.label }))} /></div>
      <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_20rem] lg:gap-6">
        <div className="min-w-0">
          <form className="card rise mb-4 p-3" role="search" onSubmit={(e) => e.preventDefault()}>
            <div className="flex flex-wrap items-center gap-2">
              <input className="input w-full sm:w-56" type="search" placeholder="搜名称、域名、理由，回车搜索" aria-label="搜索线索" defaultValue={f.q} key={f.q} onKeyDown={(e) => { if (e.key === 'Enter') set('q', (e.target as HTMLInputElement).value.trim()); }} />
              <Select label="赛道" value={f.track ?? ''} onChange={(v) => set('track', v)} options={opts('track', '全部赛道', TRACKS, trackName)} />
              <Select label="国家" value={f.country ?? ''} onChange={(v) => set('country', v)} options={opts('country', '全部国家')} />
              <Select label="平台" value={f.platform ?? ''} onChange={(v) => set('platform', v)} options={opts('platform', '全部平台')} />
              <Select label="组织类型" value={f.org_type ?? ''} onChange={(v) => set('org_type', v)} options={opts('org_type', '全部类型', ORG_TYPES)} />
              <Select label="画像匹配度" value={f.fit ?? ''} onChange={(v) => set('fit', v)} options={[{ value: '', label: '画像：全部' }, ...LEVELS.map((v) => ({ value: v, label: `画像：${v}` }))]} />
              <Select label="建联意向度" value={f.intent ?? ''} onChange={(v) => set('intent', v)} options={[{ value: '', label: '意向：全部' }, ...LEVELS.map((v) => ({ value: v, label: `意向：${v}` }))]} />
              <Select label="可建联性" value={f.reachability ?? ''} onChange={(v) => set('reachability', v)} options={[{ value: '', label: '可建联：全部' }, ...LEVELS.map((v) => ({ value: v, label: `可建联：${v}` }))]} />
              <Select label="队列" value={f.queue ?? ''} onChange={(v) => set('queue', v)} options={[{ value: '', label: '全部队列' }, ...QUEUES.map((v) => ({ value: v, label: QUEUE_LABEL[v] }))]} />
              <Select label="状态" value={f.status ?? ''} onChange={(v) => set('status', v)} options={[{ value: '', label: '全部状态' }, ...statusesFor(tab).map((v) => ({ value: v, label: v }))]} />
              <Select label="领取人" value={f.owner ?? ''} onChange={(v) => set('owner', v)} options={owners} />
              <Select label="Wizstar 支持状态" value={f.support ?? ''} onChange={(v) => set('support', v)} options={opts('support', '全部支持状态', SUPPORT)} />
            </div>
            {active.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border-l1 pt-2">
                {active.map((k) => <span key={k} className="chip">{k === 'q' ? `搜索：${f.q}` : k === 'track' ? trackName(f.track!) : k === 'queue' ? QUEUE_LABEL[f.queue as keyof typeof QUEUE_LABEL] ?? f.queue : f[k]}<button type="button" className="-mr-1 grid h-5 w-5 place-items-center rounded-full hover:bg-button-ghost-hover" aria-label="清除这个筛选" onClick={() => set(k, '')}><X size={12} /></button></span>)}
                <button type="button" className="btn-ghost btn-sm" onClick={() => setTab(tab)}>全部清除</button>
              </div>
            )}
          </form>
          <div className="mb-2 text-sm text-fg-tertiary tabular-nums">{q.data ? `${total} 条` : ''}</div>
          {q.error && <ErrorBox error={q.error} />}
          {q.isLoading ? <div className="card p-6"><Loading lines={6} /></div> : items.length ? (
            <ul className="space-y-2.5">{items.map((l) => <LeadRow key={l.lead_id} l={l} onOpen={() => show('lead', l.lead_id)} />)}</ul>
          ) : <Empty icon={<Users size={18} />} text="这个筛选条件下没有线索" hint="线索每天在采集后自动判定；换个筛选看看" />}
          {q.hasNextPage && <div className="mt-5 text-center"><button type="button" className="btn-secondary" onClick={() => q.fetchNextPage()} disabled={q.isFetchingNextPage}>{q.isFetchingNextPage ? '加载中…' : '加载更多'}</button></div>}
        </div>
        <div className="mt-8 lg:mt-0"><Narratives /></div>
      </div>
      <EntityDrawer />
    </Page>
  );
}
