// 产品情报：差异点与可借鉴功能、产品建议、用户话题、竞品档案、新兴竞品、在投广告、平台政策。
import { useQuery } from '@tanstack/react-query';
import { CARD_STATUSES, SUGGESTION_STATUSES, TRACKS } from '@medo-radar/shared';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { PoliciesTable } from '../components/baseline';
import { EntityDrawer, useDrawer } from '../components/Drawer';
import { CardItem, SuggestionItem, useCapabilities } from '../components/intel';
import { Empty, ErrorBox, Loading, Page, Select, Tabs } from '../components/ui';
import { ExtLink, trackName } from '../components/wiz';
import { api, type CompetitorTier } from '../lib/api';
import { fmtDate } from '../lib/format';
import { TopicsPanel } from './Topics';

const TABS = [
  { value: 'cards', label: '差异点与可借鉴' },
  { value: 'suggestions', label: '产品建议' },
  { value: 'topics', label: '用户话题' },
  { value: 'competitors', label: '竞品档案' },
  { value: 'newcomers', label: '新兴竞品' },
  { value: 'ads', label: '在投广告' },
  { value: 'policies', label: '平台政策' },
];
const TIER_LABEL: Record<CompetitorTier, string> = { fixed: '固定竞品', extended: '扩展监控', newcomer: '新兴观察' };
const trackOpts = [{ value: '', label: '全部赛道' }, ...TRACKS.map((t) => ({ value: t, label: trackName(t) }))];

function useParam(key: string) {
  const [sp, setSp] = useSearchParams();
  return [sp.get(key) || '', (v: string) => { const n = new URLSearchParams(sp); if (v) n.set(key, v); else n.delete(key); setSp(n, { replace: true }); }] as const;
}

function CardsTab() {
  const { show } = useDrawer();
  const caps = useCapabilities();
  const [kind, setKind] = useParam('kind');
  const [status, setStatus] = useParam('status');
  const [track, setTrack] = useParam('track');
  const gap = useQuery({ queryKey: ['cards', 'gap', status, track], queryFn: () => api.cards({ kind: 'gap', status, track, limit: 100 }), enabled: kind !== 'learnable' });
  const learn = useQuery({ queryKey: ['cards', 'learnable', status, track], queryFn: () => api.cards({ kind: 'learnable', status, track, limit: 100 }), enabled: kind !== 'gap' });
  const items = [...(kind !== 'learnable' ? gap.data?.items ?? [] : []), ...(kind !== 'gap' ? learn.data?.items ?? [] : [])].sort((a, b) => b.created_at.localeCompare(a.created_at));
  const loading = (kind !== 'learnable' && gap.isLoading) || (kind !== 'gap' && learn.isLoading);
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Tabs label="卡片类型" value={kind} onChange={setKind} items={[{ value: '', label: '全部' }, { value: 'gap', label: '差异点' }, { value: 'learnable', label: '可借鉴功能' }]} />
        <Select label="状态" value={status} onChange={setStatus} options={[{ value: '', label: '全部状态' }, ...CARD_STATUSES.gap.map((s) => ({ value: s, label: s }))]} />
        <Select label="赛道" value={track} onChange={setTrack} options={trackOpts} />
      </div>
      {(gap.error || learn.error) && <ErrorBox error={gap.error ?? learn.error} />}
      {loading ? <Loading lines={6} /> : items.length ? <ul className="space-y-3">{items.map((c) => <CardItem key={c.card_id} c={c} caps={caps} compare onOpen={() => show('card', c.card_id)} />)}</ul> : <Empty text="还没有差异点或可借鉴功能卡片" hint="每天 08:00 的晨间流水线生成" />}
    </>
  );
}

function SuggestionsTab() {
  const { show } = useDrawer();
  const [status, setStatus] = useParam('status');
  const [track, setTrack] = useParam('track');
  const q = useQuery({ queryKey: ['suggestions', status, track], queryFn: () => api.suggestions({ status, track, limit: 100 }) });
  const items = q.data?.items ?? [];
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Tabs label="评审状态" value={status} onChange={setStatus} items={[{ value: '', label: '全部' }, ...SUGGESTION_STATUSES.map((s) => ({ value: s, label: s }))]} />
        <Select label="赛道" value={track} onChange={setTrack} options={trackOpts} />
      </div>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading lines={6} /> : items.length ? <ul className="space-y-3">{items.map((s) => <SuggestionItem key={s.suggestion_id} s={s} onOpen={() => show('suggestion', s.suggestion_id)} />)}</ul> : <Empty text="没有产品建议" />}
    </>
  );
}

function CompetitorsTab() {
  const [tier, setTier] = useParam('tier');
  const q = useQuery({ queryKey: ['competitors'], queryFn: api.competitors });
  const items = (q.data?.items ?? []).filter((c) => !tier || c.tier === tier).sort((a, b) => a.tier.localeCompare(b.tier) || b.mentions_7d - a.mentions_7d);
  return (
    <>
      <div className="mb-4"><Tabs label="档位" value={tier} onChange={setTier} items={[{ value: '', label: '全部' }, ...(Object.keys(TIER_LABEL) as CompetitorTier[]).map((t) => ({ value: t, label: TIER_LABEL[t], count: q.data?.items.filter((c) => c.tier === t).length }))]} /></div>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading lines={6} /> : !items.length ? <Empty text="竞品名单为空" /> : (
        <ul className="grid gap-3 md:grid-cols-2">
          {items.map((c) => (
            <li key={c.name} className="card p-4 sm:p-5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 font-medium">{c.label || c.name}</span>
                <span className={`chip chip-sm ${c.tier === 'fixed' ? 'border-accent/40 text-accent' : ''}`}>{TIER_LABEL[c.tier] ?? c.tier}</span>
                <span className="ml-auto text-xs tabular-nums text-fg-tertiary">近 7 天提及 {c.mentions_7d} · 卡片 {c.cards}</span>
              </div>
              <div className="mt-1 text-xs text-fg-tertiary">{[c.track, ...c.tracks.filter((t) => t !== c.track)].filter(Boolean).map(trackName).join('、')}</div>
              {c.note && <p className="mt-2 text-sm text-fg-secondary">关注重点：{c.note}</p>}
              <div className="mt-2 flex flex-wrap gap-3 text-xs">
                {c.website && <ExtLink href={/^https?:/.test(c.website) ? c.website : `https://${c.website}`}>官网 ↗</ExtLink>}
                <Link to={`/evidence?tab=all&product=${encodeURIComponent(c.name)}`} className="text-fg-link hover:underline">相关内容 →</Link>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function NewcomersTab() {
  const { show } = useDrawer();
  const caps = useCapabilities();
  const q = useQuery({ queryKey: ['cards', 'newcomer'], queryFn: () => api.cards({ kind: 'newcomer', limit: 50 }) });
  const items = q.data?.items ?? [];
  return (
    <>
      <p className="mb-4 text-sm text-fg-secondary">近 30 天正式上线、命中赛道且有可核查早期信号的新产品，每天最多 1 个。满 7 天由人选：转入固定竞品（须补齐规模证据）、转入扩展监控、继续观察或停止关注。</p>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : items.length ? <ul className="space-y-3">{items.map((c) => <CardItem key={c.card_id} c={c} caps={caps} onOpen={() => show('card', c.card_id)} />)}</ul> : <Empty text="观察席空着" hint="没有合格的新品时就留空，不拿旧内容凑" />}
    </>
  );
}

function AdsTab() {
  const [days, setDays] = useParam('days');
  const [product, setProduct] = useParam('product');
  const q = useQuery({ queryKey: ['ads', days, product], queryFn: () => api.ads({ days: days || 30, product }) });
  const items = q.data?.items ?? [];
  const advertisers = [...new Set(items.map((a) => a.product || a.advertiser).filter(Boolean))];
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Select label="时间" value={days || '30'} onChange={(v) => setDays(v === '30' ? '' : v)} options={[{ value: '7', label: '7 天' }, { value: '30', label: '30 天' }, { value: '90', label: '90 天' }]} />
        {(advertisers.length > 1 || product) && <Select label="产品" value={product} onChange={setProduct} options={[{ value: '', label: '全部产品' }, ...advertisers.map((a) => ({ value: a, label: a }))]} />}
      </div>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading lines={6} /> : !items.length ? <Empty text="这段时间没有抓到在投广告" /> : (
        <ul className="grid gap-3 md:grid-cols-2">
          {items.map((a) => (
            <li key={`${a.network}-${a.ad_id}`} className="card p-4 sm:p-5">
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-tertiary">
                <span className="chip chip-sm">{a.network === 'meta' ? 'Meta' : a.network === 'google' ? 'Google' : a.network}</span>
                <span className="font-medium text-fg-secondary">{a.product || a.advertiser}</span>
                <span className={a.active ? 'text-success' : ''}>{a.active ? '在投' : '已停'}</span>
                <span className="ml-auto">{fmtDate(a.started_at)}{a.ended_at ? ` – ${fmtDate(a.ended_at)}` : ''}</span>
              </div>
              {a.title && <p className="mt-2 font-medium">{a.title}</p>}
              {a.text && <p className="mt-1 line-clamp-5 whitespace-pre-wrap text-sm text-fg-secondary">{a.text}</p>}
              <div className="mt-2 flex flex-wrap gap-3 text-xs">{a.cta && <span className="text-fg-tertiary">按钮：{a.cta}</span>}{a.landing_url && <ExtLink href={a.landing_url}>落地页 ↗</ExtLink>}{a.media_url && <ExtLink href={a.media_url}>素材 ↗</ExtLink>}</div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function Intel() {
  const fq = useQuery({ queryKey: ['freshness'], queryFn: api.freshness, staleTime: 60_000 });
  const { tab: raw } = useParams();
  const nav = useNavigate();
  const tab = TABS.some((t) => t.value === raw) ? raw! : 'cards';
  return (
    <Page eyebrow={fq.data ? `${fq.data.community?.label ?? ""} · ${fq.data.daily?.label ?? ""}` : "产品与竞品"} title="产品情报" wide intro="竞品用户反复抱怨什么、各家有什么值得学，对照 Wizstar 真实能力给出可评审的建议。">
      <div className="mb-5"><Tabs label="产品情报分区" value={tab} onChange={(v) => nav(`/intel/${v}`)} items={TABS} /></div>
      {tab === 'cards' && <CardsTab />}
      {tab === 'suggestions' && <SuggestionsTab />}
      {tab === 'topics' && <TopicsPanel />}
      {tab === 'competitors' && <CompetitorsTab />}
      {tab === 'newcomers' && <NewcomersTab />}
      {tab === 'ads' && <AdsTab />}
      {tab === 'policies' && <PoliciesTable />}
      <EntityDrawer />
    </Page>
  );
}
