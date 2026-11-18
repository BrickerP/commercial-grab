import { useQuery } from '@tanstack/react-query';
import { Activity, AlertTriangle, FileText, Lightbulb, MessageSquarePlus, Moon, Newspaper, Rss, SlidersHorizontal, Sun, SunMoon, type LucideIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { AdminMenu } from './components/AdminMenu';
import { FeedbackDialog } from './components/FeedbackDialog';
import { LogoMark } from './components/Logo';
import { api } from './lib/api';
import { useAuth } from './lib/auth';

const NAV: { to: string; label: string; short: string; icon: LucideIcon }[] = [
  { to: '/', label: '简报', short: '简报', icon: Newspaper },
  { to: '/weekly', label: '周报', short: '周报', icon: FileText },
  { to: '/topics', label: '需求与话题', short: '需求', icon: Lightbulb },
  { to: '/blockers', label: '卡点', short: '卡点', icon: AlertTriangle },
  { to: '/timeline', label: '产品动态', short: '动态', icon: Activity },
  { to: '/stream', label: '内容流', short: '内容', icon: Rss },
  { to: '/strategy', label: '策略中心', short: '策略', icon: SlidersHorizontal },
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

function ThemeButton() {
  const { theme, cycle } = useTheme();
  const Icon = theme === 'auto' ? SunMoon : theme === 'light' ? Sun : Moon;
  const name = theme === 'auto' ? '跟随系统' : theme === 'light' ? '浅色' : '深色';
  return <button type="button" className="btn-icon" onClick={cycle} aria-label={`切换主题（当前${name}）`} title={`主题：${name}`}><Icon size={17} strokeWidth={1.8} /></button>;
}

export default function App() {
  const { user } = useAuth();
  const [feedback, setFeedback] = useState(false);
  const loc = useLocation();
  // 管理员才查待处理建议数（小钥匙上的橙点、菜单里的角标）
  const fb = useQuery({ queryKey: ['feedback', 'pending'], queryFn: () => api.feedback('pending'), enabled: Boolean(user), staleTime: 60_000 });
  const pending = user ? fb.data?.pending ?? 0 : 0;
  useEffect(() => { window.scrollTo({ top: 0 }); }, [loc.pathname]);
  const side = ({ isActive }: { isActive: boolean }) => `nav-link ${isActive ? 'bg-button-secondary text-fg-primary' : 'text-fg-secondary hover:bg-button-ghost-hover hover:text-fg-primary'}`;
  return (
    <div className="min-h-dvh md:grid md:grid-cols-[15rem_minmax(0,1fr)]">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-surface-elevated focus:px-3 focus:py-2 focus:text-sm">跳到正文</a>

      {/* 桌面：左侧栏 */}
      <aside className="sticky top-0 hidden h-dvh flex-col border-r border-border-l1 bg-surface-inset/60 md:flex">
        <NavLink to="/" className="mx-3 mt-4 flex items-center gap-2.5 rounded-xl px-2 py-1.5" aria-label="MeDo 雷达 首页">
          <LogoMark size={32} />
          <span className="leading-tight"><span className="block text-[15px] font-semibold tracking-tight">MeDo 雷达</span><span className="block text-xs text-fg-tertiary">Agent 产品领域情报</span></span>
        </NavLink>
        <nav aria-label="主导航" className="mt-5 flex flex-col gap-0.5 px-3">
          {NAV.map((n, i) => (
            <div key={n.to}>
              {i === NAV.length - 1 && <div className="mx-3 my-2 h-px bg-border-l1" />}
              <NavLink to={n.to} end={n.to === '/'} className={side}><n.icon size={18} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />{n.label}</NavLink>
            </div>
          ))}
        </nav>
        <div className="mt-auto px-3 pb-4">
          <button type="button" onClick={() => setFeedback(true)} className="card card-hover group w-full p-3.5 text-left">
            <span className="flex items-center gap-2 text-sm font-medium"><MessageSquarePlus size={16} className="text-accent" aria-hidden="true" />告诉雷达还该看什么</span>
            <span className="mt-1 block text-xs leading-relaxed text-fg-tertiary">好的社区、账号、产品或新方向，雷达会自己评估要不要加进来</span>
          </button>
          <div className="mt-3 flex items-center justify-between pl-2">
            <span className="text-xs text-fg-quaternary">每小时更新</span>
            <span className="flex items-center"><ThemeButton /><AdminMenu pending={pending} /></span>
          </div>
        </div>
      </aside>

      {/* 手机：顶栏 */}
      <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-border-l1 bg-surface-base/85 px-3 backdrop-blur-md md:hidden">
        <NavLink to="/" className="flex items-center gap-2" aria-label="MeDo 雷达 首页"><LogoMark size={28} /><span className="text-[15px] font-semibold tracking-tight">MeDo 雷达</span></NavLink>
        <span className="flex items-center">
          <button type="button" className="btn-icon" onClick={() => setFeedback(true)} aria-label="提建议"><MessageSquarePlus size={18} strokeWidth={1.8} /></button>
          <ThemeButton />
          <AdminMenu pending={pending} placement="down" />
        </span>
      </header>

      <main id="main" className="min-w-0">
        <Outlet />
      </main>

      {/* 手机：底部标签栏 */}
      <nav aria-label="主导航" className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-7 border-t border-border-l1 bg-surface-base/90 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden">
        {NAV.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.to === '/'} className={({ isActive }) => `flex h-14 flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${isActive ? 'text-fg-primary' : 'text-fg-tertiary'}`}>
            {({ isActive }) => <><n.icon size={20} strokeWidth={isActive ? 2.2 : 1.8} aria-hidden="true" />{n.short}</>}
          </NavLink>
        ))}
      </nav>

      {feedback && <FeedbackDialog onClose={() => setFeedback(false)} />}
    </div>
  );
}
