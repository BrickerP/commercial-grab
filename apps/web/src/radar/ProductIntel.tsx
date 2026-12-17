import type { Suggestion } from '@medo-radar/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, ChevronLeft, ChevronRight } from 'kubai-icons-react/line';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Intel as IntelLibrary } from '../pages/Intel';
import { api } from '../lib/api';
import { hostOf } from './shared';
import { trackName } from '../lib/format';

function SuggestionEvidence({ item }: { item: Suggestion }) {
    const [open, setOpen] = useState(false);
    const detail = useQuery({ queryKey: ['radar-suggestion', item.suggestion_id], queryFn: () => api.suggestion(item.suggestion_id), enabled: open, staleTime: 60_000 });
    const evidence = detail.data?.evidence ?? [];
    return (
        <details className="rw-intel-evidence" onToggle={(e) => setOpen(e.currentTarget.open)}>
            <summary>
                <span className="rw-intel-evidence-label"><span className="rw-evidence-caret" aria-hidden="true">›</span>查看依据与未知项</span>
                <small>Radar 原始建议 · {item.evidence_ids.length} 条证据引用</small>
            </summary>
            {open && <div className="rw-intel-evidence-body">
                <p className="rw-intel-detail-kicker">对应的线上真实建议 · {item.status} · {item.change_type}</p>
                <p className="rw-intel-detail-title">{item.title}</p>
                <div className="rw-intel-tags">
                    <span>{item.single_case ? '单一案例' : item.independent_users + ' 名独立用户'}</span>
                    <span>Radar 判断 · {item.verdict}</span>
                    <span>{trackName(item.track)}</span>
                    <span>来源卡 {item.card_id}</span>
                    <span>证据引用 {item.evidence_ids.length}</span>
                </div>
                <div className="rw-intel-detail-block"><h4>用户证据</h4><p>{item.q_evidence}</p></div>
                {detail.isLoading && <div className="rw-loading-lines" aria-label="正在读取公开原文"><i /><i /><i /></div>}
                {detail.error && <p className="rw-inline-error" role="alert">公开原文暂时无法读取：{String((detail.error as Error).message ?? detail.error)}</p>}
                {detail.data && evidence.length > 0 && <div className="rw-intel-detail-block"><h4>公开原文</h4>
                    <ul className="rw-intel-sources">{evidence.map((e, i) => <li key={e.id || i}>
                        <a href={e.url} target="_blank" rel="noreferrer"><span>{e.source_label || e.platform || hostOf(e.url)}</span><strong>{e.title || hostOf(e.url)}</strong><ArrowUpRight size={14} aria-hidden="true" /></a>
                    </li>)}</ul>
                </div>}
                <div className="rw-intel-detail-block"><h4>建议怎么改</h4><p>{item.q_change}</p></div>
                <div className="rw-intel-detail-block"><h4>现状核查</h4><p>{item.q_current}</p></div>
                <div className="rw-intel-detail-block"><h4>怎样算有效</h4><p>{item.q_acceptance}</p></div>
                <p className="rw-intel-unknown"><strong>尚待核实</strong>{item.q_unknown}</p>
            </div>}
        </details>
    );
}

function SuggestionCard({ item, index }: { item: Suggestion; index: number }) {
    return (
        <article className="rw-intel-card" aria-labelledby={'rw-intel-title-' + index}>
            <div className="rw-intel-topline">
                <p className="rw-intel-eyebrow"><span className="rw-intel-dot" aria-hidden="true" />产品建议<span className="rw-intel-sep" aria-hidden="true">·</span>{trackName(item.track)}<span className="rw-intel-sep" aria-hidden="true">·</span>{item.change_type}</p>
                <span className="rw-intel-meta"><i aria-hidden="true" />{item.single_case ? '单一案例' : item.independent_users + ' 名独立用户'}</span>
            </div>
            <h2 id={'rw-intel-title-' + index} className="rw-intel-headline">{item.title}</h2>
            <p className="rw-intel-lead">{item.q_user_problem}</p>
            <div className="rw-advice-box">
                <p className="rw-advice-label"><span>建议怎么改</span><small>Radar 原始建议</small></p>
                <p className="rw-advice-text">{item.q_change}</p>
            </div>
            <SuggestionEvidence item={item} />
        </article>
    );
}

type DragState = { pointerId: number; pointerType: string; index: number; startX: number; startY: number; lastX: number; lastTime: number; vx: number; locked: boolean; rawDx: number };

/** 真实待评审建议的整页卡组。拖动只切换建议，不改评审状态。 */
export function ProductIntel() {
    const [sp] = useSearchParams();
    const legacy = sp.get('view');
    const isLegacy = Boolean(legacy && ['signals', 'topics', 'market', 'ads'].includes(legacy));
    const query = useQuery({ queryKey: ['radar-intel-suggestions'], queryFn: () => api.suggestions({ status: '待评审', limit: 50 }), enabled: !isLegacy, staleTime: 30_000 });
    const items = [...(query.data?.items ?? [])].sort((a, b) => Number(b.status === '待评审') - Number(a.status === '待评审')
        || Number(a.single_case) - Number(b.single_case) || b.independent_users - a.independent_users || b.updated_at.localeCompare(a.updated_at));
    const count = items.length;
    const [index, setIndex] = useState(0);
    const [gesture, setGesture] = useState<{ index: number; dx: number; rawDx: number } | null>(null);
    const activeIndex = Math.max(0, Math.min(count - 1, index));
    const drag = useRef<DragState | null>(null);
    const trackRef = useRef<HTMLDivElement>(null);
    const viewportRef = useRef<HTMLDivElement>(null);
    const [deckHeight, setDeckHeight] = useState<number | null>(null);
    const wheel = useRef({ acc: 0, locked: false, timer: 0 });
    useEffect(() => { if (count > 0 && index > count - 1) setIndex(count - 1); }, [count, index]);
    // 卡片按内容自然撑开，页面负责纵向滚动；视口高度跟随当前卡与依据展开状态，不再做卡内滚动截断。
    useLayoutEffect(() => {
        if (isLegacy || count === 0) { setDeckHeight(null); return; }
        const viewport = viewportRef.current;
        const wrap = viewport?.querySelector<HTMLElement>('.rw-intel-slide.is-current .rw-intel-card-wrap');
        if (!viewport || !wrap) return;
        const measure = () => {
            const styles = window.getComputedStyle(viewport);
            const chrome = parseFloat(styles.paddingTop) + parseFloat(styles.paddingBottom);
            const next = Math.ceil(wrap.getBoundingClientRect().height + chrome);
            if (next > 0) setDeckHeight(next);
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(wrap);
        window.addEventListener('resize', measure);
        return () => { observer.disconnect(); window.removeEventListener('resize', measure); };
    }, [activeIndex, count, isLegacy, query.data]);
    // 触控板双指左右滑动产生横向 wheel；锁定到惯性结束，只翻一张，不抢纵向滚动。
    useEffect(() => {
        if (isLegacy || count < 2) return;
        const viewport = viewportRef.current;
        if (!viewport) return;
        const state = wheel.current;
        const release = () => { state.locked = false; state.acc = 0; };
        const onWheel = (event: WheelEvent) => {
            const absX = Math.abs(event.deltaX); const absY = Math.abs(event.deltaY);
            if (absX < 1 || absX < absY * 1.15) return;
            event.preventDefault();
            window.clearTimeout(state.timer);
            if (state.locked) { state.timer = window.setTimeout(release, 180); return; }
            const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientWidth : 1;
            state.acc += event.deltaX * unit;
            if (Math.abs(state.acc) >= 40) {
                const direction = state.acc > 0 ? 1 : -1;
                drag.current = null; setGesture(null);
                setIndex((i) => Math.max(0, Math.min(count - 1, i + direction)));
                state.acc = 0; state.locked = true;
            }
            state.timer = window.setTimeout(release, 180);
        };
        viewport.addEventListener('wheel', onWheel, { passive: false });
        return () => { viewport.removeEventListener('wheel', onWheel); window.clearTimeout(state.timer); release(); };
    }, [count, isLegacy]);
    useEffect(() => {
        if (isLegacy) { drag.current = null; setGesture(null); }
    }, [isLegacy]);
    useEffect(() => {
        if (isLegacy || count < 2) return;
        function onKey(e: KeyboardEvent) {
            if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
            const target = e.target as HTMLElement | null;
            if (target?.closest('.radar-topbar, input, textarea, select, [contenteditable="true"]')) return;
            let next: number | null = null;
            if (e.key === 'ArrowLeft') next = activeIndex - 1;
            else if (e.key === 'ArrowRight') next = activeIndex + 1;
            else if (e.key === 'Home') next = 0;
            else if (e.key === 'End') next = count - 1;
            if (next === null) return;
            e.preventDefault();
            setIndex(Math.max(0, Math.min(count - 1, next)));
        }
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [count, activeIndex, isLegacy]);
    if (isLegacy) return <IntelLibrary />;
    if (query.isLoading) return <div className="rw-intel-state"><div className="rw-loading-lines" aria-label="正在读取待评审的产品建议"><i /><i /><i /><i /></div></div>;
    if (query.error) return <div className="rw-intel-state"><div className="rw-error" role="alert">产品建议读取失败：{String((query.error as Error).message ?? query.error)}<button type="button" onClick={() => void query.refetch()}>重试</button></div></div>;
    if (!count) return <div className="rw-intel-state"><div className="rw-empty"><strong>暂无待评审的产品建议</strong></div></div>;
    const current = items[activeIndex];
    function go(target: number) { setGesture(null); drag.current = null; setIndex(Math.max(0, Math.min(count - 1, target))); }
    function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
        if (count < 2 || (e.pointerType === 'mouse' && e.button !== 0)) return;
        const target = e.target as HTMLElement;
        if (target.closest('summary, button, a, input, textarea, select')) return;
        drag.current = { pointerId: e.pointerId, pointerType: e.pointerType, index: activeIndex, startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastTime: performance.now(), vx: 0, locked: false, rawDx: 0 };
    }
    function onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
        const d = drag.current;
        if (!d || d.pointerId !== e.pointerId) return;
        const dx = e.clientX - d.startX; const dy = e.clientY - d.startY;
        if (!d.locked) {
            if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
            if (Math.abs(dx) <= Math.abs(dy) * 1.05) { drag.current = null; return; }
            d.locked = true;
            try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 捕获失败时仍可点击箭头或键盘切换 */ }
        }
        if (e.cancelable) e.preventDefault();
        const now = performance.now(); const dt = now - d.lastTime;
        if (dt > 0) { const instant = (e.clientX - d.lastX) / dt; d.vx = d.vx === 0 ? instant : d.vx * 0.3 + instant * 0.7; d.lastX = e.clientX; d.lastTime = now; }
        d.rawDx = dx;
        const resistance = (d.index === 0 && dx > 0) || (d.index === count - 1 && dx < 0) ? 0.24 : 1;
        setGesture({ index: d.index, dx: dx * resistance, rawDx: dx });
    }
    function finishDrag(e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) {
        const d = drag.current;
        if (!d || d.pointerId !== e.pointerId) return;
        drag.current = null;
        setGesture(null);
        if (!d.locked) return;
        const velocity = performance.now() - d.lastTime < 110 ? d.vx : 0;
        const width = e.currentTarget.clientWidth || 600;
        const touch = d.pointerType !== 'mouse';
        const threshold = touch ? Math.min(84, Math.max(44, width * 0.13)) : Math.min(118, Math.max(58, width * 0.16));
        const flick = touch ? 0.28 : 0.45;
        let target = d.index;
        if (!cancelled) {
            const next = d.rawDx <= -threshold || (velocity <= -flick && d.rawDx <= -24);
            const prev = d.rawDx >= threshold || (velocity >= flick && d.rawDx >= 24);
            if (next && d.index < count - 1) target = d.index + 1;
            else if (prev && d.index > 0) target = d.index - 1;
        }
        setIndex(target);
    }
    const dragging = gesture !== null;
    const trackStyle: CSSProperties = gesture
        ? { transform: 'translate3d(calc(' + (-gesture.index * 100) + '% ' + (gesture.dx >= 0 ? '+' : '-') + ' ' + Math.abs(gesture.dx).toFixed(2) + 'px),0,0)' }
        : { transform: 'translate3d(' + (-activeIndex * 100) + '%,0,0)' };
    const useRail = count > 8;
    return (
        <div className="rw-intel">
            <div className="rw-deck-meta">
                <p className="rw-deck-label"><span className="rw-deck-dot" aria-hidden="true" />产品情报<span className="rw-deck-muted"><span aria-hidden="true">·</span> 真实建议</span></p>
                <p className="rw-deck-source">{count} 条待评审建议 · 按独立用户证据优先</p>
            </div>
            <div className="rw-deck-viewport" ref={viewportRef} style={deckHeight === null ? undefined : { height: deckHeight + 'px' }}>
                <div ref={trackRef} className={'rw-deck-track' + (dragging ? ' is-dragging' : '')} style={trackStyle}
                    onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={(e) => finishDrag(e, false)} onPointerCancel={(e) => finishDrag(e, true)} onLostPointerCapture={(e) => { if (drag.current?.pointerId === e.pointerId) finishDrag(e, true); }}>
                    {items.map((item, i) => {
                        const active = i === activeIndex;
                        let cardStyle: CSSProperties | undefined;
                        if (gesture && gesture.index === i) {
                            const viewport = trackRef.current?.parentElement?.clientWidth || 1;
                            const progress = Math.min(1, Math.abs(gesture.rawDx) / viewport);
                            const tilt = drag.current?.pointerType === 'mouse' ? 2.6 : 1.4;
                            cardStyle = { transform: 'rotate(' + (gesture.rawDx / viewport * tilt).toFixed(3) + 'deg) scale(' + (1 - progress * 0.018).toFixed(4) + ')' };
                        }
                        return <div key={item.suggestion_id} className={'rw-intel-slide' + (active ? ' is-current' : '')} role="group" aria-roledescription="幻灯片" aria-label={'第 ' + (i + 1) + ' 张，共 ' + count + ' 张：' + item.title} aria-hidden={active ? undefined : true} inert={!active}>
                            <div className="rw-intel-card-wrap" style={cardStyle}><SuggestionCard item={item} index={i} /></div>
                        </div>;
                    })}
                </div>
            </div>
            <div className="rw-deck-controls">
                {useRail ? <div className="rw-deck-rail" aria-hidden="true"><span style={{ width: ((activeIndex + 1) / count * 100) + '%' }} /></div>
                    : <div className="rw-deck-pips" role="group" aria-label="切换产品建议">{items.map((item, i) => <button key={item.suggestion_id} type="button" className="rw-deck-pip" aria-label={'查看第 ' + (i + 1) + ' 条：' + item.title} title={item.title} aria-current={i === activeIndex ? 'true' : undefined} onClick={() => go(i)} />)}</div>}
                <p className="rw-deck-count" aria-hidden="true"><strong>{String(activeIndex + 1).padStart(2, '0')}</strong><span>/</span><span>{String(count).padStart(2, '0')}</span></p>
                <p className="rw-deck-hint"><span className="rw-hint-pointer">拖动卡片、触控板双指滑动或按 ← → 切换</span><span className="rw-hint-touch">左右滑动切换</span></p>
                <div className="rw-deck-arrows">
                    <button type="button" className="rw-deck-arrow" aria-label="上一条产品建议" disabled={activeIndex === 0} onClick={() => go(activeIndex - 1)}><ChevronLeft size={18} strokeWidth={1.9} aria-hidden="true" /></button>
                    <button type="button" className="rw-deck-arrow" aria-label="下一条产品建议" disabled={activeIndex === count - 1} onClick={() => go(activeIndex + 1)}><ChevronRight size={18} strokeWidth={1.9} aria-hidden="true" /></button>
                </div>
            </div>
            <p className="rw-sr" aria-live="polite">{'第 ' + (activeIndex + 1) + ' 张，共 ' + count + ' 张：' + current.title}</p>
        </div>
    );
}
