import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Markdown } from '../components/Markdown';
import { Empty, ErrorBox, Loading, Page } from '../components/ui';
import { api } from '../lib/api';

export function Reports() {
  const [type, setType] = useState<'daily' | 'weekly'>('daily');
  const q = useQuery({ queryKey: ['reports', type], queryFn: () => api.reports(type) });
  const [sel, setSel] = useState<string>('');
  const items = q.data?.items ?? [];
  const cur = items.find((r) => r.period_start === sel) ?? items[0];
  return (
    <Page title="日报 · 周报" intro="由数字员工工作流每天 9 点、每周一生成，同时发到如流群和 KU。" actions={
      <div role="tablist" aria-label="报告类型" className="flex rounded-lg bg-button-secondary p-0.5">
        {(['daily', 'weekly'] as const).map((t) => <button key={t} role="tab" aria-selected={type === t} type="button" className={`rounded-md px-3 py-1 text-xs font-medium ${type === t ? 'bg-surface-elevated text-fg-primary shadow-sm' : 'text-fg-secondary'}`} onClick={() => { setType(t); setSel(''); }}>{t === 'daily' ? '日报' : '周报'}</button>)}
      </div>
    }>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : !items.length ? <Empty text="还没有生成过报告。第一份报告会在工作流上线后的第二天早上出现。" /> : (
        <div className="grid gap-4 md:grid-cols-[14rem_1fr]">
          <nav aria-label="报告列表" className="card max-h-[70vh] overflow-y-auto p-2">
            <ul className="space-y-0.5">{items.map((r) => <li key={r.period_start}><button type="button" aria-current={cur?.period_start === r.period_start ? 'true' : undefined} className={`w-full rounded-lg px-3 py-2 text-left text-sm ${cur?.period_start === r.period_start ? 'bg-button-secondary font-medium' : 'text-fg-secondary hover:bg-button-ghost-hover'}`} onClick={() => setSel(r.period_start)}>{r.period_start}{type === 'weekly' ? ` ~ ${r.period_end}` : ''}</button></li>)}</ul>
          </nav>
          {cur && (
            <article className="card p-5">
              <header className="mb-3 flex flex-wrap items-center gap-2 text-xs text-fg-tertiary">
                <span>{type === 'daily' ? '日报' : '周报'} · {cur.period_start}{type === 'weekly' ? ` ~ ${cur.period_end}` : ''}</span>
                <span>生成于 {cur.built_at.replace('T', ' ').slice(0, 16)}</span>
                {cur.ku_doc_url && <a className="text-fg-link" href={cur.ku_doc_url} target="_blank" rel="noopener noreferrer">在 KU 打开 ↗</a>}
              </header>
              <Markdown text={cur.summary_md} />
            </article>
          )}
        </div>
      )}
    </Page>
  );
}
