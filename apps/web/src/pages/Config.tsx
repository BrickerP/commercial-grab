// 配置与维护：信息源与策略、Wizstar 能力、平台政策、变更建议、改法收件箱、成员、任务与花费、API 密钥。
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ROLES, ROLE_LABEL, type ChangeProposal, type Member, type Role } from '@medo-radar/shared';
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { CapabilitiesTable, PoliciesTable } from '../components/baseline';
import { Empty, ErrorBox, Loading, Modal, Page, Tabs } from '../components/ui';
import { ExtLink, NO_PERM, errText } from '../components/wiz';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDateTime } from '../lib/format';
import { ApiKeysPanel } from './ApiKeys';
import { StrategyPanel } from './Strategy';
import { TasksPanel } from './Tasks';

const TABS: { value: string; label: string; admin?: boolean }[] = [
  { value: 'strategy', label: '信息源与策略' },
  { value: 'capabilities', label: 'Wizstar 能力' },
  { value: 'policies', label: '平台政策' },
  { value: 'changes', label: '变更建议' },
  { value: 'proposals', label: '改法收件箱', admin: true },
  { value: 'annotations', label: '标注与经验', admin: true },
  { value: 'members', label: '成员', admin: true },
  { value: 'tasks', label: '任务与花费', admin: true },
  { value: 'api-keys', label: 'API 密钥', admin: true },
];
const STRATEGY_TABS = ['sources', 'products', 'prompts', 'budget', 'versions'];
const CP_STATUS: Record<string, { label: string; cls: string }> = { pending: { label: '待审批', cls: 'text-warning' }, accepted: { label: '已批准', cls: 'text-success' }, rejected: { label: '已驳回', cls: 'text-fg-quaternary' } };
const show = (v: unknown) => (v == null || v === '' ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v));

function Diff({ before, after }: { before: Record<string, unknown> | null; after: Record<string, unknown> }) {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].filter((k) => JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k]));
  if (!keys.length) return <p className="text-sm text-fg-tertiary">没有字段变化</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[32rem] text-sm">
        <thead><tr className="text-left text-xs text-fg-tertiary"><th className="py-1 pr-3 font-medium">字段</th><th className="py-1 pr-3 font-medium">现在</th><th className="py-1 font-medium">改成</th></tr></thead>
        <tbody>{keys.map((k) => <tr key={k} className="align-top"><td className="py-1 pr-3 font-mono text-xs">{k}</td><td className="py-1 pr-3 text-fg-tertiary line-through decoration-danger/50">{before ? show(before[k]) : '（新增）'}</td><td className="py-1">{show(after?.[k])}</td></tr>)}</tbody>
      </table>
    </div>
  );
}

function ChangeCard({ p }: { p: ChangeProposal }) {
  const { can } = useAuth();
  const qc = useQueryClient();
  const write = can('baseline_write');
  const [note, setNote] = useState('');
  const mut = useMutation({ mutationFn: (d: 'accepted' | 'rejected') => api.decideChange(p.proposal_id, d, note.trim()), onSuccess: () => { ['change-proposals', 'capabilities', 'policies'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })); } });
  const st = CP_STATUS[p.status] ?? { label: p.status, cls: '' };
  return (
    <li className="card p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-2 text-xs text-fg-tertiary">
        <span className="chip chip-sm">{p.target === 'capability' ? '能力基线' : '平台政策'}</span>
        <span className="font-mono">{p.target_key}</span>
        <span className={`font-medium ${st.cls}`}>{st.label}</span>
        <span className="ml-auto">{fmtDateTime(p.created_at)}{p.judged_by ? ` · 模型档 ${p.judged_by}` : ''}</span>
      </div>
      {p.reason && <p className="mt-2 text-sm">{p.reason}</p>}
      {p.excerpt && <blockquote className="mt-2 whitespace-pre-wrap border-l-2 border-border-l3 pl-3 text-sm text-fg-secondary">{p.excerpt}</blockquote>}
      {p.source_url && <p className="mt-1 text-xs"><ExtLink href={p.source_url}>出处 ↗</ExtLink></p>}
      <div className="mt-3 rounded-xl bg-surface-l1 p-3"><Diff before={p.before} after={p.after} /></div>
      {p.status === 'pending' ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input className="input w-full sm:w-80" placeholder="审批说明（选填）" aria-label="审批说明" value={note} onChange={(e) => setNote(e.target.value)} disabled={!write} />
          <button type="button" className="btn-filled btn-sm" disabled={!write || mut.isPending} title={write ? undefined : NO_PERM} onClick={() => mut.mutate('accepted')}>批准</button>
          <button type="button" className="btn-secondary btn-sm" disabled={!write || mut.isPending} title={write ? undefined : NO_PERM} onClick={() => mut.mutate('rejected')}>驳回</button>
          {mut.error && <span className="text-sm text-danger">{errText(mut.error)}</span>}
        </div>
      ) : p.decided_by && <p className="mt-2 text-xs text-fg-tertiary">{p.decided_by} · {fmtDateTime(p.decided_at ?? '')}</p>}
    </li>
  );
}

function ChangesTab() {
  const [status, setStatus] = useState('pending');
  const q = useQuery({ queryKey: ['change-proposals', status], queryFn: () => api.changeProposals(status) });
  const items = q.data?.items ?? [];
  return (
    <div className="space-y-4">
      <p className="text-sm text-fg-secondary">Wizstar 官方页面或平台政策页有变化时，系统对照现有基线提出改动；批准后才写进能力基线或平台政策。</p>
      <Tabs label="审批状态" value={status} onChange={setStatus} items={[{ value: 'pending', label: '待审批' }, { value: 'accepted', label: '已批准' }, { value: 'rejected', label: '已驳回' }, { value: '', label: '全部' }]} />
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : items.length ? <ul className="space-y-3">{items.map((p) => <ChangeCard key={p.proposal_id} p={p} />)}</ul> : <Empty text="没有变更建议" />}
    </div>
  );
}

function MemberDialog({ init, onClose }: { init: Member | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [email, setEmail] = useState(init?.email ?? '');
  const [role, setRole] = useState<Role>(init?.role ?? 'sales');
  const [enabled, setEnabled] = useState(init?.enabled ?? true);
  const [password, setPassword] = useState('');
  const mut = useMutation({
    mutationFn: () => api.upsertMember({ email: email.trim(), role, enabled, ...(password ? { password } : {}) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['members'] }); onClose(); },
  });
  return (
    <Modal title={init ? `编辑 ${init.email}` : '添加成员'} description={init ? '填了密码就是重置密码，留空不改。' : '新成员要设初始密码（至少 8 位），由你转告本人，登录后自己改。'} onClose={onClose}>
      <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); mut.mutate(); }}>
        <label className="grid gap-1.5 text-sm text-fg-tertiary">邮箱<input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required disabled={Boolean(init)} /></label>
        <label className="grid gap-1.5 text-sm text-fg-tertiary">角色<select className="input" value={role} onChange={(e) => setRole(e.target.value as Role)}>{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select></label>
        <label className="grid gap-1.5 text-sm text-fg-tertiary">{init ? '重置密码（选填）' : '初始密码'}<input className="input" type="password" autoComplete="new-password" minLength={8} maxLength={200} value={password} onChange={(e) => setPassword(e.target.value)} required={!init} /></label>
        <label className="flex items-center gap-2 text-sm text-fg-secondary"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />启用（停用后不能登录）</label>
        {mut.error && <p role="alert" className="text-sm text-danger">{errText(mut.error)}</p>}
        <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>取消</button><button type="submit" className="btn-filled" disabled={mut.isPending}>{mut.isPending ? '保存中…' : '保存'}</button></div>
      </form>
    </Modal>
  );
}

function AnnotationsTab() {
  const q = useQuery({ queryKey: ['annotation-stats'], queryFn: () => api.annotationStats(30) });
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return <Loading lines={6} />;
  const d = q.data;
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-4">
        <div className="card p-4"><div className="text-xs text-fg-tertiary">近 {d.window_days} 天标注</div><div className="mt-1 text-2xl font-semibold tabular-nums">{d.total}</div></div>
        <div className="card p-4"><div className="text-xs text-fg-tertiary">达标可改提示词字段（≥{d.min_field_samples}）</div><div className="mt-1 text-sm font-medium">{d.eligible_fields.length ? d.eligible_fields.join('、') : '暂未达标'}</div></div>
        <div className="card p-4"><div className="text-xs text-fg-tertiary">生效经验条目</div><div className="mt-1 text-2xl font-semibold tabular-nums">{d.lessons_active} / {d.lessons_total}</div></div>
        <div className="card p-4"><div className="text-xs text-fg-tertiary">参与标注人数</div><div className="mt-1 text-2xl font-semibold tabular-nums">{d.by_annotator.length}</div></div>
      </div>

      <section className="card p-5">
        <h3 className="text-base font-semibold">按赛道 × 用户类型 × 模型档改判率</h3>
        {!d.slices.length ? <p className="mt-2 text-sm text-fg-tertiary">近 {d.window_days} 天暂无人工改判记录</p> : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[40rem] text-sm">
              <thead><tr className="text-left text-xs text-fg-tertiary"><th className="py-1 pr-3">赛道</th><th className="py-1 pr-3">用户类型</th><th className="py-1 pr-3">模型档</th><th className="py-1 pr-3">字段</th><th className="py-1 pr-3">改判 / 总计</th><th className="py-1">改判率</th></tr></thead>
              <tbody>{d.slices.slice(0, 30).map((r, i) => (
                <tr key={i} className="border-t border-border-l1">
                  <td className="py-1.5 pr-3">{r.track}</td><td className="py-1.5 pr-3">{r.user_type}</td><td className="py-1.5 pr-3 font-mono text-xs">{r.model_tier}</td>
                  <td className="py-1.5 pr-3 font-mono text-xs">{r.field}</td><td className="py-1.5 pr-3 tabular-nums">{r.changed} / {r.total}</td>
                  <td className="py-1.5 tabular-nums font-medium">{(r.override_rate * 100).toFixed(1)}%</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card p-5">
        <h3 className="text-base font-semibold">经验条目（已批准 / 历史）</h3>
        {!d.lessons.length ? <p className="mt-2 text-sm text-fg-tertiary">同一范围攒够 5 条且来自至少 2 人的标注后，系统自动提炼候选进「改法收件箱」审批。</p> : (
          <ul className="mt-3 space-y-2">{d.lessons.map((l) => (
            <li key={l.lesson_id} className="rounded-xl border border-border-l1 p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2 text-xs text-fg-tertiary">
                <span className="chip chip-sm">{l.prompt}</span>
                <span className="chip chip-sm">{l.status}</span>
                <span>{l.annotator_count} 人佐证</span>
                {l.triggers.length > 0 && <span>触发词：{l.triggers.join('、')}</span>}
                {l.approved_at && <span className="ml-auto">{fmtDateTime(l.approved_at)}</span>}
              </div>
              <p className="mt-1.5">{l.body}</p>
            </li>
          ))}</ul>
        )}
      </section>

      <section className="card p-5">
        <h3 className="text-base font-semibold">预筛 1% 漏判抽检（按信源 × 语言）</h3>
        {!d.prefilter_miss_rates.length ? <p className="mt-2 text-sm text-fg-tertiary">暂无抽检样本（开启预筛 v2 后随打标自动累积）</p> : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[32rem] text-sm">
              <thead><tr className="text-left text-xs text-fg-tertiary"><th className="py-1 pr-3">信源</th><th className="py-1 pr-3">语言</th><th className="py-1 pr-3">判相关 / 抽检数</th><th className="py-1">漏判率</th></tr></thead>
              <tbody>{d.prefilter_miss_rates.map((r, i) => (
                <tr key={i} className="border-t border-border-l1">
                  <td className="py-1.5 pr-3 font-mono text-xs">{r.source_id}</td><td className="py-1.5 pr-3">{r.language}</td>
                  <td className="py-1.5 pr-3 tabular-nums">{r.relevant} / {r.sampled}</td><td className="py-1.5 tabular-nums font-medium">{(r.miss_rate * 100).toFixed(1)}%</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function MembersTab() {
  const q = useQuery({ queryKey: ['members'], queryFn: api.members });
  const [edit, setEdit] = useState<Member | null | undefined>(undefined);
  const items = [...(q.data?.items ?? [])].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.email.localeCompare(b.email));
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm text-fg-secondary">邮箱白名单：只有这里的成员能登录。销售领取和推进线索，产品评审建议和维护基线，管理员管全部。</p>
        <button type="button" className="btn-filled btn-sm ml-auto" onClick={() => setEdit(null)}>添加成员</button>
      </div>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : !items.length ? <Empty text="还没有成员" /> : (
        <ul className="card divide-y divide-border-l1">
          {items.map((m) => (
            <li key={m.email} className={`flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm ${m.enabled ? '' : 'opacity-60'}`}>
              <span className="font-medium">{m.email}</span>
              <span className="chip chip-sm">{ROLE_LABEL[m.role] ?? m.role}</span>
              {!m.enabled && <span className="text-xs text-danger">已停用</span>}
              <span className="text-xs text-fg-tertiary">{m.added_by ? `${m.added_by} 添加 · ` : ''}{fmtDateTime(m.added_at)}</span>
              <button type="button" className="ml-auto text-xs text-fg-link" onClick={() => setEdit(m)}>编辑</button>
            </li>
          ))}
        </ul>
      )}
      {edit !== undefined && <MemberDialog init={edit} onClose={() => setEdit(undefined)} />}
    </div>
  );
}

export function Config() {
  const { tab: raw, sub } = useParams();
  const nav = useNavigate();
  const { can } = useAuth();
  const tabs = TABS.filter((t) => !t.admin || can('admin'));
  const tab = tabs.some((t) => t.value === raw) ? raw! : 'strategy';
  return (
    <Page eyebrow="白盒策略中心" title="配置与维护" wide intro="雷达抓什么、怎么判断、对照哪些 Wizstar 能力和平台政策，全部公开；改法和基线变更都要审批后生效，有版本可回滚。">
      <div className="mb-5"><Tabs label="配置分区" value={tab} onChange={(v) => nav(`/config/${v}`)} items={tabs} /></div>
      {tab === 'strategy' && <StrategyPanel only={STRATEGY_TABS} tab={sub} onTab={(v) => nav(`/config/strategy/${v}`)} />}
      {tab === 'capabilities' && <CapabilitiesTable />}
      {tab === 'policies' && <PoliciesTable editable />}
      {tab === 'changes' && <ChangesTab />}
      {tab === 'proposals' && <StrategyPanel only={['proposals']} onTab={() => undefined} />}
      {tab === 'annotations' && <AnnotationsTab />}
      {tab === 'members' && <MembersTab />}
      {tab === 'tasks' && <TasksPanel />}
      {tab === 'api-keys' && <ApiKeysPanel />}
    </Page>
  );
}
