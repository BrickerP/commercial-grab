/** 雷达产品情报手势与动效的纯数值核心，不依赖 DOM，可在浏览器与单测中复用。 */

export interface WheelLike {
    deltaX: number;
    deltaY: number;
    deltaMode: number;
    ctrlKey?: boolean;
}

export interface WheelGuardOptions {
    threshold?: number;
    axisLock?: number;
    axisRatio?: number;
    quietMs?: number;
    refractoryMs?: number;
}

export interface WheelGuardConfig extends Required<WheelGuardOptions> {
    viewportWidth?: number;
}

export interface WheelGuardSnapshot {
    phase: 'idle' | 'tracking' | 'locked';
    axis: 'horizontal' | 'vertical' | null;
    acc: number;
    ignored: number;
    commits: number;
    streamId: number;
    events: number;
    locked: boolean;
    lastAction: string;
}

export type WheelAction = 'commit' | 'charge' | 'armed' | 'absorb' | 'pass' | 'idle' | 'ignore';

export interface WheelDecision {
    action: WheelAction;
    direction: 0 | 1 | -1;
    progress: number;
    locked: boolean;
    preventDefault: boolean;
    reason?: string;
    state: WheelGuardSnapshot;
}

export interface WheelGuard {
    push(event: WheelLike, now: number): WheelDecision;
    reset(): void;
    snapshot(): WheelGuardSnapshot;
    config: WheelGuardConfig;
}

const WHEEL_DEFAULTS: WheelGuardConfig = { threshold: 42, axisLock: 5, axisRatio: 1.2, quietMs: 300, refractoryMs: 420, viewportWidth: 800 };

/**
 * 一次连续 wheel 事件流最多提交一次方向。提交后的惯性尾流只吸收、不累计、不排队；
 * 只有真正静默 quietMs 才开启新流。距上次提交不足 refractoryMs 时允许蓄力但暂不提交，
 * 这样蓄意的快速第二滑不会被吞掉，同时单次长滑的衰减尾流不会触发第二次翻页。
 */
export function createWheelGuard(options: WheelGuardOptions = {}): WheelGuard {
    const config: WheelGuardConfig = { ...WHEEL_DEFAULTS, ...options };
    let phase: WheelGuardSnapshot['phase'] = 'idle';
    let axis: WheelGuardSnapshot['axis'] = null;
    let acc = 0;
    let preX = 0;
    let preY = 0;
    let lastEventAt = 0;
    let commitAt = -Infinity;
    let allowedAt = -Infinity;
    let ignored = 0;
    let commits = 0;
    let streamId = 0;
    let events = 0;
    let lastAction = 'reset';

    function snapshot(): WheelGuardSnapshot {
        return { phase, axis, acc, ignored, commits, streamId, events, locked: phase === 'locked', lastAction };
    }
    function decision(action: WheelAction, extra: Partial<WheelDecision> = {}): WheelDecision {
        const preventDefault = action === 'commit' || action === 'charge' || action === 'absorb' || action === 'armed';
        return { action, direction: 0, progress: 0, locked: phase === 'locked', preventDefault, state: snapshot(), ...extra };
    }
    function reset() {
        phase = 'idle'; axis = null; acc = 0; preX = 0; preY = 0; lastEventAt = 0; commitAt = -Infinity; allowedAt = -Infinity; ignored = 0; commits = 0; streamId = 0; events = 0; lastAction = 'reset';
    }
    function startStream(now: number) {
        phase = 'tracking'; axis = null; acc = 0; preX = 0; preY = 0; streamId += 1; lastEventAt = now;
    }
    function push(event: WheelLike, now: number): WheelDecision {
        if (!event || typeof event !== 'object') throw new TypeError('wheel event is required');
        if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('now must be a finite number');
        if (event.ctrlKey) { lastAction = 'pinch'; return decision('ignore', { reason: 'pinch' }); }
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? config.viewportWidth || 800 : 1;
        const dx = Number(event.deltaX || 0) * unit;
        const dy = Number(event.deltaY || 0) * unit;
        if (dx === 0 && dy === 0) { lastAction = 'zero'; return decision('ignore', { reason: 'zero' }); }
        // 纵向或斜向以纵向为主：交还页面滚动，不进入横向手势流。
        if (Math.abs(dx) < 1 || Math.abs(dx) < Math.abs(dy) * 1.12) {
            if (phase === 'tracking' && axis === null) { axis = 'vertical'; lastEventAt = now; }
            lastAction = 'pass'; return decision('pass', { reason: 'vertical' });
        }
        if (phase === 'locked') {
            if (now - lastEventAt >= config.quietMs) startStream(now);
            else { lastEventAt = now; ignored += 1; events += 1; lastAction = 'absorb'; return decision('absorb', { reason: 'tail' }); }
        } else if (phase === 'idle' || now - lastEventAt >= config.quietMs) {
            startStream(now);
        }
        events += 1; lastEventAt = now;
        if (axis === 'vertical') { lastAction = 'pass'; return decision('pass', { reason: 'vertical' }); }
        if (axis === null) {
            preX += dx; preY += dy;
            if (Math.max(Math.abs(preX), Math.abs(preY)) < config.axisLock) { lastAction = 'idle'; return decision('idle'); }
            if (Math.abs(preX) <= Math.abs(preY) * config.axisRatio) { axis = 'vertical'; lastAction = 'pass'; return decision('pass', { reason: 'vertical' }); }
            axis = 'horizontal'; acc = preX;
        } else acc += dx;
        if (Math.abs(acc) >= config.threshold) {
            if (now < allowedAt) { lastAction = 'armed'; return decision('armed', { progress: 1 }); }
            const direction: 1 | -1 = acc > 0 ? 1 : -1;
            phase = 'locked'; commitAt = now; allowedAt = now + config.refractoryMs; commits += 1; acc = 0; lastAction = 'commit';
            return decision('commit', { direction });
        }
        lastAction = 'charge';
        return decision('charge', { progress: Math.abs(acc) / config.threshold });
    }
    return { push, reset, snapshot, config };
}

export interface SpringOptions {
    from: number;
    to: number;
    velocity?: number;
    stiffness?: number;
    damping?: number;
    mass?: number;
    maxTime?: number;
    positionEpsilon?: number;
    velocityEpsilon?: number;
}

export interface SpringResult {
    samples: { t: number; value: number }[];
    duration: number;
}

/**
 * 半隐式欧拉积分固定 120Hz 子步。默认略欠阻尼：位置约 0.52s 停稳、最大过冲不到 0.5px；
 * 拖动松手时初速度直接进入同一模型，因此不会出现松手后突然换速度的“硬切”。
 */
export function springSamples(input: SpringOptions): SpringResult {
    const stiffness = input.stiffness ?? 230;
    const damping = input.damping ?? 26.5;
    const mass = input.mass ?? 1;
    const maxTime = input.maxTime ?? 1.6;
    const positionEpsilon = input.positionEpsilon ?? 0.5;
    const velocityEpsilon = input.velocityEpsilon ?? 2;
    let x = input.from; let v = input.velocity ?? 0; const target = input.to; let t = 0;
    const dt = 1 / 120;
    const samples = [{ t: 0, value: x }];
    for (let i = 0; i < maxTime * 120; i += 1) {
        const a = (-stiffness * (x - target) - damping * v) / mass;
        v += a * dt; x += v * dt; t += dt;
        samples.push({ t, value: x });
        if (Math.abs(v) < velocityEpsilon && Math.abs(x - target) < positionEpsilon) break;
    }
    if (samples[samples.length - 1].value !== target) samples.push({ t: t + dt, value: target });
    return { samples, duration: samples[samples.length - 1].t };
}
