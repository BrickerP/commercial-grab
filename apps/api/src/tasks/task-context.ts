// 任务上下文：用 AsyncLocalStorage 把「当前在跑哪个任务」带到任意深度的调用里，
// LLM 调用与采集记账不用层层传 runId。没有任务上下文时（比如单元测试直接调服务）静默忽略。
import { Injectable } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { LlmCall } from '../llm/llm.service';

/**
 * cost_usd 是任务总花费（模型 + 采集）；llm_cost_usd 只算模型，按每次调用自己记的费用累加（不收费的服务商记 0），usage 表的 llm 行用它。
 * afterUsage：任务把模型费记进 usage 之后才执行的收尾（放掉打标先占的预算），见 TaskContext.releaseAfterUsage。
 */
export type RunState = { runId: string; kind: string; tokens_in: number; cached_in: number; tokens_out: number; cost_usd: number; llm_cost_usd: number; llm_calls: number; calls: LlmCall[]; afterUsage: (() => void)[] };

/** 任务级汇总的初始值，tasks.service 与测试共用，避免漏字段。 */
export function newRunState(runId: string, kind: string): RunState {
  return { runId, kind, tokens_in: 0, cached_in: 0, tokens_out: 0, cost_usd: 0, llm_cost_usd: 0, llm_calls: 0, calls: [], afterUsage: [] };
}

@Injectable()
export class TaskContext {
  private readonly als = new AsyncLocalStorage<RunState>();
  run<T>(state: RunState, fn: () => Promise<T>): Promise<T> { return this.als.run(state, fn); }
  current(): RunState | undefined { return this.als.getStore(); }
  /**
   * 记一次 LLM 调用。成功与失败都记（失败也花了 token），但只有成功的计入 llm_calls 与任务费用汇总，
   * 否则重试一次会让「调用次数」和费用凭空翻倍。
   */
  addCall(call: LlmCall): void {
    const s = this.als.getStore();
    if (!s) return;
    s.calls.push(call);
    if (call.outcome === 'error') return;
    s.tokens_in += call.tokens_in; s.cached_in += call.cached_in; s.tokens_out += call.tokens_out; s.cost_usd += call.cost_usd; s.llm_cost_usd += call.cost_usd; s.llm_calls++;
  }
  addCost(usd: number): void { const s = this.als.getStore(); if (s) s.cost_usd += usd; }
  /**
   * 打标先占的预算要等模型费记进 usage 再放：模型费在任务结束时才按任务记一行 usage，提前放掉，并发的采集会有一段既看不到占位、也查不到这笔费用的空档。
   * 在任务里调用时交给任务收尾（TasksService 记完 usage 后执行）；不在任务里（测试直接调服务）就马上放，这时也没有任务级记账要等。
   */
  releaseAfterUsage(release: () => void): void {
    const s = this.als.getStore();
    if (s) s.afterUsage.push(release); else release();
  }
}
