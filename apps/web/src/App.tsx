import { Activity, Appearance, ContactRound, FolderUser, KeyRound, Lightbulb, Menu, Moon, Shield, Sliders, Sun, TrendingUp, X, type KubaiIconComponent } from 'kubai-icons-react/line';
import { useEffect, useRef, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { AccountMenu } from './components/AccountMenu';
import { LoginForm } from './components/LoginForm';
import { BRAND, LogoMark } from './components/Logo';
import { ErrorBox, Loading } from './components/ui';
import { useAuth } from './lib/auth';
import { LEGACY_INTEL_VIEWS } from './radar/shared';

type NavItem = { to: string; label: string; short: string; icon: KubaiIconComponent; admin?: boolean };
/** 工作台三个主视图，所有成员可见；手机底栏常驻。 */
const WORK: NavItem[] = [
  { to: '/', label: '客户联系', short: '客户', icon: ContactRound },
  { to: '/intel', label: '产品情报', short: '情报', icon: Lightbulb },
  { to: '/dossiers', label: '档案与证据', short: '档案', icon: FolderUser },
];
/** 管理入口：销售不可见，带 admin 的只对管理员显示。服务端照样按角色鉴权，这里只是不展示。 */
const MANAGE: NavItem[] = [
  { to: '/discovery', label: '采集与判断', short: '采集', icon: Sliders },
  { to: '/standards', label: '能力与政策', short: '能力', icon: Shield },
  { to: '/intel?view=signals', label: '产品信号与话题', short: '信号', icon: TrendingUp },
  { to: '/operations', label: '运行与预算', short: '运行', icon: Activity, admin: true },
  { to: '/access', label: '访问管理', short: '访问', icon: KeyRound, admin: true },
];
/** 旧地址由路由表直接转到档案库，外壳放行。 */
const REDIRECTS = ['/profiles', '/evidence'];

/** 当前地址落在哪个导航项：产品情报与旧版信号工作区同一路径，按 view 参数区分。 */
function isCurrent(to: string, path: string, search: URLSearchParams) {
  const legacy = LEGACY_INTEL_VIEWS.includes(search.get('view') ?? '');
  if (to === '/intel') return path === '/intel' && !legacy;
  if (to.startsWith('/intel?')) return path === '/intel' && legacy;
  return path === to;
}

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

function NavGroups({ groups, path, search }: { groups: { id: string; label: string; items: NavItem[] }[]; path: string; search: URLSearchParams }) {
  return <>
    {groups.map((g) => (
      <div key={g.id} className="mt-4 first:mt-0">
        <div className="kicker px-3 pb-1.5 pt-1" id={`nav-${g.id}`}>{g.label}</div>
        <ul aria-labelledby={`nav-${g.id}`} className="flex flex-col gap-0.5">
          {g.items.map((n) => {
            const active = isCurrent(n.to, path, search);
            return <li key={n.to}><Link to={n.to} aria-current={active ? 'page' : undefined}
              className={`nav-link ${active ? 'bg-button-secondary text-fg-primary' : 'text-fg-secondary hover:bg-button-ghost-hover hover:text-fg-primary'}`}>
              <n.icon size={18} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />{n.label}
            </Link></li>;
          })}
        </ul>
      </div>
    ))}
  </>;
}

/**
 * 手机「更多」：列出管理入口。点链接、按 Esc（焦点还给按钮）或点外面都会关上；
 * 打开状态记的是打开时所在的地址，换了页面自然就是关着的。
 */
function MoreMenu({ items, path, search }: { items: NavItem[]; path: string; search: URLSearchParams }) {
  const loc = useLocation();
  const at = loc.pathname + loc.search;
  const [openAt, setOpenAt] = useState<string | null>(null);
  const open = openAt === at;
  const box = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpenAt(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpenAt(null); btn.current?.focus(); } };
    document.addEventListener('pointerdown', onDown); document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const inMore = items.some((n) => isCurrent(n.to, path, search));
  return (
    <div ref={box} className="contents">
      <button ref={btn} type="button" aria-expanded={open} aria-controls={open ? 'more-menu' : undefined} aria-current={inMore ? 'page' : undefined} onClick={() => setOpenAt(open ? null : at)}
        className={`flex h-14 flex-col items-center justify-center gap-0.5 text-[11px] ${inMore ? 'font-semibold' : 'font-medium'} ${open || inMore ? 'text-fg-primary' : 'text-fg-tertiary'}`}>
        {open ? <X size={20} strokeWidth={2} aria-hidden="true" /> : <Menu size={20} strokeWidth={inMore ? 2.2 : 1.8} aria-hidden="true" />}更多
      </button>
      {open && (
        <div id="more-menu" className="fixed inset-x-2 bottom-[calc(3.5rem+env(safe-area-inset-bottom)+0.5rem)] z-40 max-h-[70dvh] overflow-y-auto overscroll-contain rounded-2xl border border-border-l1 bg-surface-elevated p-2 shadow-[var(--shadow-pop)]">
          <div className="kicker px-3 pb-1 pt-1.5" id="more-manage">管理</div>
          <ul aria-labelledby="more-manage" className="grid grid-cols-2 gap-0.5">
            {items.map((n) => {
              const active = isCurrent(n.to, path, search);
              return <li key={n.to}><Link to={n.to} onClick={() => setOpenAt(null)} aria-current={active ? 'page' : undefined}
                className={`nav-link ${active ? 'bg-button-secondary text-fg-primary' : 'text-fg-secondary'}`}><n.icon size={18} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />{n.label}</Link></li>;
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const { user, role, loading, error } = useAuth();
  const { pathname, search: rawSearch } = useLocation();
  useEffect(() => { window.scrollTo({ top: 0 }); }, [pathname]);
  if (loading) return <main className="mx-auto max-w-sm px-4 pt-24"><Loading /></main>;
  if (error) return <main className="mx-auto max-w-sm px-4 pt-24"><ErrorBox error={error} /><button type="button" className="btn-secondary mt-3" onClick={() => window.location.reload()}>重试</button></main>;
  if (!user) return <LoginScreen />;
  const search = new URLSearchParams(rawSearch);
  const manage = role === 'sales' ? [] : MANAGE.filter((n) => !n.admin || role === 'admin');
  const groups = [{ id: 'work', label: '工作台', items: WORK }, { id: 'manage', label: '管理', items: manage }].filter((g) => g.items.length > 0);
  const path = pathname.replace(/\/+$/, '') || '/';
  const known = [...WORK, ...manage].some((n) => n.to.split('?')[0] === path) || REDIRECTS.includes(path);
  const denied = !known && MANAGE.some((n) => n.to === path);
  return (
    <div className="min-h-dvh [overflow-wrap:anywhere] md:grid md:grid-cols-[15rem_minmax(0,1fr)]">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-surface-elevated focus:px-3 focus:py-2 focus:text-sm">跳到正文</a>

      {/* 桌面：左侧栏 */}
      <aside className="sticky top-0 hidden h-dvh flex-col border-r border-border-l1 bg-surface-inset/60 md:flex">
        <Link to="/" className="mx-3 mt-4 flex items-center gap-2.5 rounded-xl px-2 py-1.5" aria-label={`${BRAND} 首页`}>
          <LogoMark size={32} />
          <span className="leading-tight"><span className="block text-[15px] font-semibold tracking-tight">{BRAND}</span><span className="block text-xs text-fg-tertiary">每日商机与产品情报</span></span>
        </Link>
        <nav aria-label="主导航" className="mt-5 min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          <NavGroups groups={groups} path={path} search={search} />
        </nav>
        <div className="flex shrink-0 items-center gap-1 border-t border-border-l1 px-3 py-3">
          <AccountMenu />
          <ThemeButton />
        </div>
      </aside>

      {/* 手机：顶栏 */}
      <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-border-l1 bg-surface-base/85 px-3 backdrop-blur-md md:hidden">
        <Link to="/" className="flex items-center gap-2" aria-label={`${BRAND} 首页`}><LogoMark size={28} /><span className="text-[15px] font-semibold tracking-tight">{BRAND}</span></Link>
        <span className="flex items-center"><ThemeButton /><AccountMenu compact /></span>
      </header>

      <main id="main" className="min-w-0">
        {known ? <Outlet /> : (
          <div className="mx-auto max-w-lg px-5 pt-24">
            <h1 className="mb-5 text-xl font-semibold">{denied ? '当前账号无权访问此页' : '没有找到这个页面'}</h1>
            <Link to="/" className="btn-filled">回到客户联系</Link>
          </div>
        )}
      </main>

      {/* 手机：底部标签栏 */}
      <nav aria-label="主导航" className={`fixed inset-x-0 bottom-0 z-30 grid ${manage.length ? 'grid-cols-4' : 'grid-cols-3'} border-t border-border-l1 bg-surface-base/90 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden`}>
        {WORK.map((n) => {
          const active = isCurrent(n.to, path, search);
          return <Link key={n.to} to={n.to} aria-current={active ? 'page' : undefined}
            className={`flex h-14 flex-col items-center justify-center gap-0.5 text-[11px] ${active ? 'font-semibold text-fg-primary' : 'font-medium text-fg-tertiary'}`}>
            <n.icon size={20} strokeWidth={active ? 2.2 : 1.8} aria-hidden="true" />{n.short}
          </Link>;
        })}
        {manage.length > 0 && <MoreMenu items={manage} path={path} search={search} />}
      </nav>
    </div>
  );
}
