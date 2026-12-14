import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ROLE_LABEL } from '@medo-radar/shared';
import { KeyRound, LogOut, User } from 'kubai-icons-react/line';
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { ME_KEY, useAuth } from '../lib/auth';
import { Link, useLocation } from 'react-router-dom';
import { Modal } from './ui';

function PasswordDialog({ onClose }: { onClose: () => void }) {
  const [old, setOld] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const mut = useMutation({ mutationFn: () => api.changePassword(old, next) });
  const mismatch = again !== '' && again !== next;
  return (
    <Modal title="改密码" description="新密码至少 8 位。" onClose={onClose}>
      {mut.isSuccess ? (
        <div className="grid gap-3"><p className="text-sm text-success">密码已更新，下次登录用新密码。</p><button type="button" className="btn-filled" onClick={onClose}>好的</button></div>
      ) : (
        <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); if (!mismatch) mut.mutate(); }}>
          <label className="grid gap-1.5 text-sm text-fg-tertiary">当前密码<input className="input" type="password" autoComplete="current-password" value={old} onChange={(e) => setOld(e.target.value)} required /></label>
          <label className="grid gap-1.5 text-sm text-fg-tertiary">新密码<input className="input" type="password" autoComplete="new-password" minLength={8} maxLength={200} value={next} onChange={(e) => setNext(e.target.value)} required /></label>
          <label className="grid gap-1.5 text-sm text-fg-tertiary">再输一次<input className="input" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} required /></label>
          {mismatch && <p className="text-sm text-danger">两次输入的新密码不一样</p>}
          {mut.error && <p role="alert" className="text-sm text-danger">{(mut.error as Error).message}</p>}
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>取消</button><button type="submit" className="btn-filled" disabled={mut.isPending || mismatch}>{mut.isPending ? '保存中…' : '保存'}</button></div>
        </form>
      )}
    </Modal>
  );
}

/** 成员入口：显示邮箱与角色，菜单里改密码、退出。compact 用在手机顶栏（只有图标，菜单向下展开）。 */
export function AccountMenu({ compact = false }: { compact?: boolean }) {
  const { user, role } = useAuth();
  const { pathname } = useLocation();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [pwd, setPwd] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown); document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const roleName = role ? ROLE_LABEL[role] : '';
  const item = 'flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-sm text-fg-secondary hover:bg-button-ghost-hover hover:text-fg-primary';
  const logout = async () => { setOpen(false); await api.logout(); qc.setQueryData(ME_KEY, null); qc.removeQueries({ predicate: (q) => q.queryKey[0] !== ME_KEY[0] }); };
  return (
    <div className={`relative ${compact ? '' : 'min-w-0 flex-1'}`} ref={box}>
      <button type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} title={`${user}（${roleName}）`}
        className={compact ? 'btn-icon' : 'flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-button-ghost-hover'}>
        <User size={compact ? 17 : 16} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-fg-tertiary" />
        {compact ? <span className="sr-only">账号菜单</span> : (
          <span className="min-w-0 leading-tight"><span className="block truncate text-sm font-medium">{user}</span><span className="block text-xs text-fg-tertiary">{roleName}</span></span>
        )}
      </button>
      {open && (
        <div role="menu" className={`popover ${compact ? 'right-0 top-11' : 'bottom-12 left-0'}`}>
          <div className="px-2.5 pb-2 pt-1.5">
            <div className="truncate text-sm font-medium" title={user}>{user}</div>
            <div className="text-xs text-fg-tertiary">{roleName}</div>
          </div>
          <div className="my-1 h-px bg-border-l1" />
          {role !== 'sales' && pathname === '/' && (
            <Link role="menuitem" to={role === 'admin' ? '/config' : '/intel'} className={item} onClick={() => setOpen(false)}>内部工作台</Link>
          )}
          <button role="menuitem" type="button" className={item} onClick={() => { setOpen(false); setPwd(true); }}><KeyRound size={16} />改密码</button>
          <button role="menuitem" type="button" className={item} onClick={logout}><LogOut size={16} />退出登录</button>
        </div>
      )}
      {pwd && <PasswordDialog onClose={() => setPwd(false)} />}
    </div>
  );
}
