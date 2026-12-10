import { useQuery } from '@tanstack/react-query';
import { Activity, Appearance, Database, FileText, Flame, Key, Lightbulb, ListChecks, Megaphone, Menu, MessageCircleQuestion, MessageSquarePlus, Moon, Newspaper, Rss, Sliders, Sparkles, Sun, TrendingUp, TriangleAlert, Users, X, type KubaiIconComponent } from 'kubai-icons-react/line';
import { useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { AdminMenu } from './components/AdminMenu';
import { BudgetBanner } from './components/BudgetBanner';
import { FeedbackDialog } from './components/FeedbackDialog';
import { LogoMark } from './components/Logo';
import { api } from './lib/api';
import { useAuth } from './lib/auth';

type NavItem = { to: string; label: string; short: string; icon: KubaiIconComponent; admin?: boolean; end?: boolean };
/**
 * 侧栏按用途分组：产品情报（读者每天看的）、营销（营销数据集的页面，开放后再加条目）、数据平台（底座本身：数据集、原始内容、策略、接口与任务）。
 * 组里没有条目就不渲染，不放占位；admin 条目只对管理员显示（管理员菜单里也有）。
 */
const NAV_GROUPS: { id: string; label: string; items: NavItem[] }[] = [
  { id: 'intel', label: '产品情报', items: [
    { to: '/brief', label: '简报', short: '简报', icon: Newspaper },
    { to: '/topics', label: '需求与话题', short: '需求', icon: Lightbulb },
    { to: '/blockers', label: '用户卡点', short: '卡点', icon: TriangleAlert },
    { to: '/timeline', label: '产品动态', short: '动态', icon: Activity },
    { to: '/weekly', label: '周报', short: '周报', icon: FileText },
  ] },
  { id: 'marketing', label: '营销', items: [
    // 每日精选是营销组的落地页，/marketing 只在本页高亮，不跟着子页面亮
    { to: '/marketing', label: '每日精选', short: '营销', icon: Sparkles, end: true },
    { to: '/marketing/hits', label: '爆款榜', short: '爆款', icon: Flame },
    { to: '/marketing/rising', label: '上升最快', short: '上升', icon: TrendingUp },
    { to: '/marketing/creators', label: '对标账号', short: '对标', icon: Users },
    { to: '/marketing/ads', label: '竞品广告', short: '广告', icon: Megaphone },
    { to: '/marketing/opportunities', label: '机会帖', short: '机会帖', icon: MessageCircleQuestion },
  ] },
  { id: 'platform', label: '数据平台', items: [
    { to: '/', label: '数据集总览', short: '总览', icon: Database },
    { to: '/stream', label: '内容流', short: '内容', icon: Rss },
    { to: '/strategy', label: '策略中心', short: '策略', icon: Sliders },
    { to: '/api-keys', label: 'API 密钥', short: '密钥', icon: Key, admin: true },
    { to: '/tasks', label: '任务与费用', short: '任务', icon: ListChecks, admin: true },
  ] },
];
/** 手机底栏常驻的几项，其余收进「更多」 */
const TAB_BAR = ['/', '/brief', '/marketing', '/weekly'];

function visibleGroups(admin: boolean) {
  return NAV_GROUPS.map((g) => ({ ...g, items: g.items.filter((n) => admin || !n.admin) })).filter((g) => g.items.length > 0);
}
const allItems = (admin: boolean) => visibleGroups(admin).flatMap((g) => g.items);

/** path 属于某个导航项：完全相同，或是它下面的子页面（/topics/xx、/weekly/w-…）。总览 / 只认自己。 */
const under = (path: string, to: string) => (to === '/' ? path === '/' : path === to || path.startsWith(`${to}/`));

/**
 * 手机「更多」：按组列出全部页面。点链接、按 Esc（焦点还给按钮）或点外面都会关上；
 * 打开状态记的是打开时所在的路径，换了页面自然就是关着的，不用在 effect 里重置。
 */
function MoreMenu({ admin }: { admin: boolean }) {
  const loc = useLocation();
  const [openAt, setOpenAt] = useState<string | null>(null);
  const open = openAt === loc.pathname;
  const box = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpenAt(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpenAt(null); btn.current?.focus(); } };
    document.addEventListener('pointerdown', onDown); document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  // 底栏常驻项（含它们的子页面）由那一格自己高亮，「更多」只在其余页面高亮
  const inMore = !TAB_BAR.some((t) => under(loc.pathname, t)) && allItems(admin).some((n) => under(loc.pathname, n.to));
  return (
    <div ref={box} className="contents">
      <button ref={btn} type="button" aria-expanded={open} aria-controls={open ? 'more-menu' : undefined} aria-current={inMore ? 'page' : undefined} onClick={() => setOpenAt(open ? null : loc.pathname)}
        className={`flex h-14 flex-col items-center justify-center gap-0.5 text-[11px] ${inMore ? 'font-semibold' : 'font-medium'} ${open || inMore ? 'text-fg-primary' : 'text-fg-tertiary'}`}>
        {open ? <X size={20} strokeWidth={2} aria-hidden="true" /> : <Menu size={20} strokeWidth={inMore ? 2.2 : 1.8} aria-hidden="true" />}更多
      </button>
      {open && (
        <div id="more-menu" className="fixed inset-x-2 bottom-[calc(3.5rem+env(safe-area-inset-bottom)+0.5rem)] z-40 max-h-[70dvh] overflow-y-auto overscroll-contain rounded-2xl border border-border-l1 bg-surface-elevated p-2 shadow-[var(--shadow-pop)]">
          {visibleGroups(admin).map((g) => (
            <div key={g.id} className="py-1">
              <div className="kicker px-3 pb-1 pt-1.5" id={`more-${g.id}`}>{g.label}</div>
              <ul aria-labelledby={`more-${g.id}`} className="grid grid-cols-2 gap-0.5">
                {g.items.map((n) => (
                  <li key={n.to}><NavLink to={n.to} end={n.end ?? n.to === '/'} onClick={() => setOpenAt(null)} className={({ isActive }) => `nav-link ${isActive ? 'bg-button-secondary text-fg-primary' : 'text-fg-secondary'}`}><n.icon size={18} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />{n.label}</NavLink></li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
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
          <span className="leading-tight"><span className="block text-[15px] font-semibold tracking-tight">MeDo 雷达</span><span className="block text-xs text-fg-tertiary">外部公开数据底座</span></span>
        </NavLink>
        <nav aria-label="主导航" className="mt-4 min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          {visibleGroups(Boolean(user)).map((g) => (
            <div key={g.id} className="mt-3 first:mt-0">
              <div className="kicker px-3 pb-1.5 pt-1" id={`nav-${g.id}`}>{g.label}</div>
              <ul aria-labelledby={`nav-${g.id}`} className="flex flex-col gap-0.5">
                {g.items.map((n) => <li key={n.to}><NavLink to={n.to} end={n.end ?? n.to === '/'} className={side}><n.icon size={18} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />{n.label}</NavLink></li>)}
              </ul>
            </div>
          ))}
        </nav>
        <div className="shrink-0 px-3 pb-4">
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
        <BudgetBanner />
        <Outlet />
      </main>

      {/* 手机：底部标签栏 */}
      <nav aria-label="主导航" className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-border-l1 bg-surface-base/90 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden">
        {TAB_BAR.map((to) => allItems(Boolean(user)).find((n) => n.to === to)!).map((n) => (
          <NavLink key={n.to} to={n.to} end={n.to === '/'} className={({ isActive }) => `flex h-14 flex-col items-center justify-center gap-0.5 text-[11px] ${isActive ? 'font-semibold text-fg-primary' : 'font-medium text-fg-tertiary'}`}>
            {({ isActive }) => <><n.icon size={20} strokeWidth={isActive ? 2.2 : 1.8} aria-hidden="true" />{n.short}</>}
          </NavLink>
        ))}
        <MoreMenu admin={Boolean(user)} />
      </nav>

      {feedback && <FeedbackDialog onClose={() => setFeedback(false)} />}
    </div>
  );
}
