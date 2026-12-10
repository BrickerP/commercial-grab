// 共享证据库：线索证据与内容表原文统一检索，核查 AI 判断、人工纠偏、补充来源；另有「全部内容」「产品动态」两个页签。
import { useQuery } from '@tanstack/react-query';
import { SOURCE_LABELS } from '@medo-radar/shared';
import { Database, Plus, X } from 'kubai-icons-react/line';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { EntityDrawer, useDrawer } from '../components/Drawer';
import { Empty, ErrorBox, Loading, Modal, Page, Select, Tabs } from '../components/ui';
import { AddEvidenceForm, ExtLink, NO_PERM, SourceLabel, errText, useAnnotate } from '../components/wiz';
import { api, PLATFORM_LABEL, SIGNAL_TYPES, type EvidenceItem } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, platformName } from '../lib/format';
import { StreamPanel } from './Stream';
import { TimelinePanel } from './Timeline';

const TABS = [{ value: 'evidence', label: '证据库' }, { value: 'all', label: '全部内容' }, { value: 'timeline', label: '产品动态' }];

function MentionMarks({ e }: { e: EvidenceItem }) {
  const mut = useAnnotate();
  const [signal, setSignal] = useState('');
  const mark = (field: string, human_value: string) => mut.mutate({ target_type: 'mention', target_id: e.mention_id, field, human_value });
  return (
    <span className="flex flex-wrap items-center gap-1">
      <button type="button" className="btn-ghost btn-sm" disabled={mut.isPending} onClick={() => mark('relevant', '0')}>标为无关</button>
      <button type="button" className="btn-ghost btn-sm" disabled={mut.isPending} onClick={() => mark('useful', '1')}>标为有用</button>
      <button type="button" className="btn-ghost btn-sm" disabled={mut.isPending} onClick={() => mark('useful', '0')}>标为没用</button>
      <select aria-label="改判信号类型" className="input input-sm w-auto" value={signal} onChange={(ev) => { setSignal(ev.target.value); if (ev.target.value) mark('signal_type', ev.target.value); }}>
        <option value="">改信号类型…</option>{SIGNAL_TYPES.map((s) => <option key={s} value={s}>{s}</option>)}
      </select>
      {mut.isSuccess && <span className="text-xs text-success">已记下</span>}
      {mut.error && <span className="text-xs text-danger">{errText(mut.error)}</span>}
    </span>
  );
}

function EvidenceRow({ e }: { e: EvidenceItem }) {
  const { can } = useAuth();
  const { show } = useDrawer();
  const [open, setOpen] = useState(false);
  const irr = useAnnotate();
  const write = can('lead_write');
  return (
    <li className={`card p-4 sm:p-5 ${e.irrelevant ? 'opacity-60' : ''}`}>
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-tertiary">
        <span className="chip chip-sm">{e.origin === 'mention' ? '内容' : '线索证据'}</span>
        <SourceLabel value={e.source_label} />
        {e.platform && <span>{platformName(e.platform)}</span>}
        {e.language && <span>{e.language}</span>}
        {e.observed_at && <span>{fmtDate(e.observed_at)}</span>}
        {e.irrelevant && <span className="font-medium">已标无关</span>}
        {e.lead_id && <button type="button" className="ml-auto text-fg-link hover:underline" onClick={() => show('lead', e.lead_id)}>关联线索 →</button>}
      </div>
      {e.title && <p className="mt-2 font-medium leading-snug">{e.title}</p>}
      {e.excerpt && <p className={`mt-1 whitespace-pre-wrap break-words text-sm text-fg-secondary ${open ? '' : 'line-clamp-4'}`}>{e.excerpt}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
        {e.excerpt.length > 240 && <button type="button" className="text-fg-link" onClick={() => setOpen(!open)}>{open ? '收起原文' : '展开原文'}</button>}
        {e.url && <ExtLink href={e.url}>原文 ↗</ExtLink>}
        <span className="ml-auto">
          {e.origin === 'mention' && e.mention_id && <MentionMarks e={e} />}
          {e.origin === 'lead_evidence' && !e.irrelevant && (
            <button type="button" className="btn-ghost btn-sm" disabled={!write || irr.isPending} title={write ? undefined : NO_PERM}
              onClick={() => irr.mutate({ target_type: 'evidence', target_id: e.id, field: 'irrelevant', human_value: '1' })}>与该档案无关</button>
          )}
        </span>
      </div>
      {irr.error && <p className="mt-1 text-xs text-danger">{errText(irr.error)}</p>}
    </li>
  );
}

/** 补充来源：先选挂在哪个档案上，再贴链接 */
function AddSourceDialog({ onClose }: { onClose: () => void }) {
  const { can } = useAuth();
  const [q, setQ] = useState('');
  const [lead, setLead] = useState<{ id: string; name: string } | null>(null);
  const found = useQuery({ queryKey: ['leads', 'pick', q], queryFn: () => api.leads({ q, limit: 10 }), enabled: q.trim().length > 1 });
  return (
    <Modal title="补充来源" description="贴一个公开链接，系统抓取正文存为证据，并按新证据重判这条线索；抓不到正文的不入库。" onClose={onClose}>
      {!lead ? (
        <div className="grid gap-2">
          <input className="input" type="search" placeholder="搜线索名称或域名" aria-label="搜索线索" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
          {found.isFetching && <Loading lines={2} />}
          {found.error && <ErrorBox error={found.error} />}
          <ul className="max-h-72 overflow-y-auto">
            {(found.data?.items ?? []).map((l) => <li key={l.lead_id}><button type="button" className="link-row w-full px-2 py-2 text-left text-sm" onClick={() => setLead({ id: l.lead_id, name: l.name })}><span className="font-medium">{l.name}</span> <span className="text-xs text-fg-tertiary">{[l.country, l.org_type, l.domain].filter(Boolean).join(' · ')}</span></button></li>)}
          </ul>
          {found.data && !found.data.items.length && <p className="text-sm text-fg-tertiary">没找到，换个词试试</p>}
        </div>
      ) : (
        <div className="grid gap-3">
          <p className="flex items-center gap-2 text-sm">挂到：<span className="font-medium">{lead.name}</span><button type="button" className="text-xs text-fg-link" onClick={() => setLead(null)}>换一个</button></p>
          <AddEvidenceForm leadId={lead.id} disabled={!can('evidence_add')} />
        </div>
      )}
    </Modal>
  );
}

function EvidenceTab() {
  const [sp, setSp] = useSearchParams();
  const f = { q: sp.get('q') || '', platform: sp.get('platform') || '', source_label: sp.get('label') || '', lead_id: sp.get('lead') || '', days: sp.get('days') || '30' };
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const q = useQuery({ queryKey: ['evidence', f], queryFn: () => api.evidence({ ...f, limit: 200 }) });
  const items = q.data?.items ?? [];
  return (
    <>
      <form className="card rise mb-4 p-3" role="search" onSubmit={(e) => e.preventDefault()}>
        <div className="flex flex-wrap items-center gap-2">
          <input className="input w-full sm:w-60" type="search" placeholder="搜原文、标题，回车搜索" aria-label="搜索证据" defaultValue={f.q} key={f.q} onKeyDown={(e) => { if (e.key === 'Enter') set('q', (e.target as HTMLInputElement).value.trim()); }} />
          <Select label="时间" value={f.days} onChange={(v) => set('days', v === '30' ? '' : v)} options={[{ value: '1', label: '24 小时' }, { value: '7', label: '7 天' }, { value: '30', label: '30 天' }, { value: '365', label: '一年' }]} />
          <Select label="平台" value={f.platform} onChange={(v) => set('platform', v)} options={[{ value: '', label: '全部平台' }, ...Object.entries(PLATFORM_LABEL).map(([value, label]) => ({ value, label }))]} />
          <Select label="出处标签" value={f.source_label} onChange={(v) => set('label', v)} options={[{ value: '', label: '全部出处' }, ...SOURCE_LABELS.map((v) => ({ value: v, label: v }))]} />
          {f.lead_id && <span className="chip">只看一条线索<button type="button" className="-mr-1 grid h-5 w-5 place-items-center rounded-full hover:bg-button-ghost-hover" aria-label="清除线索筛选" onClick={() => set('lead', '')}><X size={12} /></button></span>}
          <span className="ml-auto text-sm text-fg-tertiary tabular-nums">{q.data ? `${items.length} 条` : ''}</span>
        </div>
      </form>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <div className="card p-6"><Loading lines={6} /></div> : items.length ? <ul className="space-y-3">{items.map((e) => <EvidenceRow key={`${e.origin}-${e.id}`} e={e} />)}</ul>
        : <Empty icon={<Database size={18} />} text="这个筛选条件下没有证据" hint="换个时间范围或出处标签看看" />}
    </>
  );
}

export function Evidence() {
  const fq = useQuery({ queryKey: ['freshness'], queryFn: api.freshness, staleTime: 60_000 });
  const [sp, setSp] = useSearchParams();
  const { can } = useAuth();
  const [adding, setAdding] = useState(false);
  const tab = TABS.some((t) => t.value === sp.get('tab')) ? sp.get('tab')! : 'evidence';
  return (
    <Page eyebrow={fq.data ? `${fq.data.community?.label ?? ""} · ${fq.data.daily?.label ?? ""}` : "原文与出处"} title="共享证据库" wide intro="线索和卡片引用的每一条原文都在这里：原链接、原语言、出处标签。可以核查 AI 是否误判、当场纠偏，或补充一个公开来源。"
      actions={<button type="button" className="btn-secondary" disabled={!can('evidence_add')} title={can('evidence_add') ? undefined : NO_PERM} onClick={() => setAdding(true)}><Plus size={16} aria-hidden="true" />补充来源</button>}>
      <div className="mb-4"><Tabs label="证据库分区" value={tab} onChange={(v) => setSp(v === 'evidence' ? {} : { tab: v }, { replace: true })} items={TABS} /></div>
      {tab === 'evidence' && <EvidenceTab />}
      {tab === 'all' && <StreamPanel />}
      {tab === 'timeline' && <TimelinePanel />}
      {adding && <AddSourceDialog onClose={() => setAdding(false)} />}
      <EntityDrawer />
    </Page>
  );
}
