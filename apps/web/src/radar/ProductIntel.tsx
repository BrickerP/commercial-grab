import { FEEDBACK_ACCOUNTS_LABEL, FEEDBACK_ACCOUNTS_SCOPE_NOTE, type Suggestion } from '@medo-radar/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, ChevronLeft, ChevronRight } from 'kubai-icons-react/line';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { trackName } from '../lib/format';
import { createWheelGuard, springSamples, type SpringOptions } from './gestureEngine';
import { hostOf } from './shared';

// 旧版情报工作区只在显式选择 signals/topics/market/ads 时加载，默认卡组不携带其代码。
const IntelLibrary = lazy(() => import('../pages/Intel').then((m) => ({ default: m.Intel })));

function SuggestionEvidence({ item }: { item: Suggestion }) {
    const detail = useQuery({ queryKey: ['radar-suggestion', item.suggestion_id], queryFn: () => api.suggestion(item.suggestion_id), staleTime: 5 * 60_000 });
    const evidence = detail.data?.evidence ?? [];
    return (
        <div className="rw-intel-evidence">
            <div className="rw-intel-evidence-body">
                <p className="rw-intel-detail-kicker">对应的线上真实建议 · {item.status} · {item.change_type}</p>
                <p className="rw-intel-detail-title">{item.title}</p>
                <div className="rw-intel-tags">
                    <span title={FEEDBACK_ACCOUNTS_SCOPE_NOTE}>{FEEDBACK_ACCOUNTS_LABEL} {item.feedback_accounts}</span>
                    {item.single_case && <span>单一案例</span>}
                    <span>Radar 判断 · {item.verdict}</span>
                    <span>{trackName(item.track)}</span>
                    <span>来源卡 {item.card_id}</span>
                    <span>证据引用 {item.evidence_ids.length}</span>
                </div>
                <p className="rw-intel-unknown"><strong>统计范围</strong>{FEEDBACK_ACCOUNTS_SCOPE_NOTE}；只统计本条引用证据中平台可识别的用户自述账号。</p>
                <div className="rw-intel-detail-block"><h4>用户证据</h4><p>{item.q_evidence}</p></div>
                <div className="rw-intel-detail-block"><h4>建议怎么改</h4><p>{item.q_change}</p></div>
                <div className="rw-intel-detail-block"><h4>现状核查</h4><p>{item.q_current}</p></div>
                <div className="rw-intel-detail-block"><h4>怎样算有效</h4><p>{item.q_acceptance}</p></div>
                {detail.isLoading && <div className="rw-loading-lines" aria-label="正在读取公开原文"><i /><i /><i /></div>}
                {detail.error && <p className="rw-inline-error" role="alert">公开原文暂时无法读取：{String((detail.error as Error).message ?? detail.error)}</p>}
                <div className="rw-intel-detail-block"><h4>公开原文</h4>
                    {evidence.length > 0 ? <ul className="rw-intel-sources">{evidence.map((e, i) => <li key={e.id || i}>
                        <a href={e.url} target="_blank" rel="noreferrer"><span>{e.source_label || e.platform || hostOf(e.url)}</span><strong>{e.title || hostOf(e.url)}</strong><ArrowUpRight size={14} aria-hidden="true" /></a>
                    </li>)}</ul> : !detail.isLoading && !detail.error ? <p>当前没有可展示的公开原文链接。</p> : null}
                </div>
                <p className="rw-intel-unknown"><strong>尚待核实</strong>{item.q_unknown}</p>
            </div>
        </div>
    );
}

function SuggestionCard({ item, index }: { item: Suggestion; index: number }) {
    return (
        <article className="rw-intel-card" aria-labelledby={'rw-intel-title-' + index}>
            <div className="rw-intel-topline">
                <p className="rw-intel-eyebrow"><span className="rw-intel-dot" aria-hidden="true" />产品建议<span className="rw-intel-sep" aria-hidden="true">·</span>{trackName(item.track)}<span className="rw-intel-sep" aria-hidden="true">·</span>{item.change_type}</p>
                <span className="rw-intel-meta" title={FEEDBACK_ACCOUNTS_SCOPE_NOTE}><i aria-hidden="true" />{FEEDBACK_ACCOUNTS_LABEL} {item.feedback_accounts}{item.single_case ? ' · 单一案例' : ''}</span>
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

type Dir = 1 | -1;
type CommitAnimation = { id: number; kind: 'commit'; toIndex: number; dir: Dir; source: string; outgoing: Animation; incoming: Animation };
type CancelAnimation = { id: number; kind: 'cancel'; outgoing: Animation | null; incoming: Animation | null };
type ActiveAnimation = CommitAnimation | CancelAnimation;
type PendingCommit = { dir: Dir; toIndex: number; source: string; fromOffset?: number; velocity?: number };
type DragState = { pointerId: number; pointerType: string; index: number; startX: number; startY: number; lastX: number; lastTime: number; vx: number; locked: boolean; rawDx: number; offset: number; dir: Dir; neighbor: number | null; width: number };

/** 真实待评审建议的单卡流体浏览器：跟手拖动 + 速度弹簧；滚轮一次连续手势最多提交一张。 */
export function ProductIntel() {
    const [sp] = useSearchParams();
    const legacy = sp.get('view');
    const isLegacy = Boolean(legacy && ['signals', 'topics', 'market', 'ads'].includes(legacy));
    const query = useQuery({ queryKey: ['radar-intel-suggestions'], queryFn: () => api.suggestions({ status: '待评审', limit: 50 }), enabled: !isLegacy, staleTime: 60_000 });
    const items = [...(query.data?.items ?? [])].sort((a, b) => Number(b.status === '待评审') - Number(a.status === '待评审')
        || Number(a.single_case) - Number(b.single_case) || b.feedback_accounts - a.feedback_accounts || b.updated_at.localeCompare(a.updated_at));
    const count = items.length;
    const [index, setIndex] = useState(0);
    const activeIndex = Math.max(0, Math.min(count - 1, index));
    const [ghostIndex, setGhostIndex] = useState<number | null>(null);
    const ghostIndexRef = useRef<number | null>(null);
    ghostIndexRef.current = ghostIndex;
    const indexRef = useRef(0);
    indexRef.current = activeIndex;
    const stageRef = useRef<HTMLDivElement>(null);
    const ghostRef = useRef<HTMLDivElement>(null);
    const viewportRef = useRef<HTMLDivElement>(null);
    const animRef = useRef<ActiveAnimation | null>(null);
    const pendingRef = useRef<PendingCommit | null>(null);
    const queuedRef = useRef<{ dir: Dir; source: string } | null>(null);
    const dragRef = useRef<DragState | null>(null);
    const tokenRef = useRef(0);
    const guardRef = useRef(createWheelGuard());

    function prefersReduced() { return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches); }
    function clearMotionStyles() {
        const stage = stageRef.current; const ghost = ghostRef.current; const viewport = viewportRef.current;
        if (stage) { stage.style.transform = ''; stage.style.opacity = ''; stage.style.zIndex = ''; }
        if (ghost) { ghost.style.transform = ''; ghost.style.opacity = ''; ghost.style.zIndex = ''; }
        if (viewport) viewport.style.height = '';
    }
    function stopAnimations(active: ActiveAnimation | null) {
        try { if (active?.kind === 'commit') { active.outgoing.cancel(); active.incoming.cancel(); } else if (active) { active.outgoing?.cancel(); active.incoming?.cancel(); } } catch { /* 已停稳的 Animation.cancel() 是幂等空操作 */ }
    }
    function applyCommitted(next: number) {
        indexRef.current = next;
        flushSync(() => { setIndex(next); setGhostIndex(null); });
        const queued = queuedRef.current; queuedRef.current = null;
        if (queued) setTimeout(() => requestStep(queued.dir, { source: queued.source }), 0);
    }
    function finishAnimation(id: number, immediate: boolean) {
        const active = animRef.current; if (!active || active.id !== id) return;
        animRef.current = null;
        if (immediate) queuedRef.current = null;
        stopAnimations(active);
        clearMotionStyles();
        if (active.kind === 'commit') applyCommitted(active.toIndex);
        else {
            flushSync(() => setGhostIndex(null));
            const queued = queuedRef.current; queuedRef.current = null;
            if (queued && !immediate) setTimeout(() => requestStep(queued.dir, { source: queued.source }), 0);
        }
    }
    function framesFor(opts: SpringOptions & { fadeOut?: boolean }) {
        const result = springSamples(opts);
        const span = opts.to - opts.from;
        const frames: Keyframe[] = result.samples.map((sample) => {
            const p = span === 0 ? 1 : Math.max(0, Math.min(1.2, (sample.value - opts.from) / span));
            const fade = opts.fadeOut ? (p < .62 ? 1 : Math.max(.02, 1 - (p - .62) / .38 * .98)) : 1;
            return { offset: Math.max(0, Math.min(1, sample.t / result.duration)), opacity: fade, transform: 'translate3d(' + sample.value.toFixed(2) + 'px,0,0)' };
        });
        if (frames.length) frames[frames.length - 1].opacity = opts.fadeOut ? .02 : 1;
        return { frames, duration: Math.max(1, result.duration * 1000) };
    }
    function animateSpring(el: HTMLElement | null, opts: SpringOptions & { fadeOut?: boolean }): Animation | null {
        if (!el || prefersReduced() || typeof el.animate !== 'function') return null;
        const { frames, duration } = framesFor(opts);
        return el.animate(frames, { duration, easing: 'linear', fill: 'both' });
    }
    function startCommit(dir: Dir, toIndex: number, opts: { source: string; fromOffset?: number; velocity?: number }) {
        const viewport = viewportRef.current; const stage = stageRef.current; const ghost = ghostRef.current;
        if (!viewport || !stage || !ghost || ghostIndexRef.current !== toIndex) {
            pendingRef.current = { dir, toIndex, ...opts };
            setGhostIndex(toIndex);
            return;
        }
        const width = viewport.clientWidth || 760;
        const dragMode = typeof opts.fromOffset === 'number';
        // 动画期间预留两张卡较高的高度：较矮的新卡不会提前把仍在退场的旧卡截断；静止后恢复自然高度。
        viewport.style.height = Math.max(stage.offsetHeight, ghost.offsetHeight) + 'px';
        stage.style.zIndex = '2'; ghost.style.zIndex = '1';
        const fallback = dir > 0 ? -width * 1.55 : width * 1.55;
        const velocity = typeof opts.velocity === 'number' ? opts.velocity : fallback;
        const outFrom = dragMode ? opts.fromOffset as number : 0;
        const outTo = dir > 0 ? -width * 1.04 : width * 1.04;
        const inFrom = dragMode ? outFrom + (dir > 0 ? width : -width) : (dir > 0 ? width : -width);
        const outgoing = animateSpring(stage, { from: outFrom, to: outTo, velocity, fadeOut: true });
        const incoming = animateSpring(ghost, { from: inFrom, to: 0, velocity, fadeOut: false });
        if (!outgoing || !incoming) { clearMotionStyles(); applyCommitted(toIndex); return; }
        const id = ++tokenRef.current;
        animRef.current = { id, kind: 'commit', toIndex, dir, source: opts.source, outgoing, incoming };
        Promise.all([outgoing.finished.catch(() => undefined), incoming.finished.catch(() => undefined)]).then(() => finishAnimation(id, false));
    }
    function requestStep(dir: Dir, opts: { source?: string } = {}) {
        const target = indexRef.current + dir;
        if (target < 0 || target >= count) return false;
        if (animRef.current) {
            if (animRef.current.kind === 'commit' && animRef.current.toIndex === target) return false;
            queuedRef.current = { dir, source: opts.source ?? 'queued' };
            return true;
        }
        pendingRef.current = { dir, toIndex: target, source: opts.source ?? 'button' };
        setGhostIndex(target);
        return true;
    }
    function jumpTo(target: number) {
        if (animRef.current) finishAnimation(animRef.current.id, true);
        const next = Math.max(0, Math.min(count - 1, target));
        if (next === indexRef.current) return;
        clearMotionStyles(); pendingRef.current = null; queuedRef.current = null;
        applyCommitted(next);
    }
    function applyDragVisual() {
        const d = dragRef.current; const stage = stageRef.current; const ghost = ghostRef.current; const viewport = viewportRef.current;
        if (!d?.locked || !stage || !viewport) return;
        const width = viewport.clientWidth || d.width || 760;
        const progress = Math.min(1, Math.abs(d.offset) / width);
        stage.style.transform = 'translate3d(' + d.offset.toFixed(2) + 'px,0,0) rotate(' + (d.offset / width * (d.pointerType === 'mouse' ? 1.25 : .7)).toFixed(3) + 'deg) scale(' + (1 - progress * .016).toFixed(4) + ')';
        if (ghost && d.neighbor !== null && ghostIndexRef.current === d.neighbor) ghost.style.transform = 'translate3d(' + (d.offset + d.dir * width).toFixed(2) + 'px,0,0)';
    }
    useLayoutEffect(() => {
        if (ghostIndex === null || isLegacy) return;
        const pending = pendingRef.current;
        if (pending) { pendingRef.current = null; startCommit(pending.dir, pending.toIndex, { source: pending.source, fromOffset: pending.fromOffset, velocity: pending.velocity }); }
        else if (dragRef.current?.locked) applyDragVisual();
    }, [ghostIndex, isLegacy]);
    useEffect(() => {
        if (isLegacy) return;
        // 只在卡组数据或视图切换时重置；翻页本身绝不能清掉尾流锁，否则惯性事件会被当成新手势再次提交。
        guardRef.current.reset();
    }, [count, isLegacy]);
    useEffect(() => {
        if (count > 0 && index > count - 1) { indexRef.current = count - 1; setIndex(count - 1); setGhostIndex(null); }
    }, [count, index]);
    useEffect(() => {
        if (isLegacy || count < 2) return;
        const viewport = viewportRef.current; if (!viewport) return;
        const guard = guardRef.current;
        function onWheel(event: WheelEvent) {
            const result = guard.push(event, performance.now());
            if (result.preventDefault) event.preventDefault();
            if (result.action === 'commit' && result.direction !== 0) requestStep(result.direction, { source: 'wheel' });
        }
        viewport.addEventListener('wheel', onWheel, { passive: false });
        return () => viewport.removeEventListener('wheel', onWheel);
    }, [count, isLegacy]);
    useEffect(() => {
        if (isLegacy || count < 2) return;
        function onKey(e: KeyboardEvent) {
            if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
            const target = e.target as HTMLElement | null;
            if (target?.closest('.radar-topbar, input, textarea, select, [contenteditable="true"]')) return;
            if (e.key === 'ArrowLeft') { e.preventDefault(); requestStep(-1, { source: 'keyboard' }); }
            else if (e.key === 'ArrowRight') { e.preventDefault(); requestStep(1, { source: 'keyboard' }); }
            else if (e.key === 'Home') { e.preventDefault(); jumpTo(0); }
            else if (e.key === 'End') { e.preventDefault(); jumpTo(count - 1); }
        }
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [count, isLegacy]);
    if (isLegacy) return <Suspense fallback={<div className="rw-intel-state"><div className="rw-loading-lines" aria-label="正在加载旧版情报工作区"><i /><i /><i /></div></div>}><IntelLibrary /></Suspense>;
    if (query.isLoading) return <div className="rw-intel-state"><div className="rw-loading-lines" aria-label="正在读取待评审的产品建议"><i /><i /><i /><i /></div></div>;
    if (query.error) return <div className="rw-intel-state"><div className="rw-error" role="alert">产品建议读取失败：{String((query.error as Error).message ?? query.error)}<button type="button" onClick={() => void query.refetch()}>重试</button></div></div>;
    if (!count) return <div className="rw-intel-state"><div className="rw-empty"><strong>暂无待评审的产品建议</strong></div></div>;
    const current = items[activeIndex];
    function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
        if (count < 2 || (e.pointerType === 'mouse' && e.button !== 0) || dragRef.current) return;
        if ((e.target as HTMLElement).closest('a, button, input, textarea, select')) return;
        if (animRef.current) finishAnimation(animRef.current.id, true);
        guardRef.current.reset();
        dragRef.current = { pointerId: e.pointerId, pointerType: e.pointerType, index: indexRef.current, startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastTime: performance.now(), vx: 0, locked: false, rawDx: 0, offset: 0, dir: 1, neighbor: null, width: viewportRef.current?.clientWidth || 760 };
    }
    function onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
        const d = dragRef.current; if (!d || d.pointerId !== e.pointerId) return;
        const dx = e.clientX - d.startX; const dy = e.clientY - d.startY;
        if (!d.locked) {
            if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
            if (Math.abs(dx) <= Math.abs(dy) * 1.05) { dragRef.current = null; return; }
            d.locked = true;
            try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 仍可用按钮或键盘切换 */ }
        }
        if (e.cancelable) e.preventDefault();
        const now = performance.now(); const dt = now - d.lastTime;
        if (dt > 0) { const instant = (e.clientX - d.lastX) / dt; d.vx = d.vx === 0 ? instant : d.vx * .25 + instant * .75; d.lastX = e.clientX; d.lastTime = now; }
        const dir: Dir = dx < 0 ? 1 : -1; const neighbor = d.index + dir; const valid = neighbor >= 0 && neighbor < count;
        d.dir = dir; d.rawDx = dx; d.neighbor = valid ? neighbor : null; d.offset = dx * (valid ? 1 : .22); d.width = viewportRef.current?.clientWidth || d.width;
        applyDragVisual();
        if (ghostIndexRef.current !== d.neighbor) setGhostIndex(d.neighbor);
    }
    function animateCancel(d: DragState, velocity: number) {
        const stage = stageRef.current; const ghost = ghostRef.current;
        const width = d.width || viewportRef.current?.clientWidth || 760;
        const outgoing = animateSpring(stage, { from: d.offset, to: 0, velocity, fadeOut: false });
        const retreat = d.neighbor !== null && ghostIndexRef.current === d.neighbor ? animateSpring(ghost, { from: d.offset + d.dir * width, to: d.dir * width, velocity, fadeOut: false }) : null;
        if (!outgoing) { clearMotionStyles(); setGhostIndex(null); return; }
        const id = ++tokenRef.current;
        animRef.current = { id, kind: 'cancel', outgoing, incoming: retreat };
        Promise.all([outgoing.finished.catch(() => undefined), retreat ? retreat.finished.catch(() => undefined) : Promise.resolve()]).then(() => finishAnimation(id, false));
    }
    function finishDrag(e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) {
        const d = dragRef.current; if (!d || d.pointerId !== e.pointerId) return;
        dragRef.current = null;
        if (!d.locked) return;
        const velocity = performance.now() - d.lastTime < 110 ? d.vx : 0;
        const width = d.width || e.currentTarget.clientWidth || 760; const touch = d.pointerType !== 'mouse';
        const threshold = touch ? Math.min(72, Math.max(38, width * .11)) : Math.min(104, Math.max(54, width * .14)); const flick = touch ? .24 : .38;
        const next = d.dir > 0; const target = d.index + d.dir; const valid = d.neighbor !== null && target >= 0 && target < count;
        const commit = !cancelled && valid && ((next && (d.rawDx <= -threshold || (velocity <= -flick && d.rawDx <= -20))) || (!next && (d.rawDx >= threshold || (velocity >= flick && d.rawDx >= 20))));
        if (commit) startCommit(d.dir, target, { source: 'drag', fromOffset: d.offset, velocity: velocity * 1000 });
        else animateCancel(d, velocity * 1000);
    }
    const useRail = count > 8;
    return (
        <div className="rw-intel">
            <div className="rw-deck-meta">
                <p className="rw-deck-label"><span className="rw-deck-dot" aria-hidden="true" />产品情报<span className="rw-deck-muted"><span aria-hidden="true">·</span> 真实建议</span></p>
                <p className="rw-deck-source">{count} 条待评审建议 · 按反馈账号数优先</p>
            </div>
            <div className="rw-deck-viewport" ref={viewportRef} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={(e) => finishDrag(e, false)} onPointerCancel={(e) => finishDrag(e, true)} onLostPointerCapture={(e) => { if (dragRef.current?.pointerId === e.pointerId) finishDrag(e, true); }}>
                <div className="rw-intel-stage" ref={stageRef}><SuggestionCard key={current.suggestion_id} item={current} index={activeIndex} /></div>
                <div className="rw-intel-ghost" ref={ghostRef} aria-hidden="true" style={{ display: ghostIndex === null ? 'none' : 'block' }}>{ghostIndex !== null && items[ghostIndex] && <SuggestionCard key={items[ghostIndex].suggestion_id} item={items[ghostIndex]} index={ghostIndex} />}</div>
            </div>
            <div className="rw-deck-controls">
                {useRail ? <div className="rw-deck-rail" aria-hidden="true"><span style={{ width: ((activeIndex + 1) / count * 100) + '%' }} /></div>
                    : <div className="rw-deck-pips" role="group" aria-label="切换产品建议">{items.map((item, i) => <button key={item.suggestion_id} type="button" className="rw-deck-pip" aria-label={'查看第 ' + (i + 1) + ' 条：' + item.title} title={item.title} aria-current={i === activeIndex ? 'true' : undefined} onClick={() => jumpTo(i)} />)}</div>}
                <p className="rw-deck-count" aria-hidden="true"><strong>{String(activeIndex + 1).padStart(2, '0')}</strong><span>/</span><span>{String(count).padStart(2, '0')}</span></p>
                <p className="rw-deck-hint"><span className="rw-hint-pointer">拖动卡片、触控板双指横滑或按 ← → 切换</span><span className="rw-hint-touch">左右滑动切换</span></p>
                <div className="rw-deck-arrows">
                    <button type="button" className="rw-deck-arrow" aria-label="上一条产品建议" disabled={activeIndex === 0} onClick={() => requestStep(-1, { source: 'button' })}><ChevronLeft size={18} strokeWidth={1.9} aria-hidden="true" /></button>
                    <button type="button" className="rw-deck-arrow" aria-label="下一条产品建议" disabled={activeIndex === count - 1} onClick={() => requestStep(1, { source: 'button' })}><ChevronRight size={18} strokeWidth={1.9} aria-hidden="true" /></button>
                </div>
            </div>
            <p className="rw-sr" aria-live="polite">{'第 ' + (activeIndex + 1) + ' 张，共 ' + count + ' 张：' + current.title}</p>
        </div>
    );
}
