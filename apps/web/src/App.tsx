import { useEffect, useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { useAuth } from './lib/auth';

const NAV = [
  { to: '/', label: '概览', icon: '◎' },
  { to: '/stream', label: '实时流', icon: '≋' },
  { to: '/demands', label: '需求池', icon: '☰' },
  { to: '/brands', label: '竞品档案', icon: '◫' },
  { to: '/reports', label: '日报周报', icon: '▤' },
  { to: '/settings', label: '配置', icon: '⚙' },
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
  const { user } = useAuth();
  const { theme, cycle } = useTheme();
  const link = ({ isActive }: { isActive: boolean }) =>
    `flex items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${isActive ? 'bg-button-secondary text-fg-primary font-medium' : 'text-fg-secondary hover:bg-button-ghost-hover hover:text-fg-primary'}`;
  return (
    <div className="min-h-dvh md:grid md:grid-cols-[13.5rem_1fr]">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-surface-elevated focus:px-3 focus:py-2 focus:text-sm">跳到正文</a>
      <aside className="sticky top-0 z-20 border-b border-border-l1 bg-surface-base/90 backdrop-blur md:h-dvh md:border-b-0 md:border-r">
        <div className="flex items-center justify-between gap-2 px-4 py-3 md:py-4">
          <NavLink to="/" className="flex items-center gap-2 whitespace-nowrap font-semibold tracking-tight">
            <span className="grid h-7 w-7 place-items-center rounded-lg bg-button-filled text-fg-invert text-xs" aria-hidden="true">雷</span>
            MeDo 雷达
          </NavLink>
          <div className="flex items-center gap-1">
            <button type="button" className="btn-ghost h-8 px-2 text-xs" onClick={cycle} aria-label={`主题：${theme}`} title="切换主题">{theme === 'auto' ? '◐' : theme === 'light' ? '☀' : '☾'}</button>
            {user && <span className="hidden max-w-20 truncate text-xs text-fg-tertiary md:inline" title={user}>{user}</span>}
          </div>
        </div>
        <nav aria-label="主导航" className="flex gap-1 overflow-x-auto px-3 pb-2 md:flex-col md:px-3 md:pb-0">
          {NAV.map((n) => <NavLink key={n.to} to={n.to} end={n.to === '/'} className={link}><span aria-hidden="true" className="w-4 text-center text-fg-quaternary">{n.icon}</span><span className="whitespace-nowrap">{n.label}</span></NavLink>)}
        </nav>
        <p className="mt-auto hidden px-4 py-4 text-xs text-fg-quaternary md:block">MeDo 产品洞察 · 数据每小时更新</p>
      </aside>
      <main id="main" className="min-w-0"><Outlet /></main>
    </div>
  );
}
