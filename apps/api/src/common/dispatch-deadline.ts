/** 在发请求之前耗尽了本轮的时间。不能把它算成一次供应商调用或业务否决。 */
export class DispatchDeadline extends Error {
  constructor(readonly readyAt = 0) {
    super(readyAt ? '模型冷却超过本次派发时限' : '已到本次派发时限');
    this.name = 'DispatchDeadline';
  }
}

export function timeLeft(deadline: number | undefined, now = Date.now(), readyAt = 0) {
  if (deadline === undefined) return Infinity;
  const left = Math.floor(deadline - now);
  if (!(left > 0) || readyAt >= deadline) throw new DispatchDeadline(readyAt);
  return left;
}
