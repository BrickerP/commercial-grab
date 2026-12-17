// Monid 端点失败分类与退避状态机：纯函数，不碰库。
// 只有「服务商明确返回、费用字段确认 0 美元、且属于已知瞬态故障」才允许请求内重试和端点级冷却；
// 可能已计费的超时/断连/费用缺失、402 余额、本地预算/合同预检和本地文本编码错误都不进入自动退避。

export const ENDPOINT_FAILURE_KINDS = [
  'provider_failure', 'provider_timeout', 'malformed', 'rate_limited',
  'balance', 'local_preflight', 'local_unicode', 'billing_uncertain', 'upstream_billed', 'rejected', 'unknown',
] as const;
export type EndpointFailureKind = (typeof ENDPOINT_FAILURE_KINDS)[number];
export type FailureCharge = 'none' | 'positive' | 'unknown';

export type EndpointDiagnostic = {
  kind: EndpointFailureKind;
  charge: FailureCharge;
  retryable: boolean;
  status?: number;
  code?: string;
  type?: string;
  requestId?: string;
  retryAfterMs?: number;
};

export type RunFailureInput = {
  status?: string;
  http?: number;
  charge?: number;
  billing?: 'confirmed' | 'pending';
  providerCode?: string;
  providerType?: string;
  providerRequestId?: string;
  retryAfterMs?: number;
};

/** 端点连续失败的冷却基数：15 分钟起、每次 ×4，最长 24 小时。只用于明确未扣费的瞬态。 */
export const ENDPOINT_BACKOFF_BASE_MS = 15 * 60_000;
export const ENDPOINT_BACKOFF_FACTOR = 4;
export const ENDPOINT_BACKOFF_MAX_MS = 24 * 60 * 60_000;
/** 一次付费 POST 只允许额外一次有界退避，且只在原本无回执的普通调用上启用。 */
export const IN_CALL_RETRY_BASE_MS = 250;
export const IN_CALL_RETRY_MAX_MS = 2_000;
/** 读回执是幂等 GET：最多 3 次（首次 + 2 次重试），单次等待不超过 2 秒。 */
export const RECEIPT_ATTEMPTS = 3;
export const RECEIPT_RETRY_BASE_MS = 250;
export const RECEIPT_RETRY_MAX_MS = 2_000;

const TRANSIENT_KINDS = new Set<EndpointFailureKind>(['provider_failure', 'provider_timeout', 'malformed', 'rate_limited']);
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const SECRET_TOKEN = /^(?:sk|rk|pk|ak|gh[pousr]|github_pat|glpat|xox[baprs]|AIza|AKIA|ASIA)[-_]/i;
const SENSITIVE_WORD = /(?:^|[-_.])(?:secret|password|passwd|authorization|cookie|credential)(?:[-_.]|$)/i;
const SENSITIVE_REQUEST_ID = /(?:^|[-_.])(?:token|api[-_]?key)(?:[-_.]|$)/i;

/** 只保留可安全展示的短标识（错误码、类型、请求号），拒绝带空格、凭据形状或敏感词的值。 */
export function cleanEndpointToken(value: unknown, limit = 80, requestId = false): string | undefined {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  if (typeof text !== 'string' || text.length > 4096) return undefined;
  const token = text.trim();
  if (!token || !SAFE_TOKEN.test(token) || SECRET_TOKEN.test(token) || SENSITIVE_WORD.test(token)) return undefined;
  if (requestId && SENSITIVE_REQUEST_ID.test(token)) return undefined;
  return token.slice(0, limit);
}

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export type MonidPayloadDiagnostic = { status?: number; code?: string; type?: string; requestId?: string; retryAfterMs?: number };

/** 从 Monid 运行回执/拒绝响应里提取脱敏诊断；不保留消息、响应正文、请求参数或凭据。 */
export function extractMonidPayloadDiagnostic(payload: unknown): MonidPayloadDiagnostic {
  const d = asObject(payload);
  if (!d) return {};
  const providerResponse = asObject(d.providerResponse) ?? {};
  let failure = asObject(d.failure);
  if (!failure && typeof d.failure === 'string') {
    try { failure = asObject(JSON.parse(d.failure)); } catch { failure = undefined; }
  }
  const out: MonidPayloadDiagnostic = {};
  for (const source of [asObject(providerResponse.error), asObject(d.error), failure, providerResponse, d]) {
    if (!source) continue;
    if (out.status === undefined) {
      const raw = source.httpStatus ?? source.statusCode ?? source.status;
      if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw <= 599) out.status = raw;
      else if (typeof raw === 'string' && /^[1-5]\d\d$/.test(raw.trim())) out.status = Number(raw.trim());
    }
    if (!out.code) for (const key of ['code', 'error_code', 'errorCode']) { const token = cleanEndpointToken(source[key]); if (token) { out.code = token; break; } }
    if (!out.type) for (const key of ['type', 'error_type', 'errorType']) { const token = cleanEndpointToken(source[key]); if (token) { out.type = token; break; } }
    if (!out.requestId) for (const key of ['requestId', 'request_id', 'request-id', 'provider_request_id', 'providerRequestId']) {
      const token = cleanEndpointToken(source[key], 128, true); if (token) { out.requestId = token; break; }
    }
    if (out.retryAfterMs === undefined) {
      const raw = source.retryAfterMs ?? source.retry_after_ms;
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : undefined;
      if (n !== undefined && Number.isFinite(n) && n >= 0) out.retryAfterMs = Math.min(n, ENDPOINT_BACKOFF_MAX_MS);
    }
  }
  return out;
}

/** Retry-After 支持秒数或 HTTP 日期，统一限制在端点退避上限内。 */
export function parseRetryAfterMs(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const raw = value.trim();
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.min(ENDPOINT_BACKOFF_MAX_MS, Math.ceil(seconds * 1000)) : undefined;
  }
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return undefined;
  return Math.min(ENDPOINT_BACKOFF_MAX_MS, Math.max(0, at - now));
}

const chargeOf = (billing: RunFailureInput['billing'], charge: RunFailureInput['charge']): FailureCharge => {
  if (typeof charge === 'number' && Number.isFinite(charge) && charge > 0) return 'positive';
  if (billing === 'confirmed' && charge === 0) return 'none';
  return 'unknown';
};

const BALANCE_RE = /insufficient[_-]?(?:balance|funds|credit)|balance[_-]?insufficient|payment[_-]?required|low[_-]?balance/;
const RATE_RE = /rate[_-]?limit|too[_-]?many[_-]?requests|throttl/;
const TIMEOUT_RE = /timeout|timed[_-]?out|deadline[_-]?exceeded/;
const MALFORMED_RE = /malformed|invalid[_-]?(?:json|response|payload)|unparsable|bad[_-]?response|empty[_-]?response/;
const PROVIDER_RE = /provider[_-]?failure|upstream[_-]?failure|provider[_-]?error|upstream[_-]?error|bad[_-]?gateway/;

/**
 * 分类一次已返回的 Run 的失败。只有 billing=confirmed 且 charge=0 才是「明确未扣费」；
 * 成本字段缺失/非有限/负值都是 unknown，不重试、不建立端点退避。
 */
export function classifyRunFailure(run: RunFailureInput): EndpointDiagnostic {
  const status = Number.isInteger(run.http) && (run.http as number) >= 100 && (run.http as number) <= 599 ? run.http as number : undefined;
  const code = cleanEndpointToken(run.providerCode);
  const type = cleanEndpointToken(run.providerType);
  const requestId = cleanEndpointToken(run.providerRequestId, 128, true);
  const charge = chargeOf(run.billing, run.charge);
  const base: EndpointDiagnostic = { kind: 'unknown', charge, retryable: false,
    ...(status !== undefined ? { status } : {}), ...(code ? { code } : {}), ...(type ? { type } : {}), ...(requestId ? { requestId } : {}),
    ...(run.retryAfterMs !== undefined && Number.isFinite(run.retryAfterMs) ? { retryAfterMs: Math.max(0, run.retryAfterMs) } : {}) };
  const text = `${code ?? ''} ${type ?? ''}`.toLowerCase();
  let kind: EndpointFailureKind | undefined;
  if (status === 402 || BALANCE_RE.test(text)) kind = 'balance';
  else if (status === 429 || RATE_RE.test(text)) kind = 'rate_limited';
  else if (TIMEOUT_RE.test(text) || status === 408 || status === 504) kind = 'provider_timeout';
  else if (MALFORMED_RE.test(text)) kind = 'malformed';
  else if (PROVIDER_RE.test(text)) kind = 'provider_failure';
  else if (status !== undefined && status >= 500 && status <= 599) kind = charge === 'positive' ? 'upstream_billed' : 'provider_failure';
  else if (status !== undefined && status >= 400 && status < 500) kind = 'rejected';
  else if (charge === 'positive') kind = 'upstream_billed';
  else if (run.status === 'FAILED' && charge === 'unknown') kind = 'billing_uncertain';
  if (!kind) return base;
  return { ...base, kind, retryable: TRANSIENT_KINDS.has(kind) && charge === 'none' };
}

/** Monid 网关在创建 Run 之前直接拒绝时的分类；只有 429 视为明确未扣费的瞬态。 */
export function classifyHttpRejection(status: number, payload?: unknown, retryAfter?: string | null, now = Date.now()): EndpointDiagnostic {
  const meta = extractMonidPayloadDiagnostic(payload);
  const retryAfterMs = parseRetryAfterMs(retryAfter, now) ?? meta.retryAfterMs;
  const base: EndpointDiagnostic = { kind: 'unknown', charge: status >= 500 ? 'unknown' : 'none', retryable: false, status,
    ...(meta.code ? { code: meta.code } : {}), ...(meta.type ? { type: meta.type } : {}), ...(meta.requestId ? { requestId: meta.requestId } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (status === 402) return { ...base, kind: 'balance' };
  if (status === 429) return { ...base, kind: 'rate_limited', charge: 'none', retryable: true };
  if (status >= 500 && status <= 599) return { ...base, kind: 'provider_failure', charge: 'unknown', retryable: false };
  if (status >= 400 && status < 500) return { ...base, kind: 'rejected' };
  return base;
}

export function isEndpointFailureKind(value: unknown): value is EndpointFailureKind {
  return typeof value === 'string' && (ENDPOINT_FAILURE_KINDS as readonly string[]).includes(value);
}

const LOCAL_KINDS = new Set<EndpointFailureKind>(['local_preflight', 'local_unicode']);
const UNICODE_RE = /unicode|utf-?8|surrogate|代理项|unpaired|invalid byte sequence|ERR_ENCODING/i;
const PREFLIGHT_RE = /max_cost|max cost|contract=|preflight|未发起付费请求|预算|额度不足|本月已花|最低请求量|不能嵌套请求上限|无法核实|无法查验|不重复提交试抓付款|禁止重发|缺 MEDO_MONID_API_KEY/;

/** 把任意错误归类到同一个诊断形状；本地预检/Unicode 不进入端点退避。 */
export function classifyError(error: unknown): EndpointDiagnostic {
  const e = error && typeof error === 'object' ? error as { name?: string; message?: string; code?: unknown; diagnostic?: unknown; uncertain?: boolean; constructor?: { name?: string } } : undefined;
  const attached = asObject(e?.diagnostic);
  if (attached && isEndpointFailureKind(attached.kind)) {
    const kind = attached.kind;
    const charge: FailureCharge = attached.charge === 'none' || attached.charge === 'positive' || attached.charge === 'unknown' ? attached.charge : 'unknown';
    const status = typeof attached.status === 'number' && Number.isInteger(attached.status) ? attached.status : undefined;
    const code = cleanEndpointToken(attached.code);
    const type = cleanEndpointToken(attached.type);
    const requestId = cleanEndpointToken(attached.requestId, 128, true);
    const retryAfterMs = typeof attached.retryAfterMs === 'number' && Number.isFinite(attached.retryAfterMs) ? Math.max(0, attached.retryAfterMs) : undefined;
    return { kind, charge, retryable: attached.retryable === true && TRANSIENT_KINDS.has(kind) && charge === 'none',
      ...(status !== undefined ? { status } : {}), ...(code ? { code } : {}), ...(type ? { type } : {}), ...(requestId ? { requestId } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  }
  const name = String(e?.name ?? '');
  const ctor = String(e?.constructor?.name ?? '');
  const message = String(e?.message ?? (typeof error === 'string' ? error : ''));
  const code = cleanEndpointToken(e?.code);
  if (UNICODE_RE.test(`${name} ${ctor} ${message} ${code ?? ''}`)) return { kind: 'local_unicode', charge: 'none', retryable: false };
  if (name === 'PurchaseContractError' || ctor === 'PurchaseContractError' || name === 'BudgetStop' || ctor === 'BudgetStop' || name === 'DispatchDeadline' || name === 'SearchBlocked' || PREFLIGHT_RE.test(message))
    return { kind: 'local_preflight', charge: 'none', retryable: false };
  if (e?.uncertain) return { kind: 'billing_uncertain', charge: 'unknown', retryable: false };
  return { kind: 'unknown', charge: 'unknown', retryable: false };
}

/** 写入任务输出的脱敏摘要；原始 error 文案与费用仍由调用方保留。 */
export function failureSummary(diagnostic: EndpointDiagnostic): Record<string, unknown> {
  return { failure_kind: diagnostic.kind, charge: diagnostic.charge,
    ...(diagnostic.status !== undefined ? { http_status: diagnostic.status } : {}),
    ...(diagnostic.code ? { provider_code: diagnostic.code } : {}),
    ...(diagnostic.type ? { provider_type: diagnostic.type } : {}),
    ...(diagnostic.requestId ? { provider_request_id: diagnostic.requestId } : {}),
    ...(diagnostic.retryable ? { retryable: true } : {}) };
}

// ---------- 端点级健康状态 ----------

export function endpointKey(provider: string, endpoint: string): string { return `${provider}${endpoint}`; }

export type EndpointHealthStatus = 'healthy' | 'degraded' | 'open';
export type EndpointHealth = {
  provider: string;
  endpoint: string;
  key: string;
  health: EndpointHealthStatus;
  failure_kind: EndpointFailureKind | '';
  consecutive_failures: number;
  last_success: string;
  last_failure_at: string;
  next_retry: string;
  status?: number;
  code?: string;
  type?: string;
  request_id?: string;
  updated_at: string;
};

export function newEndpointHealth(provider: string, endpoint: string): EndpointHealth {
  return { provider, endpoint, key: endpointKey(provider, endpoint), health: 'healthy', failure_kind: '', consecutive_failures: 0,
    last_success: '', last_failure_at: '', next_retry: '', updated_at: '' };
}

/** 读取时按当前时间解释：冷却期内 open，到期后 degraded（允许半开探测），成功后才是 healthy。 */
export function effectiveEndpointHealth(state: EndpointHealth, nowMs = Date.now()): EndpointHealth {
  const retryAt = Date.parse(state.next_retry);
  if (Number.isFinite(retryAt) && retryAt > nowMs) return { ...state, health: 'open' };
  if (state.failure_kind) return { ...state, health: 'degraded' };
  return { ...state, health: 'healthy' };
}

export function endpointBackoffMs(consecutiveFailures: number, retryAfterMs?: number): number {
  const failures = Number.isFinite(consecutiveFailures) ? Math.max(1, Math.trunc(consecutiveFailures)) : 1;
  const exponent = Math.min(failures - 1, 10);
  const exponential = Math.min(ENDPOINT_BACKOFF_MAX_MS, ENDPOINT_BACKOFF_BASE_MS * ENDPOINT_BACKOFF_FACTOR ** exponent);
  const hinted = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.min(retryAfterMs, ENDPOINT_BACKOFF_MAX_MS) : 0;
  return Math.min(ENDPOINT_BACKOFF_MAX_MS, Math.max(exponential, hinted));
}

/** 请求内/回执 GET 的单次有界等待；服务端要求等待超过上限时返回 null（宁可不重试）。 */
export function boundedRetryDelay(attempt: number, opts: { baseMs: number; maxMs: number; retryAfterMs?: number }): number | null {
  const retryAfter = opts.retryAfterMs;
  if (retryAfter !== undefined && Number.isFinite(retryAfter) && retryAfter > opts.maxMs) return null;
  const exponential = opts.baseMs * 2 ** Math.max(0, Math.trunc(attempt) - 1);
  const wanted = Math.max(exponential, retryAfter && retryAfter > 0 ? retryAfter : 0);
  return Math.max(0, Math.min(opts.maxMs, wanted));
}

export function applyEndpointSuccess(state: EndpointHealth, nowMs = Date.now()): EndpointHealth {
  const at = new Date(nowMs).toISOString();
  return { ...newEndpointHealth(state.provider, state.endpoint), health: 'healthy', last_success: at, updated_at: at };
}

export function applyEndpointFailure(state: EndpointHealth, diagnostic: EndpointDiagnostic, nowMs = Date.now()): EndpointHealth {
  // 本地预检/本地编码不是端点故障：不改 last_success、不冷却、不计数。
  if (LOCAL_KINDS.has(diagnostic.kind)) return state;
  const at = new Date(nowMs).toISOString();
  const meta = { ...(diagnostic.status !== undefined ? { status: diagnostic.status } : {}), ...(diagnostic.code ? { code: diagnostic.code } : {}),
    ...(diagnostic.type ? { type: diagnostic.type } : {}), ...(diagnostic.requestId ? { request_id: diagnostic.requestId } : {}) };
  if (diagnostic.retryable && diagnostic.charge === 'none' && TRANSIENT_KINDS.has(diagnostic.kind)) {
    const failures = Math.max(0, Math.trunc(Number(state.consecutive_failures) || 0)) + 1;
    const backoff = endpointBackoffMs(failures, diagnostic.retryAfterMs);
    return { provider: state.provider, endpoint: state.endpoint, key: state.key, health: 'open', failure_kind: diagnostic.kind,
      consecutive_failures: failures, last_success: state.last_success, last_failure_at: at, next_retry: new Date(nowMs + backoff).toISOString(), ...meta, updated_at: at };
  }
  return { provider: state.provider, endpoint: state.endpoint, key: state.key, health: 'degraded', failure_kind: diagnostic.kind,
    consecutive_failures: 0, last_success: state.last_success, last_failure_at: at, next_retry: '', ...meta, updated_at: at };
}
