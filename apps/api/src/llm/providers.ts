// 模型服务：两档。
// - 快速（fast）：DeepSeek V4.1 Flash，OpenAI 兼容端点（公司 OneAPI 或企业模型平台），沿用 DeepSeek 适配器。
// - 重活（heavy）：公司 OneAPI 统一 OpenAI 兼容协议的 4 级故障降级链：
//   Gemini 4 Neon → Kimi K3.1 Pro → MiniMax-M4 → DeepSeek-V4.1-Flash（2026-12-10 实测四模型全通）。
// 仅在显式配置 Anthropic 端点且单模型名含 Opus/Claude 时保留兼容路径，默认全部走统一 OpenAI 兼容链。
import { randomUUID } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createDeepSeek } from '@ai-sdk/deepseek';
import type { ModelTier } from '@medo-radar/shared';
import type { AppConfig } from '../config/config';
import { buildHeavyChain, unifiedOpenAiGatewayFetch } from './heavy-chain';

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

const deepseekThinking: LlmProvider['thinking'] = (effort) => effort === 'off'
  ? { level: 'off', providerOptions: { deepseek: { thinking: { type: 'disabled' } } } }
  : { level: effort, providerOptions: { deepseek: { thinking: { type: 'enabled' }, reasoningEffort: effort } } };

/** 保留导出名供已有测试使用：统一 OpenAI 兼容网关改写（关思考→reasoning_effort、MiniMax off→low、缓存与思考 token 归一化）。 */
export const gatewayFetch: typeof fetch = unifiedOpenAiGatewayFetch;

export const HEAVY_BETA = 'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14';

const anthropicThinking: LlmProvider['thinking'] = (effort) => effort === 'off'
  ? { level: 'off', providerOptions: { anthropic: { thinking: { type: 'disabled' }, structuredOutputMode: 'outputFormat' } } }
  : { level: effort, providerOptions: { anthropic: { thinking: { type: 'adaptive' }, effort, structuredOutputMode: 'outputFormat' } } };

export const anthropicGatewayFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) return res;
  const data = await res.json() as { content?: { type?: string; signature?: unknown }[] };
  for (const c of data?.content ?? []) if (c.type === 'thinking' && typeof c.signature !== 'string') c.signature = '';
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(JSON.stringify(data), { status: res.status, statusText: res.statusText, headers });
};

/** 构造两档模型：fast 返回单 provider，heavy 返回按优先级排序的降级链（主选在 [0]）。 */
export function buildProviderChains(cfg: AppConfig): { fast: LlmProvider | null; heavy: LlmProvider[] } {
  const fast = buildFast(cfg);
  const heavy = buildHeavyProviders(cfg);
  return { fast, heavy };
}

/** 兼容旧签名：返回各档的首选 provider。 */
export function buildProviders(cfg: AppConfig): Record<ModelTier, LlmProvider | null> {
  const chains = buildProviderChains(cfg);
  return { fast: chains.fast, heavy: chains.heavy[0] ?? null };
}

function buildFast(cfg: AppConfig): LlmProvider | null {
  if (!cfg.MEDO_RADAR_LLM_API_KEY || !cfg.MEDO_RADAR_LLM_ENDPOINT) return null;
  const p = createDeepSeek({ apiKey: cfg.MEDO_RADAR_LLM_API_KEY, baseURL: cfg.MEDO_RADAR_LLM_ENDPOINT, fetch: gatewayFetch });
  return { tier: 'fast', model: cfg.MEDO_RADAR_LLM_MODEL, languageModel: (id) => p(id), thinking: deepseekThinking, schemaInPrompt: false };
}

function buildHeavyProviders(cfg: AppConfig): LlmProvider[] {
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
  // 默认：统一 OpenAI 兼容 4 级降级链（Neon → Kimi K3.1 Pro → MiniMax-M4 → DeepSeek-V4.1-Flash）
  // 如果没显式配重活 Key/Endpoint，只有在至少配了重活 Key/Endpoint 或者没显式置空时复用快速档 OneAPI
  const hasHeavyCred = Boolean(cfg.MEDO_RADAR_LLM_HEAVY_API_KEY && cfg.MEDO_RADAR_LLM_HEAVY_ENDPOINT);
  const hasFastCred = Boolean(cfg.MEDO_RADAR_LLM_API_KEY && cfg.MEDO_RADAR_LLM_ENDPOINT);
  if (!hasHeavyCred && !hasFastCred) return [];
  if (!hasHeavyCred && !explicitModels && singleModel === '') return [];
  return buildHeavyChain({
    MEDO_RADAR_LLM_API_KEY: cfg.MEDO_RADAR_LLM_API_KEY,
    MEDO_RADAR_LLM_ENDPOINT: cfg.MEDO_RADAR_LLM_ENDPOINT,
    MEDO_RADAR_LLM_HEAVY_API_KEY: cfg.MEDO_RADAR_LLM_HEAVY_API_KEY,
    MEDO_RADAR_LLM_HEAVY_ENDPOINT: cfg.MEDO_RADAR_LLM_HEAVY_ENDPOINT,
    MEDO_RADAR_LLM_HEAVY_MODELS: explicitModels || undefined,
    MEDO_RADAR_LLM_HEAVY_MODEL: singleModel || undefined,
  });
}
