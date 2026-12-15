import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ROLES, ROLE_LABEL, type Member, type Role } from '@medo-radar/shared';
import { useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Baseline } from '../components/baseline';
import { Empty, ErrorBox, Loading, Modal, Page, Select, Tabs } from '../components/ui';
import { errText } from '../components/wiz';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDateTime } from '../lib/format';
import { ApiKeysPanel } from './ApiKeys';
import { StrategyPanel } from './Strategy';
import { TasksPanel } from './Tasks';
import '../styles/management.css';

type View = { value: string; label: string; admin?: boolean };

function Workspace({ title, views, adminOnly, children }: {
  title: string; views: View[]; adminOnly?: boolean; children: (view: string, admin: boolean) => ReactNode;
}) {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const admin = can('admin');
  if (!can('baseline_write') || (adminOnly && !admin)) return <Page title={title}><Empty text="当前角色无权访问" /></Page>;
  const available = views.filter((v) => !v.admin || admin);
  const chosen = params.get('view') || available[0].value;
  return (
    <Page title={title}>
      <div className="manage">
        <Tabs label={title} value={chosen} items={available} onChange={(view) => setParams(view === available[0].value ? {} : { view })} />
        {available.some((v) => v.value === chosen)
          ? <div className="mt-6" key={chosen}>{children(chosen, admin)}</div>
          : <div className="mt-6"><Empty text="此视图不可用" hint="请从上方选择一个视图。" /></div>}
      </div>
    </Page>
  );
}

export function Operations() {
  return (
    <Workspace adminOnly title="运行与费用" views={[{ value: 'tasks', label: '任务运行' }, { value: 'costs', label: '费用与预算' }]}>
      {(view) => <TasksPanel view={view} />}
    </Workspace>
  );
}

export function Strategy() {
  return (
    <Workspace title="采集与判断" views={[
      { value: 'sources', label: '信息源' }, { value: 'products', label: '跟踪产品' },
      { value: 'rules', label: '判断规则' }, { value: 'review', label: '变更审批', admin: true },
      { value: 'history', label: '版本记录' },
    ]}>
      {(view, admin) => <StrategyPanel view={view} admin={admin} />}
    </Workspace>
  );
}

export function Standards() {
  return (
    <Workspace title="能力与政策" views={[{ value: 'capabilities', label: 'Wizstar 能力' }, { value: 'policies', label: '平台政策' }]}>
      {(view) => <Baseline target={view === 'policies' ? 'policy' : 'capability'} />}
    </Workspace>
  );
}

export function Access() {
  return (
    <Workspace adminOnly title="访问管理" views={[{ value: 'members', label: '团队成员' }, { value: 'keys', label: '接口密钥' }]}>
      {(view) => view === 'keys' ? <ApiKeysPanel /> : <Members />}
    </Workspace>
  );
}

function MemberDialog({ init, members, onClose }: { init: Member | null; members: Member[]; onClose: () => void }) {
  const qc = useQueryClient();
  const { user, refresh } = useAuth();
  const [email, setEmail] = useState(init?.email ?? '');
  const [role, setRole] = useState<Role>(init?.role ?? 'sales');
  const [enabled, setEnabled] = useState(init?.enabled ?? true);
  const [password, setPassword] = useState('');
  const duplicate = !init && members.some((item) => item.email.toLowerCase() === email.trim().toLowerCase());
  const self = init?.email === user;
  const mut = useMutation({
    gcTime: 0,
    mutationFn: () => api.upsertMember({ email: email.trim(), role, enabled, ...(password ? { password } : {}) }),
    onSuccess: () => {
      if (self && (role !== init.role || !enabled)) void refresh();
      else void qc.invalidateQueries({ queryKey: ['members'] });
      onClose();
    },
  });
  return (
    <Modal title={init ? `管理 ${init.email}` : '添加成员'} description={init ? '密码留空即可保留原密码。' : '初始密码至少 8 位，请提醒成员首次登录后修改。'} onClose={onClose}>
      <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); if (!duplicate && !mut.isPending) mut.mutate(); }}>
        <label className="grid gap-1.5 text-sm text-fg-tertiary">邮箱<input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required disabled={Boolean(init)} /></label>
        {duplicate && <p role="alert" className="text-sm text-danger">邮箱已存在，请编辑现有成员。</p>}
        <label className="grid gap-1.5 text-sm text-fg-tertiary">角色<select className="input" value={role} onChange={(e) => setRole(e.target.value as Role)}>{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select></label>
        <label className="grid gap-1.5 text-sm text-fg-tertiary">{init ? '重置密码（选填）' : '初始密码'}<input className="input" type="password" autoComplete="new-password" minLength={8} maxLength={200} value={password} onChange={(e) => setPassword(e.target.value)} required={!init} /></label>
        <label className="flex items-center gap-2 text-sm text-fg-secondary"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />启用（停用后不能登录）</label>
        {self && (!enabled || role !== init.role) && <p role="alert" className="text-sm text-warning">正在修改自己的权限，保存后会立即生效。请确保还有其他启用的管理员。</p>}
        {mut.error && <p role="alert" className="text-sm text-danger">{errText(mut.error)}</p>}
        <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>取消</button><button type="submit" className="btn-filled" disabled={mut.isPending || duplicate}>{mut.isPending ? '保存中…' : '保存'}</button></div>
      </form>
    </Modal>
  );
}

const permissions: Record<Role, string> = {
  sales: '查看日报与跟进联系人',
  product: '评审产品建议，维护能力与政策',
  admin: '管理采集、预算与权限，可审批和回滚',
};

function Members() {
  const { user } = useAuth();
  const q = useQuery({ queryKey: ['members'], queryFn: api.members });
  const [edit, setEdit] = useState<Member | null | undefined>();
  const [role, setRole] = useState('');
  const [term, setTerm] = useState('');
  const members = q.data?.items ?? [];
  const list = members.filter((m) => (!role || m.role === role) && m.email.toLowerCase().includes(term.trim().toLowerCase()))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.email.localeCompare(b.email));

  return (
    <div className="manage-stack">
      <div className="manage-tools">
        <input type="search" className="input" aria-label="搜索成员邮箱" placeholder="搜索成员邮箱" value={term} onChange={(e) => setTerm(e.target.value)} />
        <Select label="角色" value={role} onChange={setRole}
          options={[{ value: '', label: '所有角色' }, ...ROLES.map((value) => ({ value, label: ROLE_LABEL[value] }))]} />
        <button type="button" className="btn-filled" disabled={!q.data} onClick={() => setEdit(null)}>添加成员</button>
      </div>
      {q.error ? <ErrorBox error={q.error} /> : q.isLoading ? <Loading /> : !list.length
        ? <Empty text="没有匹配的成员" hint="试试清空邮箱或切换角色。" />
        : <ul className="manage-list">
          {list.map((member) => (
            <li key={member.email} className="manage-row">
              <div className="manage-main">
                <div className="manage-line">
                  <h2>{member.email}</h2>
                  {user === member.email && <span className="manage-meta">当前账号</span>}
                  {!member.enabled && <span className="text-sm text-danger">已停用</span>}
                </div>
                <p>{ROLE_LABEL[member.role]} · {permissions[member.role]}</p>
                <small>{member.added_by ? member.added_by + ' 添加于 ' : '加入于 '}{fmtDateTime(member.added_at)}</small>
              </div>
              <button type="button" className="btn-secondary" aria-label={`管理 ${member.email}`} onClick={() => setEdit(member)}>管理</button>
            </li>
          ))}
        </ul>}
      {edit !== undefined && <MemberDialog init={edit} members={members} onClose={() => setEdit(undefined)} />}
    </div>
  );
}
