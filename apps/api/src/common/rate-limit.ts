// 进程内滑动窗口限流：单副本部署够用（Deployment 是 Recreate 单副本），重启清零可以接受。
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly limit: number, private readonly windowMs: number) {}

  /** 这个 key 在窗口内是否已到上限（不计数）。limit 不传用构造时的上限（按调用方各自限额时传）。 */
  blocked(key: string, now = Date.now(), limit = this.limit): boolean {
    return this.recent(key, now).length >= limit;
  }
  /** 窗口内还剩几次。 */
  remaining(key: string, now = Date.now(), limit = this.limit): number {
    return Math.max(0, limit - this.recent(key, now).length);
  }
  /** 记一次。 */
  hit(key: string, now = Date.now()): void {
    const list = this.recent(key, now);
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 10_000) this.sweep(now); // 防止被随机 key 撑爆内存
  }
  reset(key: string): void { this.hits.delete(key); }
  /** 距离能再试还要多少秒。 */
  retryAfter(key: string, now = Date.now()): number {
    const list = this.recent(key, now);
    return list.length ? Math.max(1, Math.ceil((list[0] + this.windowMs - now) / 1000)) : 0;
  }
  private recent(key: string, now: number): number[] {
    return (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
  }
  private sweep(now: number): void {
    for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.windowMs)) this.hits.delete(k);
  }
}
