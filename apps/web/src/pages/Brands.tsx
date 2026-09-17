import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { MentionCard } from '../components/MentionCard';
import { DailyBars, Distribution, Empty, ErrorBox, Loading, Page, Section, SentimentChip, Stat } from '../components/ui';
import { api, BRAND_LABEL, SENTIMENT_LABEL, SIGNAL_COLOR } from '../lib/api';
import { useAuth } from '../lib/auth';
import { timeAgo } from '../lib/format';

function BrandGrid() {
  const cfg = useQuery({ queryKey: ['config'], queryFn: api.config });
  const ov = useQuery({ queryKey: ['overview', 30], queryFn: () => api.overview({ days: 30 }) });
  if (cfg.error || ov.error) return <ErrorBox error={cfg.error ?? ov.error} />;
  if (!cfg.data || !ov.data) return <Loading />;
  const list = [...cfg.data.brands.filter((b) => b.enabled), { name: 'industry', label: '赛道整体', is_own: false, enabled: true } as (typeof cfg.data.brands)[number]];
  return (
    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {list.map((b) => {
        const n = ov.data.by.brand[b.name] ?? 0;
        const trend = ov.data.daily.filter((r) => r.brand === b.name).slice(-14);
        return (
          <li key={b.name}>
            <Link to={`/brands/${b.name}`} className={`card block p-4 transition-colors hover:border-border-l3 ${b.is_own ? 'border-accent/40' : ''}`}>
              <div className="flex items-baseline justify-between"><span className="font-semibold">{b.label}</span><span className="text-xs text-fg-tertiary">近 30 天</span></div>
              <div className="mt-2 text-2xl font-semibold tabular-nums">{n}<span className="ml-1 text-xs font-normal text-fg-tertiary">条相关提及</span></div>
              <div className="mt-2 flex h-6 items-end gap-0.5" aria-hidden="true">{trend.map((r) => <span key={r.dt} className={`w-full rounded-sm ${b.is_own ? 'bg-accent' : 'bg-fg-primary/60'}`} style={{ height: `${Math.max(8, (100 * r.c) / Math.max(1, ...trend.map((t) => t.c)))}%` }} />)}</div>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function BrandDetail({ name }: { name: string }) {
  const { user } = useAuth();
  const ov = useQuery({ queryKey: ['overview', 30, name], queryFn: () => api.overview({ days: 30, brand: name }) });
  const changelog = useQuery({ queryKey: ['mentions', 'changelog', name], queryFn: () => api.mentions({ days: 90, brand: name, kind: 'changelog', relevant_only: false, limit: 8 }) });
  const official = useQuery({ queryKey: ['mentions', 'official', name], queryFn: () => api.mentions({ days: 30, brand: name, kind: 'official', relevant_only: false, limit: 6 }) });
  const top = useQuery({ queryKey: ['mentions', 'brandtop', name], queryFn: () => api.mentions({ days: 30, brand: name, order: 'impact', limit: 8 }) });
  const pains = useQuery({ queryKey: ['mentions', 'pains', name], queryFn: () => api.mentions({ days: 90, brand: name, order: 'impact', limit: 200 }) });
  const d = ov.data;
  const painCounts: Record<string, number> = {};
  for (const m of pains.data?.items ?? []) if (m.pain_point) painCounts[m.pain_point] = (painCounts[m.pain_point] ?? 0) + 1;
  const topPains = Object.fromEntries(Object.entries(painCounts).sort((a, b) => b[1] - a[1]).slice(0, 8));
  return (
    <>
      {ov.error && <ErrorBox error={ov.error} />}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="近 30 天相关提及" value={d?.total ?? '—'} />
        <Stat label="作者数" value={d?.authors ?? '—'} />
        <Stat label="负面" value={d?.by.sentiment.negative ?? 0} hint={d ? `占 ${d.total ? Math.round((100 * (d.by.sentiment.negative ?? 0)) / d.total) : 0}%` : ''} />
        <Stat label="产品动作" value={d?.by.signal_type['竞品动作'] ?? 0} hint="发版 / 改价 / 上新" />
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Section title="每日走势" className="lg:col-span-2">{d ? <DailyBars rows={d.daily} days={30} /> : <Loading />}</Section>
        <Section title="信号类型">{d ? <Distribution data={d.by.signal_type} labelOf={(k) => k || '未分类'} colorOf={(k) => SIGNAL_COLOR[k] ?? 'bg-neutral-300'} /> : <Loading />}</Section>
        <Section title="用户最常抱怨 / 想要的" className="lg:col-span-2">{pains.data ? <Distribution data={topPains} colorOf={() => 'bg-signal-demand'} wide /> : <Loading />}</Section>
        <Section title="情绪">{d ? <Distribution data={d.by.sentiment} labelOf={(k) => SENTIMENT_LABEL[k] ?? k} colorOf={(k) => ({ positive: 'bg-success', negative: 'bg-danger', mixed: 'bg-warning' } as Record<string, string>)[k] ?? 'bg-neutral-300'} /> : <Loading />}</Section>
        <Section title="官方更新日志（近 90 天）" className="lg:col-span-2">
          {changelog.data ? (changelog.data.items.length ? <ul className="divide-y divide-border-l1">{changelog.data.items.map((m) => <li key={m.external_id} className="py-2"><a href={m.url} target="_blank" rel="noopener noreferrer" className="text-sm font-medium hover:underline">{m.title || m.summary_zh}</a><div className="mt-0.5 flex gap-2 text-xs text-fg-tertiary"><time dateTime={m.published_at}>{timeAgo(m.published_at)}</time>{m.summary_zh && m.title && <span className="truncate">{m.summary_zh}</span>}</div></li>)}</ul> : <Empty text="还没抓到更新日志（首次采集只建基线，之后有新条目才出现）" />) : <Loading />}
        </Section>
        <Section title="官号最近在说">
          {official.data ? (official.data.items.length ? <ul className="space-y-3">{official.data.items.map((m) => <li key={m.external_id} className="text-sm"><p className="line-clamp-3 text-fg-secondary">{m.text}</p><div className="mt-1 flex items-center gap-2 text-xs text-fg-tertiary"><SentimentChip value={m.sentiment} /><time dateTime={m.published_at}>{timeAgo(m.published_at)}</time><a className="text-fg-link" href={m.url} target="_blank" rel="noopener noreferrer">原文 ↗</a></div></li>)}</ul> : <Empty text="近 30 天没有官号内容" />) : <Loading />}
        </Section>
      </div>
      <h2 className="mb-2 mt-6 text-sm font-semibold">近 30 天影响最大的讨论</h2>
      {top.data ? (top.data.items.length ? <div className="space-y-3">{top.data.items.map((m) => <MentionCard key={m.platform + m.external_id} m={m} admin={user} />)}</div> : <Empty />) : <Loading />}
    </>
  );
}

export function Brands() {
  const { name } = useParams();
  if (name) {
    return (
      <Page title={BRAND_LABEL[name] ?? name} intro={name === 'medo' ? '我们自己的口碑。' : '这家竞品最近做了什么、用户怎么评价。'} actions={<Link to="/brands" className="btn-ghost">← 全部品牌</Link>}>
        <BrandDetail name={name} />
      </Page>
    );
  }
  return <Page title="竞品档案" intro="每家一张卡：热度、走势、更新日志、用户抱怨。点进去看细节。"><BrandGrid /></Page>;
}
