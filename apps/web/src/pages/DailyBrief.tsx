// 每日简报（默认入口）：今日要点（最多 8 条）+ 按 BRIEF_SECTIONS 分区；外部提及 Wizstar 单独一区。可切到本周周报。
import { useQuery } from '@tanstack/react-query';
import { BRIEF_SECTIONS, BRIEF_SECTION_LABEL, type WizBriefItem } from '@medo-radar/shared';
import { ArrowUpRight, Newspaper } from 'kubai-icons-react/line';
import { lazy, Suspense } from 'react';
import { useSearchParams } from 'react-router-dom';
import { EntityDrawer, useDrawer } from '../components/Drawer';
import { Empty, ErrorBox, Loading, Page, Section, Tabs } from '../components/ui';
import { api } from '../lib/api';
import { fmtDateTime } from '../lib/format';

const WeeklyContent = lazy(() => import('./Weekly').then((m) => ({ default: m.WeeklyContent })));
const HIGHLIGHT_MAX = 8;
const md = (d: string) => `${Number(d.slice(5, 7))} 月 ${Number(d.slice(8, 10))} 日`;

/** 点条目：线索、建议、卡片开抽屉；内容开原文 */
function ItemRow({ it, i }: { it: WizBriefItem; i?: number }) {
  const { show } = useDrawer();
  const url = it.urls?.[0];
  const inner = (
    <>
      {i !== undefined && <span className="w-6 shrink-0 pt-px text-sm font-medium tabular-nums text-fg-quaternary">{String(i + 1).padStart(2, '0')}</span>}
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-medium leading-relaxed text-fg-primary">{it.title}</span>
        {it.body && <span className="mt-0.5 block text-sm leading-relaxed text-fg-secondary">{it.body}</span>}
        {it.ref_type === 'lead' && it.current_status && (
          <span className="mt-1 inline-flex flex-wrap items-center gap-1.5 text-xs text-fg-tertiary">
            <span>简报生成时：{it.snapshot_status ?? '待评估'}</span>
            <span>→</span>
            <span className={it.current_owner || it.current_status !== it.snapshot_status ? 'font-medium text-accent' : ''}>
              现在：{it.current_status}{it.current_owner ? `（${it.current_owner}）` : ''}
            </span>
          </span>
        )}
      </span>
      {(it.ref_type !== 'mention' || url) && <ArrowUpRight size={16} className="mt-1 shrink-0 text-fg-quaternary transition-colors group-hover:text-fg-primary" aria-hidden="true" />}
    </>
  );
  const cls = 'group -mx-2 flex w-[calc(100%+1rem)] items-start gap-3 rounded-lg px-2 py-2.5 text-left transition-colors hover:bg-button-ghost-hover';
  if (it.ref_type === 'mention') return <li>{url ? <a href={url} target="_blank" rel="noopener noreferrer" className={cls}>{inner}</a> : <div className={cls}>{inner}</div>}</li>;
  const kind = it.ref_type;
  return <li><button type="button" className={cls} onClick={() => show(kind, it.ref_id)}>{inner}</button></li>;
}

function SectionList({ items }: { items: WizBriefItem[] }) {
  if (!items?.length) return <p className="text-sm text-fg-tertiary">今日无新动态</p>;
  return <ul className="space-y-0.5">{items.map((it, i) => <ItemRow key={`${it.ref_type}-${it.ref_id}-${i}`} it={it} />)}</ul>;
}

function Daily() {
  const q = useQuery({ queryKey: ['brief', 'daily'], queryFn: () => api.brief('daily') });
  const fq = useQuery({ queryKey: ['freshness'], queryFn: api.freshness, staleTime: 60_000 });
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return <div className="card p-6"><Loading lines={6} /></div>;
  const b = q.data.brief;
  if (!b) return <Empty icon={<Newspaper size={18} />} text="今天的简报还没生成" hint="每天 09:00（北京时间）生成；生成前可以先去线索与建联、产品情报看最新数据。" />;
  const main = BRIEF_SECTIONS.filter((s) => s !== 'wizstar_mentions');
  return (
    <div className="space-y-5">
      <section aria-labelledby="hl" className="card rise p-5 sm:p-7">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="hl" className="text-lg font-semibold tracking-tight">今日要点</h2>
          <span className="text-xs text-fg-quaternary">{md(b.date)} · {fq.data?.digest?.label ?? `${fmtDateTime(b.generated_at)} 生成`}{b.judged_by ? ` · 模型 ${b.judged_by}` : ''}</span>
        </div>
        {b.highlights.length ? <ol className="mt-3 space-y-0.5">{b.highlights.slice(0, HIGHLIGHT_MAX).map((h, i) => <ItemRow key={i} it={h} i={i} />)}</ol> : <p className="mt-2 text-sm text-fg-tertiary">今日无新动态</p>}
      </section>
      <div className="grid gap-5 lg:grid-cols-2">
        {main.map((s) => <Section key={s} title={BRIEF_SECTION_LABEL[s]} aside={<span className="text-xs tabular-nums text-fg-quaternary">{b.sections[s]?.length ?? 0} 条</span>}><SectionList items={b.sections[s] ?? []} /></Section>)}
      </div>
      <section aria-labelledby="wz" className="rise rounded-2xl border border-accent/30 bg-accent/5 p-5 sm:p-6">
        <h2 id="wz" className="mb-3 text-lg font-semibold tracking-tight">{BRIEF_SECTION_LABEL.wizstar_mentions}</h2>
        <SectionList items={b.sections.wizstar_mentions ?? []} />
      </section>
    </div>
  );
}

export function DailyBrief() {
  const [sp, setSp] = useSearchParams();
  const view = sp.get('view') === 'weekly' ? 'weekly' : 'daily';
  const setView = (v: string) => { const n = new URLSearchParams(); if (v === 'weekly') n.set('view', 'weekly'); setSp(n, { replace: true }); };
  return (
    <Page eyebrow="每天 09:00 · 北京时间" title="每日简报" wide={view === 'weekly'}
      intro="今天最值得先看的线索、产品建议和竞品动向。点条目在右侧直接处理。"
      actions={<Tabs label="简报类型" value={view} onChange={setView} items={[{ value: 'daily', label: '今日简报' }, { value: 'weekly', label: '本周周报' }]} />}>
      {view === 'daily' ? <Daily /> : (
        <Suspense fallback={<Loading lines={5} />}>
          <WeeklyContent docId={sp.get('doc') || undefined} hrefOf={(d) => `/?view=weekly&doc=${encodeURIComponent(d)}`} />
        </Suspense>
      )}
      <EntityDrawer />
    </Page>
  );
}
