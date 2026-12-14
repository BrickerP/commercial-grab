import { Appearance, Database, Lightbulb, Moon, Newspaper, Sliders, Sun, Users, type KubaiIconComponent } from 'kubai-icons-react/line';
import { useEffect, useState } from 'react';
import { Navigate, NavLink, Outlet, useLocation } from 'react-router-dom';
import { AccountMenu } from './components/AccountMenu';
import { BudgetBanner } from './components/BudgetBanner';
import { LoginForm } from './components/LoginForm';
import { BRAND, LogoMark } from './components/Logo';
import { ErrorBox, Loading } from './components/ui';
import { useAuth } from './lib/auth';

type NavItem = { to: string; label: string; short: string; icon: KubaiIconComponent };
/** 内部运营页独立导航；日常联系人工作台只显示工作进度。 */
const NAV: NavItem[] = [
  { to: '/brief', label: '每日简报', short: '简报', icon: Newspaper },
  { to: '/intel', label: '产品情报', short: '情报', icon: Lightbulb },
  { to: '/profiles', label: '档案核查', short: '线索', icon: Users },
  { to: '/evidence', label: '共享证据库', short: '证据', icon: Database },
  { to: '/config', label: '配置与维护', short: '配置', icon: Sliders },
];
/** 旧入口挂在哪个新页面下：在这些子页时高亮对应的导航项 */
const PARENT: [string, string][] = [['/weekly', '/brief'], ['/topics', '/intel'], ['/blockers', '/intel'], ['/stream', '/evidence'], ['/timeline', '/evidence'], ['/strategy', '/config'], ['/tasks', '/config'], ['/api-keys', '/config']];
const under = (path: string, to: string) => (to === '/' ? path === '/' : path === to || path.startsWith(`${to}/`));
const activeOf = (path: string) => PARENT.find(([p]) => under(path, p))?.[1] ?? NAV.find((n) => under(path, n.to))?.to ?? '';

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
  const Icon = theme === 'auto' ? Appearance : theme === 'light' ? Sun : Moon;
  const name = theme === 'auto' ? '跟随系统' : theme === 'light' ? '浅色' : '深色';
  return <button type="button" className="btn-icon" onClick={cycle} aria-label={`切换主题（当前${name}）`} title={`主题：${name}`}><Icon size={17} strokeWidth={1.8} /></button>;
}

/** 未登录时整页只有登录框：线索含个人公开信息，所有页面都要成员登录 */
function LoginScreen() {
  return (
    <main className="grid min-h-dvh place-items-center bg-surface-base px-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center gap-3">
          <LogoMark size={40} />
          <span className="leading-tight"><span className="block text-lg font-semibold tracking-tight">{BRAND}</span><span className="block text-sm text-fg-tertiary">联系人工作台</span></span>
        </div>
        <div className="card p-5 sm:p-6">
          <h1 className="mb-1 text-lg font-semibold tracking-tight">登录</h1>
          <p className="mb-4 text-sm text-fg-tertiary">用管理员添加的成员邮箱登录；忘记密码请找管理员重置。</p>
          <LoginForm />
        </div>
      </div>
    </main>
  );
}

export default function App() {
  const { user, role, loading, error } = useAuth();
  const loc = useLocation();
  useEffect(() => { window.scrollTo({ top: 0 }); }, [loc.pathname]);
  if (loading) return <main className="mx-auto max-w-sm px-4 pt-24"><Loading /></main>;
  if (error) return <main className="mx-auto max-w-md px-4 pt-24"><ErrorBox error={error} /><button type="button" className="btn-secondary mt-3" onClick={() => window.location.reload()}>重试</button></main>;
  if (!user) return <LoginScreen />;
  if (loc.pathname === '/') return (
    <div className="workspace">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:z-50 focus:bg-surface-elevated focus:p-3">跳到联系人</a>
      <header className="desk-header">
        <div className="desk-bar">
          <NavLink to="/" className="flex items-center gap-2.5 font-semibold tracking-tight" aria-label={BRAND + ' 首页'}>
            <LogoMark size={30} />{BRAND}
          </NavLink>
          <div className="flex items-center gap-1"><ThemeButton /><AccountMenu compact /></div>
        </div>
      </header>
      <main id="main"><Outlet /></main>
    </div>
  );
  if (role === 'sales') return <Navigate to="/" replace />;
  const active = activeOf(loc.pathname);
  const side = (to: string) => `nav-link ${active === to ? 'bg-button-secondary text-fg-primary' : 'text-fg-secondary hover:bg-button-ghost-hover hover:text-fg-primary'}`;
  return (
    <div className="min-h-dvh md:grid md:grid-cols-[15rem_minmax(0,1fr)]">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-surface-elevated focus:px-3 focus:py-2 focus:text-sm">跳到正文</a>

      {/* 桌面：左侧栏 */}
      <aside className="sticky top-0 hidden h-dvh flex-col border-r border-border-l1 bg-surface-inset/60 md:flex">
        <NavLink to="/" className="mx-3 mt-4 flex items-center gap-2.5 rounded-xl px-2 py-1.5" aria-label={`${BRAND} 首页`}>
          <LogoMark size={32} />
          <span className="leading-tight"><span className="block text-[15px] font-semibold tracking-tight">{BRAND}</span><span className="block text-xs text-fg-tertiary">返回联系人</span></span>
        </NavLink>
        <nav aria-label="主导航" className="mt-5 min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          <ul className="flex flex-col gap-0.5">
            {NAV.map((n) => <li key={n.to}><NavLink to={n.to} aria-current={active === n.to ? 'page' : undefined} className={side(n.to)}><n.icon size={18} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />{n.label}</NavLink></li>)}
          </ul>
        </nav>
        <div className="flex shrink-0 items-center gap-1 border-t border-border-l1 px-3 py-3">
          <AccountMenu />
          <ThemeButton />
        </div>
      </aside>

      {/* 手机：顶栏 */}
      <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-border-l1 bg-surface-base/85 px-3 backdrop-blur-md md:hidden">
        <NavLink to="/" className="flex items-center gap-2" aria-label={`${BRAND} 首页`}><LogoMark size={28} /><span className="text-[15px] font-semibold tracking-tight">{BRAND}</span></NavLink>
        <span className="flex items-center"><ThemeButton /><AccountMenu compact /></span>
      </header>

      <main id="main" className="min-w-0">
        <BudgetBanner />
        <Outlet />
      </main>

      {/* 手机：底部标签栏 */}
      <nav aria-label="主导航" className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-border-l1 bg-surface-base/90 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden">
        {NAV.map((n) => {
          const on = active === n.to;
          return (
            <NavLink key={n.to} to={n.to} aria-current={on ? 'page' : undefined} className={`flex h-14 flex-col items-center justify-center gap-0.5 text-[11px] ${on ? 'font-semibold text-fg-primary' : 'font-medium text-fg-tertiary'}`}>
              <n.icon size={20} strokeWidth={on ? 2.2 : 1.8} aria-hidden="true" />{n.short}
            </NavLink>
          );
        })}
      </nav>
    </div>
  );
}
