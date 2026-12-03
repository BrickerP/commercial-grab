// 模型服务商：每家一个适配器，管三件事 —— 建模型、把统一的思考档位翻成自家参数、算不算钱。
// LlmService 只管按顺序试、出错怎么换、熔断与记账，不认识任何一家的参数名。
//
// 顺序即优先级：magpie（自建模型网关上的 DeepSeek V4.1 Flash，订阅制）在前，zenmux（同一个模型，收费）兜底。
// 没配 key 的那家不进链，所以只配 ZenMux 时行为和接入 magpie 之前完全一样。
// 两家是同一个模型，参数形状相同（都走 DeepSeek provider），差别只在端点、模型名和记不记费用。
import { createDeepSeek } from '@ai-sdk/deepseek';
import type { AppConfig } from '../config/config';

/** 思考档位。off 是关掉思考；其余是业务环节要的强度，各家适配器再翻成自己认的档。 */
export type LlmEffort = 'off' | 'low' | 'high' | 'max';
export type ProviderName = 'magpie' | 'zenmux';
export const PROVIDER_NAMES: readonly ProviderName[] = ['magpie', 'zenmux'];

export interface LlmProvider {
  readonly name: ProviderName;
  /** 主模型；fallbackModel 是同一家里的兜底，没配就等于主模型。 */
  readonly model: string;
  readonly fallbackModel: string;
  /** 订阅制的服务商流水里费用记 0。 */
  readonly free: boolean;
  languageModel(id: string): unknown;
  /** level 是实际发出去的档位（记进流水），providerOptions 原样交给 SDK。 */
  thinking(effort: LlmEffort): { level: string; providerOptions: Record<string, unknown> };
}

/**
 * DeepSeek V4 的思考默认是开的，要关必须显式传 disabled；强度档原样透传（定档规则见 llm.service 的 EFFORT_MID）。
 * schema 由 DeepSeek provider 写进 system、只发 json_object（它们都不认严格 json_schema）。
 * 注意：magpie 的固定组回退到 WorkBuddy 时，关了思考也会想，思考 token 记在 reasoning_out 里。
 */
const deepseekThinking: LlmProvider['thinking'] = (effort) => effort === 'off'
  ? { level: 'off', providerOptions: { deepseek: { thinking: { type: 'disabled' } } } }
  : { level: effort, providerOptions: { deepseek: { thinking: { type: 'enabled' }, reasoningEffort: effort } } };

/**
 * magpie 网关上的固定组 group/deepseek-v4-1-flash（先 OpenCode Go，失败依次换 WorkBuddy 国际版、国内版），
 * 订阅制不按 token 收费，排第一。端点要带 /v1。
 */
function magpie(cfg: AppConfig): LlmProvider | null {
  if (!cfg.MEDO_RADAR_MAGPIE_API_KEY || !cfg.MEDO_RADAR_MAGPIE_ENDPOINT) return null;
  const p = createDeepSeek({ apiKey: cfg.MEDO_RADAR_MAGPIE_API_KEY, baseURL: cfg.MEDO_RADAR_MAGPIE_ENDPOINT });
  return {
    name: 'magpie', model: cfg.MEDO_RADAR_MAGPIE_MODEL, fallbackModel: cfg.MEDO_RADAR_MAGPIE_MODEL, free: true,
    languageModel: (id) => p(id), thinking: deepseekThinking,
  };
}

/** ZenMux 上的 DeepSeek V4.1 Flash（端点可换成 DeepSeek 官方，都走 DeepSeek provider），收费，兜底。 */
function zenmux(cfg: AppConfig): LlmProvider | null {
  if (!cfg.MEDO_RADAR_LLM_API_KEY) return null;
  const p = createDeepSeek({ apiKey: cfg.MEDO_RADAR_LLM_API_KEY, baseURL: cfg.MEDO_RADAR_LLM_ENDPOINT });
  return {
    name: 'zenmux', model: cfg.MEDO_RADAR_LLM_MODEL, fallbackModel: cfg.MEDO_RADAR_LLM_FALLBACK_MODEL || cfg.MEDO_RADAR_LLM_MODEL, free: false,
    languageModel: (id) => p(id), thinking: deepseekThinking,
  };
}

/** 按优先级排好的、配了 key 的服务商。 */
export function buildProviders(cfg: AppConfig): LlmProvider[] {
  return [magpie(cfg), zenmux(cfg)].filter((p): p is LlmProvider => p !== null);
}
