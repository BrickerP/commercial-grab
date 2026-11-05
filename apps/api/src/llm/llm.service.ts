// LLM 统一入口：Vercel AI SDK，按服务商链依次尝试（providers.ts：openai 中转在前、不收费，ZenMux 兜底）。
// 只暴露「结构化输出」一种调用：给 zod schema，拿回对象。
//
// 四件事值得先知道：
// 1) 两家都不认严格 json_schema，实际发出去的是 response_format=json_object，
//    zod schema 被序列化成一句话塞进 system。所以模型偶尔会在 JSON 外多说一句、或把输出写截断 ——
//    下面的宽松解析（extractJson + safeParse）不是锦上添花，是必需的。也因为 schema 已经进了 system，
//    提示词里不必再逐字段重复解释一遍。
// 2) 思考档位由各家适配器翻译：DeepSeek V4 只有 off / high / max（且默认开，要关必须显式传 disabled）；
//    中转上的 gpt-6.1-sol 要思考一律 medium。思考开启时 temperature 会被丢弃，所以开思考时我们不再传它。
// 3) 上下文缓存命中的输入 token 单价约为未命中的 1/50，费用要分开算，否则高估；不收费的服务商记 0。
// 4) 服务商挂了不能让每次调用都白等一轮超时：主服务商连续几次调用失败就熔断一段时间，期间直接走兜底。
//
// 每次调用都记一条流水（模型、档位、提示词哈希、耗时、token、warning）到当前任务上下文，
// 任务结束时由 TasksService 落到 llm_calls 表；token 与费用同时汇总到任务行。
import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { generateObject, NoObjectGeneratedError } from 'ai';
import type { z } from 'zod';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { TaskContext } from '../tasks/task-context';
import { buildProviders, type LlmEffort, type LlmProvider, type ProviderName } from './providers';

export type { LlmEffort, ProviderName } from './providers';
/**
 * 默认档位的定档规则（换模型时按这条重新推一次，不要凭感觉调）：
 * 在模型提供的「思考强度」档位里取中位，不取最高档 ——
 * 只有 2 档就取最低档；超过 2 档取中间档，奇数取正中间，偶数取偏低的那一档。
 *
 * DeepSeek V4（deepseek-flash）的强度档是 low / high / max 三档（「不思考」是开关，不算强度档），
 * 3 是奇数，正中间是 high。所以本项目最高只用到 high，不用 max。
 * 中转上的 gpt-6.1-sol 不按这条走：适配器把所有要思考的档位都发成 medium。
 */
export const EFFORT_MID: LlmEffort = 'high';
export type LlmUsage = { model: string; tokens_in: number; cached_in: number; tokens_out: number; reasoning_out: number; cost_usd: number; ms: number };
export type LlmResult<T> = { value: T; usage: LlmUsage };
/** 单价口径：DeepSeek 非峰值 · 缓存未命中。峰值（UTC 工作日 01:00-04:00、06:00-10:00）是两倍，我们的定时任务基本都在非峰值。只用于收费的服务商。 */
export type LlmPrice = { in_per_1m: number; out_per_1m: number; cache_in_per_1m: number };
/**
 * thinking：默认 off（打标这类抽取任务开了只会把输出额度让给思考）；归并 / 简报用 high，复盘用 max。
 * provider / model 由评测按调用覆盖：钉死一家（不跨家兜底），model 不给就用那家的主模型。业务链路都不传。
 */
/** timeoutMs：单次请求的超时；不传时不思考 300 秒、开思考 600 秒。 */
export type LlmOpts = { maxOutputTokens?: number; temperature?: number; task?: string; thinking?: LlmEffort; model?: string; provider?: ProviderName; timeoutMs?: number };
/** 一次调用的流水，落 llm_calls 表。effort 是实际发出去的档位（各家叫法不同，比如中转上是 medium）。 */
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
 * 错误分类决定怎么重试：schema 不合值得原样再来一次；429 / 5xx 要退避，否则只会加剧限流；
 * 超时与连不上，重试同一个模型基本还是一样，直接换下一个；鉴权失败（key 失效、额度用完）这家短时间内不会好，换家并熔断。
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

/** 熔断：主服务商连续 BREAKER_FAILS 次调用都没在它那儿拿到结果（不合 schema 不算，那是模型的问题），接下来 BREAKER_MS 内直接走兜底；到点后放一次调用去试，成了就恢复。 */
export const BREAKER_FAILS = 3;
export const BREAKER_MS = 15 * 60_000;
type Attempt = { p: LlmProvider; id: string };
const PROVIDER_DOWN: ReadonlySet<LlmErrKind> = new Set(['timeout', 'network', 'auth', 'rate_limit', 'server', 'other']);

@Injectable()
export class LlmService implements LlmApi {
  private readonly log = new Logger('llm');
  private readonly providers: LlmProvider[];
  private readonly breakers = new Map<ProviderName, { fails: number; until: number }>();
  price: LlmPrice = { in_per_1m: 0.15, out_per_1m: 0.6, cache_in_per_1m: 0.003 };
  /** 退避等待，测试里替换成不等。 */
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  /** 熔断计时用的时钟，测试里替换。 */
  now = (): number => Date.now();
  constructor(@Inject(APP_CONFIG) cfg: AppConfig, private readonly ctx: TaskContext) {
    this.providers = buildProviders(cfg);
  }

  get ready(): boolean { return this.providers.length > 0; }
  /** 缓存命中的输入 token 走缓存价（约 1/50），其余按未命中算。 */
  cost(tokensIn: number, tokensOut: number, cachedIn = 0): number {
    const cached = Math.min(Math.max(cachedIn, 0), tokensIn);
    const usd = ((tokensIn - cached) * this.price.in_per_1m + cached * this.price.cache_in_per_1m + tokensOut * this.price.out_per_1m) / 1e6;
    return Math.round(usd * 1e5) / 1e5;
  }
  /** 这次调用会先用哪家的哪个模型，评测报告里写这个。 */
  target(opts: Pick<LlmOpts, 'model' | 'provider'> = {}): string {
    const a = this.plan(opts)[0];
    return `${a.p.name}/${a.id}`;
  }

  /**
   * 尝试顺序。评测钉死一家：同一个模型试三次。
   * 业务链路：非末位的服务商各试两次（熔断中跳过，到点后只放一次）；末位的兜底和接入之前一样「主、主、兜底模型」。
   */
  private plan(opts: Pick<LlmOpts, 'model' | 'provider'>): Attempt[] {
    if (!this.providers.length) throw new Error('没有可用的模型服务：MEDO_RADAR_OPENAI_API_KEY 与 MEDO_RADAR_LLM_API_KEY 都没配');
    if (opts.provider || opts.model) {
      const p = opts.provider ? this.providers.find((x) => x.name === opts.provider) : this.providers[0];
      if (!p) throw new Error(`没有配置模型服务 ${opts.provider}`);
      const id = opts.model || p.model;
      return [{ p, id }, { p, id }, { p, id }];
    }
    const out: Attempt[] = [];
    this.providers.forEach((p, k) => {
      if (k === this.providers.length - 1) { out.push({ p, id: p.model }, { p, id: p.model }, { p, id: p.fallbackModel }); return; }
      const st = this.breakerState(p.name);
      if (st === 'open') return;
      out.push(...(st === 'half' ? [p.model] : [p.model, p.model]).map((id) => ({ p, id })));
    });
    return out;
  }
  private breakerState(name: ProviderName): 'closed' | 'open' | 'half' {
    const b = this.breakers.get(name);
    if (!b || b.fails < BREAKER_FAILS) return 'closed';
    return this.now() < b.until ? 'open' : 'half';
  }
  /** 一次调用结束后结算：在这家拿到结果就清零；只失败过就记一次，够数了熔断（半开时再失败直接续上）。 */
  private settle(name: ProviderName, ok: boolean, auth: boolean): void {
    if (ok) { this.breakers.delete(name); return; }
    const b = this.breakers.get(name) ?? { fails: 0, until: 0 };
    b.fails = auth ? Math.max(b.fails + 1, BREAKER_FAILS) : b.fails + 1;
    if (b.fails >= BREAKER_FAILS) {
      b.until = this.now() + BREAKER_MS;
      this.log.warn(`${name} ${auth ? '鉴权失败' : `连续 ${b.fails} 次调用失败`}，${BREAKER_MS / 60_000} 分钟内直接走兜底`);
    }
    this.breakers.set(name, b);
  }

  async object<T>(schema: z.ZodType<T>, system: string, user: string, opts: LlmOpts = {}): Promise<LlmResult<T>> {
    const plan = this.plan(opts);
    const pinned = Boolean(opts.provider || opts.model);
    let effort: LlmEffort = opts.thinking ?? 'off';
    const sha = createHash('sha1').update(system).digest('hex').slice(0, 8);
    // 这次调用里每家的结局：true = 在它那儿拿到了结果；false = 它出过非 schema 的错且没成；auth 单独记
    const fate = new Map<ProviderName, { ok: boolean; auth: boolean }>();
    const done = () => { if (!pinned) for (const [name, f] of fate) this.settle(name, f.ok, f.auth); };
    let lastErr: unknown;
    try {
      for (let i = 0; i < plan.length; i++) {
        const a = plan[i], attempt = i + 1, t0 = Date.now();
        const th = a.p.thinking(effort);
        try {
          const r = await this.generate({
            model: a.p.languageModel(a.id), schema, system, prompt: user,
            // 开思考时不传 temperature：SDK 会直接丢弃它并报 warning，传了只是让人误以为生效了
            ...(effort === 'off' ? { temperature: opts.temperature ?? 0.1 } : {}),
            // 思考 token 也按输出速度生成，开思考的调用给更长的超时
            maxOutputTokens: opts.maxOutputTokens ?? 8000, maxRetries: 0, abortSignal: AbortSignal.timeout(opts.timeoutMs ?? (effort === 'off' ? 300_000 : 600_000)),
            providerOptions: th.providerOptions,
          });
          fate.set(a.p.name, { ok: true, auth: false });
          return { value: r.object as T, usage: this.record('ok', a, th.level, attempt, sha, r.usage, t0, opts.task, r.warnings) };
        } catch (e) {
          lastErr = e;
          const kind = classifyErr(e);
          // 模型给了文本但不合 schema：宽松解析
          if (kind === 'schema' && NoObjectGeneratedError.isInstance(e) && e.text) {
            try {
              const parsed = schema.safeParse(extractJson(e.text));
              if (parsed.success) {
                fate.set(a.p.name, { ok: true, auth: false });
                return { value: parsed.data, usage: this.record('ok_loose', a, th.level, attempt, sha, e.usage, t0, opts.task) };
              }
              lastErr = new Error(`输出不合 schema: ${parsed.error.issues.slice(0, 3).map((x) => `${x.path.join('.')}: ${x.message}`).join('; ')}`);
            } catch (e2) { lastErr = e2; }
          }
          this.record('error', a, th.level, attempt, sha, (e as { usage?: TokenUsage }).usage, t0, opts.task, undefined, `${kind}: ${String((lastErr as Error)?.message ?? lastErr).slice(0, 300)}`);
          if (PROVIDER_DOWN.has(kind) && !fate.get(a.p.name)?.ok) fate.set(a.p.name, { ok: false, auth: kind === 'auth' || Boolean(fate.get(a.p.name)?.auth) });
          if (i === plan.length - 1) break;
          // 开着思考却一个字都没输出：思考把输出额度吃光了，原样重试只会再吃光一次（线上实测三次全败，每次白等一分钟）。
          // 下一次关掉思考，保证任务能完成 —— 少一点推理好过整批没有结果
          // 正文写到一半被截断（finishReason 为 length）是同一个原因，同样关思考
          if (kind === 'schema' && effort !== 'off' && (!(NoObjectGeneratedError.isInstance(e) && e.text) || (NoObjectGeneratedError.isInstance(e) && e.finishReason === 'length'))) effort = 'off';
          // 鉴权失败：这家剩下的尝试都跳过
          if (kind === 'auth') { const j = plan.findIndex((x, k) => k > i && x.p !== a.p); if (j < 0) break; i = j - 1; continue; }
          // 超时 / 连不上：同一个模型再来一次大概还是一样，跳到下一个不同的（服务商或模型）；没有了就用最后一次机会
          if (kind === 'timeout' || kind === 'network') { const j = plan.findIndex((x, k) => k > i && (x.p !== a.p || x.id !== a.id)); i = (j < 0 ? plan.length - 1 : j) - 1; continue; }
          // 限流 / 服务端错误：退避后再来，不退避只会让 429 更密
          if (kind === 'rate_limit' || kind === 'server') await this.sleep(Math.min(8000, 500 * 2 ** i) + Math.floor(Math.random() * 300));
        }
      }
    } finally { done(); }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /** 真正发请求。抽成方法只为可测：测试里覆盖它就不必出网，也能构造 429 / 超时 / schema 不合三种失败。 */
  protected generate(args: GenArgs): Promise<GenResult> {
    return generateObject(args as Parameters<typeof generateObject>[0]) as unknown as Promise<GenResult>;
  }

  private record(outcome: LlmCall['outcome'], a: Attempt, effort: string, attempt: number, prompt_sha: string, usage: TokenUsage | undefined, t0: number, task = '', warnings?: unknown[], error = ''): LlmUsage {
    const tokens_in = usage?.inputTokens ?? 0, tokens_out = usage?.outputTokens ?? 0, cached_in = cachedIn(usage);
    const u: LlmUsage = { model: a.id, tokens_in, cached_in, tokens_out, reasoning_out: reasoningOut(usage), cost_usd: a.p.free ? 0 : this.cost(tokens_in, tokens_out, cached_in), ms: Date.now() - t0 };
    this.ctx.addCall({ ...u, task, effort, attempt, outcome, prompt_sha, warnings: warnLine(warnings), error });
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
