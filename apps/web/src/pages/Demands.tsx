import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { BrandChip, Empty, ErrorBox, Loading, Page, Select, SignalChip } from '../components/ui';
import { api, DEMAND_STATUS, SIGNALS, type Demand } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate } from '../lib/format';

const STATUS_CLS: Record<string, string> = { 待评估: 'text-fg-tertiary', 已确认: 'text-info', 已排期: 'text-warning', 已上线: 'text-success', 不做: 'text-fg-quaternary line-through' };

function Row({ d, admin }: { d: Demand; admin: string }) {
  const qc = useQueryClient();
  const [edit, setEdit] = useState(false);
  const [form, setForm] = useState({ status: d.status, status_reason: d.status_reason, icafe_card: d.icafe_card, title: d.title });
  const mut = useMutation({ mutationFn: () => api.updateDemand({ demand_id: d.demand_id, ...form }), onSuccess: () => { setEdit(false); qc.invalidateQueries({ queryKey: ['demands'] }); } });
  return (
    <li className="card p-4">
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="font-medium leading-snug">{d.title}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-fg-tertiary">
            <SignalChip value={d.signal_type} />
            {d.module && <span className="chip">{d.module}</span>}
            {d.brands.map((b) => <BrandChip key={b} value={b} />)}
            <span>{d.mention_count} 条提及 · {d.author_count} 人</span>
            <span>{fmtDate(d.first_seen)} ~ {fmtDate(d.last_seen)}</span>
          </div>
          {d.status_reason && <p className="mt-1 text-xs text-fg-secondary">{d.status_reason}</p>}
        </div>
        <div className="flex items-center gap-2 text-xs">
          <span className={`font-medium ${STATUS_CLS[d.status] ?? ''}`}>{d.status}</span>
          {d.icafe_card && <a className="text-fg-link" href={d.icafe_card.startsWith('http') ? d.icafe_card : `https://console.cloud.baidu-int.com/devops/icafe/issue/${d.icafe_card}/show`} target="_blank" rel="noopener noreferrer">卡片 ↗</a>}
          <Link className="text-fg-link" to={`/stream?days=365&signal=${encodeURIComponent(d.signal_type)}&q=${encodeURIComponent(d.title.slice(0, 12))}`}>看原帖</Link>
          {admin && <button type="button" className="btn-ghost h-7 px-2" onClick={() => setEdit(!edit)}>{edit ? '取消' : '处理'}</button>}
        </div>
      </div>
      {edit && (
        <form className="mt-3 grid gap-2 border-t border-border-l1 pt-3 sm:grid-cols-[auto_1fr_auto_auto]" onSubmit={(e) => { e.preventDefault(); mut.mutate(); }}>
          <Select label="状态" value={form.status} onChange={(v) => setForm({ ...form, status: v })} options={DEMAND_STATUS.map((s) => ({ value: s, label: s }))} />
          <input className="input" placeholder="处理说明（为什么做 / 不做）" aria-label="处理说明" value={form.status_reason} onChange={(e) => setForm({ ...form, status_reason: e.target.value })} />
          <input className="input w-36" placeholder="iCafe 卡片号" aria-label="iCafe 卡片号" value={form.icafe_card} onChange={(e) => setForm({ ...form, icafe_card: e.target.value })} />
          <button className="btn-filled" type="submit" disabled={mut.isPending}>保存</button>
          <input className="input sm:col-span-4" placeholder="改写标题（可选）" aria-label="标题" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
          {mut.error && <p className="text-xs text-danger sm:col-span-4">{String((mut.error as Error).message)}</p>}
        </form>
      )}
    </li>
  );
}

export function Demands() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [status, setStatus] = useState('');
  const [signal, setSignal] = useState('');
  const q = useQuery({ queryKey: ['demands', status, signal], queryFn: () => api.demands({ status, signal_type: signal }) });
  const rebuild = useMutation({ mutationFn: api.rebuildDemands, onSuccess: () => qc.invalidateQueries({ queryKey: ['demands'] }) });
  return (
    <Page title="需求池" intro="把「用户诉求」「使用受阻」「定价与额度」三类反馈按同一个意思归并，一条一条决定做不做。" actions={
      <>
        <Select label="状态" value={status} onChange={setStatus} options={[{ value: '', label: '全部状态' }, ...DEMAND_STATUS.map((s) => ({ value: s, label: s }))]} />
        <Select label="类型" value={signal} onChange={setSignal} options={[{ value: '', label: '全部类型' }, ...SIGNALS.slice(0, 3).map((s) => ({ value: s, label: s }))]} />
        {user && <button type="button" className="btn-secondary" onClick={() => rebuild.mutate()} disabled={rebuild.isPending}>{rebuild.isPending ? '归并中…' : '重新归并'}</button>}
      </>
    }>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : q.data?.items.length ? <ul className="space-y-3">{q.data.items.map((d) => <Row key={d.demand_id} d={d} admin={user} />)}</ul> : <Empty text="还没有归并出需求。日报生成后会自动归并。" />}
    </Page>
  );
}
