import { Activity, AlertTriangle, ListChecks, Lightbulb, LogIn, LogOut, Moon, Newspaper, Rss, SlidersHorizontal, Sun, SunMoon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { NavLink, Outlet } from 'react-router-dom';
import { Modal } from './components/ui';
import { api } from './lib/api';
import { LoginForm, useAuth } from './lib/auth';

const NAV: { to: string; label: string; icon: typeof Newspaper; adminOnly?: boolean }[] = [
  { to: '/', label: '简报', icon: Newspaper },
  { to: '/topics', label: '需求与话题', icon: Lightbulb },
  { to: '/blockers', label: '卡点', icon: AlertTriangle },
  { to: '/timeline', label: '产品动态', icon: Activity },
  { to: '/stream', label: '内容流', icon: Rss },
  { to: '/strategy', label: '策略中心', icon: SlidersHorizontal },
  { to: '/tasks', label: '任务与费用', icon: ListChecks, adminOnly: true }, // 花费与任务只有管理员关心
];

function useTheme() {
  const [theme, setTheme] = useState<string>(() => { try { return localStorage.getItem('radar-theme') || 'auto'; } catch { return 'auto'; } });
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'auto') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', theme);
    try { localStorage.setItem('radar-theme', theme); } catch { /* 私密窗口等情况忽略 */ }
  }, [theme]);
  return { theme, cycle: () => setTheme(theme === 'auto' ? 'light' : theme === 'light' ? 'dark' : 'auto') };
}

export default function App() {
  const { user, refresh } = useAuth();
  const { theme, cycle } = useTheme();
  const [login, setLogin] = useState(false);
  const qc = useQueryClient();
  const ThemeIcon = theme === 'auto' ? SunMoon : theme === 'light' ? Sun : Moon;
  const link = ({ isActive }: { isActive: boolean }) => `nav-link ${isActive ? 'bg-button-secondary text-fg-primary' : 'text-fg-secondary hover:bg-button-ghost-hover hover:text-fg-primary'}`;
  return (
    <div className="min-h-dvh md:grid md:grid-cols-[15rem_1fr]">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-surface-elevated focus:px-3 focus:py-2 focus:text-sm">跳到正文</a>
      <aside className="sticky top-0 z-20 flex flex-col border-b border-border-l1 bg-surface-base/90 backdrop-blur md:h-dvh md:border-b-0 md:border-r">
        <div className="flex items-center justify-between gap-2 px-4 py-3 md:py-4">
          <NavLink to="/" className="flex items-center gap-2.5 whitespace-nowrap text-lg font-semibold tracking-tight">
            <span className="grid h-9 w-9 place-items-center rounded-xl bg-button-filled text-fg-invert text-sm" aria-hidden="true">雷</span>
            MeDo 雷达
          </NavLink>
          <button type="button" className="btn-ghost h-9 w-9 px-0" onClick={cycle} aria-label={`主题：${theme === 'auto' ? '跟随系统' : theme === 'light' ? '浅色' : '深色'}`} title="切换主题"><ThemeIcon size={18} /></button>
        </div>
        <nav aria-label="主导航" className="flex gap-1 overflow-x-auto px-3 pb-2 md:flex-col md:px-3 md:pb-0">
          {NAV.filter((n) => !n.adminOnly || user).map((n) => <NavLink key={n.to} to={n.to} end={n.to === '/'} className={link}><n.icon size={20} strokeWidth={1.8} aria-hidden="true" className="shrink-0" /><span className="whitespace-nowrap">{n.label}</span></NavLink>)}
        </nav>
        <div className="mt-auto hidden px-3 py-4 md:block">
          {user ? (
            <div className="flex items-center justify-between gap-2 rounded-xl bg-surface-l1 px-3 py-2 text-sm">
              <span className="truncate text-fg-secondary" title={user}>管理员 · {user}</span>
              <button type="button" className="btn-ghost btn-sm px-2" aria-label="退出登录" title="退出登录" onClick={async () => { await api.logout(); refresh(); qc.invalidateQueries(); }}><LogOut size={16} /></button>
            </div>
          ) : (
            <button type="button" className="nav-link w-full text-fg-secondary hover:bg-button-ghost-hover hover:text-fg-primary" onClick={() => setLogin(true)}><LogIn size={20} strokeWidth={1.8} aria-hidden="true" />管理员登录</button>
          )}
          <p className="mt-3 px-3 text-xs text-fg-quaternary">领域情报每小时更新 · AI 判断，人来拍板</p>
        </div>
        {!user && <button type="button" className="btn-ghost btn-sm mx-3 mb-2 md:hidden" onClick={() => setLogin(true)}>管理员登录</button>}
      </aside>
      <main id="main" className="min-w-0"><Outlet /></main>
      {login && <Modal title="管理员登录" onClose={() => setLogin(false)}><LoginForm onDone={() => setLogin(false)} /></Modal>}
    </div>
  );
}
