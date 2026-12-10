// 对外 API 的 Key：发放、查看用量、吊销。明文 Key 只在创建后显示一次，关掉就再也看不到。
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { API_DEFAULT_RATE_PER_MIN, API_DEFAULT_SQL_PER_MIN, API_SCOPE_LABEL, type ApiKeyView } from '@medo-radar/shared';
import { useState } from 'react';
import { Empty, ErrorBox, Loading, Modal, Section } from '../components/ui';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDateTime } from '../lib/format';

function KeyRow({ k, now, onRevoke }: { k: ApiKeyView; now: number; onRevoke: (k: ApiKeyView) => void }) {
  const dead = Boolean(k.revoked_at) || (Boolean(k.expires_at) && Date.parse(k.expires_at) < now);
  return (
    <li className={`card p-4 sm:p-5 ${dead ? 'opacity-60' : ''}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="font-medium">{k.name}</span>
        <code className="text-xs text-fg-tertiary">{k.prefix}…</code>
        {k.scopes.map((s) => <span key={s} className="rounded-full border border-border-l2 px-2 text-xs text-fg-secondary">{API_SCOPE_LABEL[s] ?? s}</span>)}
        <span className={`text-xs font-medium ${k.revoked_at ? 'text-danger' : dead ? 'text-warning' : 'text-success'}`}>{k.revoked_at ? '已吊销' : dead ? '已过期' : '有效'}</span>
        {!dead && <button type="button" className="ml-auto text-xs text-danger hover:underline" onClick={() => onRevoke(k)}>吊销</button>}
      </div>
      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-fg-tertiary sm:grid-cols-4">
        <div><dt className="inline">负责人：</dt><dd className="inline text-fg-secondary">{k.owner}</dd></div>
        <div><dt className="inline">近 7 天调用：</dt><dd className="inline tabular-nums text-fg-secondary">{k.requests_7d ?? 0}</dd></div>
        <div><dt className="inline">最近调用：</dt><dd className="inline tabular-nums text-fg-secondary">{k.last_used_at ? fmtDateTime(k.last_used_at) : '—'}</dd></div>
        <div><dt className="inline">限额：</dt><dd className="inline tabular-nums text-fg-secondary">{k.rate_per_min}/分钟{k.scopes.includes('sql') ? `，SQL ${k.sql_per_min}/分钟` : ''}</dd></div>
        <div><dt className="inline">创建：</dt><dd className="inline tabular-nums text-fg-secondary">{fmtDateTime(k.created_at)}（{k.created_by}）</dd></div>
        <div><dt className="inline">过期：</dt><dd className="inline tabular-nums text-fg-secondary">{k.expires_at ? fmtDateTime(k.expires_at) : '不过期'}</dd></div>
        {k.revoked_at && <div><dt className="inline">吊销：</dt><dd className="inline tabular-nums text-fg-secondary">{fmtDateTime(k.revoked_at)}</dd></div>}
      </dl>
      {k.note && <p className="mt-2 break-words text-sm text-fg-secondary">{k.note}</p>}
    </li>
  );
}

function CreateForm({ onCreated }: { onCreated: (key: string, v: ApiKeyView) => void }) {
  const [name, setName] = useState('');
  const [owner, setOwner] = useState('');
  const [sql, setSql] = useState(false);
  const [days, setDays] = useState(0);
  const [note, setNote] = useState('');
  const mut = useMutation({
    mutationFn: () => api.createApiKey({ name: name.trim(), owner: owner.trim(), scopes: sql ? ['read', 'sql'] : ['read'], expires_days: days, note: note.trim() }),
    onSuccess: (r) => { onCreated(r.key, r.data); setName(''); setOwner(''); setSql(false); setDays(0); setNote(''); },
  });
  const err = mut.error as ApiError | null;
  return (
    <form className="card grid gap-3 p-4 sm:grid-cols-2 sm:p-5" onSubmit={(e) => { e.preventDefault(); mut.mutate(); }}>
      <label className="grid gap-1.5 text-sm text-fg-tertiary">调用方（小写英文）<input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="growth-console" pattern="[a-z0-9][a-z0-9._\-]*" minLength={2} maxLength={60} required /></label>
      <label className="grid gap-1.5 text-sm text-fg-tertiary">负责人<input className="input" value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="姓名或邮箱前缀" maxLength={100} required /></label>
      <label className="grid gap-1.5 text-sm text-fg-tertiary">有效期
        <select className="input" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={0}>不过期</option><option value={30}>30 天</option><option value={90}>90 天</option><option value={365}>一年</option>
        </select>
      </label>
      <label className="grid gap-1.5 text-sm text-fg-tertiary">用途说明<input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如：营销平台服务端拉取需求与卡点" maxLength={500} /></label>
      <label className="flex items-center gap-2 text-sm text-fg-secondary sm:col-span-2"><input type="checkbox" checked={sql} onChange={(e) => setSql(e.target.checked)} />允许只读 SQL（每分钟 {API_DEFAULT_SQL_PER_MIN} 次；只给需要自己写查询的人）</label>
      <p className="text-xs text-fg-tertiary sm:col-span-2">普通读接口每分钟 {API_DEFAULT_RATE_PER_MIN} 次。Key 只能放在服务端（环境变量或密钥管理），不要写进前端代码或仓库。</p>
      {err && <p role="alert" className="text-sm text-danger sm:col-span-2">{err.message}</p>}
      <div className="sm:col-span-2"><button className="btn-filled" type="submit" disabled={mut.isPending}>{mut.isPending ? '创建中…' : '创建 Key'}</button></div>
    </form>
  );
}

/** 对外 API 密钥：只对管理员 */
export function ApiKeysPanel() {
  const { can } = useAuth();
  const admin = can('admin');
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['api-keys'], queryFn: api.apiKeys, enabled: admin });
  const [fresh, setFresh] = useState<{ key: string; v: ApiKeyView } | null>(null);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<ApiKeyView | null>(null);
  const [now] = useState(() => Date.now());
  const revoke = useMutation({ mutationFn: (id: string) => api.revokeApiKey(id), onSuccess: () => { setRevoking(null); qc.invalidateQueries({ queryKey: ['api-keys'] }); } });
  if (!admin) return <Empty text="这一页只对管理员开放" />;
  return (
    <div className="space-y-5">
      <p className="text-sm text-fg-secondary">给其他业务发放调用雷达数据的 Key。接口说明见 <a className="text-fg-link" href="/v1/docs" target="_blank" rel="noopener noreferrer">/v1/docs</a>；Key 只放在服务端。</p>
      <Section title="新建">
        <CreateForm onCreated={(key, v) => { setFresh({ key, v }); setCopied(false); qc.invalidateQueries({ queryKey: ['api-keys'] }); }} />
      </Section>
      <Section title="已发放">
        {q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : !q.data?.data.length ? <Empty text="还没有发放过 Key" /> : (
          <ul className="grid gap-3">{q.data.data.map((k) => <KeyRow key={k.key_id} k={k} now={now} onRevoke={setRevoking} />)}</ul>
        )}
      </Section>
      {fresh && (
        <Modal title={`${fresh.v.name} 的 Key`} description="只显示这一次，关掉后无法再查看。丢了就吊销重发。" onClose={() => setFresh(null)}>
          <div className="grid gap-3">
            <code className="block break-all rounded-lg bg-surface-l1 p-3 text-sm">{fresh.key}</code>
            <button type="button" className="btn-filled" onClick={async () => { await navigator.clipboard.writeText(fresh.key); setCopied(true); }}>{copied ? '已复制' : '复制'}</button>
          </div>
        </Modal>
      )}
      {revoking && (
        <Modal title={`吊销 ${revoking.name}？`} description="吊销后一分钟内所有用这把 Key 的调用都会返回 401，无法恢复。" onClose={() => setRevoking(null)}>
          <div className="flex gap-2">
            <button type="button" className="btn-filled bg-danger" disabled={revoke.isPending} onClick={() => revoke.mutate(revoking.key_id)}>{revoke.isPending ? '吊销中…' : '确认吊销'}</button>
            <button type="button" className="btn-ghost" onClick={() => setRevoking(null)}>取消</button>
          </div>
          {revoke.error && <p role="alert" className="mt-2 text-sm text-danger">{(revoke.error as Error).message}</p>}
        </Modal>
      )}
    </div>
  );
}
