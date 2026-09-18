// LLM 统一入口：Vercel AI SDK + DeepSeek 兼容 provider（DeepSeek 官方 API，OpenAI 兼容端点）。
// 只暴露「结构化输出」一种调用：给 zod schema，拿回对象；失败自动重试一次、再换兜底模型；
// 严格模式解析失败时退回宽松解析（从文本里抠 JSON 再 safeParse），DeepSeek 偶尔会在 JSON 外多说一句。
// 每次调用的 token 与费用记到当前任务上下文（TaskContext），任务页与费用页能看到。
import { createDeepSeek, type DeepSeekProvider } from '@ai-sdk/deepseek';
import { Inject, Injectable } from '@nestjs/common';
import { generateObject, NoObjectGeneratedError } from 'ai';
import type { z } from 'zod';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { TaskContext } from '../tasks/task-context';

export type LlmUsage = { model: string; tokens_in: number; tokens_out: number; cost_usd: number; ms: number };
export type LlmResult<T> = { value: T; usage: LlmUsage };
export type LlmPrice = { in_per_1m: number; out_per_1m: number };
/** thinking：DeepSeek 的推理模式。打标 / 归并这种分类任务关掉（省一半 token，输出不会被思考挤爆）；复盘 / 简报开着。 */
export type LlmOpts = { maxOutputTokens?: number; temperature?: number; task?: string; thinking?: boolean };

export interface LlmApi {
  object<T>(schema: z.ZodType<T>, system: string, user: string, opts?: LlmOpts): Promise<LlmResult<T>>;
}

/** 从文本里抠出 JSON 对象；输出被截断时退而求其次：砍到最后一个完整元素后补上 ]}（只对 {"items":[...]} 这种形状有效）。 */
export function extractJson(text: string): unknown {
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error('输出里没有 JSON 对象');
  const body = text.slice(s, e + 1);
  try { return JSON.parse(body); } catch (err) {
    // 截断兜底：从后往前找 "}"，尝试把它之前的内容当成完整的元素列表
    let k = body.lastIndexOf('}', body.length - 2);
    for (let i = 0; i < 40 && k > 0; i++) {
      try { return JSON.parse(body.slice(0, k + 1) + ']}'); } catch { /* 再往前砍 */ }
      k = body.lastIndexOf('}', k - 1);
    }
    throw err;
  }
}

@Injectable()
export class LlmService implements LlmApi {
  private provider?: DeepSeekProvider;
  price: LlmPrice = { in_per_1m: 0.15, out_per_1m: 0.6 };
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig, private readonly ctx: TaskContext) {}

  get ready(): boolean { return Boolean(this.cfg.MEDO_RADAR_LLM_API_KEY); }
  private model(id: string) {
    if (!this.cfg.MEDO_RADAR_LLM_API_KEY) throw new Error('缺 MEDO_RADAR_LLM_API_KEY');
    this.provider ??= createDeepSeek({ apiKey: this.cfg.MEDO_RADAR_LLM_API_KEY, baseURL: this.cfg.MEDO_RADAR_LLM_ENDPOINT });
    return this.provider(id);
  }
  cost(tokensIn: number, tokensOut: number): number {
    return Math.round(((tokensIn * this.price.in_per_1m + tokensOut * this.price.out_per_1m) / 1e6) * 1e5) / 1e5;
  }

  async object<T>(schema: z.ZodType<T>, system: string, user: string, opts: LlmOpts = {}): Promise<LlmResult<T>> {
    const main = this.cfg.MEDO_RADAR_LLM_MODEL;
    const models = [main, main, this.cfg.MEDO_RADAR_LLM_FALLBACK_MODEL || main];
    let lastErr: unknown;
    for (const id of models) {
      const t0 = Date.now();
      try {
        const r = await generateObject({ model: this.model(id), schema, system, prompt: user, temperature: opts.temperature ?? 0.1, maxOutputTokens: opts.maxOutputTokens ?? 8000, maxRetries: 0, abortSignal: AbortSignal.timeout(300_000),
          providerOptions: opts.thinking ? {} : { deepseek: { thinking: { type: 'disabled' } } } });
        return { value: r.object, usage: this.record(id, r.usage.inputTokens ?? 0, r.usage.outputTokens ?? 0, t0, opts.task) };
      } catch (e) {
        lastErr = e;
        // 模型给了文本但不合 schema：宽松解析
        if (NoObjectGeneratedError.isInstance(e) && e.text) {
          try {
            const parsed = schema.safeParse(extractJson(e.text));
            if (parsed.success) return { value: parsed.data, usage: this.record(id, e.usage?.inputTokens ?? 0, e.usage?.outputTokens ?? 0, t0, opts.task) };
            lastErr = new Error(`输出不合 schema: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
          } catch (e2) { lastErr = e2; }
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private record(model: string, tokensIn: number, tokensOut: number, t0: number, task?: string): LlmUsage {
    const u = { model, tokens_in: tokensIn, tokens_out: tokensOut, cost_usd: this.cost(tokensIn, tokensOut), ms: Date.now() - t0 };
    this.ctx.addLlm(u, task);
    return u;
  }
}
