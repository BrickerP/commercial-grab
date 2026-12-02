import { useQueryClient } from '@tanstack/react-query';
import { Inbox, KeyRound, KeySquare, ListChecks, LogOut, MessageSquareText } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { LoginForm } from './LoginForm';
import { Modal } from './ui';

/**
 * 管理员入口：只是一个小钥匙图标。没登录点它弹登录框；登录后图标带一个橙点，点开是管理菜单。
 * 访客几乎注意不到它，管理员一眼能看到「我已登录 / 有待处理」。
 */
export function AdminMenu({ pending = 0, placement = 'up' }: { pending?: number; placement?: 'up' | 'down' }) {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [login, setLogin] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown); document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const item = 'flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-sm text-fg-secondary hover:bg-button-ghost-hover hover:text-fg-primary';
  return (
    <div className="relative" ref={box}>
      <button type="button" className="btn-icon relative" aria-label={user ? `管理员菜单（已登录 ${user}）` : '管理员登录'} aria-expanded={user ? open : undefined} aria-haspopup={user ? 'menu' : 'dialog'} title={user ? '管理员' : '管理员登录'}
        onClick={() => (user ? setOpen(!open) : setLogin(true))}>
        <KeyRound size={17} strokeWidth={1.8} />
        {user && <span className={`absolute right-1.5 top-1.5 h-2 w-2 rounded-full ring-2 ring-surface-base ${pending ? 'bg-accent' : 'bg-success'}`} aria-hidden="true" />}
      </button>
      {open && user && (
        <div role="menu" className={`popover right-0 ${placement === 'up' ? 'bottom-11' : 'top-11'}`}>
          <div className="px-2.5 pb-2 pt-1.5">
            <div className="text-xs text-fg-tertiary">已登录管理员</div>
            <div className="truncate text-sm font-medium" title={user}>{user}</div>
          </div>
          <div className="my-1 h-px bg-border-l1" />
          <Link role="menuitem" to="/strategy/proposals" className={item} onClick={() => setOpen(false)}><Inbox size={16} />提案收件箱</Link>
          <Link role="menuitem" to="/strategy/feedback" className={item} onClick={() => setOpen(false)}><MessageSquareText size={16} />访客建议{pending > 0 && <span className="ml-auto rounded-full bg-accent/15 px-1.5 text-xs font-semibold text-accent tabular-nums">{pending}</span>}</Link>
          <Link role="menuitem" to="/tasks" className={item} onClick={() => setOpen(false)}><ListChecks size={16} />任务与费用</Link>
          <Link role="menuitem" to="/api-keys" className={item} onClick={() => setOpen(false)}><KeySquare size={16} />API 密钥</Link>
          <div className="my-1 h-px bg-border-l1" />
          <button role="menuitem" type="button" className={`${item} w-full`} onClick={async () => { setOpen(false); await api.logout(); qc.invalidateQueries(); }}><LogOut size={16} />退出登录</button>
        </div>
      )}
      {login && <Modal title="管理员登录" description="看数据不用登录。改策略、批提案、处理访客建议、跑任务需要登录。" onClose={() => setLogin(false)}><LoginForm onDone={() => setLogin(false)} /></Modal>}
    </div>
  );
}
