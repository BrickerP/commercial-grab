// 任务上下文：用 AsyncLocalStorage 把「当前在跑哪个任务」带到任意深度的调用里，
// LLM 调用与采集记账不用层层传 runId。没有任务上下文时（比如单元测试直接调服务）静默忽略。
import { Injectable } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';

export type RunState = { runId: string; kind: string; tokens_in: number; tokens_out: number; cost_usd: number; llm_calls: number; notes: string[] };

@Injectable()
export class TaskContext {
  private readonly als = new AsyncLocalStorage<RunState>();
  run<T>(state: RunState, fn: () => Promise<T>): Promise<T> { return this.als.run(state, fn); }
  current(): RunState | undefined { return this.als.getStore(); }
  addLlm(u: { tokens_in: number; tokens_out: number; cost_usd: number }, task?: string): void {
    const s = this.als.getStore();
    if (!s) return;
    s.tokens_in += u.tokens_in; s.tokens_out += u.tokens_out; s.cost_usd += u.cost_usd; s.llm_calls++;
    if (task) s.notes.push(task);
  }
  addCost(usd: number): void { const s = this.als.getStore(); if (s) s.cost_usd += usd; }
}
