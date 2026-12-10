// Wizstar 能力基线与平台 AI 直播政策：表格展示，有 baseline_write 权限的可以新增和编辑。
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CAPABILITY_BASIS, CAPABILITY_DOMAINS, CAPABILITY_SOURCE_TYPES, CAPABILITY_STATUSES, POLICY_RISKS, type Capability, type PlatformPolicy } from '@medo-radar/shared';
import { Plus } from 'kubai-icons-react/line';
import { useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate } from '../lib/format';
import { Empty, ErrorBox, Loading, Modal, Select } from './ui';
import { ExtLink, NO_PERM, errText } from './wiz';

const CAP_CLS: Record<string, string> = { 官方确认: 'text-success', 官方宣传: 'text-warning', 公开资料未观察到: 'text-fg-tertiary', 内部确认: 'text-info' };
const RISK_CLS: Record<string, string> = { 允许: 'text-success', 有条件: 'text-warning', 限制: 'text-danger', 禁止: 'text-danger', 待确认: 'text-fg-tertiary' };
const th = 'whitespace-nowrap px-3 py-2 text-left text-xs font-medium text-fg-tertiary';
const td = 'px-3 py-2 align-top';

function Field({ label, children, wide = false }: { label: string; children: ReactNode; wide?: boolean }) {
  return <label className={`grid gap-1 text-sm text-fg-tertiary ${wide ? 'sm:col-span-2' : ''}`}>{label}{children}</label>;
}
function Source({ type, url }: { type: string; url: string }) {
  return <span className="text-xs">{type}{url && <> · <ExtLink href={url}>链接 ↗</ExtLink></>}</span>;
}
const newId = (p: string) => `${p}-${Date.now().toString(36)}`;

type CapForm = Omit<Capability, 'updated_by' | 'updated_at' | 'confirmed_by'>;
const emptyCap = (): CapForm => ({ capability_id: newId('cap'), basis: '公开资料', domain: CAPABILITY_DOMAINS[0], name: '', statement: '', limits: '', languages: [], entry: '', status: '官方确认', source_type: '', source_url: '', verified_at: new Date().toISOString().slice(0, 10), conflict: false, note: '' });

function CapabilityDialog({ init, onClose }: { init: CapForm; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState<CapForm>(init);
  const [langs, setLangs] = useState(init.languages.join('、'));
  const set = <K extends keyof CapForm>(k: K, v: CapForm[K]) => setF({ ...f, [k]: v });
  const mut = useMutation({
    mutationFn: () => api.upsertCapability({ ...f, languages: langs.split(/[、,，\s]+/).filter(Boolean), verified_at: f.verified_at || null }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['capabilities'] }); onClose(); },
  });
  return (
    <Modal title={init.name ? `编辑：${init.name}` : '新增能力'} description="同一能力的「公开资料」和「内部确认」各记一条，并列展示、不合并。" onClose={onClose}>
      <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); mut.mutate(); }}>
        <Field label="能力 id"><input className="input" value={f.capability_id} onChange={(e) => set('capability_id', e.target.value)} required /></Field>
        <Field label="依据"><select className="input" value={f.basis} onChange={(e) => set('basis', e.target.value)}>{CAPABILITY_BASIS.map((v) => <option key={v}>{v}</option>)}</select></Field>
        <Field label="能力域"><select className="input" value={f.domain} onChange={(e) => set('domain', e.target.value)}>{[...new Set([f.domain, ...CAPABILITY_DOMAINS])].map((v) => <option key={v}>{v}</option>)}</select></Field>
        <Field label="能力名"><input className="input" value={f.name} onChange={(e) => set('name', e.target.value)} required /></Field>
        <Field label="陈述" wide><textarea className="textarea min-h-20 font-sans" value={f.statement} onChange={(e) => set('statement', e.target.value)} /></Field>
        <Field label="使用限制" wide><input className="input" value={f.limits} onChange={(e) => set('limits', e.target.value)} /></Field>
        <Field label="适用语言（顿号分隔）"><input className="input" value={langs} onChange={(e) => setLangs(e.target.value)} /></Field>
        <Field label="体验入口"><input className="input" value={f.entry} onChange={(e) => set('entry', e.target.value)} /></Field>
        <Field label="状态"><select className="input" value={f.status} onChange={(e) => set('status', e.target.value as CapForm['status'])}>{CAPABILITY_STATUSES.map((v) => <option key={v}>{v}</option>)}</select></Field>
        <Field label="出处类型"><select className="input" value={f.source_type} onChange={(e) => set('source_type', e.target.value)}><option value="">（无）</option>{CAPABILITY_SOURCE_TYPES.map((v) => <option key={v}>{v}</option>)}</select></Field>
        <Field label="出处链接" wide><input className="input" type="url" value={f.source_url} onChange={(e) => set('source_url', e.target.value)} /></Field>
        <Field label="核验日期"><input className="input" type="date" value={(f.verified_at ?? '').slice(0, 10)} onChange={(e) => set('verified_at', e.target.value || null)} /></Field>
        <label className="flex items-center gap-2 self-end pb-2 text-sm text-fg-secondary"><input type="checkbox" checked={f.conflict} onChange={(e) => set('conflict', e.target.checked)} />出处冲突</label>
        <Field label="备注" wide><input className="input" value={f.note} onChange={(e) => set('note', e.target.value)} /></Field>
        {mut.error && <p role="alert" className="text-sm text-danger sm:col-span-2">{errText(mut.error)}</p>}
        <div className="flex justify-end gap-2 sm:col-span-2"><button type="button" className="btn-ghost" onClick={onClose}>取消</button><button type="submit" className="btn-filled" disabled={mut.isPending}>{mut.isPending ? '保存中…' : '保存'}</button></div>
      </form>
    </Modal>
  );
}

export function CapabilitiesTable() {
  const { can } = useAuth();
  const write = can('baseline_write');
  const q = useQuery({ queryKey: ['capabilities'], queryFn: api.capabilities });
  const [edit, setEdit] = useState<CapForm | null>(null);
  const [domain, setDomain] = useState('');
  const [status, setStatus] = useState('');
  const items = [...(q.data?.items ?? [])].filter((c) => (!domain || c.domain === domain) && (!status || c.status === status))
    .sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name) || a.basis.localeCompare(b.basis));
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Select label="能力域" value={domain} onChange={setDomain} options={[{ value: '', label: '全部能力域' }, ...CAPABILITY_DOMAINS.map((v) => ({ value: v, label: v }))]} />
        <Select label="状态" value={status} onChange={setStatus} options={[{ value: '', label: '全部状态' }, ...CAPABILITY_STATUSES.map((v) => ({ value: v, label: v }))]} />
        <span className="text-sm text-fg-tertiary tabular-nums">{items.length} 条</span>
        <button type="button" className="btn-secondary btn-sm ml-auto" disabled={!write} title={write ? undefined : NO_PERM} onClick={() => setEdit(emptyCap())}><Plus size={14} aria-hidden="true" />新增能力</button>
      </div>
      <p className="text-xs text-fg-tertiary">「官方宣传」是营销表述，卡片和建议引用时要写明；「公开资料未观察到」不能写成「不支持」。</p>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : !items.length ? <Empty text="还没有能力基线" /> : (
        <div className="card overflow-x-auto">
          <table className="w-full min-w-[60rem] text-sm">
            <thead className="border-b border-border-l1"><tr><th className={th}>能力域</th><th className={th}>能力</th><th className={th}>陈述与限制</th><th className={th}>状态</th><th className={th}>出处</th><th className={th}>核验</th><th className={th} /></tr></thead>
            <tbody className="divide-y divide-border-l1">
              {items.map((c) => (
                <tr key={`${c.capability_id}-${c.basis}`}>
                  <td className={`${td} whitespace-nowrap text-fg-secondary`}>{c.domain}</td>
                  <td className={`${td} min-w-40`}><div className="font-medium">{c.name}</div><div className="text-xs text-fg-quaternary">{c.basis}{c.languages.length ? ` · ${c.languages.join('、')}` : ''}</div></td>
                  <td className={`${td} max-w-md`}><div className="whitespace-pre-wrap">{c.statement}</div>{c.limits && <div className="mt-0.5 text-xs text-fg-tertiary">限制：{c.limits}</div>}{c.note && <div className="mt-0.5 text-xs text-fg-quaternary">{c.note}</div>}</td>
                  <td className={`${td} whitespace-nowrap`}><span className={`font-medium ${CAP_CLS[c.status] ?? ''}`}>{c.status}</span>{c.conflict && <div className="text-xs text-danger">出处冲突</div>}</td>
                  <td className={td}><Source type={c.source_type} url={c.source_url} /></td>
                  <td className={`${td} whitespace-nowrap text-xs text-fg-tertiary`}>{c.verified_at ? fmtDate(c.verified_at) : '—'}{c.confirmed_by && <div>{c.confirmed_by}</div>}</td>
                  <td className={td}>{write && <button type="button" className="text-xs text-fg-link" onClick={() => setEdit(c)}>编辑</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {edit && <CapabilityDialog init={edit} onClose={() => setEdit(null)} />}
    </div>
  );
}

type PolicyForm = Omit<PlatformPolicy, 'updated_by' | 'updated_at' | 'confirmed_by'>;
const emptyPolicy = (): PolicyForm => ({ platform: '', market: '', policy_id: newId('policy'), topic: 'AI 直播', statement: '', risk: '待确认', source_url: '', source_type: '', verified_at: new Date().toISOString().slice(0, 10), conflict: false, note: '' });

function PolicyDialog({ init, onClose }: { init: PolicyForm; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState<PolicyForm>(init);
  const set = <K extends keyof PolicyForm>(k: K, v: PolicyForm[K]) => setF({ ...f, [k]: v });
  const mut = useMutation({ mutationFn: () => api.upsertPolicy({ ...f, verified_at: f.verified_at || null }), onSuccess: () => { qc.invalidateQueries({ queryKey: ['policies'] }); onClose(); } });
  return (
    <Modal title={init.statement ? `编辑：${init.platform} ${init.market}` : '新增平台政策'} onClose={onClose}>
      <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); mut.mutate(); }}>
        <Field label="平台"><input className="input" value={f.platform} onChange={(e) => set('platform', e.target.value)} placeholder="Shopee" required /></Field>
        <Field label="市场"><input className="input" value={f.market} onChange={(e) => set('market', e.target.value)} placeholder="ID" required /></Field>
        <Field label="条款 id"><input className="input" value={f.policy_id} onChange={(e) => set('policy_id', e.target.value)} required /></Field>
        <Field label="主题"><input className="input" value={f.topic} onChange={(e) => set('topic', e.target.value)} /></Field>
        <Field label="条款内容" wide><textarea className="textarea min-h-20 font-sans" value={f.statement} onChange={(e) => set('statement', e.target.value)} /></Field>
        <Field label="风险"><select className="input" value={f.risk} onChange={(e) => set('risk', e.target.value as PolicyForm['risk'])}>{POLICY_RISKS.map((v) => <option key={v}>{v}</option>)}</select></Field>
        <Field label="出处类型"><input className="input" value={f.source_type} onChange={(e) => set('source_type', e.target.value)} /></Field>
        <Field label="出处链接" wide><input className="input" type="url" value={f.source_url} onChange={(e) => set('source_url', e.target.value)} /></Field>
        <Field label="核验日期"><input className="input" type="date" value={(f.verified_at ?? '').slice(0, 10)} onChange={(e) => set('verified_at', e.target.value || null)} /></Field>
        <label className="flex items-center gap-2 self-end pb-2 text-sm text-fg-secondary"><input type="checkbox" checked={f.conflict} onChange={(e) => set('conflict', e.target.checked)} />出处冲突</label>
        <Field label="备注" wide><input className="input" value={f.note} onChange={(e) => set('note', e.target.value)} /></Field>
        {mut.error && <p role="alert" className="text-sm text-danger sm:col-span-2">{errText(mut.error)}</p>}
        <div className="flex justify-end gap-2 sm:col-span-2"><button type="button" className="btn-ghost" onClick={onClose}>取消</button><button type="submit" className="btn-filled" disabled={mut.isPending}>{mut.isPending ? '保存中…' : '保存'}</button></div>
      </form>
    </Modal>
  );
}

export function PoliciesTable({ editable = false }: { editable?: boolean }) {
  const { can } = useAuth();
  const write = editable && can('baseline_write');
  const q = useQuery({ queryKey: ['policies'], queryFn: api.policies });
  const [edit, setEdit] = useState<PolicyForm | null>(null);
  const items = [...(q.data?.items ?? [])].sort((a, b) => a.platform.localeCompare(b.platform) || a.market.localeCompare(b.market));
  return (
    <div className="space-y-3">
      {editable && <div className="flex justify-end"><button type="button" className="btn-secondary btn-sm" disabled={!write} title={write ? undefined : NO_PERM} onClick={() => setEdit(emptyPolicy())}><Plus size={14} aria-hidden="true" />新增政策</button></div>}
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : !items.length ? <Empty text="还没有平台政策" /> : (
        <div className="card overflow-x-auto">
          <table className="w-full min-w-[48rem] text-sm">
            <thead className="border-b border-border-l1"><tr><th className={th}>平台与市场</th><th className={th}>条款</th><th className={th}>风险</th><th className={th}>出处</th><th className={th}>核验</th>{write && <th className={th} />}</tr></thead>
            <tbody className="divide-y divide-border-l1">
              {items.map((p) => (
                <tr key={`${p.platform}-${p.market}-${p.policy_id}`}>
                  <td className={`${td} whitespace-nowrap font-medium`}>{p.platform} {p.market}{p.topic && <div className="text-xs font-normal text-fg-quaternary">{p.topic}</div>}</td>
                  <td className={`${td} max-w-lg`}><div className="whitespace-pre-wrap">{p.statement}</div>{p.note && <div className="mt-0.5 text-xs text-fg-quaternary">{p.note}</div>}</td>
                  <td className={`${td} whitespace-nowrap`}><span className={`font-medium ${RISK_CLS[p.risk] ?? ''}`}>{p.risk}</span>{p.conflict && <div className="text-xs text-danger">出处冲突</div>}</td>
                  <td className={td}><Source type={p.source_type} url={p.source_url} /></td>
                  <td className={`${td} whitespace-nowrap text-xs text-fg-tertiary`}>{p.verified_at ? fmtDate(p.verified_at) : '—'}{p.confirmed_by && <div>{p.confirmed_by}</div>}</td>
                  {write && <td className={td}><button type="button" className="text-xs text-fg-link" onClick={() => setEdit(p)}>编辑</button></td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {edit && <PolicyDialog init={edit} onClose={() => setEdit(null)} />}
    </div>
  );
}
