import { Appearance, ArrowLeft, ChevronRight, ContactRound, FolderUser, Lightbulb, Moon, Sliders, Sun, type KubaiIconComponent } from 'kubai-icons-react/line';
import { useEffect, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { AccountMenu } from './components/AccountMenu';
import { LoginForm } from './components/LoginForm';
import { BRAND, LogoMark } from './components/Logo';
import { ErrorBox, Loading } from './components/ui';
import { useAuth } from './lib/auth';

type Tab = { to: string; label: string; admin?: boolean };
type Area = { label: string; short: string; icon: KubaiIconComponent; tabs: Tab[]; manage?: boolean };
/** 首页只有客户联系；其余内容收在「内部工作台」里，每个区域一排 tab，一个 tab 一种内容、一个地址。 */
const AREAS: Area[] = [
  { label: '产品情报', short: '情报', icon: Lightbulb, tabs: [
    { to: '/intel', label: '今日简报' }, { to: '/intel?view=signals', label: '产品信号' }, { to: '/intel?view=topics', label: '用户话题' },
    { to: '/intel?view=timeline', label: '竞品动态' }, { to: '/intel?view=competitors', label: '竞品档案' },
    { to: '/intel?view=newcomers', label: '新品观察' }, { to: '/intel?view=ads', label: '在投广告' },
  ] },
  { label: '档案与证据', short: '档案', icon: FolderUser, tabs: [{ to: '/dossiers', label: '档案' }, { to: '/dossiers?tab=evidence', label: '证据' }] },
  { label: '设置', short: '设置', icon: Sliders, manage: true, tabs: [
    { to: '/discovery', label: '信息源' }, { to: '/discovery?view=products', label: '跟踪产品' }, { to: '/discovery?view=rules', label: '判断规则' },
    { to: '/discovery?view=review', label: '变更审批', admin: true }, { to: '/discovery?view=history', label: '版本记录' },
    { to: '/standards', label: 'Wizstar 能力' }, { to: '/standards?view=policies', label: '平台政策' },
    { to: '/operations', label: '任务运行', admin: true }, { to: '/operations?view=budget', label: '预算与处理能力', admin: true },
    { to: '/access', label: '团队成员', admin: true }, { to: '/access?view=keys', label: '接口密钥', admin: true },
  ] },
];
/** 旧地址由路由表直接转到档案库，外壳放行。 */
const REDIRECTS = ['/profiles', '/evidence'];

const pathOf = (to: string) => to.split('?')[0];
/** 地址参数全部吻合的 tab 里取最具体的一个；没有参数的 tab 兜住同一路径下的其他地址（如建议详情）。 */
function currentTab(tabs: Tab[], path: string, search: URLSearchParams) {
  return tabs
    .filter((t) => pathOf(t.to) === path && [...new URLSearchParams(t.to.split('?')[1] ?? '')].every(([k, v]) => search.get(k) === v))
    .sort((a, b) => b.to.length - a.to.length)[0];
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

function TabStrip({ area, active }: { area: Area; active?: Tab }) {
  return (
    <nav aria-label={area.label} className="sticky top-14 z-20 border-b border-border-l1 bg-surface-base/90 backdrop-blur-md md:top-0">
      <div className="mx-auto flex w-full max-w-[1180px] gap-1 overflow-x-auto px-4 sm:px-6 lg:px-10">
        {area.tabs.map((t) => {
          const on = t === active;
          return <Link key={t.to} to={t.to} aria-current={on ? 'page' : undefined}
            className={`-mb-px whitespace-nowrap border-b-2 px-3 py-3 text-sm font-medium transition-colors ${on ? 'border-accent text-fg-primary' : 'border-transparent text-fg-secondary hover:text-fg-primary'}`}>{t.label}</Link>;
        })}
      </div>
    </nav>
  );
}

export default function App() {
  const { user, role, loading, error } = useAuth();
  const { pathname, search: rawSearch } = useLocation();
  useEffect(() => { window.scrollTo({ top: 0 }); }, [pathname]);
  if (loading) return <main className="mx-auto max-w-sm px-4 pt-24"><Loading /></main>;
  if (error) return <main className="mx-auto max-w-sm px-4 pt-24"><ErrorBox error={error} /><button type="button" className="btn-secondary mt-3" onClick={() => window.location.reload()}>重试</button></main>;
  if (!user) return <LoginScreen />;
  const path = pathname.replace(/\/+$/, '') || '/';

  if (path === '/') return (
    <div className="min-h-dvh [overflow-wrap:anywhere]">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-surface-elevated focus:px-3 focus:py-2 focus:text-sm">跳到正文</a>
      <header className="sticky top-0 z-30 border-b border-border-l1 bg-surface-base/85 backdrop-blur-md">
        <div className="mx-auto flex h-14 w-full max-w-[1180px] items-center justify-between px-4 sm:px-6 lg:px-10">
          <Link to="/" className="flex shrink-0 items-center gap-2.5 font-semibold tracking-tight" aria-label={`${BRAND} 首页`}>
            <LogoMark size={30} /><span className="hidden min-[400px]:inline">{BRAND}</span>
          </Link>
          <div className="flex items-center gap-1">
            <Link to={AREAS[0].tabs[0].to} className="btn-secondary mr-1">内部工作台<ChevronRight size={16} strokeWidth={1.8} aria-hidden="true" /></Link>
            <ThemeButton /><AccountMenu compact />
          </div>
        </div>
      </header>
      <main id="main"><Outlet /></main>
    </div>
  );

  const search = new URLSearchParams(rawSearch);
  const areas = AREAS
    .filter((a) => !a.manage || role !== 'sales')
    .map((a) => ({ ...a, tabs: a.tabs.filter((t) => !t.admin || role === 'admin') }));
  const area = areas.find((a) => a.tabs.some((t) => pathOf(t.to) === path));
  const known = !!area || REDIRECTS.includes(path);
  const denied = !known && AREAS.some((a) => a.tabs.some((t) => pathOf(t.to) === path));
  const active = area && currentTab(area.tabs, path, search);
  const side = (on: boolean) => `nav-link ${on ? 'bg-button-secondary text-fg-primary' : 'text-fg-secondary hover:bg-button-ghost-hover hover:text-fg-primary'}`;
  return (
    <div className="min-h-dvh [overflow-wrap:anywhere] md:grid md:grid-cols-[13rem_minmax(0,1fr)]">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-surface-elevated focus:px-3 focus:py-2 focus:text-sm">跳到正文</a>

      {/* 桌面：左侧栏 */}
      <aside className="sticky top-0 hidden h-dvh flex-col border-r border-border-l1 bg-surface-inset/60 md:flex">
        <Link to="/" className="mx-3 mt-4 flex items-center gap-2.5 rounded-xl px-2 py-1.5" aria-label={`${BRAND} 首页`}>
          <LogoMark size={32} />
          <span className="leading-tight"><span className="block text-[15px] font-semibold tracking-tight">{BRAND}</span><span className="block text-xs text-fg-tertiary">内部工作台</span></span>
        </Link>
        <nav aria-label="主导航" className="mt-5 min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          <ul className="flex flex-col gap-0.5">
            <li><Link to="/" className={side(false)}><ArrowLeft size={18} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />返回客户联系</Link></li>
            <li aria-hidden="true" className="my-2 h-px bg-border-l1" />
            {areas.map((a) => <li key={a.label}><Link to={a.tabs[0].to} aria-current={a === area ? 'page' : undefined} className={side(a === area)}>
              <a.icon size={18} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />{a.label}
            </Link></li>)}
          </ul>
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
        {area && <TabStrip area={area} active={active} />}
        {known ? <Outlet /> : (
          <div className="mx-auto max-w-lg px-5 pt-24">
            <h1 className="mb-5 text-xl font-semibold">{denied ? '当前账号无权访问此页' : '没有找到这个页面'}</h1>
            <Link to="/" className="btn-filled">回到客户联系</Link>
          </div>
        )}
      </main>

      {/* 手机：底部标签栏 */}
      <nav aria-label="主导航" className={`fixed inset-x-0 bottom-0 z-30 grid ${areas.length > 2 ? 'grid-cols-4' : 'grid-cols-3'} border-t border-border-l1 bg-surface-base/90 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden`}>
        <Link to="/" className="flex h-14 flex-col items-center justify-center gap-0.5 text-[11px] font-medium text-fg-tertiary">
          <ContactRound size={20} strokeWidth={1.8} aria-hidden="true" />客户
        </Link>
        {areas.map((a) => {
          const on = a === area;
          return <Link key={a.label} to={a.tabs[0].to} aria-current={on ? 'page' : undefined}
            className={`flex h-14 flex-col items-center justify-center gap-0.5 text-[11px] ${on ? 'font-semibold text-fg-primary' : 'font-medium text-fg-tertiary'}`}>
            <a.icon size={20} strokeWidth={on ? 2.2 : 1.8} aria-hidden="true" />{a.short}
          </Link>;
        })}
      </nav>
    </div>
  );
}
