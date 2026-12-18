// 模型网关的连接与 Key：模型请求走 HTTP/1.1 多连接；同一网关配了多个 Key 时按请求轮流使用，额度用完的 Key 暂停一段时间。
import { Logger } from '@nestjs/common';
import { Agent } from 'undici';

/**
 * Node 26 自带的 fetch（undici 8）默认和网关协商 HTTP/2。fetch 的请求体是流，undici 的 HTTP/2 客户端在同一会话还有请求在途时
 * 不发这类请求，连接池也不为它另开连接，并发的模型请求于是在一条连接上逐个执行，长思考请求在跑时后面的请求一直排队到超时
 * （2026-12-18 实测：3 个长请求在途时，6 个 2 秒就能返回的短请求等了 102～114 秒）。模型请求改走 HTTP/1.1，每个在途请求一条连接，
 * 同时打到网关的请求数仍由 LlmService 的档位信号量限制。首包与正文不另设超时：undici 默认 300 秒，会抢在调用方按任务预算设的
 * AbortSignal 之前切断长思考请求。undici 包和 @types/node 各带一份类型声明，这里转一次类型。
 */
const dispatcher = new Agent({ allowH2: false, headersTimeout: 0, bodyTimeout: 0 }) as unknown as NonNullable<RequestInit['dispatcher']>;

export const modelFetch: typeof fetch = (input, init) => fetch(input, { ...init, dispatcher });

/** 额度用完的 Key 暂停多久。额度随时可能补上，到期后用真实请求探测，仍不够时这次请求立即换下一个 Key。 */
export const KEY_PAUSE_MS = 30 * 60_000;

/** 逗号分隔的多个 Key，去掉空白和重复，保持顺序。 */
export function parseKeys(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const key of String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/** 同一网关的 Key 按请求轮流使用；额度用完的 Key 暂停 KEY_PAUSE_MS，期间不再分到请求。 */
export class KeyPool {
  private turn = 0;
  private readonly pausedUntil = new Map<number, number>();

  constructor(readonly keys: readonly string[], private readonly now: () => number = Date.now) {}

  /** 轮到的下一个没暂停、本次请求还没试过的 Key。 */
  next(tried: ReadonlySet<number>): number | undefined {
    const now = this.now();
    for (let k = 0; k < this.keys.length; k++) {
      const i = (this.turn + k) % this.keys.length;
      if (tried.has(i) || (this.pausedUntil.get(i) ?? 0) > now) continue;
      this.turn = (i + 1) % this.keys.length;
      return i;
    }
    return undefined;
  }

  /** 一次请求的第一个 Key。全部暂停时用最早到期的那个去探测，调用方拿到的是网关的真实结果。 */
  pick(): number | undefined {
    const i = this.next(new Set());
    if (i !== undefined || !this.keys.length) return i;
    let probe = 0;
    for (let j = 1; j < this.keys.length; j++) {
      if ((this.pausedUntil.get(j) ?? 0) < (this.pausedUntil.get(probe) ?? 0)) probe = j;
    }
    return probe;
  }

  /** 暂停一个 Key。返回 true 表示这次才开始暂停（之前没暂停或已到期），只在这时记日志。 */
  pause(i: number): boolean {
    const now = this.now();
    const started = (this.pausedUntil.get(i) ?? 0) <= now;
    this.pausedUntil.set(i, now + KEY_PAUSE_MS);
    return started;
  }
}

const log = new Logger('llm');

/** 网关在 Key 所属账号的本月额度用完时返回 403 insufficient_user_quota（2026-12-18 线上流水），换另一个 Key 立即可用。 */
async function quotaExhausted(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  const body = await res.clone().json().catch(() => null) as { error?: { code?: unknown } } | null;
  return body?.error?.code === 'insufficient_user_quota';
}

/**
 * 每个请求轮到一个 Key。额度用完就暂停它，同一请求立即换下一个 Key 重发，不占 LlmService 的重试次数；
 * 没有可换的 Key 时把网关的原始响应交回调用方，按鉴权错误停止。日志只写 Key 的序号。
 */
export function pooledFetch(pool: KeyPool, send: typeof fetch): typeof fetch {
  return async (input, init) => {
    let i = pool.pick();
    if (i === undefined) return send(input, init);
    const tried = new Set<number>();
    for (;;) {
      tried.add(i);
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${pool.keys[i]}`);
      const res = await send(input, { ...init, headers });
      if (!(await quotaExhausted(res))) return res;
      if (pool.pause(i)) {
        log.warn(`模型网关第 ${i + 1} 个 Key 的额度已用完，暂停 ${KEY_PAUSE_MS / 60_000} 分钟，其余 Key 继续轮流使用`);
      }
      const next = pool.next(tried);
      if (next === undefined) return res;
      i = next;
    }
  };
}
