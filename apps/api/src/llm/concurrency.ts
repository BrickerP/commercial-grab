// 按模型档位的进程内并发信号量：限制同一时刻打到上游网关的并发调用数，避免多条流水线同时触发 429 / 503。
// 所有业务调用共享 fast / heavy 两个槽位池，默认快档 4、重活档 2；上限可按策略动态调整（收缩时只影响后续排队，不强杀在途）。
import type { ModelTier } from '@medo-radar/shared';

export const DEFAULT_TIER_CONCURRENCY: Record<ModelTier, number> = { fast: 4, heavy: 2 };

export class TierSemaphore {
  private active = 0;
  private queue: (() => void)[] = [];
  constructor(private limit: number) {
    this.limit = Math.max(1, Math.trunc(limit));
  }

  get currentLimit(): number { return this.limit; }
  get inFlight(): number { return this.active; }
  get waiting(): number { return this.queue.length; }

  /** 动态调整并发上限：调大时立刻唤醒排队中的调用；调小时在途调用正常收尾，新调用按新上限排。 */
  setLimit(next: number): void {
    const n = Math.max(1, Math.trunc(next));
    this.limit = n;
    this.drain();
  }

  private drain(): void {
    while (this.active < this.limit && this.queue.length) {
      this.active++;
      const wake = this.queue.shift()!;
      wake();
    }
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.active < this.limit) {
      this.active++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => {
          const pos = this.queue.indexOf(wake);
          if (pos < 0) return;
          this.queue.splice(pos, 1);
          reject(signal?.reason);
        };
        this.queue.push(wake);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    }
    try {
      signal?.throwIfAborted();
      return await fn();
    } finally {
      this.active--;
      this.drain();
    }
  }
}

export class TierConcurrencyLimiter {
  private readonly pools: Record<ModelTier, TierSemaphore>;
  constructor(limits: Partial<Record<ModelTier, number>> = {}) {
    this.pools = {
      fast: new TierSemaphore(limits.fast ?? DEFAULT_TIER_CONCURRENCY.fast),
      heavy: new TierSemaphore(limits.heavy ?? DEFAULT_TIER_CONCURRENCY.heavy),
    };
  }

  setLimits(limits: Partial<Record<ModelTier, number>>): void {
    if (limits.fast && Number.isFinite(limits.fast)) this.pools.fast.setLimit(limits.fast);
    if (limits.heavy && Number.isFinite(limits.heavy)) this.pools.heavy.setLimit(limits.heavy);
  }

  stats(): Record<ModelTier, { limit: number; inFlight: number; waiting: number }> {
    return {
      fast: { limit: this.pools.fast.currentLimit, inFlight: this.pools.fast.inFlight, waiting: this.pools.fast.waiting },
      heavy: { limit: this.pools.heavy.currentLimit, inFlight: this.pools.heavy.inFlight, waiting: this.pools.heavy.waiting },
    };
  }

  run<T>(tier: ModelTier, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.pools[tier].run(fn, signal);
  }
}
