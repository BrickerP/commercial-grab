import { FEEDBACK_ACCOUNTS_LABEL, FEEDBACK_ACCOUNTS_SCOPE_NOTE, type Suggestion } from '@medo-radar/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight } from 'kubai-icons-react/line';
import { lazy, Suspense, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { fmtDateTime, trackName } from '../lib/format';
import { hostOf } from './shared';

// 旧版情报工作区只在显式选择 signals/topics/market/ads 时加载，默认情报页不携带其代码。
const IntelLibrary = lazy(() => import('../pages/Intel').then((m) => ({ default: m.Intel })));

function whoLabel(item: Suggestion) {
    const n = item.feedback_accounts ?? 0;
    return item.single_case || n < 2 ? '单一案例' : FEEDBACK_ACCOUNTS_LABEL + ' ' + n;
}

/** 当前选中建议的完整依据：直接展开全部已有字段与公开原文，不折叠。 */
function SuggestionEvidence({ item }: { item: Suggestion }) {
    const detail = useQuery({ queryKey: ['radar-suggestion', item.suggestion_id], queryFn: () => api.suggestion(item.suggestion_id), staleTime: 5 * 60_000 });
    const evidence = detail.data?.evidence ?? [];
    const block = (label: string, value?: string | null) => value ? <div className="rb-detail-block"><h4>{label}</h4><p>{value}</p></div> : null;
    return (
        <div className="rb-evidence-panel">
            <div className="rb-evidence-head"><p className="rb-kicker">依据与核查</p><span>全部直接展开</span></div>
            <div className="rb-detail-tags">
                <span>{trackName(item.track)}</span><span>{item.change_type}</span><span>Radar 判断 · {item.verdict}</span><span>{item.status}</span><span>来源卡 {item.card_id}</span><span>证据引用 {item.evidence_ids?.length ?? 0}</span>{(item.capability_ids?.length ?? 0) > 0 && <span>关联能力 {item.capability_ids.length}</span>}
            </div>
            <p className="rb-scope-note"><strong>{FEEDBACK_ACCOUNTS_LABEL} {item.feedback_accounts ?? 0}</strong> · {FEEDBACK_ACCOUNTS_SCOPE_NOTE}。</p>
            <div className="rb-detail-grid">
                {block('用户证据', item.q_evidence)}
                {block('能力缺口', item.q_gap)}
                {block('现状核查', item.q_current)}
                {block('怎样算有效', item.q_acceptance)}
            </div>
            <div className="rb-sources">
                <h4>公开原文</h4>
                {detail.isLoading && <div className="rw-loading-lines" aria-label="正在读取公开原文"><i /><i /><i /></div>}
                {detail.error && <p className="rw-inline-error" role="alert">公开原文暂时无法读取：{String((detail.error as Error).message ?? detail.error)}</p>}
                {!detail.isLoading && !detail.error && (evidence.length > 0
                    ? <ul>{evidence.map((e, i) => <li key={e.id || i}><a href={e.url} target="_blank" rel="noreferrer"><span>{e.source_label || e.platform || hostOf(e.url)}</span><strong>{e.title || hostOf(e.url)}</strong><ArrowUpRight size={14} aria-hidden="true" /></a></li>)}</ul>
                    : <p className="rb-muted-line">当前没有可展示的公开原文链接。</p>)}
            </div>
            {item.q_unknown && <div className="rb-unknown"><strong>尚待核实</strong><p>{item.q_unknown}</p></div>}
            <p className="rb-detail-foot">创建 {item.created_at ? fmtDateTime(item.created_at) : '时间未记录'} · 最近更新 {item.updated_at ? fmtDateTime(item.updated_at) : '时间未记录'}</p>
        </div>
    );
}

/** 产品情报：中性简报式阅读。上方为当前选中建议的完整依据，下方为按赛道筛选的真实建议目录。 */
export function ProductIntel() {
    const [sp] = useSearchParams();
    const legacy = sp.get('view');
    const isLegacy = Boolean(legacy && ['signals', 'topics', 'market', 'ads'].includes(legacy));
    const query = useQuery({ queryKey: ['radar-intel-suggestions'], queryFn: () => api.suggestions({ status: '待评审', limit: 50 }), enabled: !isLegacy, staleTime: 60_000 });
    const items = useMemo(() => [...(query.data?.items ?? [])].sort((a, b) => Number(b.status === '待评审') - Number(a.status === '待评审')
        || Number(a.single_case) - Number(b.single_case) || (b.feedback_accounts ?? 0) - (a.feedback_accounts ?? 0) || (b.updated_at || '').localeCompare(a.updated_at || '')), [query.data]);
    const [selectedId, setSelectedId] = useState('');
    const [track, setTrack] = useState('all');
    const tracks = useMemo(() => {
        const counts = new Map<string, number>();
        items.forEach((item) => counts.set(item.track, (counts.get(item.track) ?? 0) + 1));
        return [...counts.entries()].sort((a, b) => b[1] - a[1] || trackName(a[0]).localeCompare(trackName(b[0]), 'zh-CN'));
    }, [items]);
    if (isLegacy) return <Suspense fallback={<div className="rb-page"><div className="rb-card rb-empty-state"><div className="rw-loading-lines" aria-label="正在加载旧版情报工作区"><i /><i /><i /></div></div></div>}><IntelLibrary /></Suspense>;
    if (query.isLoading) return <div className="rb-page"><div className="rb-card rb-empty-state"><div className="rw-loading-lines" aria-label="正在读取待评审的产品建议"><i /><i /><i /><i /></div></div></div>;
    if (query.error) return <div className="rb-page"><div className="rb-card rb-empty-state"><div className="rw-error" role="alert">产品建议读取失败：{String((query.error as Error).message ?? query.error)}<button type="button" onClick={() => void query.refetch()}>重试</button></div></div></div>;
    if (items.length === 0) return <div className="rb-page"><div className="rb-card rb-empty-state"><strong>暂无待评审的产品建议</strong></div></div>;
    const current = items.find((item) => item.suggestion_id === selectedId) ?? items[0];
    const visible = track === 'all' ? items : items.filter((item) => item.track === track);
    const latest = items.reduce((max, item) => (item.updated_at || '') > max ? item.updated_at : max, '');
    function chooseTrack(next: string) {
        setTrack(next);
        if (next !== 'all' && current.track !== next) {
            const first = items.find((item) => item.track === next);
            if (first) setSelectedId(first.suggestion_id);
        }
    }
    function select(item: Suggestion) {
        setSelectedId(item.suggestion_id);
        if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) document.getElementById('rb-intel-feature')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        else document.getElementById('rb-intel-feature')?.scrollIntoView({ block: 'start' });
    }
    return (
        <div className="rb-page">
            <header className="rb-page-head">
                <div><p className="rb-page-kicker">产品情报 · 待评审建议</p><h1>产品建议</h1><p className="rb-page-sub">Agent 产品能力与体验的真实反馈 · 共 {items.length} 条待评审 · 最近更新 {latest ? fmtDateTime(latest) : '时间未记录'}</p></div>
                <div className="rb-head-stat"><strong>{items.length}</strong><span>条待评审</span></div>
            </header>
            <article id="rb-intel-feature" className="rb-card rb-feature rb-intel-feature" aria-labelledby="rb-intel-title">
                <div className="rb-feature-top"><p className="rb-feature-kicker"><span aria-hidden="true">✦</span>建议要点 · {trackName(current.track)}</p><span className="rb-feature-note">按反馈账号数优先展示 · 点击下方目录切换</span></div>
                <h2 id="rb-intel-title" className="rb-feature-title">{current.title}</h2>
                <p className="rb-lead">{current.q_user_problem}</p>
                <div className="rb-tag-row"><span className="rb-tag rb-tag-strong" title={FEEDBACK_ACCOUNTS_SCOPE_NOTE}>{whoLabel(current)}</span><span className="rb-tag">{trackName(current.track)}</span><span className="rb-tag">{current.change_type}</span><span className="rb-tag">Radar 判断 · {current.verdict}</span>{current.single_case && <span className="rb-tag rb-tag-warn">单一案例</span>}</div>
                <div className="rb-advice"><p className="rb-advice-label"><span>建议怎么改</span><small>Radar 原始建议</small></p><p className="rb-advice-text">{current.q_change}</p></div>
                <SuggestionEvidence key={current.suggestion_id} item={current} />
            </article>
            <div className="rb-pills" role="group" aria-label="按赛道筛选建议">
                <button type="button" className={track === 'all' ? 'is-active' : ''} aria-pressed={track === 'all'} onClick={() => chooseTrack('all')}>全部赛道 <span>{items.length}</span></button>
                {tracks.map(([key, count]) => <button type="button" key={key} className={track === key ? 'is-active' : ''} aria-pressed={track === key} onClick={() => chooseTrack(key)}>{trackName(key)} <span>{count}</span></button>)}
            </div>
            <section className="rb-card rb-feed-card" aria-labelledby="rb-intel-feed-title">
                <header className="rb-feed-head"><div><p className="rb-page-kicker">待评审目录 · 反馈账号数优先</p><h2 id="rb-intel-feed-title">{track === 'all' ? '各赛道建议' : trackName(track)}</h2></div><span className="rb-feed-count">共 {visible.length} 条 · 点击查看完整依据</span></header>
                <div className="rb-feed-grid">
                    {visible.map((item) => <button type="button" key={item.suggestion_id} className={'rb-feed-row' + (item.suggestion_id === current.suggestion_id ? ' is-active' : '')} aria-pressed={item.suggestion_id === current.suggestion_id} onClick={() => select(item)}>
                        <strong>{item.title}</strong>
                        <span className="rb-feed-tags"><span>{trackName(item.track)}</span><span>{item.change_type}</span><span>{whoLabel(item)}</span><span>{item.verdict}</span></span>
                        <span className="rb-feed-excerpt">{item.q_user_problem}</span>
                    </button>)}
                </div>
            </section>
            <p className="rb-sr" aria-live="polite">当前查看：{current.title}</p>
        </div>
    );
}