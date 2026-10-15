// 模型服务商：每家一个适配器，管三件事 —— 建模型、把统一的思考档位翻成自家参数、算不算钱。
// LlmService 只管按顺序试、出错怎么换、熔断与记账，不认识任何一家的参数名。
//
// 顺序即优先级：openai（OpenAI 兼容中转，不收费）在前，zenmux 兜底。没配 key 的那家不进链，
// 所以只配 ZenMux 时行为和接入 openai 之前完全一样。
import { createDeepSeek } from '@ai-sdk/deepseek';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { wrapLanguageModel, type LanguageModelMiddleware } from 'ai';
import type { AppConfig } from '../config/config';

/** 思考档位。off 是关掉思考；其余是业务环节要的强度，各家适配器再翻成自己认的档。 */
export type LlmEffort = 'off' | 'low' | 'high' | 'max';
export type ProviderName = 'openai' | 'zenmux';
export const PROVIDER_NAMES: readonly ProviderName[] = ['openai', 'zenmux'];

export interface LlmProvider {
  readonly name: ProviderName;
  /** 主模型；fallbackModel 是同一家里的兜底，没配就等于主模型。 */
  readonly model: string;
  readonly fallbackModel: string;
  /** 不收费的服务商流水里费用记 0。 */
  readonly free: boolean;
  languageModel(id: string): unknown;
  /** level 是实际发出去的档位（记进流水），providerOptions 原样交给 SDK。 */
  thinking(effort: LlmEffort): { level: string; providerOptions: Record<string, unknown> };
}

/**
 * 把 schema 写进 system，只发 json_object。
 * 中转会忽略 json_schema（实测给了必填字段照样缺），而 DeepSeek provider 本来就是这么做的 ——
 * 文案与位置照抄它，两家模型看到的提示词逐字一致，换服务商不改变模型拿到的东西。
 */
export const schemaInSystem: LanguageModelMiddleware = {
  transformParams: async ({ params }) => {
    const rf = params.responseFormat;
    if (rf?.type !== 'json' || rf.schema == null) return params;
    return {
      ...params,
      responseFormat: { type: 'json' },
      prompt: [{ role: 'system', content: 'Return JSON that conforms to the following schema: ' + JSON.stringify(rf.schema) }, ...params.prompt],
    };
  },
};

/**
 * OpenAI 兼容中转（gpt-6.1-sol），不收费，排第一。
 * 它认 low / medium / high / xhigh / max 五档，传 none 等于不思考（实测思考 token 为 0）。
 * 要思考的环节在这家统一用 medium（2026-10-15 定），不跟各环节传进来的档位走；不思考的照常关。
 */
function openai(cfg: AppConfig): LlmProvider | null {
  if (!cfg.MEDO_RADAR_OPENAI_API_KEY || !cfg.MEDO_RADAR_OPENAI_ENDPOINT) return null;
  const p = createOpenAICompatible({ name: 'openai', apiKey: cfg.MEDO_RADAR_OPENAI_API_KEY, baseURL: cfg.MEDO_RADAR_OPENAI_ENDPOINT });
  return {
    name: 'openai', model: cfg.MEDO_RADAR_OPENAI_MODEL, fallbackModel: cfg.MEDO_RADAR_OPENAI_MODEL, free: true,
    languageModel: (id) => wrapLanguageModel({ model: p(id), middleware: schemaInSystem }),
    thinking: (effort) => effort === 'off'
      ? { level: 'off', providerOptions: { openai: { reasoningEffort: 'none' } } }
      : { level: 'medium', providerOptions: { openai: { reasoningEffort: 'medium' } } },
  };
}

/**
 * ZenMux 上的 DeepSeek V4.1 Flash（端点可换成 DeepSeek 官方，都走 DeepSeek provider），收费，兜底。
 * DeepSeek V4 的思考默认是开的，要关必须显式传 disabled；强度档原样透传（定档规则见 llm.service 的 EFFORT_MID）。
 */
function zenmux(cfg: AppConfig): LlmProvider | null {
  if (!cfg.MEDO_RADAR_LLM_API_KEY) return null;
  const p = createDeepSeek({ apiKey: cfg.MEDO_RADAR_LLM_API_KEY, baseURL: cfg.MEDO_RADAR_LLM_ENDPOINT });
  return {
    name: 'zenmux', model: cfg.MEDO_RADAR_LLM_MODEL, fallbackModel: cfg.MEDO_RADAR_LLM_FALLBACK_MODEL || cfg.MEDO_RADAR_LLM_MODEL, free: false,
    languageModel: (id) => p(id),
    thinking: (effort) => effort === 'off'
      ? { level: 'off', providerOptions: { deepseek: { thinking: { type: 'disabled' } } } }
      : { level: effort, providerOptions: { deepseek: { thinking: { type: 'enabled' }, reasoningEffort: effort } } },
  };
}

/** 按优先级排好的、配了 key 的服务商。 */
export function buildProviders(cfg: AppConfig): LlmProvider[] {
  return [openai(cfg), zenmux(cfg)].filter((p): p is LlmProvider => p !== null);
}
