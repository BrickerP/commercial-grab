// 快速档和重活档各自构造模型链，使用各自的网关与凭据。快速档的备用模型只用于打标。
import { randomUUID } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import type { ModelTier } from '@medo-radar/shared';
import type { AppConfig } from '../config/config';
import { KeyPool, modelFetch, parseKeys, pooledFetch } from './gateway';
import { buildHeavyChain, buildOpenAiCompatProvider, parseModelChain, unifiedOpenAiGatewayFetch } from './heavy-chain';

/** 思考档位。off 是关掉思考；其余是业务环节要的强度。 */
export type LlmEffort = 'off' | 'low' | 'high' | 'xhigh' | 'max';

export interface LlmProvider {
  readonly tier: ModelTier;
  readonly model: string;
  languageModel(id: string): unknown;
  /** level 是实际发出去的档位（记进流水），providerOptions 原样交给 SDK。 */
  thinking(effort: LlmEffort): { level: string; providerOptions: Record<string, unknown> };
  /** 网关不执行结构化输出约束（output_config.format、强制工具调用都被忽略）时为 true：LlmService 把 JSON Schema 写进 user 消息。 */
  readonly schemaInPrompt: boolean;
}

/** 保留导出名供已有测试使用：统一 OpenAI 兼容网关改写（关思考→reasoning_effort、MiniMax off→low、缓存与思考 token 归一化）。 */
export const gatewayFetch: typeof fetch = unifiedOpenAiGatewayFetch;

export const HEAVY_BETA = 'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14';

const anthropicThinking: LlmProvider['thinking'] = (effort) => effort === 'off'
  ? { level: 'off', providerOptions: { anthropic: { thinking: { type: 'disabled' }, structuredOutputMode: 'outputFormat' } } }
  : { level: effort, providerOptions: { anthropic: { thinking: { type: 'adaptive' }, effort, structuredOutputMode: 'outputFormat' } } };

export const anthropicGatewayFetch: typeof fetch = async (input, init) => {
  const res = await modelFetch(input, init);
  if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) return res;
  const data = await res.json() as { content?: { type?: string; signature?: unknown }[] };
  for (const c of data?.content ?? []) if (c.type === 'thinking' && typeof c.signature !== 'string') c.signature = '';
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(JSON.stringify(data), { status: res.status, statusText: res.statusText, headers });
};

export function buildProviderChains(cfg: AppConfig): Record<ModelTier, LlmProvider[]> {
  const { MEDO_RADAR_LLM_ENDPOINT: baseURL, MEDO_RADAR_LLM_MODEL: primary } = cfg;
  const keys = parseKeys(cfg.MEDO_RADAR_LLM_API_KEY);
  // 快速档和同一网关上的重活档共用一个 Key 池：按请求轮流使用，某个 Key 额度用完时两档一起避开它。
  // SDK 只拿第一个 Key 当占位，实际请求用哪个由 Key 池决定。
  const fetchImpl = pooledFetch(new KeyPool(keys), unifiedOpenAiGatewayFetch);
  const backups = parseModelChain(cfg.MEDO_RADAR_LLM_LABEL_FALLBACK_MODELS, []).filter((m) => m !== primary);
  const fast = keys.length && baseURL && primary
    ? [primary, ...backups].map((model) => buildOpenAiCompatProvider({ tier: 'fast', model, apiKey: keys[0], baseURL, fetchImpl }))
    : [];
  return { fast, heavy: buildHeavyProviders(cfg, fetchImpl) };
}

function buildHeavyProviders(cfg: AppConfig, fastFetch: typeof fetch): LlmProvider[] {
  // 仅当显式配了独立重活 Key + 端点 + 单模型名为 Claude/Opus 且没配降级链时，走 Anthropic 适配（兼容旧测试/回退）
  const explicitModels = (cfg.MEDO_RADAR_LLM_HEAVY_MODELS ?? '').trim();
  const singleModel = (cfg.MEDO_RADAR_LLM_HEAVY_MODEL ?? '').trim();
  if (!explicitModels && cfg.MEDO_RADAR_LLM_HEAVY_API_KEY && cfg.MEDO_RADAR_LLM_HEAVY_ENDPOINT && /claude|opus/i.test(singleModel)) {
    const p = createAnthropic({
      apiKey: cfg.MEDO_RADAR_LLM_HEAVY_API_KEY, baseURL: cfg.MEDO_RADAR_LLM_HEAVY_ENDPOINT, fetch: anthropicGatewayFetch,
      headers: { 'anthropic-beta': HEAVY_BETA, 'session-id': `medo-radar-${randomUUID()}` },
    });
    return [{ tier: 'heavy', model: singleModel, languageModel: (id) => p(id), thinking: anthropicThinking, schemaInPrompt: true }];
  }
  // 默认：统一 OpenAI 兼容降级链（DeepSeek-V4.1-Flash-1214 → MiniMax-M4）
  // 没显式配重活 Key/Endpoint 时复用快速档 OneAPI；显式单模型或降级链配置仍优先。
  const hasHeavyCred = Boolean(cfg.MEDO_RADAR_LLM_HEAVY_API_KEY && cfg.MEDO_RADAR_LLM_HEAVY_ENDPOINT);
  const hasFastCred = Boolean(cfg.MEDO_RADAR_LLM_API_KEY && cfg.MEDO_RADAR_LLM_ENDPOINT);
  if (!hasHeavyCred && !hasFastCred) return [];
  // 没配独立的重活 Key、端点也相同时复用快速档的 Key 池；独立配置的 Key 或端点另建一个池。
  const own = cfg.MEDO_RADAR_LLM_HEAVY_API_KEY;
  const endpoint = cfg.MEDO_RADAR_LLM_HEAVY_ENDPOINT;
  const fetchImpl = !own && (!endpoint || endpoint === cfg.MEDO_RADAR_LLM_ENDPOINT)
    ? fastFetch
    : pooledFetch(new KeyPool(parseKeys(own || cfg.MEDO_RADAR_LLM_API_KEY)), unifiedOpenAiGatewayFetch);
  return buildHeavyChain({
    MEDO_RADAR_LLM_API_KEY: cfg.MEDO_RADAR_LLM_API_KEY,
    MEDO_RADAR_LLM_ENDPOINT: cfg.MEDO_RADAR_LLM_ENDPOINT,
    MEDO_RADAR_LLM_HEAVY_API_KEY: cfg.MEDO_RADAR_LLM_HEAVY_API_KEY,
    MEDO_RADAR_LLM_HEAVY_ENDPOINT: cfg.MEDO_RADAR_LLM_HEAVY_ENDPOINT,
    MEDO_RADAR_LLM_HEAVY_MODELS: explicitModels || undefined,
    MEDO_RADAR_LLM_HEAVY_MODEL: singleModel || undefined,
  }, fetchImpl);
}
