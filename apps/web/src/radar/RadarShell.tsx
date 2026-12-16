import { Activity, KeyRound, Sliders, Users } from 'kubai-icons-react/line';
import { Link, NavLink, Outlet } from 'react-router-dom';
import { AccountMenu } from '../components/AccountMenu';
import { useAuth } from '../lib/auth';
import './radar.css';

const PRIMARY = [
    { to: '/', label: '客户联系', end: true },
    { to: '/intel', label: '产品情报', end: false },
    { to: '/dossiers', label: '档案', end: false },
] as const;

const ADMIN_LINKS = [
    { to: '/discovery', label: '采集与判断', icon: Sliders, admin: false },
    { to: '/standards', label: '能力与政策', icon: KeyRound, admin: false },
    { to: '/intel?view=signals', label: '产品信号与话题', icon: Users, admin: false },
    { to: '/operations', label: '运行与费用', icon: Activity, admin: true },
    { to: '/access', label: '访问管理', icon: KeyRound, admin: true },
];

/** 工作台外壳：三个主视图共用浅色暖灰设计，管理入口只对可用的角色出现。 */
export function RadarShell() {
    const { role } = useAuth();
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    const manage = role === 'sales' ? [] : ADMIN_LINKS.filter((item) => !item.admin || role === 'admin');
    return (
        <div className="radar-app">
            <a className="radar-skip" href="#radar-main">跳到主要内容</a>
            <header className="radar-topbar">
                <Link className="radar-brand" to="/" aria-label="Wizstar Radar">
                    <span className="radar-brand-mark" aria-hidden="true">✦</span>
                    <span className="radar-brand-name">Wizstar Radar</span>
                </Link>
                <nav className="radar-tabs" aria-label="主视图">
                    {PRIMARY.map((item) => (
                        <NavLink key={item.to} to={item.to} end={item.end}
                            className={({ isActive }) => 'radar-tab' + (isActive ? ' is-active' : '')}>
                            {item.label}
                        </NavLink>
                    ))}
                </nav>
                <div className="radar-top-right">
                    <span className="radar-live"><i aria-hidden="true" />实时数据 · {today}</span>
                    {manage.length > 0 && (
                        <details className="radar-manage">
                            <summary>管理</summary>
                            <div className="radar-manage-menu">
                                {manage.map(({ to, label, icon: Icon }) => (
                                    <Link key={to} to={to}><Icon size={16} strokeWidth={1.8} aria-hidden="true" />{label}</Link>
                                ))}
                            </div>
                        </details>
                    )}
                    <div className="radar-account"><AccountMenu compact /></div>
                </div>
            </header>
            <main id="radar-main" className="radar-main" tabIndex={-1}><Outlet /></main>
        </div>
    );
}
