import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { MentionCard } from '../components/MentionCard';
import { DailyBars, Distribution, Empty, ErrorBox, Loading, Page, Section, Select, Stat } from '../components/ui';
import { api, BRAND_LABEL, PLATFORM_LABEL, SENTIMENT_LABEL, SIGNAL_COLOR } from '../lib/api';
import { useAuth } from '../lib/auth';

export function Overview() {
  const [days, setDays] = useState(7);
  const { user } = useAuth();
  const ov = useQuery({ queryKey: ['overview', days], queryFn: () => api.overview({ days }) });
  const top = useQuery({ queryKey: ['mentions', 'top', days], queryFn: () => api.mentions({ days, order: 'impact', limit: 6 }) });
  const medo = useQuery({ queryKey: ['mentions', 'medo', days], queryFn: () => api.mentions({ days, brand: 'medo', limit: 5 }) });
  const d = ov.data;
  const medoCount = d?.by.brand.medo ?? 0;
  const neg = d ? Object.entries(d.by.sentiment).filter(([k]) => k === 'negative').reduce((a, [, v]) => a + v, 0) : 0;
  return (
    <Page title="概览" intro="竞品和赛道在网上说了什么、用户想要什么，一眼看完。" actions={
      <Select label="时间范围" value={String(days)} onChange={(v) => setDays(Number(v))} options={[{ value: '1', label: '近 24 小时' }, { value: '7', label: '近 7 天' }, { value: '30', label: '近 30 天' }, { value: '90', label: '近 90 天' }]} />
    }>
      {ov.error && <ErrorBox error={ov.error} />}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="相关提及" value={d ? d.total : '—'} hint={`来自 ${d?.authors ?? 0} 位作者`} />
        <Stat label="提到 MeDo" value={d ? medoCount : '—'} hint="我们自己的口碑" />
        <Stat label="负面占比" value={d && d.total ? `${Math.round((100 * neg) / d.total)}%` : '—'} hint={`${neg} 条负面`} />
        <Stat label="待打标" value={d ? d.unlabeled : '—'} hint="等工作流处理的积压" />
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Section title="每日相关提及（按品牌）" className="lg:col-span-2">{d ? <DailyBars rows={d.daily} days={days} /> : <Loading />}</Section>
        <Section title="信号类型">{d ? <Distribution data={d.by.signal_type} labelOf={(k) => k || '未分类'} colorOf={(k) => SIGNAL_COLOR[k] ?? 'bg-neutral-300'} /> : <Loading />}</Section>
        <Section title="品牌热度" aside={<Link to="/brands" className="text-xs text-fg-link">竞品档案 →</Link>}>{d ? <Distribution data={d.by.brand} labelOf={(k) => BRAND_LABEL[k] ?? k} colorOf={(k) => (k === 'medo' ? 'bg-accent' : 'bg-fg-primary')} /> : <Loading />}</Section>
        <Section title="情绪">{d ? <Distribution data={d.by.sentiment} labelOf={(k) => SENTIMENT_LABEL[k] ?? k} colorOf={(k) => ({ positive: 'bg-success', negative: 'bg-danger', mixed: 'bg-warning' } as Record<string, string>)[k] ?? 'bg-neutral-300'} /> : <Loading />}</Section>
        <Section title="来源平台">{d ? <Distribution data={d.by.platform} labelOf={(k) => PLATFORM_LABEL[k] ?? k} /> : <Loading />}</Section>
        <Section title="被提到的产品模块" className="lg:col-span-3">{d ? <Distribution data={d.by.module} wide /> : <Loading />}</Section>
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <div>
          <h2 className="mb-2 text-sm font-semibold">影响最大的讨论</h2>
          <div className="space-y-3">{top.data ? (top.data.items.length ? top.data.items.map((m) => <MentionCard key={m.platform + m.external_id} m={m} admin={user} compact />) : <Empty />) : <Loading />}</div>
        </div>
        <div>
          <h2 className="mb-2 text-sm font-semibold">最近提到 MeDo 的</h2>
          <div className="space-y-3">{medo.data ? (medo.data.items.length ? medo.data.items.map((m) => <MentionCard key={m.platform + m.external_id} m={m} admin={user} compact />) : <Empty text="这段时间没人提到 MeDo" />) : <Loading />}</div>
          <Link to="/stream?brand=medo" className="mt-3 inline-block text-xs text-fg-link">在实时流里看全部 →</Link>
        </div>
      </div>
    </Page>
  );
}
