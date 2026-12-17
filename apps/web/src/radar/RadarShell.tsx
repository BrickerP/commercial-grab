import { Activity, Database, KeyRound, Lightbulb, Newspaper, Sliders, Users } from 'kubai-icons-react/line';
import { Link, NavLink, Outlet } from 'react-router-dom';
import { AccountMenu } from '../components/AccountMenu';
import { useAuth } from '../lib/auth';
import './radar.css';

const PRIMARY = [
    { to: '/', label: '客户联系', icon: Newspaper, end: true },
    { to: '/intel', label: '产品情报', icon: Lightbulb, end: false },
    { to: '/dossiers', label: '档案与证据', icon: Database, end: false },
] as const;

const ADMIN_LINKS = [
    { to: '/discovery', label: '采集与判断', icon: Sliders, admin: false },
    { to: '/standards', label: '能力与政策', icon: KeyRound, admin: false },
    { to: '/intel?view=signals', label: '产品信号与话题', icon: Users, admin: false },
    { to: '/operations', label: '运行与预算', icon: Activity, admin: true },
    { to: '/access', label: '访问管理', icon: KeyRound, admin: true },
];

/** 工作台外壳：对齐简报式左侧导航与中性浅色画布，仅承载雷达已有入口。 */
export function RadarShell() {
    const { role } = useAuth();
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    const manage = role === 'sales' ? [] : ADMIN_LINKS.filter((item) => !item.admin || role === 'admin');
    return (
        <div className="radar-app rb-app">
            <a className="radar-skip" href="#radar-main">跳到主要内容</a>
            <div className="rb-shell">
                <aside className="rb-side">
                    <Link className="rb-brand" to="/" aria-label="Wizstar Radar 首页">
                        <span className="rb-brand-mark" aria-hidden="true">✦</span>
                        <span className="rb-brand-copy"><strong>Wizstar Radar</strong><small>商机与产品情报</small></span>
                    </Link>
                    <nav className="rb-nav" aria-label="主导航">
                        <div className="rb-nav-group">
                            <p className="rb-kicker">工作台</p>
                            <ul>
                                {PRIMARY.map(({ to, label, icon: Icon, end }) => (
                                    <li key={to}><NavLink to={to} end={end} className={({ isActive }) => 'rb-nav-link' + (isActive ? ' is-active' : '')}><Icon size={18} strokeWidth={1.8} aria-hidden="true" />{label}</NavLink></li>
                                ))}
                            </ul>
                        </div>
                        {manage.length > 0 && <div className="rb-nav-group">
                            <p className="rb-kicker">管理</p>
                            <ul>
                                {manage.map(({ to, label, icon: Icon }) => (
                                    <li key={to}><Link to={to} className="rb-nav-link"><Icon size={18} strokeWidth={1.8} aria-hidden="true" />{label}</Link></li>
                                ))}
                            </ul>
                        </div>}
                    </nav>
                    <div className="rb-side-foot">
                        <p className="rb-live"><i aria-hidden="true" />实时数据 · {today}</p>
                        <div className="radar-account rb-account"><AccountMenu compact /></div>
                    </div>
                </aside>
                <main id="radar-main" className="rb-main" tabIndex={-1}><Outlet /></main>
            </div>
        </div>
    );
}
