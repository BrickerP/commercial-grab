// 模型服务：两档，不设兜底，重活档失败也不降到快速档（两档输出质量不同，混用会让标注统计和回放失真）。
// - 快速（fast）：DeepSeek V4.1 Flash，OpenAI 兼容端点（公司 OneAPI 或企业模型平台），沿用 DeepSeek 适配器。
// - 重活（heavy）：Claude Opus 5.5，公司 OneAPI 的 Anthropic 协议端点。
// 这里管三件事：建模型、把统一的思考档位翻成参数、把网关和官方接口不一样的地方在请求与返回上改过来。
// LlmService 只管选档、重试、记账，不认识任何参数名。
import { randomUUID } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createDeepSeek } from '@ai-sdk/deepseek';
import type { ModelTier } from '@medo-radar/shared';
import type { AppConfig } from '../config/config';

/** 思考档位。off 是关掉思考；其余是业务环节要的强度。 */
export type LlmEffort = 'off' | 'low' | 'high' | 'max';

export interface LlmProvider {
  readonly tier: ModelTier;
  readonly model: string;
  languageModel(id: string): unknown;
  /** level 是实际发出去的档位（记进流水），providerOptions 原样交给 SDK。 */
  thinking(effort: LlmEffort): { level: string; providerOptions: Record<string, unknown> };
  /** 网关不执行结构化输出约束（output_config.format、强制工具调用都被忽略）时为 true：LlmService 把 JSON Schema 写进 user 消息。 */
  readonly schemaInPrompt: boolean;
}

/**
 * DeepSeek V4 的思考默认是开的，要关必须显式传 disabled；强度档原样透传（定档规则见 llm.service 的 EFFORT_MID）。
 * schema 由 DeepSeek provider 写进 system、只发 json_object（网关不认严格 json_schema）。
 */
const deepseekThinking: LlmProvider['thinking'] = (effort) => effort === 'off'
  ? { level: 'off', providerOptions: { deepseek: { thinking: { type: 'disabled' } } } }
  : { level: effort, providerOptions: { deepseek: { thinking: { type: 'enabled' }, reasoningEffort: effort } } };

/**
 * 快速档的网关和 DeepSeek 官方接口有两处不一样，在这里改过来，SDK 照官方接口用：
 * 1) Databricks 网关不认 thinking 开关，传 disabled 照样思考；只认 reasoning_effort: "none"。所以关思考时把 thinking 换成它
 *    （2026-12-09 实测）。公司 OneAPI 两种写法都认（2026-12-10 实测 reasoning_tokens 为 0），统一换掉不影响它。
 * 2) 缓存命中数放在 prompt_tokens_details.cached_tokens，没有官方的 prompt_cache_hit_tokens；
 *    SDK 只读后者，不补上就永远记 0，缓存部分按未命中价算，费用高估。两个网关都是这样（OneAPI 2026-12-10 实测）。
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
  return rewrap(res, data);
};

/** 重活档要带的 beta 头：交错思考、细粒度工具流。 */
export const HEAVY_BETA = 'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14';

/**
 * Anthropic 协议的思考档位：off 显式关思考；low / high / max 开自适应思考，强度原样放进 effort（SDK 发成 output_config.effort）。
 * OneAPI 上的模型 id（Opus 5.5）不在 SDK 的模型表里，SDK 会按「未知旧模型」处理、默认用强制工具调用出 JSON，
 * 而强制工具调用和思考不能同时开；所以固定 structuredOutputMode = outputFormat，让 SDK 把返回的正文当 JSON 解析。
 */
const anthropicThinking: LlmProvider['thinking'] = (effort) => effort === 'off'
  ? { level: 'off', providerOptions: { anthropic: { thinking: { type: 'disabled' }, structuredOutputMode: 'outputFormat' } } }
  : { level: effort, providerOptions: { anthropic: { thinking: { type: 'adaptive' }, effort, structuredOutputMode: 'outputFormat' } } };

/**
 * 重活档的 OneAPI 网关（2026-12-10 实测，Opus 5.5 走网关的 Kiro 渠道）：
 * 1) 返回的 thinking 块没有 signature，SDK 的返回体校验要求它是字符串，缺了整次调用报「Invalid JSON response」。补成空串。
 * 2) output_config.format 与强制工具调用都被忽略，模型照样回正文，所以 schema 要写进 user 消息（schemaInPrompt）；
 *    网关还会注入自己的系统提示，压过我们的 system，输出格式只写在 system 里模型不照做。
 */
export const anthropicGatewayFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) return res;
  const data = await res.json() as { content?: { type?: string; signature?: unknown }[] };
  for (const c of data?.content ?? []) if (c.type === 'thinking' && typeof c.signature !== 'string') c.signature = '';
  return rewrap(res, data);
};

function rewrap(res: Response, data: unknown): Response {
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(JSON.stringify(data), { status: res.status, statusText: res.statusText, headers });
}

/** Key 或端点没配的档是 null，调用到它时报错。 */
export function buildProviders(cfg: AppConfig): Record<ModelTier, LlmProvider | null> {
  return { fast: buildFast(cfg), heavy: buildHeavy(cfg) };
}

function buildFast(cfg: AppConfig): LlmProvider | null {
  if (!cfg.MEDO_RADAR_LLM_API_KEY || !cfg.MEDO_RADAR_LLM_ENDPOINT) return null;
  const p = createDeepSeek({ apiKey: cfg.MEDO_RADAR_LLM_API_KEY, baseURL: cfg.MEDO_RADAR_LLM_ENDPOINT, fetch: gatewayFetch });
  return { tier: 'fast', model: cfg.MEDO_RADAR_LLM_MODEL, languageModel: (id) => p(id), thinking: deepseekThinking, schemaInPrompt: false };
}

/**
 * OneAPI 对 Opus 5.5 要求带稳定的客户端会话标识（HTTP 头 session-id），缺了返回 400 SESSION_REQUIRED（2026-12-10 实测）。
 * 一个进程一个会话 id 就够：网关只校验有没有、稳不稳定，不按它做上下文。
 */
function buildHeavy(cfg: AppConfig): LlmProvider | null {
  if (!cfg.MEDO_RADAR_LLM_HEAVY_API_KEY || !cfg.MEDO_RADAR_LLM_HEAVY_ENDPOINT) return null;
  const p = createAnthropic({
    apiKey: cfg.MEDO_RADAR_LLM_HEAVY_API_KEY, baseURL: cfg.MEDO_RADAR_LLM_HEAVY_ENDPOINT, fetch: anthropicGatewayFetch,
    headers: { 'anthropic-beta': HEAVY_BETA, 'session-id': `medo-radar-${randomUUID()}` },
  });
  return { tier: 'heavy', model: cfg.MEDO_RADAR_LLM_HEAVY_MODEL, languageModel: (id) => p(id), thinking: anthropicThinking, schemaInPrompt: true };
}
