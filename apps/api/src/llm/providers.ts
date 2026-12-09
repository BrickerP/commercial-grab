// 模型服务：只接一家 —— 企业模型平台（Databricks AI Gateway）上的 DeepSeek V4.1 Flash，按 token 计费，不设兜底。
// 这里管三件事：建模型、把统一的思考档位翻成参数、把网关和 DeepSeek 官方接口不一样的两处在请求与返回上改过来。
// LlmService 只管重试、记账，不认识任何参数名。
import { createDeepSeek } from '@ai-sdk/deepseek';
import type { AppConfig } from '../config/config';

/** 思考档位。off 是关掉思考；其余是业务环节要的强度。 */
export type LlmEffort = 'off' | 'low' | 'high' | 'max';

export interface LlmProvider {
  readonly model: string;
  languageModel(id: string): unknown;
  /** level 是实际发出去的档位（记进流水），providerOptions 原样交给 SDK。 */
  thinking(effort: LlmEffort): { level: string; providerOptions: Record<string, unknown> };
}

/**
 * DeepSeek V4 的思考默认是开的，要关必须显式传 disabled；强度档原样透传（定档规则见 llm.service 的 EFFORT_MID）。
 * schema 由 DeepSeek provider 写进 system、只发 json_object（网关不认严格 json_schema）。
 */
const deepseekThinking: LlmProvider['thinking'] = (effort) => effort === 'off'
  ? { level: 'off', providerOptions: { deepseek: { thinking: { type: 'disabled' } } } }
  : { level: effort, providerOptions: { deepseek: { thinking: { type: 'enabled' }, reasoningEffort: effort } } };

/**
 * 网关和 DeepSeek 官方接口有两处不一样（2026-12-09 实测），在这里改过来，SDK 照官方接口用：
 * 1) 网关不认 thinking 开关，传 disabled 照样思考；只认 reasoning_effort: "none"。所以关思考时把 thinking 换成它。
 * 2) 缓存命中数放在 prompt_tokens_details.cached_tokens，没有官方的 prompt_cache_hit_tokens；
 *    SDK 只读后者，不补上就永远记 0，缓存部分按未命中价算，费用高估。
 * 只用非流式（generateObject），返回体可以整个读出来改完再交回去。
 */
export const gatewayFetch: typeof fetch = async (input, init) => {
  let body = init?.body;
  if (typeof body === 'string') {
    const req = JSON.parse(body) as { thinking?: { type?: string }; reasoning_effort?: string };
    if (req.thinking?.type === 'disabled') {
      delete req.thinking;
      req.reasoning_effort = 'none';
      body = JSON.stringify(req);
    }
  }
  const res = await fetch(input, { ...init, body });
  if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) return res;
  const data = await res.json() as { usage?: Record<string, unknown> & { prompt_tokens_details?: { cached_tokens?: number } } };
  const u = data?.usage;
  if (u && u.prompt_cache_hit_tokens == null) {
    const hit = u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens;
    if (typeof hit === 'number') u.prompt_cache_hit_tokens = hit;
  }
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(JSON.stringify(data), { status: res.status, statusText: res.statusText, headers });
};

/** Key 或端点没配就返回 null，调用时报错。 */
export function buildProvider(cfg: AppConfig): LlmProvider | null {
  if (!cfg.MEDO_RADAR_LLM_API_KEY || !cfg.MEDO_RADAR_LLM_ENDPOINT) return null;
  const p = createDeepSeek({ apiKey: cfg.MEDO_RADAR_LLM_API_KEY, baseURL: cfg.MEDO_RADAR_LLM_ENDPOINT, fetch: gatewayFetch });
  return { model: cfg.MEDO_RADAR_LLM_MODEL, languageModel: (id) => p(id), thinking: deepseekThinking };
}
