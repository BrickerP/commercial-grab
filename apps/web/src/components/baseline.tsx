import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CAPABILITY_BASIS, CAPABILITY_DOMAINS, CAPABILITY_SOURCE_TYPES, CAPABILITY_STATUSES, POLICY_RISKS, type Capability, type ChangeProposal, type PlatformPolicy } from '@medo-radar/shared';
import { Plus } from 'kubai-icons-react/line';
import { useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { fmtDate, fmtDateTime } from '../lib/format';
import { Empty, ErrorBox, Loading, Modal, Select } from './ui';
import { ExtLink, errText } from './wiz';

const CAP_CLS: Record<string, string> = { 官方确认: 'text-success', 官方宣传: 'text-warning', 公开资料未观察到: 'text-fg-tertiary', 内部确认: 'text-info' };
const RISK_CLS: Record<string, string> = { 允许: 'text-success', 有条件: 'text-warning', 需申请: 'text-warning', 需申报: 'text-warning', 限制: 'text-danger', 禁止: 'text-danger', 待确认: 'text-fg-tertiary' };

function Field({ label, children, wide = false }: { label: string; children: ReactNode; wide?: boolean }) {
  return <label className={`grid gap-1 text-sm text-fg-tertiary ${wide ? 'sm:col-span-2' : ''}`}>{label}{children}</label>;
}
const newId = (p: string) => `${p}-${Date.now().toString(36)}`;

const today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
type CapForm = Omit<Capability, 'updated_by' | 'updated_at' | 'confirmed_by'>;
const emptyCap = (): CapForm => ({ capability_id: newId('cap'), basis: '公开资料', domain: CAPABILITY_DOMAINS[0], name: '', statement: '', limits: '', languages: [], entry: '', status: '公开资料未观察到', source_type: '', source_url: '', verified_at: today(), conflict: false, note: '' });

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
    <Modal title={init.name ? `编辑：${init.name}` : '新增能力'} description="公开资料与内部确认分别保存。公开报价或功能说明需附出处。" onClose={onClose}>
      <form className="manage-dialog grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); if (!mut.isPending) mut.mutate(); }}>
        <Field label="依据"><select className="input" value={f.basis} disabled={Boolean(init.name)} onChange={(e) => setF({ ...f, basis: e.target.value, status: e.target.value === '内部确认' ? '内部确认' : '公开资料未观察到' })}>{CAPABILITY_BASIS.map((v) => <option key={v}>{v}</option>)}</select></Field>
        <Field label="能力域"><select className="input" value={f.domain} onChange={(e) => set('domain', e.target.value)}>{[...new Set([f.domain, ...CAPABILITY_DOMAINS])].map((v) => <option key={v}>{v}</option>)}</select></Field>
        <Field label="能力名"><input className="input" value={f.name} onChange={(e) => set('name', e.target.value)} required /></Field>
        <Field label="陈述" wide><textarea className="textarea min-h-20 font-sans" value={f.statement} required onChange={(e) => set('statement', e.target.value)} /></Field>
        <Field label="使用限制" wide><input className="input" value={f.limits} onChange={(e) => set('limits', e.target.value)} /></Field>
        <Field label="适用语言（顿号分隔）"><input className="input" value={langs} onChange={(e) => setLangs(e.target.value)} /></Field>
        <Field label="体验入口"><input className="input" value={f.entry} onChange={(e) => set('entry', e.target.value)} /></Field>
        <Field label="状态"><select className="input" value={f.status} onChange={(e) => set('status', e.target.value as CapForm['status'])}>{CAPABILITY_STATUSES.filter((v) => (v === '内部确认') === (f.basis === '内部确认')).map((v) => <option key={v}>{v}</option>)}</select></Field>
        <Field label="出处类型"><select className="input" value={f.source_type} onChange={(e) => set('source_type', e.target.value)}><option value="">（无）</option>{CAPABILITY_SOURCE_TYPES.map((v) => <option key={v}>{v}</option>)}</select></Field>
        <Field label="出处链接" wide><input className="input" type="url" required={f.status === '官方确认' || f.status === '官方宣传'} value={f.source_url} onChange={(e) => set('source_url', e.target.value)} /></Field>
        <Field label="核验日期"><input className="input" type="date" value={(f.verified_at ?? '').slice(0, 10)} onChange={(e) => set('verified_at', e.target.value || null)} /></Field>
        <label className="flex items-center gap-2 self-end pb-2 text-sm text-fg-secondary"><input type="checkbox" checked={f.conflict} onChange={(e) => set('conflict', e.target.checked)} />出处冲突</label>
        <Field label="备注" wide><input className="input" value={f.note} onChange={(e) => set('note', e.target.value)} /></Field>
        {mut.error && <p role="alert" className="text-sm text-danger sm:col-span-2">{errText(mut.error)}</p>}
        <div className="flex justify-end gap-2 sm:col-span-2"><button type="button" className="btn-ghost" onClick={onClose} disabled={mut.isPending}>取消</button><button type="submit" className="btn-filled" disabled={mut.isPending}>{mut.isPending ? '保存中…' : '保存'}</button></div>
      </form>
    </Modal>
  );
}

type PolicyForm = Omit<PlatformPolicy, 'updated_by' | 'updated_at' | 'confirmed_by'>;
const emptyPolicy = (): PolicyForm => ({ platform: '', market: '', policy_id: newId('policy'), topic: 'AI 直播', statement: '', risk: '待确认', source_url: '', source_type: '', verified_at: today(), conflict: false, note: '' });

function PolicyDialog({ init, onClose }: { init: PolicyForm; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState<PolicyForm>(init);
  const set = <K extends keyof PolicyForm>(k: K, v: PolicyForm[K]) => setF({ ...f, [k]: v });
  const mut = useMutation({ mutationFn: () => api.upsertPolicy({ ...f, verified_at: f.verified_at || null }), onSuccess: () => { qc.invalidateQueries({ queryKey: ['policies'] }); onClose(); } });
  return (
    <Modal title={init.platform ? `编辑：${init.platform} ${init.market}` : '新增平台政策'} onClose={onClose}>
      <form className="manage-dialog grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); if (!mut.isPending) mut.mutate(); }}>
        <Field label="平台"><input className="input" value={f.platform} readOnly={Boolean(init.platform)} onChange={(e) => set('platform', e.target.value)} placeholder="Shopee" required /></Field>
        <Field label="市场"><input className="input" value={f.market} readOnly={Boolean(init.market)} onChange={(e) => set('market', e.target.value)} placeholder="ID" required /></Field>
        <Field label="主题"><input className="input" value={f.topic} onChange={(e) => set('topic', e.target.value)} /></Field>
        <Field label="条款内容" wide><textarea className="textarea min-h-20 font-sans" value={f.statement} onChange={(e) => set('statement', e.target.value)} /></Field>
        <Field label="风险"><select className="input" value={f.risk} onChange={(e) => set('risk', e.target.value as PolicyForm['risk'])}>{POLICY_RISKS.map((v) => <option key={v}>{v}</option>)}</select></Field>
        <Field label="出处类型"><input className="input" value={f.source_type} onChange={(e) => set('source_type', e.target.value)} /></Field>
        <Field label="出处链接" wide><input className="input" type="url" value={f.source_url} onChange={(e) => set('source_url', e.target.value)} /></Field>
        <Field label="核验日期"><input className="input" type="date" value={(f.verified_at ?? '').slice(0, 10)} onChange={(e) => set('verified_at', e.target.value || null)} /></Field>
        <label className="flex items-center gap-2 self-end pb-2 text-sm text-fg-secondary"><input type="checkbox" checked={f.conflict} onChange={(e) => set('conflict', e.target.checked)} />出处冲突</label>
        <Field label="备注" wide><input className="input" value={f.note} onChange={(e) => set('note', e.target.value)} /></Field>
        {mut.error && <p role="alert" className="text-sm text-danger sm:col-span-2">{errText(mut.error)}</p>}
        <div className="flex justify-end gap-2 sm:col-span-2"><button type="button" className="btn-ghost" onClick={onClose} disabled={mut.isPending}>取消</button><button type="submit" className="btn-filled" disabled={mut.isPending}>{mut.isPending ? '保存中…' : '保存'}</button></div>
      </form>
    </Modal>
  );
}

const fields: Record<string, string> = {
  name: '名称', domain: '能力分类', basis: '依据', statement: '说明', limits: '使用限制', languages: '适用语言',
  entry: '体验入口', status: '核验状态', source_type: '出处类别', source_url: '来源', conflict: '出处冲突', note: '备注',
  platform: '平台', market: '市场', topic: '主题', risk: '限制程度', verified_at: '核验日期',
};

function fact(value: unknown) {
  if (Array.isArray(value)) return value.join('、') || '未填写';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (!value) return '未填写';
  return /^https?:\/\//i.test(String(value)) ? <ExtLink href={String(value)} /> : String(value);
}

function Change({ item }: { item: ChangeProposal }) {
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const decision = useMutation({
    mutationFn: (v: 'accepted' | 'rejected') => api.decideChange(item.proposal_id, v, note.trim()),
    onSuccess: () => {
      for (const key of ['change-proposals', 'capabilities', 'policies', 'annotation-stats', 'leads', 'lead']) {
        void qc.invalidateQueries({ queryKey: [key] });
      }
    },
  });
  const before = item.before ?? {};
  const after = item.after;
  const changed = Object.keys(fields).filter((k) => k in after && JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  const title = String(after.name || [after.platform, after.market, after.topic].filter(Boolean).join(' ') || item.reason || '变更建议');

  return (
    <li>
      <details>
        <summary>{title} · {item.status === 'pending' ? '待审批' : item.status === 'accepted' ? '已批准' : '已驳回'} · {fmtDate(item.created_at)}</summary>
        <div className="manage-stack mt-2">
          {item.reason && <p className="text-sm">{item.reason}</p>}
          {(item.excerpt || item.source_url) && <div className="manage-inset">
            {item.excerpt && <blockquote>{item.excerpt}</blockquote>}
            {item.source_url && <ExtLink href={item.source_url}>查看原文 ↗</ExtLink>}
          </div>}
          {changed.length ? changed.map((k) => (
            <div key={k}>
              <h3 className="mb-2 text-sm font-semibold">{fields[k]}</h3>
              <div className="manage-diff text-sm">
                <div><span className="manage-meta">原记录</span><p>{item.before ? fact(before[k]) : '新增条目'}</p></div>
                <div><span className="manage-meta">建议改为</span><p>{fact(after[k])}</p></div>
              </div>
            </div>
          )) : <p className="text-sm text-fg-secondary">没有可比较的内容。</p>}
          {item.status === 'pending' ? <div className="manage-actions">
            <input className="input max-w-sm" aria-label="审批说明" placeholder="审批说明（选填）" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
            <button type="button" className="btn-filled" disabled={decision.isPending || !changed.length} onClick={() => decision.mutate('accepted')}>批准并更新</button>
            <button type="button" className="btn-secondary" disabled={decision.isPending} onClick={() => decision.mutate('rejected')}>驳回</button>
            {decision.error && <p role="alert" className="text-danger text-sm">{errText(decision.error)}</p>}
          </div> : <p className="manage-meta">{item.decided_by} · {fmtDateTime(item.decided_at ?? '')}</p>}
        </div>
      </details>
    </li>
  );
}

function Changes({ target }: { target: ChangeProposal['target'] }) {
  const [history, setHistory] = useState(false);
  const [status, setStatus] = useState('accepted');
  const selected = history ? status : 'pending';
  const q = useQuery({ queryKey: ['change-proposals', selected], queryFn: () => api.changeProposals(selected) });
  const list = (q.data?.items ?? []).filter((v) => v.target === target);
  return (
    <section>
      <div className="manage-line mb-2">
        <h2>{history ? '审批记录' : '待审批变更'}{q.data && list.length > 0 && ` · ${list.length}`}</h2>
        {history && <Select label="审批结果" value={status} onChange={setStatus}
          options={[{ value: 'accepted', label: '已批准' }, { value: 'rejected', label: '已驳回' }]} />}
        <button type="button" className="ml-auto text-sm text-fg-link" onClick={() => setHistory(!history)}>
          {history ? '返回待审批' : '查看审批记录'}
        </button>
      </div>
      {q.error ? <ErrorBox error={q.error} /> : !q.data ? <Loading lines={1} /> : list.length
        ? <ul className="manage-list">{list.map((p) => <Change key={p.proposal_id} item={p} />)}</ul>
        : <p className="manage-meta">{history ? '没有对应记录。' : '当前没有需要你确认的变更。'}</p>}
    </section>
  );
}

function Evidence({ item }: { item: Capability | PlatformPolicy }) {
  return (
    <details>
      <summary>依据与核验记录</summary>
      <div className="manage-inset">
        {item.source_type && <span>{item.source_type}　</span>}
        {item.source_url ? <ExtLink href={item.source_url}>查看出处 ↗</ExtLink> : <span>未记录出处链接</span>}
        {'entry' in item && item.entry && <p>体验入口　{fact(item.entry)}</p>}
        {item.note && <p>{item.note}</p>}
        <p className="manage-meta">
          {item.verified_at ? '核验于 ' + fmtDate(item.verified_at) : '核验时间未知'}
          {item.confirmed_by && ' · ' + item.confirmed_by}
          {item.updated_at && ' · 最近更新 ' + fmtDateTime(item.updated_at)}
        </p>
      </div>
    </details>
  );
}

function Capabilities() {
  const q = useQuery({ queryKey: ['capabilities'], queryFn: api.capabilities });
  const [edit, setEdit] = useState<CapForm | null>(null);
  const [domain, setDomain] = useState('');
  const [status, setStatus] = useState('');
  const [term, setTerm] = useState('');
  const records = q.data?.items ?? [];
  const domains = [...new Set(records.map((r) => r.domain))];
  const conflicts = new Set(records.filter((r) => r.conflict).map((r) => r.capability_id));
  const items = records.filter((c) => (!domain || domain === c.domain)
    && (!status || (status === 'conflict' ? conflicts.has(c.capability_id) : c.status === status))
    && [c.name, c.statement, c.limits, c.note, ...c.languages].join(' ').toLowerCase().includes(term.trim().toLowerCase()))
    .sort((a, b) => Number(conflicts.has(b.capability_id)) - Number(conflicts.has(a.capability_id))
      || a.domain.localeCompare(b.domain) || a.capability_id.localeCompare(b.capability_id) || a.basis.localeCompare(b.basis));
  return (
    <section className="manage-stack">
      <div className="manage-line">
        <h2>能力清单</h2>
        <button type="button" className="btn-secondary ml-auto" onClick={() => setEdit(emptyCap())}><Plus size={15} />新增能力</button>
      </div>
      <div className="manage-tools">
        <input className="input" type="search" aria-label="搜索能力" placeholder="搜索能力、限制或适用语言" value={term} onChange={(e) => setTerm(e.target.value)} />
        <Select label="能力分类" value={domain} onChange={setDomain} options={[{ value: '', label: '全部分类' }, ...domains.map((v) => ({ value: v, label: v }))]} />
        <Select label="核验状态" value={status} onChange={setStatus} options={[
          { value: '', label: '全部状态' }, { value: 'conflict', label: '出处冲突' },
          ...CAPABILITY_STATUSES.map((v) => ({ value: v, label: v })),
        ]} />
      </div>
      {q.error ? <ErrorBox error={q.error} /> : !q.data ? <Loading /> : !items.length ? <Empty text="没有匹配的能力" />
        : <ul className="manage-list">
          {items.map((c) => (
            <li className="manage-row" key={c.capability_id + '/' + c.basis}>
              <div className="manage-main">
                <div className="manage-line">
                  <h3>{c.name}</h3>
                  <span className={`text-sm ${CAP_CLS[c.status]}`}>{c.status}</span>
                  {c.conflict && <span className="text-sm text-danger">出处冲突，需复核</span>}
                </div>
                <p>{c.statement}</p>
                {c.limits && <p><b className="font-medium">使用限制　</b>{c.limits}</p>}
                <small>{[c.domain, c.basis, c.languages.join('、')].filter(Boolean).join(' · ')}</small>
                <Evidence item={c} />
              </div>
              <div className="manage-actions">
                <button type="button" className="btn-secondary" aria-label={`编辑 ${c.name} ${c.basis}`} onClick={() => setEdit(c)}>编辑</button>
                {!records.some((x) => x.capability_id === c.capability_id && x.basis !== c.basis) &&
                  <button type="button" className="btn-ghost" onClick={() => {
                    const internal = c.basis !== '内部确认';
                    setEdit({ ...emptyCap(), name: c.name, capability_id: c.capability_id, domain: c.domain,
                      basis: internal ? '内部确认' : '公开资料', status: internal ? '内部确认' : '公开资料未观察到' });
                  }}>{c.basis === '内部确认' ? '补公开资料' : '补内部确认'}</button>}
              </div>
            </li>
          ))}
        </ul>}
      {edit && <CapabilityDialog init={edit} onClose={() => setEdit(null)} />}
    </section>
  );
}

function Policies() {
  const q = useQuery({ queryKey: ['policies'], queryFn: api.policies });
  const [edit, setEdit] = useState<PolicyForm | null>(null);
  const [risk, setRisk] = useState('');
  const [term, setTerm] = useState('');
  const items = (q.data?.items ?? []).filter((r) =>
    (!risk || (risk === 'conflict' ? r.conflict : r.risk === risk))
      && [r.platform, r.market, r.topic, r.statement].join(' ').toLowerCase().includes(term.trim().toLowerCase()))
    .sort((a, b) => Number(b.conflict) - Number(a.conflict) || Number(b.risk === '禁止') - Number(a.risk === '禁止')
      || a.platform.localeCompare(b.platform) || a.market.localeCompare(b.market));
  return (
    <section className="manage-stack">
      <div className="manage-line">
        <h2>政策清单</h2>
        <button type="button" className="btn-secondary ml-auto" onClick={() => setEdit(emptyPolicy())}><Plus size={15} />新增政策</button>
      </div>
      <div className="manage-tools">
        <input type="search" className="input" aria-label="搜索政策" placeholder="搜索平台、市场或条款" value={term} onChange={(e) => setTerm(e.target.value)} />
        <Select label="平台限制" value={risk} onChange={setRisk} options={[
          { value: '', label: '全部限制' }, { value: 'conflict', label: '出处冲突' }, ...POLICY_RISKS.map((v) => ({ value: v, label: v })),
        ]} />
      </div>
      {q.error ? <ErrorBox error={q.error} /> : !q.data ? <Loading /> : !items.length ? <Empty text="没有匹配的平台政策" />
        : <ul className="manage-list">
          {items.map((p) => (
            <li key={`${p.platform}/${p.market}/${p.policy_id}`} className="manage-row">
              <div className="manage-main">
                <div className="manage-line">
                  <h3>{p.platform} · {p.market}</h3>
                  <span className={`text-sm ${RISK_CLS[p.risk] ?? 'text-fg-secondary'}`}>{p.risk}</span>
                  {p.conflict && <span className="text-sm text-danger">出处冲突，需复核</span>}
                </div>
                <p>{p.topic && <b className="font-medium">{p.topic}　</b>}{p.statement}</p>
                <Evidence item={p} />
              </div>
              <button type="button" className="btn-secondary" aria-label={`编辑 ${p.platform} ${p.market} ${p.topic}`} onClick={() => setEdit(p)}>编辑</button>
            </li>
          ))}
        </ul>}
      {edit && <PolicyDialog init={edit} onClose={() => setEdit(null)} />}
    </section>
  );
}

export function Baseline({ target }: { target: ChangeProposal['target'] }) {
  return (
    <div className="manage-stack">
      <Changes target={target} />
      {target === 'capability' ? <Capabilities /> : <Policies />}
    </div>
  );
}
