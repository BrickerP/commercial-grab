// LLM 统一入口：Vercel AI SDK，只接一家模型服务（providers.ts：企业模型平台上的 DeepSeek V4.1 Flash），不设兜底。
// 只暴露「结构化输出」一种调用：给 zod schema，拿回对象。
//
// 四件事值得先知道：
// 1) 网关不认严格 json_schema，实际发出去的是 response_format=json_object，
//    zod schema 被序列化成一句话塞进 system。所以模型偶尔会在 JSON 外多说一句、或把输出写截断 ——
//    下面的宽松解析（extractJson + safeParse）不是锦上添花，是必需的。也因为 schema 已经进了 system，
//    提示词里不必再逐字段重复解释一遍。
// 2) 思考档位由适配器翻译：DeepSeek V4 的强度档是 low / high / max（且默认开，要关必须显式关）。
//    思考开启时 temperature 会被丢弃，所以开思考时我们不再传它。
// 3) 费用按 DeepSeek 官方价：缓存命中的输入 token 单价约为未命中的 1/50，要分开算，否则高估；峰值时段单价翻倍。
// 4) 出错不换服务商，同一个模型最多试 3 次；Key 无效（401 / 402 / 403）再试也一样，直接停。
//
// 每次调用都记一条流水（模型、档位、提示词哈希、耗时、token、warning）到当前任务上下文，
// 任务结束时由 TasksService 落到 llm_calls 表；token 与费用同时汇总到任务行。
import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { generateObject, NoObjectGeneratedError } from 'ai';
import type { z } from 'zod';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { TaskContext } from '../tasks/task-context';
import { buildProvider, type LlmEffort, type LlmProvider } from './providers';

export type { LlmEffort } from './providers';
/**
 * 默认档位的定档规则（换模型时按这条重新推一次，不要凭感觉调）：
 * 在模型提供的「思考强度」档位里取中位，不取最高档 ——
 * 只有 2 档就取最低档；超过 2 档取中间档，奇数取正中间，偶数取偏低的那一档。
 *
 * DeepSeek V4（deepseek-flash）的强度档是 low / high / max 三档（「不思考」是开关，不算强度档），
 * 3 是奇数，正中间是 high。所以本项目最高只用到 high，不用 max。
 */
export const EFFORT_MID: LlmEffort = 'high';
export type LlmUsage = { model: string; tokens_in: number; cached_in: number; tokens_out: number; reasoning_out: number; cost_usd: number; ms: number };
export type LlmResult<T> = { value: T; usage: LlmUsage };
/** 单价口径：DeepSeek 官方非峰值价（每百万 token）。峰值时段按两倍算，见 isPeak。 */
export type LlmPrice = { in_per_1m: number; out_per_1m: number; cache_in_per_1m: number };
/**
 * thinking：不传就是 off；业务调用一律显式传 EFFORT_MID（打标、营销打标、机会帖判定、归并、简报、周报、复盘都是），off 只用于失败补救。
 * model 由评测按调用覆盖，不给就用配置的模型。业务链路都不传。
 */
/** timeoutMs：单次请求的超时；不传时不思考 300 秒、开思考 600 秒。 */
export type LlmOpts = { maxOutputTokens?: number; temperature?: number; task?: string; thinking?: LlmEffort; model?: string; timeoutMs?: number };
/** 一次调用的流水，落 llm_calls 表。effort 是实际发出去的档位（记的是实际发出去的档位）。 */
export type LlmCall = LlmUsage & { task: string; effort: string; attempt: number; outcome: 'ok' | 'ok_loose' | 'error'; prompt_sha: string; warnings: string; error: string };

export interface LlmApi {
  object<T>(schema: z.ZodType<T>, system: string, user: string, opts?: LlmOpts): Promise<LlmResult<T>>;
}

/** 从文本里抠出 JSON 对象；输出被截断时退而求其次：砍到最后一个完整元素后补上 ]}（只对 {"items":[...]} 这种形状有效）。 */
export function extractJson(text: string): unknown {
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error('输出里没有 JSON 对象');
  const body = text.slice(s, e + 1);
  try { return JSON.parse(body); } catch (err) {
    // 截断兜底：先试「只差收尾的 ]}」这种最常见的情况，再从后往前找 "}" 逐个往回砍
    try { return JSON.parse(body + ']}'); } catch { /* 继续往回砍 */ }
    let k = body.lastIndexOf('}', body.length - 2);
    for (let i = 0; i < 40 && k > 0; i++) {
      try { return JSON.parse(body.slice(0, k + 1) + ']}'); } catch { /* 再往前砍 */ }
      k = body.lastIndexOf('}', k - 1);
    }
    throw err;
  }
}

/**
 * 错误分类决定怎么重试：schema 不合值得原样再来一次；429 / 5xx / 连不上要退避，否则只会加剧限流；
 * 超时直接再试；鉴权失败（Key 失效、没权限）再试也一样，直接停。
 */
export type LlmErrKind = 'schema' | 'timeout' | 'network' | 'auth' | 'rate_limit' | 'server' | 'other';
export function classifyErr(e: unknown): LlmErrKind {
  if (NoObjectGeneratedError.isInstance(e)) return 'schema';
  const err = e as { name?: string; message?: string; statusCode?: number; status?: number };
  const status = err?.statusCode ?? err?.status;
  if (status === 401 || status === 402 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (typeof status === 'number' && status >= 500) return 'server';
  const msg = String(err?.message ?? '');
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || /abort|timed? ?out/i.test(msg)) return 'timeout';
  if (/cannot connect|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|other side closed/i.test(msg)) return 'network';
  return 'other';
}

/** 同一个模型最多试几次（含第一次）。 */
export const MAX_ATTEMPTS = 3;

/** DeepSeek 官方的峰值时段：UTC 周一至周五 01:00–04:00、06:00–10:00，单价是非峰值的两倍（中国法定节假日按非峰值，这里不区分，按峰值记，略高估）。 */
export function isPeak(at: Date): boolean {
  const d = at.getUTCDay(), h = at.getUTCHours();
  return d >= 1 && d <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
}

@Injectable()
export class LlmService implements LlmApi {
  private readonly provider: LlmProvider | null;
  price: LlmPrice = { in_per_1m: 0.15, out_per_1m: 0.6, cache_in_per_1m: 0.003 };
  /** 退避等待，测试里替换成不等。 */
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  /** 计价用的时钟（判断峰值），测试里替换。 */
  now = (): number => Date.now();
  constructor(@Inject(APP_CONFIG) cfg: AppConfig, private readonly ctx: TaskContext) {
    this.provider = buildProvider(cfg);
  }

  get ready(): boolean { return this.provider !== null; }
  /** 缓存命中的输入 token 走缓存价（约 1/50），其余按未命中算；at 落在峰值时段整体翻倍。 */
  cost(tokensIn: number, tokensOut: number, cachedIn = 0, at = new Date(this.now())): number {
    const cached = Math.min(Math.max(cachedIn, 0), tokensIn);
    const usd = ((tokensIn - cached) * this.price.in_per_1m + cached * this.price.cache_in_per_1m + tokensOut * this.price.out_per_1m) / 1e6 * (isPeak(at) ? 2 : 1);
    return Math.round(usd * 1e5) / 1e5;
  }
  /** 这次调用用哪个模型，评测报告里写这个。 */
  target(opts: Pick<LlmOpts, 'model'> = {}): string {
    return opts.model || this.need().model;
  }
  private need(): LlmProvider {
    if (!this.provider) throw new Error('没有可用的模型服务：MEDO_RADAR_LLM_API_KEY 或 MEDO_RADAR_LLM_ENDPOINT 没配');
    return this.provider;
  }

  async object<T>(schema: z.ZodType<T>, system: string, user: string, opts: LlmOpts = {}): Promise<LlmResult<T>> {
    const p = this.need();
    const id = opts.model || p.model;
    let effort: LlmEffort = opts.thinking ?? 'off';
    const sha = createHash('sha1').update(system).digest('hex').slice(0, 8);
    let lastErr: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const t0 = Date.now(), at = new Date(this.now());
      const th = p.thinking(effort);
      const rec = (outcome: LlmCall['outcome'], usage: TokenUsage | undefined, warnings?: unknown[], error = '') =>
        this.record({ outcome, id, effort: th.level, attempt, sha, usage, t0, at, task: opts.task, warnings, error });
      try {
        const r = await this.generate({
          model: p.languageModel(id), schema, system, prompt: user,
          // 开思考时不传 temperature：SDK 会直接丢弃它并报 warning，传了只是让人误以为生效了
          ...(effort === 'off' ? { temperature: opts.temperature ?? 0.1 } : {}),
          // 思考 token 也按输出速度生成，开思考的调用给更长的超时
          maxOutputTokens: opts.maxOutputTokens ?? 8000, maxRetries: 0, abortSignal: AbortSignal.timeout(opts.timeoutMs ?? (effort === 'off' ? 300_000 : 600_000)),
          providerOptions: th.providerOptions,
        });
        return { value: r.object as T, usage: rec('ok', r.usage, r.warnings) };
      } catch (e) {
        lastErr = e;
        const kind = classifyErr(e);
        // 模型给了文本但不合 schema：宽松解析
        if (kind === 'schema' && NoObjectGeneratedError.isInstance(e) && e.text) {
          try {
            const parsed = schema.safeParse(extractJson(e.text));
            if (parsed.success) return { value: parsed.data, usage: rec('ok_loose', e.usage) };
            lastErr = new Error(`输出不合 schema: ${parsed.error.issues.slice(0, 3).map((x) => `${x.path.join('.')}: ${x.message}`).join('; ')}`);
          } catch (e2) { lastErr = e2; }
        }
        rec('error', (e as { usage?: TokenUsage }).usage, undefined, `${kind}: ${String((lastErr as Error)?.message ?? lastErr).slice(0, 300)}`);
        // Key 无效或没权限：再试也一样
        if (kind === 'auth' || attempt === MAX_ATTEMPTS) break;
        // 开着思考却一个字都没输出：思考把输出额度吃光了，原样重试只会再吃光一次（线上实测三次全败，每次白等一分钟）。
        // 下一次关掉思考，保证任务能完成 —— 少一点推理好过整批没有结果
        // 正文写到一半被截断（finishReason 为 length）是同一个原因，同样关思考
        if (kind === 'schema' && effort !== 'off' && (!(NoObjectGeneratedError.isInstance(e) && e.text) || (NoObjectGeneratedError.isInstance(e) && e.finishReason === 'length'))) effort = 'off';
        // 限流 / 服务端错误 / 连不上：退避后再来，不退避只会让 429 更密
        if (kind === 'rate_limit' || kind === 'server' || kind === 'network') await this.sleep(Math.min(8000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 300));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /** 真正发请求。抽成方法只为可测：测试里覆盖它就不必出网，也能构造 429 / 超时 / schema 不合三种失败。 */
  protected generate(args: GenArgs): Promise<GenResult> {
    return generateObject(args as Parameters<typeof generateObject>[0]) as unknown as Promise<GenResult>;
  }

  private record(c: { outcome: LlmCall['outcome']; id: string; effort: string; attempt: number; sha: string; usage: TokenUsage | undefined; t0: number; at: Date; task?: string; warnings?: unknown[]; error?: string }): LlmUsage {
    const usage = c.usage;
    const tokens_in = usage?.inputTokens ?? 0, tokens_out = usage?.outputTokens ?? 0, cached_in = cachedIn(usage);
    const u: LlmUsage = { model: c.id, tokens_in, cached_in, tokens_out, reasoning_out: reasoningOut(usage), cost_usd: this.cost(tokens_in, tokens_out, cached_in, c.at), ms: Date.now() - c.t0 };
    this.ctx.addCall({ ...u, task: c.task ?? '', effort: c.effort, attempt: c.attempt, outcome: c.outcome, prompt_sha: c.sha, warnings: warnLine(c.warnings), error: c.error ?? '' });
    return u;
  }
}

/**
 * AI SDK v7 把缓存与思考 token 放进了 inputTokenDetails / outputTokenDetails，
 * provider 层的旧形状是顶层 cachedInputTokens / reasoningTokens。两种都读，少一种就会永远记成 0。
 */
type TokenUsage = {
  inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reasoningTokens?: number;
  inputTokenDetails?: { cacheReadTokens?: number }; outputTokenDetails?: { reasoningTokens?: number };
};
export function cachedIn(u?: TokenUsage): number { return u?.inputTokenDetails?.cacheReadTokens ?? u?.cachedInputTokens ?? 0; }
export function reasoningOut(u?: TokenUsage): number { return u?.outputTokenDetails?.reasoningTokens ?? u?.reasoningTokens ?? 0; }
/** generateObject 的入参与返回，只列我们用到的字段：抽成类型是为了 generate() 能在测试里被覆盖。 */
export type GenArgs = { model: unknown; schema: unknown; system: string; prompt: string; temperature?: number; maxOutputTokens: number; maxRetries: number; abortSignal: AbortSignal; providerOptions: Record<string, unknown> };
export type GenResult = { object: unknown; usage?: TokenUsage; warnings?: unknown[] };

/** SDK warning 压成一行存起来：参数被丢弃、能力不支持这类问题以前是静默的。 */
export function warnLine(warnings?: unknown[]): string {
  if (!warnings?.length) return '';
  return warnings.map((w) => {
    const o = w as { type?: string; setting?: string; feature?: string; details?: string; message?: string };
    return [o.type, o.setting ?? o.feature, o.details ?? o.message].filter(Boolean).join(' ');
  }).join(' | ').slice(0, 500);
}
