import type { WORKSPACE_PATHS } from '@medo-radar/shared';
import { Activity, Appearance, Database, KeyRound, Lightbulb, Menu, Moon, Newspaper, Shield, Sliders, Sun, Users, type KubaiIconComponent } from 'kubai-icons-react/line';
import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import { AccountMenu } from './components/AccountMenu';
import { LoginForm } from './components/LoginForm';
import { BRAND, LogoMark } from './components/Logo';
import { ErrorBox, Loading, Modal } from './components/ui';
import { useAuth } from './lib/auth';
import { RadarShell } from './radar/RadarShell';

type NavItem = { to: (typeof WORKSPACE_PATHS)[number]; label: string; icon: KubaiIconComponent; admin?: boolean };
const WORK: NavItem[] = [
  { to: '/', label: '日报', icon: Newspaper },
  { to: '/intel', label: '产品情报', icon: Lightbulb },
  { to: '/profiles', label: '档案核查', icon: Users },
  { to: '/evidence', label: '原文证据', icon: Database },
];
const MANAGE: NavItem[] = [
  { to: '/discovery', label: '采集与判断', icon: Sliders },
  { to: '/standards', label: '能力与政策', icon: Shield },
  { to: '/operations', label: '运行与预算', icon: Activity, admin: true },
  { to: '/access', label: '访问管理', icon: KeyRound, admin: true },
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
          <span className="leading-tight"><span className="block text-lg font-semibold tracking-tight">{BRAND}</span><span className="block text-sm text-fg-tertiary">每日商机与产品情报</span></span>
        </div>
        <div className="card p-5 sm:p-6">
          <h1 className="mb-1 text-lg font-semibold tracking-tight">登录</h1>
          <p className="mb-4 text-sm text-fg-tertiary">用管理员添加的成员邮箱登录。忘记密码可请管理员重置。</p>
          <LoginForm />
        </div>
      </div>
    </main>
  );
}

function Navigation({ groups, close }: { groups: NavItem[][]; close?: () => void }) {
  return <nav aria-label="主导航">
    {groups.map((items, i) => items.length > 0 && (
      <section key={i} className="nav-group">
        <h2>{i === 0 ? '工作' : '管理'}</h2>
        {items.map(({ to, label, icon: Icon }) =>
          <NavLink className="nav-link" end key={to} to={to} onClick={close}>
            <Icon size={18} strokeWidth={1.8} aria-hidden="true" />{label}
          </NavLink>
        )}
      </section>
    ))}
  </nav>;
}

export default function App() {
  const { user, role, loading, error } = useAuth();
  const { pathname } = useLocation();
  const [menu, setMenu] = useState(false);
  useEffect(() => { window.scrollTo({ top: 0 }); }, [pathname]);
  if (loading) return <main className="mx-auto max-w-sm px-4 pt-24"><Loading /></main>;
  if (error) return <main className="mx-auto max-w-sm px-4 pt-24"><ErrorBox error={error} /><button type="button" className="btn-secondary mt-3" onClick={() => window.location.reload()}>重试</button></main>;
  if (!user) return <LoginScreen />;
  const groups = [WORK, role === 'sales' ? [] : MANAGE.filter((n) => !n.admin || role === 'admin')];
  const current = pathname.replace(/\/+$/, '') || '/';
  if (current === '/' || current === '/intel' || current === '/dossiers') return <RadarShell />;
  const permitted = groups.flat().some((n) => n.to === current);
  const brand = <Link to="/" className="brand-link"><LogoMark size={29} />{BRAND}</Link>;
  return (
    <div className="app-frame">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:z-50 focus:bg-surface-elevated focus:p-3">跳到正文</a>
      <aside className="app-rail">
        {brand}
        <Navigation groups={groups} />
        <div className="account-bar"><AccountMenu /><ThemeButton /></div>
      </aside>
      <header className="app-mobile">
        <button className="btn-icon" type="button" aria-label="打开导航" aria-expanded={menu} onClick={() => setMenu(true)}><Menu size={20} /></button>
        {brand}
        <div className="ml-auto flex"><ThemeButton /><AccountMenu compact /></div>
        {menu && <Modal title="导航" onClose={() => setMenu(false)}><Navigation groups={groups} close={() => setMenu(false)} /></Modal>}
      </header>
      <main id="main" className="min-w-0">
        {permitted ? <Outlet /> : <div className="mx-auto max-w-lg px-5 pt-24">
          <h1 className="mb-5 text-xl font-semibold">{MANAGE.some((n) => n.to === current) ? '当前账号无权访问此页' : '没有找到这个页面'}</h1>
          <Link to="/" className="btn-filled">回到日报</Link>
        </div>}
      </main>
    </div>
  );
}
