// 默认重活档故障降级链：DeepSeek-V4.1-Flash-1214 → MiniMax-M4。
// 统一走公司 OneAPI（OpenAI 兼容协议）的 response_format: json_object + 宽松 JSON 解析，也支持显式配置的旧模型链。
// 约束：
// 1) 仅在 429 / 5xx / 超时 / 网络错误 / 连续 schema 失败时按序切下一级；401/402/403 鉴权错直接停止，不切链。
//    Key 额度用完的 403 在 gateway.ts 里换 Key 重发，所有 Key 都用完才会作为鉴权错误交到这里。
// 2) MiniMax-M4 不支持 reasoning_effort: "none"（报 HTTP 400），关思考时自动改为 "low"。
// 3) 调用结果如实返回实际命中的 model 名，写入 llm_calls / leads.judged_by，保证统计和回放按真实模型可拆分。
import { createDeepSeek } from '@ai-sdk/deepseek';
import { modelFetch, parseKeys } from './gateway';
import type { LlmEffort, LlmProvider } from './providers';
import type { LlmErrKind, LlmPrice } from './llm.service';

/** 默认重活档降级链（按优先级从高到低）。 */
export const DEFAULT_HEAVY_MODELS = [
  'DeepSeek-V4.1-Flash-1214',
  'MiniMax-M4',
] as const;

/** 解析逗号分隔的降级链配置；空或无效时回退默认链，去重保序。 */
export function parseModelChain(raw: string | undefined, fallback: readonly string[] = DEFAULT_HEAVY_MODELS): string[] {
  const list = String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const src = list.length ? list : [...fallback];
  const out: string[] = [];
  for (const m of src) if (!out.includes(m)) out.push(m);
  return out;
}

/**
 * 某个模型不支持 reasoning_effort: "none" 时（实测 MiniMax-M4 报 400），把关思考翻译成 "low"。
 * 其余模型（含 DeepSeek-V4.1-Flash-1214、Gemini 4 Neon、Kimi K3.1 Pro）均接受 "none"。
 */
export function normalizeEffortForModel(model: string, effort: LlmEffort): 'none' | 'low' | 'high' | 'xhigh' | 'max' {
  if (effort === 'off') return /minimax/i.test(model) ? 'low' : 'none';
  // Gemini 4 Neon 的最高思考档在 OneAPI 上为 xhigh（2026-12-10 实测支持）；DeepSeek / Kimi / MiniMax 用 max
  if (effort === 'max' && /neon|gemini/i.test(model)) return 'xhigh';
  return effort;
}

/** 这一类错误是否应当切换到降级链的下一个模型。鉴权错（401/402/403）换模型也没用，直接失败。 */
export function shouldFallbackOn(kind: LlmErrKind): boolean {
  return kind === 'rate_limit' || kind === 'server' || kind === 'timeout' || kind === 'network' || kind === 'schema' || kind === 'other';
}

/**
 * 统一 OpenAI 兼容网关 fetch 改写（服务重活降级链与快速档）：
 * 1) 把 @ai-sdk/deepseek 发出的 thinking: { type: 'disabled' | 'enabled' } 归一化成 OneAPI 全模型通用的 reasoning_effort，
 *    并对 MiniMax-M4 把 'none' 自动降成 'low'，避免 HTTP 400。
 * 2) 缓存命中数统一补到 prompt_cache_hit_tokens（OneAPI 放在 prompt_tokens_details.cached_tokens），避免缓存费用高估。
 * 3) 兼容 Gemini 4 Neon 的 thoughts_tokens / completion_tokens_details.reasoning_tokens。
 */
export const unifiedOpenAiGatewayFetch: typeof fetch = async (input, init) => {
  let body = init?.body;
  if (typeof body === 'string') {
    try {
      const req = JSON.parse(body) as { model?: string; thinking?: { type?: string }; reasoning_effort?: string };
      const model = String(req.model ?? '');
      if (req.thinking?.type === 'disabled') {
        delete req.thinking;
        req.reasoning_effort = normalizeEffortForModel(model, 'off');
      } else if (req.thinking?.type === 'enabled') {
        // OpenAI 兼容模型只发送标准 reasoning_effort，避免同时发出互相冲突的私有参数。
        if (/neon|gemini|kimi|minimax|^gpt-/i.test(model)) delete req.thinking;
      }
      if (req.reasoning_effort === 'none' && /minimax/i.test(model)) {
        req.reasoning_effort = 'low';
      } else if (req.reasoning_effort === 'max' && /neon|gemini/i.test(model)) {
        req.reasoning_effort = 'xhigh';
      }
      body = JSON.stringify(req);
    } catch { /* 非 JSON 请求体原样透传 */ }
  }
  const res = await modelFetch(input, { ...init, body });
  if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) return res;
  const data = await res.json() as {
    usage?: Record<string, unknown> & {
      prompt_tokens_details?: { cached_tokens?: number };
      completion_tokens_details?: { reasoning_tokens?: number };
      thoughts_tokens?: number;
    };
  };
  const u = data?.usage;
  if (u) {
    if (u.prompt_cache_hit_tokens == null) {
      const hit = u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens;
      if (typeof hit === 'number') u.prompt_cache_hit_tokens = hit;
    }
    if (u.completion_tokens_details?.reasoning_tokens == null && typeof u.thoughts_tokens === 'number') {
      u.completion_tokens_details = { ...u.completion_tokens_details, reasoning_tokens: u.thoughts_tokens };
    }
  }
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(JSON.stringify(data), { status: res.status, statusText: res.statusText, headers });
};

/** 构造重活降级链里的单个 OpenAI 兼容 provider（复用 @ai-sdk/deepseek 的 chat/completions + json_object 适配器）。 */
export function buildOpenAiCompatProvider(opts: {
  tier: 'fast' | 'heavy';
  model: string;
  apiKey: string;
  baseURL: string;
  fetchImpl?: typeof fetch;
}): LlmProvider {
  const p = createDeepSeek({
    apiKey: opts.apiKey,
    baseURL: opts.baseURL,
    fetch: opts.fetchImpl ?? unifiedOpenAiGatewayFetch,
  });
  return {
    tier: opts.tier,
    model: opts.model,
    languageModel: (id: string) => p(id),
    thinking: (effort: LlmEffort) => {
      const norm = normalizeEffortForModel(opts.model, effort);
      if (norm === 'none') {
        return { level: 'off', providerOptions: { deepseek: { thinking: { type: 'disabled' } } } };
      }
      return { level: norm, providerOptions: { deepseek: { thinking: { type: 'enabled' }, reasoningEffort: norm } } };
    },
    schemaInPrompt: false,
  };
}

/**
 * 构造重活档完整降级链；重活 Key/Endpoint 缺省时自动复用快速档的 OneAPI Key/Endpoint。
 * 配了多个 Key 时 SDK 只拿第一个当占位，实际用哪个由 fetchImpl 里的 Key 池按请求决定（gateway.ts）。
 */
export function buildHeavyChain(cfg: {
  MEDO_RADAR_LLM_API_KEY: string;
  MEDO_RADAR_LLM_ENDPOINT: string;
  MEDO_RADAR_LLM_HEAVY_API_KEY?: string;
  MEDO_RADAR_LLM_HEAVY_ENDPOINT?: string;
  MEDO_RADAR_LLM_HEAVY_MODELS?: string;
  MEDO_RADAR_LLM_HEAVY_MODEL?: string;
}, fetchImpl?: typeof fetch): LlmProvider[] {
  const apiKey = parseKeys(cfg.MEDO_RADAR_LLM_HEAVY_API_KEY || cfg.MEDO_RADAR_LLM_API_KEY)[0];
  const baseURL = cfg.MEDO_RADAR_LLM_HEAVY_ENDPOINT || cfg.MEDO_RADAR_LLM_ENDPOINT;
  if (!apiKey || !baseURL) return [];
  const raw = cfg.MEDO_RADAR_LLM_HEAVY_MODELS?.trim() || (cfg.MEDO_RADAR_LLM_HEAVY_MODEL && !/opus/i.test(cfg.MEDO_RADAR_LLM_HEAVY_MODEL) ? cfg.MEDO_RADAR_LLM_HEAVY_MODEL : '');
  const models = parseModelChain(raw, DEFAULT_HEAVY_MODELS);
  return models.map((model) => buildOpenAiCompatProvider({ tier: 'heavy', model, apiKey, baseURL, fetchImpl }));
}

/** 按实际命中的模型名给出默认参考单价（美元 / 百万 token），用于策略里没单独配单价时的计费兜底。 */
export function defaultPriceForModel(model: string): LlmPrice {
  if (/deepseek/i.test(model)) return { in_per_1m: 0.15, out_per_1m: 0.6, cache_in_per_1m: 0.003 };
  if (/minimax/i.test(model)) return { in_per_1m: 0.4, out_per_1m: 1.6, cache_in_per_1m: 0.04 };
  if (/kimi/i.test(model)) return { in_per_1m: 0.6, out_per_1m: 2.5, cache_in_per_1m: 0.15 };
  if (/neon|gemini/i.test(model)) return { in_per_1m: 2.0, out_per_1m: 12.0, cache_in_per_1m: 0.2 };
  return { in_per_1m: 2.0, out_per_1m: 12.0, cache_in_per_1m: 0.2 };
}

/** 只有实际命中 DeepSeek 时才适用 DeepSeek 的官方峰值时段翻倍。 */
export function isDeepSeekModel(model: string): boolean {
  return /deepseek/i.test(model);
}

export type ChainAttemptLog = { model: string; attempt: number; ok: boolean; errKind?: LlmErrKind; error?: string };

/**
 * 通用降级链执行器：按序尝试 chain 中的每个模型；单模型按 attemptsPerModel（默认 2，链尾最多 3）重试。
 * 遇到 auth 错误立即中止整条链；遇到可降级错误在当前模型重试耗尽（或 429/503 立即切下一个，省去长时间空等）后切下一级。
 */
export async function runWithFallbackChain<T>(
  chain: readonly LlmProvider[],
  call: (provider: LlmProvider, attempt: number) => Promise<T>,
  opts: {
    classify: (e: unknown) => LlmErrKind;
    attemptsPerModel?: number;
    fastSwitchOnRateLimit?: boolean;
    sleep?: (ms: number) => Promise<void>;
    onSwitch?: (fromModel: string, toModel: string, kind: LlmErrKind) => void;
  },
): Promise<{ result: T; provider: LlmProvider; log: ChainAttemptLog[] }> {
  if (!chain.length) throw new Error('重活模型降级链为空');
  const maxPerModel = Math.max(1, opts.attemptsPerModel ?? 2);
  const fastSwitch = opts.fastSwitchOnRateLimit ?? true;
  const log: ChainAttemptLog[] = [];
  let lastErr: unknown;

  for (let i = 0; i < chain.length; i++) {
    const provider = chain[i];
    const hasNext = i < chain.length - 1;
    const tries = hasNext ? maxPerModel : Math.max(maxPerModel, 3);
    for (let attempt = 1; attempt <= tries; attempt++) {
      try {
        const result = await call(provider, attempt);
        log.push({ model: provider.model, attempt, ok: true });
        return { result, provider, log };
      } catch (e) {
        lastErr = e;
        const kind = opts.classify(e);
        log.push({ model: provider.model, attempt, ok: false, errKind: kind, error: String((e as Error)?.message ?? e).slice(0, 200) });
        if (kind === 'auth') throw e;
        if (!shouldFallbackOn(kind)) throw e;
        // 还有下一级且当前级明确 429/5xx（比如网关该模型无可用账号），直接切下一级而不是死等 30 秒
        if (hasNext && fastSwitch && (kind === 'rate_limit' || kind === 'server')) {
          opts.onSwitch?.(provider.model, chain[i + 1].model, kind);
          break;
        }
        if (attempt < tries && opts.sleep && (kind === 'rate_limit' || kind === 'server' || kind === 'network')) {
          await opts.sleep(Math.min(8000, 1000 * 2 ** attempt));
        }
        if (attempt === tries && hasNext) {
          opts.onSwitch?.(provider.model, chain[i + 1].model, kind);
        }
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? '重活模型降级链全部失败'));
}
