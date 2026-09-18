import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Markdown } from '../components/Markdown';
import { Empty, ErrorBox, Loading, Page, ProductChip, Section, SignalChip, Tabs } from '../components/ui';
import { api, type Brief as BriefT } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDateTime, fmtUsd } from '../lib/format';
import { useProductLabel } from '../lib/products';

function TopicLine({ t }: { t: BriefT['topics'][number] }) {
  const label = useProductLabel();
  return (
    <li className="flex items-start gap-3 py-3">
      <span className={`mt-2 h-2 w-2 shrink-0 rounded-full ${t.kind === '需求' ? 'bg-signal-demand' : 'bg-signal-blocker'}`} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <Link to={`/topics/${t.topic_id}`} className="text-base font-medium leading-snug hover:underline">{t.title}</Link>
        {t.why && <p className="mt-0.5 text-sm text-fg-secondary line-clamp-2">{t.why}</p>}
        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-fg-tertiary">
          <span className="tabular-nums">{t.count} 条{t.delta > 0 ? `，比上期多 ${t.delta}` : t.delta < 0 ? `，比上期少 ${-t.delta}` : ''}</span>
          {t.products.slice(0, 4).map((p) => <ProductChip key={p} value={p} label={label(p)} />)}
        </div>
      </div>
    </li>
  );
}

function parseBrief(raw: string | undefined): BriefT | null {
  try {
    const v = JSON.parse(raw || '{}') as Partial<BriefT>;
    return Array.isArray(v.topics) && v.counts && typeof v.counts === 'object' ? { headline: '', events: [], learnables: [], medo: [], ...v } as BriefT : null;
  } catch { return null; }
}

export function Brief() {
  const [type, setType] = useState<'daily' | 'weekly'>('daily');
  const q = useQuery({ queryKey: ['brief', type], queryFn: () => api.brief(type) });
  const label = useProductLabel();
  const { user } = useAuth();
  const d = q.data;
  // 报告的 stats 只有是 v2 的 Brief 形状（有 topics 与 counts）才用；v1 遗留报告或坏 JSON 一律退回实时统计
  const stats = d?.report && d.report.period_start === d.period.start ? parseBrief(d.report.stats) : null;
  const fromReport = Boolean(stats);
  const b: BriefT | undefined = d ? (stats ?? d.live) : undefined;
  const demands = b?.topics.filter((t) => t.kind === '需求') ?? [], blockers = b?.topics.filter((t) => t.kind === '卡点') ?? [];
  return (
    <Page title={type === 'daily' ? '今日简报' : '近 7 天简报'} intro={d ? `${d.period.start}${type === 'weekly' ? ` ～ ${d.period.end}` : ''}${d.updated_at ? ` · 更新于 ${fmtDateTime(d.updated_at)}` : ''}` : ' '}
      actions={<Tabs value={type} onChange={(v) => setType(v as 'daily' | 'weekly')} items={[{ value: 'daily', label: '今日' }, { value: 'weekly', label: '近 7 天' }]} />}>
      {q.error && <ErrorBox error={q.error} />}
      {!d || !b ? <Loading /> : (
        <>
          <div className="card p-6 sm:p-8">
            <div className="kicker mb-2">{fromReport ? 'AI 一句话' : type === 'daily' ? '今日概况' : '近 7 天概况'}</div>
            <p className="text-xl font-semibold leading-snug tracking-tight sm:text-2xl">
              {b.headline || (b.counts.useful ? `${b.counts.useful} 条有用情报${demands.length ? `，最热的需求是「${demands[0].title}」` : ''}` : '暂时还没有新的有用情报')}
            </p>
            {b.counts.total > 0 && <p className="mt-3 text-sm text-fg-tertiary tabular-nums">从 {b.counts.total} 条内容里筛出 {b.counts.useful} 条有用情报</p>}
            {/* 下面这些只有管理员关心：花费、打标积压、简报有没有生成 */}
            {user && (
              <p className="mt-2 text-xs text-fg-quaternary tabular-nums">
                管理员 · 相关 {b.counts.relevant} 条 · 花费 {fmtUsd(b.counts.cost_usd)}
                {d.unlabeled > 0 && <> · <Link to="/tasks" className="text-fg-link">{d.unlabeled} 条待打标</Link></>}
                {!fromReport && <> · AI 简报还没生成（<Link to="/tasks" className="text-fg-link">去生成</Link>）</>}
              </p>
            )}
          </div>

          <div className="mt-5 grid gap-5 lg:grid-cols-2">
            <Section title="值得跟进的需求" kicker="用户想要什么" aside={<Link to="/topics" className="text-sm text-fg-link">全部 →</Link>}>
              {demands.length ? <ul className="divide-y divide-border-l1">{demands.map((t) => <TopicLine key={t.topic_id} t={t} />)}</ul> : <Empty text="这段时间没有新的需求话题" />}
            </Section>
            <Section title="最集中的卡点" kicker="用户在哪里卡住" aside={<Link to="/blockers" className="text-sm text-fg-link">全部 →</Link>}>
              {blockers.length ? <ul className="divide-y divide-border-l1">{blockers.map((t) => <TopicLine key={t.topic_id} t={t} />)}</ul> : <Empty text="这段时间没有新的卡点" />}
            </Section>
            <Section title="各家在做什么" kicker="产品动作 · 领域事件" aside={<Link to="/timeline" className="text-sm text-fg-link">时间线 →</Link>}>
              {b.events.length ? (
                <ul className="divide-y divide-border-l1">
                  {b.events.map((e, i) => (
                    <li key={i} className="flex items-start gap-3 py-3">
                      <span className="w-12 shrink-0 pt-0.5 text-xs tabular-nums text-fg-quaternary">{e.dt.slice(5)}</span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2"><ProductChip value={e.product} label={label(e.product)} /><a href={e.url} target="_blank" rel="noopener noreferrer" className="text-base font-medium leading-snug hover:underline">{e.title}</a></div>
                        {e.summary && e.summary !== e.title && <p className="mt-0.5 text-sm text-fg-secondary line-clamp-2">{e.summary}</p>}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : <Empty text="这段时间没有产品动作或领域事件" />}
            </Section>
            <div className="grid gap-5">
              <Section title="值得学的做法" kicker="别人怎么做的">
                {b.learnables.length ? <ul className="space-y-3">{b.learnables.map((l, i) => <li key={i}><a href={l.url} target="_blank" rel="noopener noreferrer" className="text-base font-medium hover:underline">{l.title}</a>{l.why && <p className="text-sm text-fg-secondary">{l.why}</p>}</li>)}</ul> : <Empty text="这段时间没有值得学的做法" />}
              </Section>
              <Section title="关于 MeDo" kicker="有人提到我们吗" aside={<Link to="/stream?product=medo" className="text-sm text-fg-link">全部 →</Link>}>
                {b.medo.length ? <ul className="space-y-2">{b.medo.map((m, i) => <li key={i} className="flex items-start gap-2 text-sm"><span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${m.sentiment === 'negative' ? 'bg-danger' : m.sentiment === 'positive' ? 'bg-success' : 'bg-neutral-300'}`} aria-hidden="true" /><a href={m.url} target="_blank" rel="noopener noreferrer" className="hover:underline">{m.summary}</a></li>)}</ul> : <Empty text="这段时间没人提到 MeDo" />}
              </Section>
            </div>
          </div>

          {fromReport && d.report?.summary_md && (
            <Section title="AI 编辑的简报正文" kicker={`生成于 ${fmtDateTime(d.report.built_at)}`} className="mt-5">
              <Markdown text={d.report.summary_md} />
            </Section>
          )}
          <p className="mt-6 text-xs text-fg-quaternary">六类信号：<SignalChip value="需求" /> <SignalChip value="卡点" /> <SignalChip value="产品动作" /> <SignalChip value="领域事件" /> <SignalChip value="可学做法" /> <SignalChip value="口碑" />，由 AI 判断{user ? '，可在内容流里修正' : ''}。</p>
        </>
      )}
    </Page>
  );
}
