// LLM 统一入口：Vercel AI SDK，两个模型档（providers.ts：快速 DeepSeek V4.1 Flash、重活 Claude Opus 5.5），不设兜底。
// 只暴露「结构化输出」一种调用：给 zod schema，拿回对象。
//
// 五件事值得先知道：
// 1) 走哪一档：调用方传 tier 就用它，否则按提示词查 shared 的 PROMPT_TIER（task 就是提示词名），表里没有的走快速档。
//    重活档没配或调用失败直接报错，不降到快速档：两档输出质量不同，混着用会让标注统计和回放失真。
// 2) 两个网关都不执行严格的结构化输出：快速档发 json_object、schema 由 DeepSeek provider 写进 system；
//    重活档的网关连 output_config.format 和强制工具调用都忽略，schema 由这里写进 user 消息（见 providers.ts 的 schemaInPrompt）。
//    所以模型偶尔会在 JSON 外多说一句、或把输出写截断 —— 下面的宽松解析（extractJson + safeParse）不是锦上添花，是必需的。
// 3) 思考档位由适配器翻译（DeepSeek 的 thinking + reasoningEffort、Anthropic 的 adaptive thinking + effort）；
//    PROMPT_EFFORT 里列了的提示词按表里的强度，其余按调用方传的。开思考时不传 temperature（会被丢弃）。
// 4) 费用按模型档各一套单价（策略预算里配，见 pricesFromBudget）：缓存命中的输入 token 单独计价；DeepSeek 的峰值时段翻倍只算快速档。
// 5) 出错不换服务商、不换档，同一个模型最多试 3 次；Key 无效（401 / 402 / 403）再试也一样，直接停。
//
// 每次调用都记一条流水（模型、档位、提示词哈希、耗时、token、warning）到当前任务上下文，
// 任务结束时由 TasksService 落到 llm_calls 表；token 与费用同时汇总到任务行。
import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { PROMPT_EFFORT, PROMPT_TIER, type Budget, type ModelTier } from '@medo-radar/shared';
import { generateObject, NoObjectGeneratedError } from 'ai';
import { z } from 'zod';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { TaskContext } from '../tasks/task-context';
import { buildProviders, type LlmEffort, type LlmProvider } from './providers';

export type { LlmEffort } from './providers';
/**
 * 默认档位的定档规则（换模型时按这条重新推一次，不要凭感觉调）：
 * 在模型提供的「思考强度」档位里取中位，不取最高档 ——
 * 只有 2 档就取最低档；超过 2 档取中间档，奇数取正中间，偶数取偏低的那一档。
 *
 * DeepSeek V4（deepseek-flash）的强度档是 low / high / max 三档（「不思考」是开关，不算强度档），
 * 3 是奇数，正中间是 high。业务调用一律传它；要用 max 的提示词写在 shared 的 PROMPT_EFFORT 里（复盘、能力变更建议）。
 */
export const EFFORT_MID: LlmEffort = 'high';
export type LlmUsage = { model: string; tokens_in: number; cached_in: number; tokens_out: number; reasoning_out: number; cost_usd: number; ms: number };
export type LlmResult<T> = { value: T; usage: LlmUsage };
/** 单价（美元 / 百万 token）。快速档是 DeepSeek 非峰值价，峰值时段按两倍算，见 isPeak。 */
export type LlmPrice = { in_per_1m: number; out_per_1m: number; cache_in_per_1m: number };
/** 出厂单价：快速档 DeepSeek 官方非峰值价；重活档没有 OneAPI 公布价时按 Anthropic 官方 Opus 价。 */
export const DEFAULT_PRICES: Record<ModelTier, LlmPrice> = {
  fast: { in_per_1m: 0.15, out_per_1m: 0.6, cache_in_per_1m: 0.003 },
  heavy: { in_per_1m: 15, out_per_1m: 75, cache_in_per_1m: 1.5 },
};
/**
 * 从策略预算读两档单价：llm_fast_* / llm_heavy_*（in_per_1m、out_per_1m、cache_in_per_1m）。
 * 快速档读不到时回落到旧键 llm_in_per_1m 等，再读不到用出厂价；重活档读不到用出厂价。
 * 输入、输出单价要 > 0 才算配了；缓存单价可以是 0（等于不给缓存优惠），只要求是非负数。
 */
export function pricesFromBudget(b: Budget): Record<ModelTier, LlmPrice> {
  const pick = (tier: ModelTier, prefixes: string[]): LlmPrice => {
    for (const p of prefixes) {
      const i = Number(b[`${p}in_per_1m`]), o = Number(b[`${p}out_per_1m`]), c = Number(b[`${p}cache_in_per_1m`]);
      if (i > 0 && o > 0) return { in_per_1m: i, out_per_1m: o, cache_in_per_1m: Number.isFinite(c) && c >= 0 ? c : DEFAULT_PRICES[tier].cache_in_per_1m };
    }
    return { ...DEFAULT_PRICES[tier] };
  };
  return { fast: pick('fast', ['llm_fast_', 'llm_']), heavy: pick('heavy', ['llm_heavy_']) };
}
/**
 * task：调用点标签，同时是提示词名（按它查 PROMPT_TIER / PROMPT_EFFORT）；评测用 eval:<文件名>，不在表里，走快速档。
 * tier：覆盖按提示词定的档（线索判定首判走快速、复核走重活这类场景）。
 * thinking：不传就是 off；业务调用一律显式传 EFFORT_MID。
 * model：由评测按调用覆盖，不给就用该档配置的模型。业务链路都不传。
 * timeoutMs：单次请求的超时；不传时不思考 300 秒、开思考 600 秒。
 */
export type LlmOpts = { maxOutputTokens?: number; temperature?: number; task?: string; tier?: ModelTier; thinking?: LlmEffort; model?: string; timeoutMs?: number };
/** 一次调用的流水，落 llm_calls 表。effort 是实际发出去的档位。 */
export type LlmCall = LlmUsage & { task: string; effort: string; attempt: number; outcome: 'ok' | 'ok_loose' | 'error'; prompt_sha: string; warnings: string; error: string };

export interface LlmApi {
  object<T>(schema: z.ZodType<T>, system: string, user: string, opts?: LlmOpts): Promise<LlmResult<T>>;
}

/** 这次调用走哪一档。 */
export function tierOf(opts: Pick<LlmOpts, 'tier' | 'task'> = {}): ModelTier {
  return opts.tier ?? PROMPT_TIER[opts.task ?? ''] ?? 'fast';
}
/** 这次调用要的思考强度：PROMPT_EFFORT 里列了的提示词按表里的，其余按调用方传的。 */
export function effortOf(opts: Pick<LlmOpts, 'thinking' | 'task'> = {}): LlmEffort {
  return PROMPT_EFFORT[opts.task ?? ''] ?? opts.thinking ?? 'off';
}

/** 网关不执行结构化输出约束时追加在 user 消息末尾的输出要求（含 JSON Schema）。 */
export function schemaPrompt(schema: z.ZodType<unknown>): string {
  const js = z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' });
  return `\n\n---\n输出要求：只输出一个 JSON 对象，不要代码块，不要 JSON 之外的任何文字。对象符合下面的 JSON Schema：\n${JSON.stringify(js)}`;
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

/**
 * 退避多久。重活档的网关按每分钟 token 数（TPM）限流，几秒后再试照样 429，所以限流时按分钟的量级等；其余按 2^n 秒。
 */
export function backoffMs(kind: LlmErrKind, attempt: number, tier: ModelTier): number {
  if (tier === 'heavy' && kind === 'rate_limit') return 30_000 * attempt;
  return Math.min(8000, 1000 * 2 ** attempt);
}

/** DeepSeek 官方的峰值时段：UTC 周一至周五 01:00–04:00、06:00–10:00，单价是非峰值的两倍（中国法定节假日按非峰值，这里不区分，按峰值记，略高估）。 */
export function isPeak(at: Date): boolean {
  const d = at.getUTCDay(), h = at.getUTCHours();
  return d >= 1 && d <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
}

@Injectable()
export class LlmService implements LlmApi {
  private readonly providers: Record<ModelTier, LlmProvider | null>;
  /** 每轮流水线开始时按策略预算同步（pricesFromBudget）。 */
  prices: Record<ModelTier, LlmPrice> = { fast: { ...DEFAULT_PRICES.fast }, heavy: { ...DEFAULT_PRICES.heavy } };
  /** 退避等待，测试里替换成不等。 */
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  /** 计价用的时钟（判断峰值），测试里替换。 */
  now = (): number => Date.now();
  constructor(@Inject(APP_CONFIG) cfg: AppConfig, private readonly ctx: TaskContext) {
    this.providers = buildProviders(cfg);
  }

  /** 快速档配好了没有（打标等量大的环节先看它）。 */
  get ready(): boolean { return this.providers.fast !== null; }
  readyTier(tier: ModelTier): boolean { return this.providers[tier] !== null; }
  /** 缓存命中的输入 token 走缓存价，其余按未命中算；快速档 at 落在峰值时段整体翻倍。 */
  cost(tokensIn: number, tokensOut: number, cachedIn = 0, at = new Date(this.now()), tier: ModelTier = 'fast'): number {
    const p = this.prices[tier];
    const cached = Math.min(Math.max(cachedIn, 0), tokensIn);
    const usd = ((tokensIn - cached) * p.in_per_1m + cached * p.cache_in_per_1m + tokensOut * p.out_per_1m) / 1e6 * (tier === 'fast' && isPeak(at) ? 2 : 1);
    return Math.round(usd * 1e5) / 1e5;
  }
  /** 这次调用用哪个模型，评测报告里写这个。 */
  target(opts: Pick<LlmOpts, 'model' | 'tier' | 'task'> = {}): string {
    return opts.model || this.need(tierOf(opts)).model;
  }
  private need(tier: ModelTier): LlmProvider {
    const p = this.providers[tier];
    if (p) return p;
    throw new Error(tier === 'heavy'
      ? '没有可用的模型服务：重活模型 MEDO_RADAR_LLM_HEAVY_API_KEY 或 MEDO_RADAR_LLM_HEAVY_ENDPOINT 没配'
      : '没有可用的模型服务：MEDO_RADAR_LLM_API_KEY 或 MEDO_RADAR_LLM_ENDPOINT 没配');
  }

  async object<T>(schema: z.ZodType<T>, system: string, user: string, opts: LlmOpts = {}): Promise<LlmResult<T>> {
    const tier = tierOf(opts);
    const p = this.need(tier);
    const id = opts.model || p.model;
    let effort = effortOf(opts);
    // 重活档网关会用自己的系统提示压过 system：把业务指令（system）和输出 schema 一并放进 user 消息，保证按我们的口径和字段名输出。
    const prompt = p.schemaInPrompt ? `${system}\n\n---\n输入数据：\n${user}${schemaPrompt(schema)}` : user;
    const sha = createHash('sha1').update(system).digest('hex').slice(0, 8);
    let lastErr: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const t0 = Date.now(), at = new Date(this.now());
      const th = p.thinking(effort);
      const rec = (outcome: LlmCall['outcome'], usage: TokenUsage | undefined, warnings?: unknown[], error = '') =>
        this.record({ outcome, id, tier, effort: th.level, attempt, sha, usage, t0, at, task: opts.task, warnings, error });
      try {
        const r = await this.generate({
          model: p.languageModel(id), schema, system, prompt,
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
        // 下一次关掉思考（同一个模型、同一档），保证任务能完成 —— 少一点推理好过整批没有结果
        // 正文写到一半被截断（finishReason 为 length）是同一个原因，同样关思考
        if (kind === 'schema' && effort !== 'off' && (!(NoObjectGeneratedError.isInstance(e) && e.text) || (NoObjectGeneratedError.isInstance(e) && e.finishReason === 'length'))) effort = 'off';
        // 限流 / 服务端错误 / 连不上：退避后再来，不退避只会让 429 更密
        if (kind === 'rate_limit' || kind === 'server' || kind === 'network') await this.sleep(backoffMs(kind, attempt, tier) + Math.floor(Math.random() * 300));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /** 真正发请求。抽成方法只为可测：测试里覆盖它就不必出网，也能构造 429 / 超时 / schema 不合三种失败。 */
  protected generate(args: GenArgs): Promise<GenResult> {
    return generateObject(args as Parameters<typeof generateObject>[0]) as unknown as Promise<GenResult>;
  }

  private record(c: { outcome: LlmCall['outcome']; id: string; tier: ModelTier; effort: string; attempt: number; sha: string; usage: TokenUsage | undefined; t0: number; at: Date; task?: string; warnings?: unknown[]; error?: string }): LlmUsage {
    const usage = c.usage;
    const tokens_in = usage?.inputTokens ?? 0, tokens_out = usage?.outputTokens ?? 0, cached_in = cachedIn(usage);
    const u: LlmUsage = { model: c.id, tokens_in, cached_in, tokens_out, reasoning_out: reasoningOut(usage), cost_usd: this.cost(tokens_in, tokens_out, cached_in, c.at, c.tier), ms: Date.now() - c.t0 };
    this.ctx.addCall({ ...u, task: c.task ?? '', effort: c.effort, attempt: c.attempt, outcome: c.outcome, prompt_sha: c.sha, warnings: warnLine(c.warnings), error: c.error ?? '' });
    return u;
  }
}

/**
 * AI SDK v7 把缓存与思考 token 放进了 inputTokenDetails / outputTokenDetails，
 * provider 层的旧形状是顶层 cachedInputTokens / reasoningTokens。两种都读，少一种就会永远记成 0。
 * Anthropic 适配器的 inputTokens 已含缓存读写的 token，cacheReadTokens 是其中命中缓存的部分，和 DeepSeek 口径一致。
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
