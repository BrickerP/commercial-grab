import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { API_DEFAULT_RATE_PER_MIN, API_DEFAULT_SQL_PER_MIN, API_SCOPE_LABEL, type ApiKeyView } from '@medo-radar/shared';
import { useState } from 'react';
import { Empty, ErrorBox, Loading, Modal, Select } from '../components/ui';
import { api, type ApiError } from '../lib/api';
import { fmtDateTime } from '../lib/format';

function keyState(k: ApiKeyView, now: number) {
  if (k.revoked_at) return '已吊销';
  const expires = k.expires_at?.replace(' ', 'T');
  if (expires && Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(expires) ? expires : expires + 'Z') <= now) return '已过期';
  return '有效';
}

function CreateForm({ onCreated }: { onCreated: (key: string, v: ApiKeyView) => void }) {
  const [name, setName] = useState('');
  const [owner, setOwner] = useState('');
  const [sql, setSql] = useState(false);
  const [days, setDays] = useState(0);
  const [note, setNote] = useState('');
  const mut = useMutation({
    gcTime: 0,
    mutationFn: () => api.createApiKey({ name: name.trim(), owner: owner.trim(), scopes: sql ? ['read', 'sql'] : ['read'], expires_days: days, note: note.trim() }),
    onSuccess: (r) => onCreated(r.key, r.data),
  });
  const err = mut.error as ApiError | null;
  return (
    <form className="manage-dialog grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); if (!mut.isPending) mut.mutate(); }}>
      <label className="grid gap-1.5 text-sm text-fg-tertiary">调用方（小写英文）<input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="growth-console" pattern="[a-z0-9][a-z0-9._\-]*" minLength={2} maxLength={60} required /></label>
      <label className="grid gap-1.5 text-sm text-fg-tertiary">负责人<input className="input" value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="姓名或邮箱前缀" maxLength={100} required /></label>
      <label className="grid gap-1.5 text-sm text-fg-tertiary">有效期
        <select className="input" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={0}>不过期</option><option value={30}>30 天</option><option value={90}>90 天</option><option value={365}>一年</option>
        </select>
      </label>
      <label className="grid gap-1.5 text-sm text-fg-tertiary">用途说明<input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如，营销平台读取需求与卡点" maxLength={500} /></label>
      <label className="flex items-center gap-2 text-sm text-fg-secondary sm:col-span-2"><input type="checkbox" checked={sql} onChange={(e) => setSql(e.target.checked)} />允许只读 SQL（每分钟 {API_DEFAULT_SQL_PER_MIN} 次）</label>
      <p className="text-xs text-fg-tertiary sm:col-span-2">普通接口每分钟可读取 {API_DEFAULT_RATE_PER_MIN} 次。请将密钥保存在服务端。</p>
      {err && <p role="alert" className="text-sm text-danger sm:col-span-2">{err.message}</p>}
      <div className="sm:col-span-2"><button className="btn-filled" type="submit" disabled={mut.isPending}>{mut.isPending ? '创建中…' : '创建密钥'}</button></div>
    </form>
  );
}

export function ApiKeysPanel() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['api-keys'], queryFn: api.apiKeys, refetchInterval: 60_000 });
  const [term, setTerm] = useState('');
  const [filter, setFilter] = useState('有效');
  const [open, setOpen] = useState(false);
  const [fresh, setFresh] = useState<{ key: string; v: ApiKeyView } | null>(null);
  const [copyMessage, setCopyMessage] = useState('');
  const [revoking, setRevoking] = useState<ApiKeyView | null>(null);
  const [revoked, setRevoked] = useState('');
  const revoke = useMutation({
    mutationFn: (id: string) => api.revokeApiKey(id),
    onSuccess: ({ data }) => {
      setRevoking(null);
      setRevoked(data.name);
      void qc.invalidateQueries({ queryKey: ['api-keys'] });
    },
  });
  const rows = (q.data?.data ?? []).map((k) => ({ k, state: keyState(k, q.dataUpdatedAt) }))
    .filter(({ k, state }) => (!filter || filter === state) &&
      [k.name, k.owner, k.prefix].some((v) => v.toLowerCase().includes(term.trim().toLowerCase())));
  return (
    <div className="manage-stack">
      <div className="manage-tools">
        <input type="search" className="input" aria-label="搜索密钥" placeholder="搜索调用方、负责人或密钥前缀" value={term} onChange={(e) => setTerm(e.target.value)} />
        <Select label="密钥状态" value={filter} onChange={setFilter} options={[
          { value: '', label: '全部状态' }, ...['有效', '已过期', '已吊销'].map((value) => ({ value, label: value })),
        ]} />
        <button type="button" className="btn-filled" onClick={() => setOpen(true)}>创建密钥</button>
      </div>
      {revoked && <p role="status" className="text-sm text-success">已吊销 {revoked} 的密钥。</p>}
      {q.error ? <ErrorBox error={q.error} /> : q.isLoading ? <Loading /> : !rows.length
        ? <Empty text="没有匹配的密钥" hint="已吊销和过期的记录可在全部状态中查看。" />
        : <ul className="manage-list">
          {rows.map(({ k, state }) => (
            <li key={k.key_id} className="manage-row">
              <div className="manage-main">
                <div className="manage-line">
                  <h2>{k.name}</h2>
                  <span className={state === '有效' ? 'text-sm text-success' : 'text-sm text-fg-tertiary'}>{state}</span>
                  <span className="manage-meta">{k.prefix}…</span>
                </div>
                <p>{k.owner} · {k.scopes.map((s) => API_SCOPE_LABEL[s] ?? s).join('、')} · 近 7 天调用 {k.requests_7d ?? 0} 次</p>
                <small>{k.last_used_at ? '最近调用 ' + fmtDateTime(k.last_used_at) : '暂无调用记录'}
                  {k.revoked_at ? ' · ' + fmtDateTime(k.revoked_at) + ' 吊销' : k.expires_at ? ' · ' + k.expires_at.slice(0, 10) + ' 到期' : ' · 无到期日'}</small>
                <details>
                  <summary>权限与发放记录</summary>
                  <p className="manage-meta">{k.created_by} 于 {fmtDateTime(k.created_at)} 创建
                    · 每分钟 {k.rate_per_min} 次{k.scopes.includes('sql') && `，其中 SQL 每分钟 ${k.sql_per_min} 次`}</p>
                  {k.note && <p className="mt-1 text-sm">{k.note}</p>}
                </details>
              </div>
              {state === '有效' && <button type="button" className="btn-secondary text-danger" aria-label={`吊销 ${k.name} 的密钥`}
                onClick={() => { revoke.reset(); setRevoking(k); }}>吊销</button>}
            </li>
          ))}
        </ul>}
      <p className="manage-meta">密钥用于服务端只读访问。<a className="text-fg-link" href="/v1/docs" target="_blank" rel="noopener noreferrer">查看接口说明 ↗</a></p>
      {open && <Modal title="创建接口密钥" description="只向需要读取数据的服务发放。密钥只在创建后显示一次。" onClose={() => setOpen(false)}>
        <CreateForm onCreated={(key, v) => {
          setOpen(false);
          setFresh({ key, v });
          setCopyMessage('');
          setRevoked('');
          setFilter('有效');
          setTerm('');
          void qc.invalidateQueries({ queryKey: ['api-keys'] });
        }} />
      </Modal>}
      {fresh && <Modal title={`${fresh.v.name} 的密钥`} description="只显示这一次，关闭后无法再查看。丢失时请吊销重发。" onClose={() => setFresh(null)}>
        <div className="grid gap-3">
          <code className="block select-all break-all rounded-lg bg-surface-l1 p-3 text-sm">{fresh.key}</code>
          <button type="button" className="btn-filled" onClick={async () => {
            try { await navigator.clipboard.writeText(fresh.key); setCopyMessage('已复制'); }
            catch { setCopyMessage('浏览器未允许复制，请手动选中上方密钥复制。'); }
          }}>复制密钥</button>
          {copyMessage && <p className="text-sm" role="status">{copyMessage}</p>}
        </div>
      </Modal>}
      {revoking && <Modal title={`吊销 ${revoking.name} 的密钥？`} description={`${revoking.prefix}… 将在一分钟内失效。使用它的服务会停止读取数据，吊销无法撤回。`} onClose={() => setRevoking(null)}>
        <div className="manage-actions">
          <button type="button" className="btn-filled bg-danger" disabled={revoke.isPending} onClick={() => revoke.mutate(revoking.key_id)}>{revoke.isPending ? '吊销中…' : '确认吊销'}</button>
          <button type="button" className="btn-ghost" onClick={() => setRevoking(null)}>取消</button>
        </div>
        {revoke.error && <p role="alert" className="mt-2 text-sm text-danger">{revoke.error.message}</p>}
      </Modal>}
    </div>
  );
}
