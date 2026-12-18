// LLM 统一入口：Vercel AI SDK，两档模型 + 进程内按档并发信号量（fast 4 / heavy 2）。
// 快速档的 Stream 打标可配置备用模型，每个模型只试一次，共享同一个快速档并发位。
// 重活档保持原策略。每次调用都记录实际模型、思考档位和结果。
import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { PROMPT_EFFORT, PROMPT_TIER, type Budget, type ModelTier } from '@medo-radar/shared';
import { APICallError, generateObject, NoObjectGeneratedError, Output, streamText, type LanguageModel } from 'ai';
import { z } from 'zod';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { DispatchDeadline, timeLeft } from '../common/dispatch-deadline';
import { TaskContext } from '../tasks/task-context';
import { TierConcurrencyLimiter, TierSemaphore } from './concurrency';
import { defaultPriceForModel, isDeepSeekModel, shouldFallbackOn } from './heavy-chain';
import { buildProviderChains, type LlmEffort, type LlmProvider } from './providers';

export type { LlmEffort } from './providers';

/**
 * 业务调用默认的思考档位，按中位规则取 high，不用最高档。DeepSeek 的思考 token 计入 max_tokens：max 档常常在额度内还没写出
 * 结果就被截断，耗时也更容易超过网关对非流式响应的 300 秒上限（2026-12-18 按生产流水回放）。
 */
export const EFFORT_MID: LlmEffort = 'high';
/**
 * 打标是机械结构化任务；2026-12-17 测得 DeepSeek-1214 在 8 并发下开思考会在 100 秒超时，关闭思考全部返回。
 * 当时模型请求还在 HTTP/2 单连接上串行（gateway.ts），超时里可能有排队的时间。
 */
export const LABEL_EFFORT: LlmEffort = 'off';
export type LlmUsage = { model: string; tokens_in: number; cached_in: number; tokens_out: number; reasoning_out: number; cost_usd: number; ms: number; transport: string };
/** seq 与 llm_calls 的任务内序号一致，便于逐条核对证据使用的实际模型。 */
export type LlmResult<T> = { value: T; usage: LlmUsage; seq?: number };
export type LlmPrice = { in_per_1m: number; out_per_1m: number; cache_in_per_1m: number };

export const DEFAULT_PRICES: Record<ModelTier, LlmPrice> = {
  fast: { in_per_1m: 0.15, out_per_1m: 0.6, cache_in_per_1m: 0.003 },
  heavy: { in_per_1m: 2.0, out_per_1m: 12.0, cache_in_per_1m: 0.2 },
};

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

export type LlmOpts = {
  maxOutputTokens?: number;
  temperature?: number;
  task?: string;
  tier?: ModelTier;
  thinking?: LlmEffort;
  model?: string;
  /** 本次 object 调用的总预算，包含排队、退避、重试和切链；未指定时按档位取 300/600 秒。 */
  timeoutMs?: number;
  /** 业务的绝对截止时间。包含排队、冷却以及本次模型调用的全部尝试。 */
  deadlineMs?: number;
  /** 仅第一次派发前核对已有拒绝记录。抛出时不进入队列、不记调用流水。 */
  beforeRequest?: (fingerprint: string) => void;
  /** 本次调用注入的经验条目 id（落进 llm_calls.lesson_ids，便于追溯与统计） */
  lessonIds?: string[];
};

export type LlmCall = LlmUsage & {
  task: string;
  effort: string;
  attempt: number;
  outcome: 'ok' | 'ok_loose' | 'error';
  prompt_sha: string;
  warnings: string;
  error: string;
  lesson_ids?: string[];
};

export interface LlmApi {
  object<T>(schema: z.ZodType<T>, system: string, user: string, opts?: LlmOpts): Promise<LlmResult<T>>;
}

export function tierOf(opts: Pick<LlmOpts, 'tier' | 'task'> = {}): ModelTier {
  return opts.tier ?? PROMPT_TIER[opts.task ?? ''] ?? 'fast';
}
export function effortOf(opts: Pick<LlmOpts, 'thinking' | 'task'> = {}): LlmEffort {
  return PROMPT_EFFORT[opts.task ?? ''] ?? opts.thinking ?? 'off';
}

export function schemaPrompt(schema: z.ZodType<unknown>): string {
  const js = z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' });
  return `\n\n---\n输出要求：只输出一个 JSON 对象，不要代码块，不要 JSON 之外的任何文字。对象符合下面的 JSON Schema：\n${JSON.stringify(js)}`;
}

export function extractJson(text: string): unknown {
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error('输出里没有 JSON 对象');
  const body = text.slice(s, e + 1);
  try { return JSON.parse(body); } catch (err) {
    try { return JSON.parse(body + ']}'); } catch { /* 继续往回砍 */ }
    let k = body.lastIndexOf('}', body.length - 2);
    for (let i = 0; i < 40 && k > 0; i++) {
      try { return JSON.parse(body.slice(0, k + 1) + ']}'); } catch { /* 再往前砍 */ }
      k = body.lastIndexOf('}', k - 1);
    }
    throw err;
  }
}

const shortHash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0,16);
function requestIdentity(schema: z.ZodType<unknown>, system: string, prompt: string, settings: {
  task: string; model: string; effort: string; maxOutputTokens: number; temperature?: number; stream: boolean;
}) {
  const shape = JSON.stringify(z.toJSONSchema(schema, { unrepresentable:'any', io:'input' }));
  const contract = shortHash(JSON.stringify([settings,system,shape]));
  const inputHash = shortHash(prompt);
  const size = Math.ceil((Buffer.byteLength(system) + Buffer.byteLength(prompt) + Buffer.byteLength(shape)) / 1024);
  return { contract, inputHash, size, fingerprint:shortHash(contract + inputHash) };
}

const SAFE_CODES = new Set([
  'invalid_request_error','invalid_request','invalid_parameter','invalid_value','invalid_type','invalid_json',
  'missing_required_parameter','unsupported_parameter','unsupported_value','unsupported_model','model_not_found',
  'context_length_exceeded','input_too_long','request_too_large','invalid_prompt','invalid_json_schema',
  'content_policy_violation','content_filter','content_filter_error','moderation_blocked',
]);

/** 只保存白名单提取并清理过的传输诊断；不保存消息、请求、响应原文或凭据。 */
export type TransportDiagnostic = { status?: number; code?: string; type?: string; requestId?: string };

const REQUEST_ID_HEADERS = [
  'x-request-id', 'request-id', 'openai-request-id', 'anthropic-request-id',
  'x-oneapi-request-id', 'x-ms-request-id', 'apim-request-id', 'x-amzn-requestid',
  'x-amz-request-id', 'x-goog-request-id', 'x-ds-trace-id', 'cf-ray',
  'x-correlation-id', 'x-trace-id',
] as const;
const TRANSPORT_LIMITS = { code: 80, type: 80, requestId: 128 };
const MAX_ERROR_BODY_CHARS = 256 * 1024;
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const SECRET_TOKEN_RE = /^(?:sk|rk|pk|ak|gh[pousr]|github_pat|glpat|xox[baprs]|AIza|AKIA|ASIA)[-_]/i;
const JWT_RE = /^eyJ[A-Za-z0-9_-]{8,}\./;
const SENSITIVE_WORD_RE = /(?:^|[-_.])(?:secret|password|passwd|authorization|cookie|credential)(?:[-_.]|$)/i;
const SENSITIVE_REQUEST_ID_RE = /(?:^|[-_.])(?:token|api[-_]?key)(?:[-_.]|$)/i;

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function decodeObject(value: unknown): Record<string, unknown> | undefined {
  const object = asObject(value);
  if (object) return object;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > MAX_ERROR_BODY_CHARS) return undefined;
  try { return asObject(JSON.parse(text)); } catch { return undefined; }
}

function headerPairs(headers: unknown): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((value, key) => out.push([key.toLowerCase(), value]));
    return out;
  }
  const object = asObject(headers);
  if (!object) return out;
  for (const [key, value] of Object.entries(object)) {
    if (typeof value === 'string') out.push([key.toLowerCase(), value]);
    else if (Array.isArray(value)) for (const item of value) if (typeof item === 'string') out.push([key.toLowerCase(), item]);
  }
  return out;
}

type ErrorLayer = { raw: Record<string, unknown>; data?: Record<string, unknown>; body?: Record<string, unknown>; response?: Record<string, unknown> };

function errorLayers(error: unknown): ErrorLayer[] {
  const layers: ErrorLayer[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth++) {
    const raw = asObject(current);
    if (!raw || seen.has(raw)) break;
    seen.add(raw);
    layers.push({ raw, data: decodeObject(raw.data), body: decodeObject(raw.responseBody), response: asObject(raw.response) });
    current = raw.cause;
  }
  return layers;
}

/** 只有带 HTTP 响应结构或 SDK APICallError 字段的层才是上游错误；本地 AbortError 的 errno 不能冒充供应商 code。 */
function upstreamLayer(layer: ErrorLayer) {
  const raw = layer.raw;
  const status = raw.statusCode ?? raw.status;
  return APICallError.isInstance(layer.raw) || Boolean(layer.response || layer.data || layer.body || raw.responseHeaders
    || typeof status === 'number' || typeof raw.isRetryable === 'boolean'
    || typeof raw.url === 'string' && typeof raw.requestBodyValues === 'object');
}

function collectCodes(layers: ErrorLayer[]): unknown[] {
  const out: unknown[] = [];
  for (const layer of layers) {
    const error = asObject(layer.data?.error);
    if (error) out.push(error.code, error.error_code, error.errorCode);
  }
  for (const layer of layers) {
    const error = asObject(layer.body?.error);
    if (error) out.push(error.code, error.error_code, error.errorCode);
  }
  for (const layer of layers) if (layer.data) out.push(layer.data.code, layer.data.error_code, layer.data.errorCode);
  for (const layer of layers) if (layer.body) out.push(layer.body.code, layer.body.error_code, layer.body.errorCode);
  for (const layer of layers) if (upstreamLayer(layer)) out.push(layer.raw.error_code, layer.raw.errorCode, layer.raw.code);
  return out;
}

function collectTypes(layers: ErrorLayer[]): unknown[] {
  const out: unknown[] = [];
  for (const layer of layers) {
    const error = asObject(layer.data?.error);
    if (error) out.push(error.type, error.error_type, error.errorType);
  }
  for (const layer of layers) {
    const error = asObject(layer.body?.error);
    if (error) out.push(error.type, error.error_type, error.errorType);
  }
  for (const layer of layers) if (layer.data) out.push(layer.data.type, layer.data.error_type, layer.data.errorType);
  for (const layer of layers) if (layer.body) out.push(layer.body.type, layer.body.error_type, layer.body.errorType);
  for (const layer of layers) if (upstreamLayer(layer)) out.push(layer.raw.type, layer.raw.error_type, layer.raw.errorType);
  return out;
}

function collectRequestIds(layers: ErrorLayer[]): unknown[] {
  const out: unknown[] = [];
  for (const layer of layers) {
    for (const headers of [layer.raw.responseHeaders, layer.response?.headers]) {
      const pairs = headerPairs(headers);
      if (!pairs.length) continue;
      for (const name of REQUEST_ID_HEADERS) {
        for (const [key, value] of pairs) if (key === name) out.push(value);
      }
    }
  }
  for (const layer of layers) if (upstreamLayer(layer)) {
    out.push(layer.raw.requestId, layer.raw.request_id, layer.raw['request-id'], layer.raw.providerRequestId, layer.raw.provider_request_id);
  }
  for (const layer of layers) {
    for (const object of [layer.data, layer.body]) {
      if (!object) continue;
      out.push(object.request_id, object.requestId, object['request-id'], object.provider_request_id, object.providerRequestId);
      const error = asObject(object.error);
      if (error) out.push(error.request_id, error.requestId, error['request-id'], error.provider_request_id, error.providerRequestId);
    }
  }
  return out;
}

function cleanToken(value: unknown, limit: number, requestId = false): string | undefined {
  const text = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : value;
  if (typeof text !== 'string' || text.length > 64 * 1024) return undefined;
  const token = text.trim();
  if (!token || !TOKEN_RE.test(token)) return undefined;
  if (SECRET_TOKEN_RE.test(token) || JWT_RE.test(token) || SENSITIVE_WORD_RE.test(token)) return undefined;
  if (requestId && SENSITIVE_REQUEST_ID_RE.test(token)) return undefined;
  return token.slice(0, limit);
}

function firstToken(values: unknown[], limit: number, requestId = false): string | undefined {
  for (const value of values) {
    const token = cleanToken(value, limit, requestId);
    if (token) return token;
  }
  return undefined;
}

/** 从 AI SDK APICallError 的响应头、响应体和 data（以及流式 ProviderStreamError）提取安全诊断。 */
export function extractTransport(error: unknown): TransportDiagnostic {
  try {
    if (error instanceof ModelRequestRejected) return JSON.parse(error.transport) as TransportDiagnostic;
    const layers = errorLayers(error);
    if (!layers.length) return {};
    const diagnostic: TransportDiagnostic = {};
    for (const layer of layers) {
      let found: number | undefined;
      for (const value of [layer.raw.statusCode, layer.raw.status, layer.response?.status, layer.data?.statusCode,
        layer.data?.status_code, layer.data?.status, layer.body?.statusCode, layer.body?.status_code, layer.body?.status]) {
        if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) { found = value; break; }
        if (typeof value === 'string' && /^[1-5]\d\d$/.test(value.trim())) { found = Number(value.trim()); break; }
      }
      if (found !== undefined) { diagnostic.status = found; break; }
    }
    const code = firstToken(collectCodes(layers), TRANSPORT_LIMITS.code);
    const type = firstToken(collectTypes(layers), TRANSPORT_LIMITS.type);
    const requestId = firstToken(collectRequestIds(layers), TRANSPORT_LIMITS.requestId, true);
    if (code) diagnostic.code = code;
    if (type) diagnostic.type = type;
    if (requestId) diagnostic.requestId = requestId;
    return diagnostic;
  } catch {
    return {};
  }
}

function rejectionCode(e: unknown, diagnostic: TransportDiagnostic) {
  const first = errorLayers(e)[0];
  const dataError = asObject(first?.data?.error);
  const primary = [dataError?.code, first?.raw.code, dataError?.type];
  for (const code of primary) {
    if (typeof code === 'string' && SAFE_CODES.has(code)) return code;
  }
  for (const code of [diagnostic.code, diagnostic.type]) {
    if (code && SAFE_CODES.has(code)) return code;
  }
  return 'unknown';
}

/** 仅安全枚举、摘要和清理后的诊断可以进入任务记录，不把上游消息、请求或凭据挂到异常上。 */
export class ModelRequestRejected extends Error {
  readonly fingerprint: string;
  readonly contract: string;
  readonly inputHash: string;
  readonly transport: string;
  constructor(readonly statusCode: number | undefined, readonly code: string, id: ReturnType<typeof requestIdentity>,
    diagnostic?: TransportDiagnostic) {
    super((statusCode ? 'HTTP ' + statusCode + ' ' : '') + '请求被上游拒绝（' + id.size + ' KiB，' + id.fingerprint +
      '，合同 ' + id.contract + '，输入 ' + id.inputHash + '，代码 ' + code + '）');
    this.name = 'ModelRequestRejected';
    this.fingerprint = id.fingerprint;
    this.contract = id.contract;
    this.inputHash = id.inputHash;
    this.transport = JSON.stringify(diagnostic ?? {});
  }
}

class IncompleteReply extends Error {
  constructor(readonly finishReason: string, readonly usage: TokenUsage) {
    super('模型未正常结束');
    this.name = 'IncompleteReply';
  }
}

export type LlmErrKind = 'schema' | 'timeout' | 'network' | 'auth' | 'rejected' | 'rate_limit' | 'server' | 'other';
export function classifyErr(e: unknown): LlmErrKind {
  if (e instanceof ModelRequestRejected) return 'rejected';
  if (e instanceof IncompleteReply || NoObjectGeneratedError.isInstance(e)) return 'schema';
  const err = e as { name?: string; message?: string; statusCode?: number; status?: number };
  const status = err?.statusCode ?? err?.status;
  if (status === 401 || status === 402 || status === 403) return 'auth';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limit';
  if (typeof status === 'number' && status >= 500) return 'server';
  // 其余 4xx 是确定性客户端/网关拒绝；408/409/425/429 等可恢复技术状态仍走原分类重试。
  if (typeof status === 'number' && status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status)) return 'rejected';
  const msg = String(err?.message ?? '');
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || /abort|timed? ?out/i.test(msg)) return 'timeout';
  if (/cannot connect|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|other side closed/i.test(msg)) return 'network';
  return 'other';
}

export const MAX_ATTEMPTS = 3;

/** 结构校验失败后的重试仍沿用调用方档位，只追加更严格的输出约束，不自动关闭思考。 */
export const SCHEMA_RETRY_INSTRUCTION = '\n严格按下列结构重写。只返回一个完整对象，字段不得超长、增补或改名。先保证必填字段齐全、JSON 完整闭合；精简每段文字和列表，避免任何字段超长。';

/** 模型标识被网关明确判定不可用：换备用可能恢复，同一个模型重发没有意义。 */
export function isModelUnavailable(diagnostic: TransportDiagnostic): boolean {
  return diagnostic.code === 'model_not_found' || diagnostic.code === 'unsupported_model';
}

export function backoffMs(kind: LlmErrKind, attempt: number, tier: ModelTier): number {
  if (tier === 'heavy' && kind === 'rate_limit') return 30_000 * attempt;
  return Math.min(8000, 1000 * 2 ** attempt);
}

/** 某些网关用 503 表达并发满载。只识别明确的等待指示，不能据此重试鉴权错误。 */
export function capacityDelay(err: unknown, now: number): number | null {
  const kind = classifyErr(err);
  if (kind !== 'rate_limit' && kind !== 'server') return null;
  const e = err as { message?: string; responseHeaders?: Record<string,string> };
  const header = Object.entries(e.responseHeaders ?? {}).find(([key]) => key.toLowerCase() === 'retry-after')?.[1]?.trim();
  const raw = String(e.message ?? '');
  const seconds = raw.match(/\bretry[\s-]+after\s+(\d{1,6})\s*(?:s(?:ec(?:ond)?s?)?)\b/i)?.[1];
  if (header && /^\d{1,6}$/.test(header)) return Number(header) * 1000;
  if (header && Number.isFinite(Date.parse(header))) return Math.max(0,Date.parse(header)-now);
  if (seconds) return Number(seconds)*1000;
  return kind === 'rate_limit' || /concurrency capacity|no eligible accounts available/i.test(raw) ? 0 : null;
}

export function isPeak(at: Date): boolean {
  const d = at.getUTCDay(), h = at.getUTCHours();
  return d >= 1 && d <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
}

@Injectable()
export class LlmService implements LlmApi {
  private readonly log = new Logger('llm');
  private readonly fastChain: LlmProvider[];
  private readonly heavyChain: LlmProvider[];
  /** 进程内按模型档并发信号量：默认快档 4、重活档 2，可按策略预算动态同步。 */
  readonly limiter = new TierConcurrencyLimiter();
  private readonly cooling = new Map<string,{ until: number; stable: number; gate: TierSemaphore }>();
  prices: Record<ModelTier, LlmPrice> = { fast: { ...DEFAULT_PRICES.fast }, heavy: { ...DEFAULT_PRICES.heavy } };
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  now = (): number => Date.now();

  constructor(@Inject(APP_CONFIG) cfg: AppConfig, private readonly ctx: TaskContext) {
    const chains = buildProviderChains(cfg);
    this.fastChain = chains.fast;
    this.heavyChain = chains.heavy;
  }

  get ready(): boolean { return this.fastChain.length > 0; }
  readyTier(tier: ModelTier): boolean { return tier === 'heavy' ? this.heavyChain.length > 0 : this.fastChain.length > 0; }
  /** 暴露重活降级链顺序，供诊断与日志查看。 */
  heavyModels(): string[] { return this.heavyChain.map((p) => p.model); }

  /** 从策略预算同步两档单价与全局并发上限。 */
  syncBudget(b: Budget): void {
    this.prices = pricesFromBudget(b);
    this.limiter.setLimits({
      fast: Number(b.llm_fast_concurrency) > 0 ? Number(b.llm_fast_concurrency) : undefined,
      heavy: Number(b.llm_heavy_concurrency) > 0 ? Number(b.llm_heavy_concurrency) : undefined,
    });
  }

  /**
   * 计算费用：优先按实际命中模型查参考价（降级到 DeepSeek 时用快档价，不按高价算）；
   * 若未传 model 或命中该档主模型，用策略配置的该档单价。只有实际命中 DeepSeek 时才适用峰值翻倍。
   */
  cost(tokensIn: number, tokensOut: number, cachedIn = 0, at = new Date(this.now()), tier: ModelTier = 'fast', model?: string): number {
    const primary = (tier === 'fast' ? this.fastChain : this.heavyChain)[0]?.model;
    const p = model && primary && model !== primary
      ? (isDeepSeekModel(model) ? this.prices.fast : defaultPriceForModel(model))
      : this.prices[tier];
    const cached = Math.min(Math.max(cachedIn, 0), tokensIn);
    const peak = isPeak(at) && ((tier === 'fast' && (!model || model === primary)) || isDeepSeekModel(model ?? ''));
    const usd = ((tokensIn - cached) * p.in_per_1m + cached * p.cache_in_per_1m + tokensOut * p.out_per_1m) / 1e6 * (peak ? 2 : 1);
    return Math.round(usd * 1e5) / 1e5;
  }

  target(opts: Pick<LlmOpts, 'model' | 'tier' | 'task'> = {}): string {
    return opts.model || this.needChain(tierOf(opts))[0].model;
  }

  private needChain(tier: ModelTier, task?: string): LlmProvider[] {
    if (tier === 'heavy') {
      if (this.heavyChain.length) return this.heavyChain;
      throw new Error('没有可用的模型服务：重活模型 MEDO_RADAR_LLM_HEAVY_API_KEY 或 MEDO_RADAR_LLM_HEAVY_ENDPOINT 没配');
    }
    if (this.fastChain.length) return task === 'label' ? this.fastChain : [this.fastChain[0]];
    throw new Error('没有可用的模型服务：MEDO_RADAR_LLM_API_KEY 或 MEDO_RADAR_LLM_ENDPOINT 没配');
  }

  /** 冷却只占同一模型的恢复队列。真正发请求才占用档位，避免一条拥堵链拖死其他模型。 */
  private async request(id: string, tier: ModelTier, attempt: number, deadline: number | undefined,
    send: (remaining: number) => Promise<GenResult>): Promise<GenResult> {
    const left = timeLeft(deadline, this.now());
    const signal = Number.isFinite(left) ? AbortSignal.timeout(left) : undefined;
    for (;;) {
      const entry = this.cooling.get(id);
      timeLeft(deadline, this.now(), entry?.until);
      const run = async () => {
        const until = entry?.until ?? 0;
        timeLeft(deadline, this.now(), until);
        const delay = until - this.now();
        if (delay > 0) await this.sleep(delay);
        timeLeft(deadline, this.now());
        return this.limiter.run(tier, async () => {
          // 排队期间其他请求可能才收到 429，重新入恢复队列，不发出旧并发窗口下的请求。
          const current = this.cooling.get(id);
          if (current && (current !== entry || current.until > until)) return null;
          try {
            const response = await send(timeLeft(deadline, this.now()));
            if (entry && this.cooling.get(id) === entry && ++entry.stable >= 2) this.cooling.delete(id);
            return response;
          } catch (error) {
            const retry = capacityDelay(error, this.now());
            if (retry !== null) {
              const state = this.cooling.get(id) ?? { until: 0, stable: 0, gate: new TierSemaphore(1) };
              const wait = Math.max(retry, backoffMs('rate_limit', attempt, tier)) + 200 + Math.floor(Math.random() * 800);
              state.until = Math.max(state.until, this.now() + wait);
              state.stable = 0;
              this.cooling.set(id, state);
            } else if (entry) entry.stable = 0;
            throw error;
          }
        }, signal);
      };
      const result = entry ? await entry.gate.run(run, signal) : await run();
      if (result) return result;
    }
  }

  async object<T>(schema: z.ZodType<T>, system: string, user: string, opts: LlmOpts = {}): Promise<LlmResult<T>> {
    const tier = tierOf(opts);
    const rawChain = this.needChain(tier, opts.task);
    // 评测显式指定了 model 时，只跑那一个模型，不走降级链
    const agent = ['search_plan','buyer_action','buyer_review','discovery_review'].includes(opts.task ?? '');
    const strictCompletion = agent || opts.task === 'buyer_scan';
    const timeoutMs = opts.timeoutMs ?? (effortOf(opts) === 'off' ? 300_000 : 600_000);
    // 一次调用无论重试还是切换模型，都在同一个总预算内完成；不能每个模型各拿一份完整时限。
    const deadline = Math.min(opts.deadlineMs ?? Infinity, this.now() + timeoutMs);
    const astra = agent && rawChain.find((p) => p.model.toLowerCase() === 'gpt-6.3-astra');
    // 启用了 Astra 的商机链不得在一次观察内悄悄切换决策模型。其余任务沿用各自的模型策略。
    const chain = opts.model ? [rawChain[0]] : astra ? [astra] : rawChain;
    const sha = createHash('sha1').update(system).digest('hex').slice(0, 8);

    const labelChain = tier === 'fast' && chain.length > 1;
    const investigation = opts.task === 'buyer_action' || opts.task === 'buyer_review';
    let lastErr: unknown;
    for (let ci = 0; ci < chain.length; ci++) {
      const p = chain[ci];
      const id = opts.model || p.model;
      const hasNext = ci < chain.length - 1;
      const streamed = id.toLowerCase() === 'gpt-6.3-astra' && (opts.task === 'search_plan' || opts.task === 'discovery_review' || opts.task === 'buyer_review');
      const maxAttempts = labelChain ? 1 : hasNext || investigation || streamed ? 2 : MAX_ATTEMPTS;
      // 档位在本次调用内固定：只有调用方显式 off 才关思考（MiniMax 由网关适配为 low），失败重试不降级。
      const effort: LlmEffort = effortOf(opts);
      let prompt = p.schemaInPrompt ? `${system}\n\n---\n输入数据：\n${user}${schemaPrompt(schema)}` : user;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let dispatched = false;
        let t0 = Date.now(), at = new Date(this.now());
        const th = p.thinking(effort);
        const maxOutputTokens = opts.maxOutputTokens ?? 8000;
        const temperature = effort === 'off' ? opts.temperature ?? 0.1 : undefined;
        let identity: ReturnType<typeof requestIdentity> | undefined;
        const identify = () => identity ??= requestIdentity(schema,system,prompt,{
          task:opts.task ?? '',model:id,effort:th.level,maxOutputTokens,temperature,stream:streamed,
        });
        if (ci === 0 && attempt === 1 && opts.beforeRequest) opts.beforeRequest(identify().fingerprint);
        const rec = (outcome: LlmCall['outcome'], usage: TokenUsage | undefined, warnings?: unknown[], error = '', transport?: TransportDiagnostic) =>
          this.record({ outcome, id, tier, effort: th.level, attempt, sha, usage, t0, at, task: opts.task, warnings, error, transport, lessonIds: opts.lessonIds });
        try {
          const r = await this.request(id, tier, attempt, deadline, (remaining) => {
            t0 = Date.now();
            at = new Date(this.now());
            const timeout = Math.min(remaining, opts.timeoutMs ?? (effort === 'off' ? 300_000 : 600_000));
            dispatched = true;
            return this.generate({
              model: p.languageModel(id), schema, system, prompt, streamed, strictCompletion,
              ...(temperature === undefined ? {} : { temperature }),
              maxOutputTokens, maxRetries: 0,
              abortSignal: AbortSignal.timeout(timeout),
              providerOptions: th.providerOptions,
            });
          });
          return { value: r.object as T, usage: rec('ok', r.usage, r.warnings), seq: this.ctx.current()?.calls.length };
        } catch (e) {
          if (!dispatched) {
            if (classifyErr(e) === 'timeout') throw new DispatchDeadline();
            throw e;
          }
          lastErr = e;
          const kind = classifyErr(e);
          const filtered = (NoObjectGeneratedError.isInstance(e) || e instanceof IncompleteReply) && e.finishReason === 'content-filter';
          const diagnostic = extractTransport(e);
          const status = diagnostic.status ?? (e as { statusCode?: number })?.statusCode ?? (e as { status?: number })?.status;
          const unavailable = isModelUnavailable(diagnostic);
          const attribution = [Number.isInteger(status) ? 'HTTP ' + status : '', diagnostic.code ? 'code=' + diagnostic.code : '',
            diagnostic.type ? 'type=' + diagnostic.type : '', diagnostic.requestId ? 'requestId=' + diagnostic.requestId : '']
            .filter(Boolean).join(' ');
          if (kind === 'rejected' || (strictCompletion && filtered)) {
            const refusalDiagnostic = filtered ? { ...diagnostic, code: 'content_filter' } : diagnostic;
            const refusal = new ModelRequestRejected(status, filtered ? 'content_filter' : rejectionCode(e, diagnostic), identify(), refusalDiagnostic);
            rec('error', (e as {usage?: TokenUsage}).usage, undefined, 'rejected: ' + refusal.message, refusalDiagnostic);
            if (unavailable && hasNext) {
              this.log.warn(`模型切换 [${opts.task ?? '-'}]: ${id} (${kind}, attempt ${attempt}${attribution ? ', ' + attribution : ''}) → ${chain[ci + 1].model}`);
              break;
            }
            throw refusal;
          }
          if (!agent && !filtered && kind === 'schema' && NoObjectGeneratedError.isInstance(e) && e.text &&
              (!strictCompletion || e.finishReason === 'stop')) {
            try {
              const parsed = schema.safeParse(extractJson(e.text));
              if (parsed.success) return { value: parsed.data, usage: rec('ok_loose', e.usage), seq: this.ctx.current()?.calls.length };
              lastErr = new Error(`输出不合 schema: ${parsed.error.issues.slice(0, 3).map((x) => `${x.path.join('.')}: ${x.message}`).join('; ')}`);
            } catch (e2) { lastErr = e2; }
          }
          // 解析提示不能替换 SDK 的结构错误，否则上层会把已耗尽的校验误判为可重试的未知失败。
          if (strictCompletion && kind === 'schema') lastErr = e;
          const reason = Number.isInteger(status) ? 'HTTP ' + status + ' ' : '';
          // 上游 HTTP/流式错误只写安全摘要，避免把可能回显客户资料的响应 message 落进流水。
          const upstream = APICallError.isInstance(e) || (!(e instanceof Error) && Boolean(asObject(e)));
          const details = [diagnostic.code ? '代码 ' + diagnostic.code : '', diagnostic.type ? '类型 ' + diagnostic.type : '',
            diagnostic.requestId ? '请求号 ' + diagnostic.requestId : ''].filter(Boolean);
          const errorText = upstream
            ? `${kind}: ${reason}${details.length ? '上游错误（' + details.join('，') + '）' : '上游错误'}`
            : `${kind}: ${reason}${String((lastErr as Error)?.message ?? lastErr).slice(0, 280)}`;
          rec('error', (e as { usage?: TokenUsage }).usage, undefined, errorText, diagnostic);
          if (kind === 'auth') throw (lastErr instanceof Error ? lastErr : new Error(String(lastErr)));
          // 模型缺失与普通 5xx 不同：有备用立即切；整条链都不可用时立即熔断，不再按同模型重试。
          if (unavailable) {
            if (hasNext) {
              this.log.warn(`模型切换 [${opts.task ?? '-'}]: ${id} (${kind}, attempt ${attempt}${attribution ? ', ' + attribution : ''}) → ${chain[ci + 1].model}`);
              break;
            }
            throw new ModelRequestRejected(status, rejectionCode(e, diagnostic), identify(), diagnostic);
          }
          if (filtered || e instanceof IncompleteReply || (labelChain && kind === 'other')) throw e;
          // 流式计划和终审若在网关被中断，保留断点，不能在客户端立即重发。
          if (streamed && (status === 504 || kind === 'timeout' || kind === 'network' || kind === 'other')) throw e;
          // 动作超时已有按案断点恢复，避免每次重入时又在客户端连发三次相同请求。
          if (investigation && !hasNext && (kind === 'timeout' || (capacityDelay(e, this.now()) ?? 0) > 120_000)) throw e;

          if (hasNext && shouldFallbackOn(kind) && (attempt === maxAttempts || kind === 'rate_limit' || kind === 'server')) {
            this.log.warn(`模型切换 [${opts.task ?? '-'}]: ${id} (${kind}, attempt ${attempt}${attribution ? ', ' + attribution : ''}) → ${chain[ci + 1].model}`);
            break;
          }
          if (attempt === maxAttempts) throw (lastErr instanceof Error ? lastErr : new Error(String(lastErr)));
          if (kind === 'schema') {
            // 只对结构不符追加字段与长度约束，保持原档位；不得补全被截断的动作，也不把失败原文再次拼入指令。
            prompt = user + SCHEMA_RETRY_INSTRUCTION + schemaPrompt(schema);
          }
          if (capacityDelay(e,this.now()) === null && (kind === 'server' || kind === 'network')) {
            const delay = backoffMs(kind, attempt, tier) + Math.floor(Math.random() * 300);
            timeLeft(deadline, this.now(), this.now() + delay);
            await this.sleep(delay);
          }
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  protected async generate({ streamed, strictCompletion, ...args }: GenArgs): Promise<GenResult> {
    // 在 SDK 边界检查结束原因。结构恰好完整也不能采纳内容过滤或输出截断前留下的前缀。
    if (!streamed) {
      const result = await generateObject(args as Parameters<typeof generateObject>[0]);
      if (strictCompletion && result.finishReason !== 'stop') throw new IncompleteReply(result.finishReason, result.usage);
      return { object:result.object, usage:result.usage, warnings:result.warnings };
    }
    // 先接收网关的流式分帧，只有请求完整结束且最终对象过校验时才允许落地。中途不执行任何动作。
    const { model, schema, providerOptions, ...options } = args;
    let failure: unknown;
    const stream = streamText({
      ...options, model: model as LanguageModel,
      providerOptions: providerOptions as Parameters<typeof streamText>[0]['providerOptions'],
      output: Output.object({ schema: schema as z.ZodType }),
      onError: ({ error }) => { failure ??= error; },
    });
    try {
      const step = await stream.finalStep;
      args.abortSignal.throwIfAborted();
      if (failure) throw failure;
      if (step.finishReason !== 'stop') {
        throw new IncompleteReply(step.finishReason, step.usage);
      }
      const object = await stream.output;
      return { object, usage:step.usage, warnings:step.warnings };
    } catch (err) {
      // SDK 在没有产出时可能只抛通用错误；保留原始限流状态和 Retry-After。
      args.abortSignal.throwIfAborted();
      throw failure ?? err;
    }
  }

  private record(c: { outcome: LlmCall['outcome']; id: string; tier: ModelTier; effort: string; attempt: number; sha: string; usage: TokenUsage | undefined; t0: number; at: Date; task?: string; warnings?: unknown[]; error?: string; transport?: TransportDiagnostic; lessonIds?: string[] }): LlmUsage {
    const usage = reportedUsage(c.usage);
    const tokens_in = usage?.inputTokens ?? 0, tokens_out = usage?.outputTokens ?? 0, cached_in = cachedIn(usage);
    const u: LlmUsage = { model: c.id, tokens_in, cached_in, tokens_out, reasoning_out: reasoningOut(usage), cost_usd: this.cost(tokens_in, tokens_out, cached_in, c.at, c.tier, c.id), ms: Date.now() - c.t0,
      transport: JSON.stringify(c.transport ?? {}) };
    const unknown = !Number.isFinite(usage?.inputTokens) || !Number.isFinite(usage?.outputTokens);
    const warnings = [unknown ? 'usage_not_reported' : '', warnLine(c.warnings)].filter(Boolean).join(' | ');
    this.ctx.addCall({ ...u, task: c.task ?? '', effort: c.effort, attempt: c.attempt, outcome: c.outcome,
      prompt_sha: c.sha, warnings, error: c.error ?? '', lesson_ids: c.lessonIds ?? [] });
    return u;
  }
}

type TokenUsage = {
  raw?: Record<string,unknown>;
  inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reasoningTokens?: number;
  inputTokenDetails?: { cacheReadTokens?: number }; outputTokenDetails?: { reasoningTokens?: number };
};
// 提供商兼容层可能把只上报一侧的用量补成 0。实际回执缺失时不把它当成完整账单。
function reportedUsage(u?: TokenUsage): TokenUsage | undefined {
  const raw = u?.raw;
  if (!raw || !('prompt_tokens' in raw || 'completion_tokens' in raw || 'total_tokens' in raw)) return u;
  const n = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
  const inputTokens = n(raw.prompt_tokens), outputTokens = n(raw.completion_tokens);
  const cached = n(raw.prompt_cache_hit_tokens) ?? n((raw.prompt_tokens_details as {cached_tokens?:number})?.cached_tokens)
    ?? n(raw.cache_read_input_tokens) ?? cachedIn(u);
  const reason = n((raw.completion_tokens_details as {reasoning_tokens?:number})?.reasoning_tokens)
    ?? n(raw.thoughts_tokens) ?? reasoningOut(u);
  return { inputTokens, outputTokens, cachedInputTokens:Math.min(cached,inputTokens ?? 0), reasoningTokens:reason };
}
export function cachedIn(u?: TokenUsage): number { return u?.inputTokenDetails?.cacheReadTokens ?? u?.cachedInputTokens ?? 0; }
export function reasoningOut(u?: TokenUsage): number { return u?.outputTokenDetails?.reasoningTokens ?? u?.reasoningTokens ?? 0; }
export type GenArgs = { streamed?: boolean; strictCompletion?: boolean; model: unknown; schema: unknown; system: string; prompt: string; temperature?: number; maxOutputTokens: number; maxRetries: number; abortSignal: AbortSignal; providerOptions: Record<string, unknown> };
export type GenResult = { object: unknown; usage?: TokenUsage; warnings?: unknown[] };

export function warnLine(warnings?: unknown[]): string {
  if (!warnings?.length) return '';
  return warnings.map((w) => {
    const o = w as { type?: string; setting?: string; feature?: string; details?: string; message?: string };
    return [o.type, o.setting ?? o.feature, o.details ?? o.message].filter(Boolean).join(' ');
  }).filter(Boolean).join(' | ').slice(0, 400);
}
