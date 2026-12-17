// Monid 数据 API：雷达所有付费采集（X、Reddit、竞品广告）都经它走，一把 Key、一个余额、按 Run 实收记账。
// 一个 Run = 调一次某家服务商的某个端点。同步端点在超时内直接返回结果；异步端点返回 202，再按 Run id 轮询。
// 接口形状按 docs.monid.ai 与 2026-12-10 的一次真实调用（anyapi /google_ads.company_ads）核对：
// - 不带 User-Agent（或带 Python / curl 默认 UA）会被 Cloudflare 按 1010 拦截，必须显式设 UA。
// - 每次请求都带 Idempotency-Key：Monid 文档没写它认不认，带上无害，认的话同一个 key 重发只会拿回原来的 Run。
// - status 是 COMPLETED 不代表成功：服务商返回非 2xx 时也是 COMPLETED，错误体在 providerResponse.error 里；FAILED 的 Run 也可能有费用。
// - 费用在 cost.value（数字，美元）。2026-12-10 实测：服务商返回 200 但结果为空时照样收费（google_ads 查一个没投广告的域名，40 条空结果收了 $0.00039），
//   所以空结果不能当失败去换下一家，否则同一批数据付两次。服务商报错（providerResponse.httpStatus 非 2xx）时 cost.value 为 0。
// - 状态是全大写（QUEUED / RUNNING / COMPLETED / FAILED）。
// - 输出大于约 1MB 时 output 为 null，结果在 responseFile 的下载链接里，要按链接取回。
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { assertPublicUrl, readCapped, type Resolver } from '../common/safe-fetch';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { boundedRetryDelay, classifyError, classifyHttpRejection, classifyRunFailure, extractMonidPayloadDiagnostic, IN_CALL_RETRY_BASE_MS, IN_CALL_RETRY_MAX_MS, parseRetryAfterMs, RECEIPT_ATTEMPTS, RECEIPT_RETRY_BASE_MS, RECEIPT_RETRY_MAX_MS, type EndpointDiagnostic } from '../sources/endpoint-health';

const BASE = 'https://api.monid.ai';
const UA = 'medo-radar/1.0 (+https://medo.dev; internal product research)';
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** 大输出文件的体积上限，超过按「取回失败」处理（一页搜索 / 时间线通常几百 KB） */
export const FILE_MAX_BYTES = 30 * 1024 * 1024;

export type CatalogEntry = {
  provider: string; endpoint: string; description?: string; tags?: string[];
  metrics?: { status?: string }; outage?: unknown;
  price?: { type?: string; amount?: { value?: number; currency?: string } };
  input?: Record<string, { required?: string[]; properties?: Record<string, unknown> }>;
};
export type RunOptions = { idempotencyKey: string; onAccepted: (id: string) => Promise<void> };

export type MonidRun = {
  id: string; provider: string; endpoint: string; status: string;
  /** 服务商的 2xx 响应体，形状随端点而定；失败时为 null */
  output: unknown;
  /** 服务商的 HTTP 状态码；Run 没走到服务商时为 0 */
  http: number;
  /** 已由端点明确说明没有匹配内容，保留上游原始状态码。 */
  empty?: boolean;
  /** 本次实收（美元） */
  charge: number;
  billing?: 'confirmed' | 'pending';
  error: string;
  /** 输出太大时放在这个下载链接里，output 为 null */
  responseFile?: string;
  /** 上游错误分类用的脱敏诊断（错误码、类型、请求号），不含消息原文或凭据。 */
  providerCode?: string;
  providerType?: string;
  providerRequestId?: string;
  /** 端点处于退避窗口时由健康包装层附上，供任务输出核对下次可试时间。 */
  next_retry?: string;
};

export interface MonidApi {
  run(provider: string, endpoint: string, input: Record<string, unknown>, opts?: RunOptions): Promise<MonidRun>;
  receipt?(id: string): Promise<MonidRun>;
  discover?(query: string): Promise<CatalogEntry[]>;
  inspect?(provider: string, endpoint: string): Promise<CatalogEntry>;
}

/** uncertain：请求发出去了但没等到结果（超时），这次可能已经扣了钱，不能换下一家再付一次。 */
export class MonidError extends Error {
  constructor(message: string, readonly uncertain = false, readonly diagnostic?: EndpointDiagnostic) { super(message); this.name = 'MonidError'; }
}

/** 端点处于明确未扣费瞬态失败的退避窗口：请求没有发出，调用方按跳过上报，不能伪装成成功或再次计费。 */
export class EndpointCoolingError extends MonidError {
  readonly cooling = true;
  constructor(message: string, readonly provider: string, readonly endpoint: string, readonly retryAt: string, readonly failureKind: string) {
    super(message, false);
    this.name = 'EndpointCoolingError';
  }
}
export const isEndpointCooling = (e: unknown): e is EndpointCoolingError => e instanceof EndpointCoolingError;

/** Query Params 最终拼进 URL，值都按字符串传（布尔、数字照 URL 的写法转）。 */
function stringly(input: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
}

function toRun(d: Record<string, any>): MonidRun {
  const pr = d.providerResponse ?? {};
  const http = Number(pr.httpStatus ?? 0) || 0;
  const failure = d.failure ? JSON.stringify(d.failure).slice(0, 200) : '';
  const providerError = pr.error ? JSON.stringify(pr.error).slice(0, 200) : '';
  const confirmed = typeof d.cost?.value === 'number' && Number.isFinite(d.cost.value) && d.cost.value >= 0 && (!d.cost.currency || d.cost.currency === 'USD');
  const empty = d.provider === 'scrapecreators' && d.endpoint === '/linkedin/search-posts'
    && d.status === 'COMPLETED' && http === 404
    && /^no posts found[.!]?$/i.test(String(pr.error?.message ?? pr.message ?? '').trim());
  const diagnostic = extractMonidPayloadDiagnostic(d);
  return {
    id: String(d.runId ?? ''), provider: String(d.provider ?? ''), endpoint: String(d.endpoint ?? ''), status: String(d.status ?? ''),
    output: empty ? { posts: [] } : d.output ?? null, empty, http, charge: confirmed ? d.cost.value : 0, billing: confirmed ? 'confirmed' : 'pending', error: empty ? '' : failure || providerError,
    responseFile: String(d.responseFile?.url ?? '') || undefined,
    ...(diagnostic.code ? { providerCode: diagnostic.code } : {}),
    ...(diagnostic.type ? { providerType: diagnostic.type } : {}),
    ...(diagnostic.requestId ? { providerRequestId: diagnostic.requestId } : {}),
  };
}

export class MonidClient implements MonidApi {
  /** 测试里替换成不等待或记录等待时长；默认退避使用 setTimeout。 */
  wait: (ms: number) => Promise<void> = (ms) => sleep(ms);
  /** resolve：取回大输出前解析外部链接的域名用（测试里替换成固定结果）；不给就走系统 DNS。 */
  constructor(private readonly key: string, private readonly fetcher: typeof fetch = fetch, private readonly resolve?: Resolver) {
    if (!key) throw new MonidError('缺 MEDO_MONID_API_KEY');
  }
  private headers(extra: Record<string, string> = {}) {
    return { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json', 'User-Agent': UA, Accept: 'application/json', ...extra };
  }
  private async catalog<T>(method: 'discover' | 'inspect', params: Record<string, unknown>): Promise<T> {
    const res = await this.fetcher(`${BASE}/v1/${method}`, {
      method: 'POST', headers: this.headers(), body: JSON.stringify(params), redirect: 'error', signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) throw new MonidError(`Monid ${method} ${res.status}`);
    return JSON.parse(await readCapped(res, 2_000_000)) as T;
  }
  async discover(query: string): Promise<CatalogEntry[]> {
    const result = await this.catalog<{ results: CatalogEntry[] }>('discover', { query, limit: 20 });
    if (!Array.isArray(result.results)) throw new MonidError('Monid discover 缺少结果列表');
    return result.results;
  }
  inspect(provider: string, endpoint: string): Promise<CatalogEntry> {
    return this.catalog('inspect', { provider, endpoint });
  }
  /** 读回执是幂等 GET：只对明确的临时传输/网关错误做有界退避重试，最终仍无法确认时保持 uncertain。 */
  private async getRun(id: string): Promise<MonidRun> {
    const url = `${BASE}/v1/runs/${encodeURIComponent(id)}`;
    for (let attempt = 1; ; attempt++) {
      let r: Response;
      try {
        r = await this.fetcher(url, { headers: this.headers(), redirect: 'error', signal: AbortSignal.timeout(30_000) });
      } catch (e) {
        const delay = attempt < RECEIPT_ATTEMPTS ? boundedRetryDelay(attempt, { baseMs: RECEIPT_RETRY_BASE_MS, maxMs: RECEIPT_RETRY_MAX_MS }) : null;
        if (delay !== null) { await this.wait(delay); continue; }
        throw new MonidError(`Monid 查询 Run ${id} 失败：${(e as Error).name}`.slice(0, 200), true, { kind: 'billing_uncertain', charge: 'unknown', retryable: false });
      }
      if (!r.ok) {
        const transient = r.status === 408 || r.status === 425 || r.status === 429 || (r.status >= 500 && r.status <= 599);
        const delay = transient && attempt < RECEIPT_ATTEMPTS
          ? boundedRetryDelay(attempt, { baseMs: RECEIPT_RETRY_BASE_MS, maxMs: RECEIPT_RETRY_MAX_MS, retryAfterMs: parseRetryAfterMs(r.headers.get('retry-after')) })
          : null;
        if (delay !== null) { await this.wait(delay); continue; }
        throw new MonidError(`Monid 查询 Run ${r.status}`, true, { kind: r.status === 429 ? 'rate_limited' : 'billing_uncertain', status: r.status, charge: 'unknown', retryable: false });
      }
      let text: string;
      try { text = await readCapped(r, FILE_MAX_BYTES); }
      catch (e) { throw new MonidError(`Monid 查询 Run ${id} 失败：${(e as Error).message}`.slice(0, 200), true, { kind: 'billing_uncertain', charge: 'unknown', retryable: false }); }
      try { return toRun(JSON.parse(text)); }
      catch {
        const delay = attempt < RECEIPT_ATTEMPTS ? boundedRetryDelay(attempt, { baseMs: RECEIPT_RETRY_BASE_MS, maxMs: RECEIPT_RETRY_MAX_MS }) : null;
        if (delay !== null) { await this.wait(delay); continue; }
        throw new MonidError(`Monid 查询 Run ${id} 的响应无法解析`, true, { kind: 'billing_uncertain', charge: 'unknown', retryable: false });
      }
    }
  }
  /** 恢复、补计费都只能重读原 Run，不能为查价格再次 POST。 */
  async receipt(id: string): Promise<MonidRun> {
    if (!/^[a-zA-Z0-9_-]{1,120}$/.test(id)) throw new MonidError('无效的 Monid 回执编号', true);
    const run = await this.getRun(id);
    if (run.id !== id) throw new MonidError('Monid 回执编号不一致', true);
    return this.withFile(run);
  }
  async run(provider: string, endpoint: string, input: Record<string, unknown>, opts?: RunOptions): Promise<MonidRun> {
    return this.request(provider, endpoint, input, !opts, opts);
  }

  private async request(provider: string, endpoint: string, input: Record<string, unknown>, canRetry: boolean, opts?: RunOptions): Promise<MonidRun> {
    // Monid 的 input 分 body / queryParams / pathParams（官方 CLI @monid-ai/cli 0.2.0 的 run() 就这样组装）。
    // ScrapeCreators 在 Monid 上的端点都是 GET、参数只有 Query Params；AnyAPI 是 JSON body，直接给一个普通对象也会被当成 body。
    const body = JSON.stringify({ provider, endpoint, input: provider === 'scrapecreators' ? { queryParams: stringly(input) } : input });
    let r: Response;
    let text: string;
    try {
      r = await this.fetcher(`${BASE}/v1/run`, { method: 'POST', headers: this.headers({ 'Idempotency-Key': opts?.idempotencyKey ?? randomUUID() }), body, redirect: 'error', signal: AbortSignal.timeout(150_000) });
      text = await readCapped(r, FILE_MAX_BYTES);
    } catch (e) {
      const name = (e as Error).name;
      if (name === 'TimeoutError' || name === 'AbortError') throw new MonidError('Monid 150 秒没返回结果', true);
      throw new MonidError(`连不上 Monid：${(e as Error).name}`, true);
    }
    let d: Record<string, any> = {};
    try { d = JSON.parse(text); } catch { /* 下面按状态码报错 */ }
    const parsed = toRun({ provider, endpoint, ...d });
    if (parsed.provider !== provider || parsed.endpoint !== endpoint) throw new MonidError('Monid 运行合同不一致', true);
    if (parsed.id && opts) await opts.onAccepted(parsed.id);
    if (parsed.id && parsed.billing === 'pending' && r.status !== 202) {
      try {
        const checked = await this.receipt(parsed.id);
        if (checked.provider !== provider || checked.endpoint !== endpoint) throw new Error('回执端点不一致');
        if (checked.billing !== 'pending') return checked;
      } catch { /* 留下原回执，禁止切换端点或再次付费 */ }
      throw new MonidError(`Monid 费用待核对 ${parsed.id}`, true);
    }
    // 只对「已返回明确失败且费用字段确认 0 美元」的上游瞬态做一次有界退避重试。
    // 带 opts 的调用（预览、探索、原帖核验）由各自回执/幂等账本负责恢复，这里不代它们重发；可能已扣费的请求绝不走到这里。
    const runFailure = classifyRunFailure(parsed);
    if (canRetry && runFailure.retryable && runFailure.charge === 'none') {
      const delay = boundedRetryDelay(1, { baseMs: IN_CALL_RETRY_BASE_MS, maxMs: IN_CALL_RETRY_MAX_MS, retryAfterMs: runFailure.retryAfterMs });
      if (delay !== null) { await this.wait(delay); return this.request(provider, endpoint, input, false); }
    }
    if (r.status === 404 && parsed.empty) return parsed;
    if (opts && !r.ok && parsed.id && ['COMPLETED', 'FAILED'].includes(parsed.status)) return parsed;
    if (r.status === 200) return this.withFile(parsed);
    if (r.status === 202) {
      const done = await this.poll(String(d.runId ?? ''));
      if (done.id !== parsed.id || done.provider !== provider || done.endpoint !== endpoint) throw new MonidError('Monid 异步回执不一致', true);
      if (done.billing === 'pending') throw new MonidError(`Monid 费用待核对 ${done.id}`, true);
      return this.withFile(done);
    }
    // 拒绝（余额不足、Key 没有这个端点的权限、参数不合法）不产生 Run、不扣钱
    const detail = d.providerResponse?.error;
    const message = detail?.error_code ?? detail?.code ?? detail?.message ?? d.message ?? d.error;
    // 不将包含租户、请求参数和账号标识的整个响应体写入任务。
    const rejection = runFailure.kind !== 'unknown' ? runFailure : classifyHttpRejection(r.status, d, r.headers.get('retry-after'));
    if (canRetry && rejection.retryable && rejection.charge === 'none') {
      const delay = boundedRetryDelay(1, { baseMs: IN_CALL_RETRY_BASE_MS, maxMs: IN_CALL_RETRY_MAX_MS, retryAfterMs: rejection.retryAfterMs });
      if (delay !== null) { await this.wait(delay); return this.request(provider, endpoint, input, false); }
    }
    throw new MonidError(`Monid ${r.status}: ${typeof message === 'string' ? message.slice(0, 150) : r.statusText}`, false, rejection);
  }
  /**
   * Monid 大响应走 responseFile，MrScraper 渲染页也会直接返回短期下载链接。
   * 只有 Monid 自己的 responseFile 可带 Key。外部地址仅收公网 HTTPS，不跟跳转，限制响应大小。
   */
  private async withFile(run: MonidRun): Promise<MonidRun> {
    if (run.status !== 'COMPLETED') return run;
    const file = run.output === null ? run.responseFile : undefined;
    const link = run.provider === 'mrscraper' && run.endpoint === '/scrape/html' && runOk(run)
      ? unwrap(run.output).download_link : undefined;
    if (!file && typeof link !== 'string') return run;
    try {
      const url = file ? new URL(file, BASE) : new URL(link);
      const own = Boolean(file) && url.origin === new URL(BASE).origin;
      if (url.username || url.password) throw new Error('下载地址不能带凭据');
      if (!own) {
        if (url.protocol !== 'https:') throw new Error('外部链接只收 https');
        await assertPublicUrl(url.toString(), this.resolve);
      }
      const r = await this.fetcher(url.toString(), { headers: own ? this.headers() : { 'User-Agent': UA, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(120_000) });
      if (!r.ok) return { ...run, output: null, error: `取回大输出失败 ${r.status}` };
      const text = await readCapped(r, FILE_MAX_BYTES);
      const output = !file && text.trimStart().startsWith('<') ? { html: text } : JSON.parse(text);
      return { ...run, output };
    } catch (e) {
      // 下载失败时底层异常可能包含签名地址，禁止写入信源状态或任务日志。
      const error = file ? `取回大输出失败：${(e as Error).message}`.slice(0, 200) : '取回 MrScraper 页面文件失败';
      return { ...run, output: null, error };
    }
  }
  private async poll(id: string): Promise<MonidRun> {
    if (!id) throw new MonidError('Monid 202 没有返回 Run id');
    const t0 = Date.now();
    for (;;) {
      await this.wait(5_000);
      // Run 已经建好、可能已扣费：查询出错一律算「不确定」，不换下一家
      let run: MonidRun;
      try { run = await this.getRun(id); } catch (e) {
        throw e instanceof MonidError ? e : new MonidError(`Monid 查询 Run ${id} 失败：${(e as Error).message}`.slice(0, 200), true);
      }
      if (!['QUEUED', 'RUNNING'].includes(run.status)) return run;
      if (Date.now() - t0 > 300_000) throw new MonidError(`Monid Run ${id} 5 分钟未完成`, true);
    }
  }
}

export const runOk = (r: MonidRun) => r.status === 'COMPLETED' && (r.empty === true || (r.http >= 200 && r.http < 300)) && r.output !== null;

/** 一次调用的候选：同一件事按顺序换服务商。 */
export type Step = { provider: string; endpoint: string; input: Record<string, unknown> };
export type ChainResult = { run: MonidRun; step: Step; charge: number; tried: string[] };

/**
 * 按顺序试，前一家失败（抛错、非 2xx、没有输出、或 accept 判为不可用）就换下一家。
 * charge 是这一串尝试的总费用：失败的那几次也可能扣了钱，必须一起记账。全部失败时抛错，错误里带总费用。
 */
export async function runChain(api: MonidApi, steps: Step[], accept: (output: unknown) => boolean = () => true): Promise<ChainResult> {
  const tried: string[] = [];
  let charge = 0;
  let lastDiagnostic: EndpointDiagnostic | undefined;
  const cooling: EndpointCoolingError[] = [];
  for (const step of steps) {
    try {
      const run = await api.run(step.provider, step.endpoint, step.input);
      if (run.billing === 'pending' && !run.empty) throw new MonidError(`Monid 费用待核对 ${run.id}`, true);
      charge += run.charge;
      if (runOk(run) && accept(run.output)) return { run, step, charge, tried };
      lastDiagnostic = classifyRunFailure(run);
      tried.push(`${step.provider}${step.endpoint}: ${run.status} ${run.http} ${run.error}`.trim());
    } catch (e) {
      if (e instanceof EndpointCoolingError) {
        cooling.push(e);
        tried.push(`${step.provider}${step.endpoint}: ${e.message}`);
        continue;
      }
      lastDiagnostic = classifyError(e);
      tried.push(`${step.provider}${step.endpoint}: ${(e as Error).message}`);
      // 超时的那次可能已经扣了钱，换下一家等于再付一次：这一轮到此为止
      if (e instanceof MonidError && e.uncertain) break;
    }
  }
  if (lastDiagnostic === undefined && cooling.length) {
    const ordered = cooling.slice().sort((a, b) => (Date.parse(a.retryAt) || 0) - (Date.parse(b.retryAt) || 0));
    const first = ordered[0];
    throw new EndpointCoolingError(`Monid 端点退避中：${tried.join(' | ')}`.slice(0, 400), first.provider, first.endpoint, first.retryAt, first.failureKind);
  }
  const err = new ChainError(`Monid 全部失败：${tried.join(' | ')}`.slice(0, 400), charge, lastDiagnostic);
  throw err;
}

export class ChainError extends MonidError {
  constructor(message: string, readonly charge: number, diagnostic?: EndpointDiagnostic) { super(message, false, diagnostic); this.name = 'ChainError'; }
}

/** AnyAPI 把结果包了两层：{ output: { data: {...}, found } }；ScrapeCreators 直接是服务商原样。统一取到 data 这一层。 */
export function unwrap(output: unknown): Record<string, any> {
  const o = (output ?? {}) as Record<string, any>;
  if (o.output && typeof o.output === 'object' && o.output.data && typeof o.output.data === 'object') return o.output.data;
  if (o.data && typeof o.data === 'object' && !Array.isArray(o.data)) return o.data;
  return o;
}

// ---------- Nest 注入 ----------

@Injectable()
export class MonidService {
  /** 测试里替换成假实现 */
  override?: MonidApi;
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig) {}
  client(): MonidApi { return this.override ?? new MonidClient(this.cfg.MEDO_MONID_API_KEY); }
  /** 账户可用余额（美元）；没配 Key 或查询失败返回 null。 */
  private balanceCache?: { at: number; v: number | null };
  /** 可用余额（美元），缓存 5 分钟：/v1/status 会频繁调用。查不到返回 null。 */
  async balance(): Promise<number | null> {
    if (!this.cfg.MEDO_MONID_API_KEY) return null;
    if (this.balanceCache && Date.now() - this.balanceCache.at < 300_000) return this.balanceCache.v;
    const v = await this.fetchBalance();
    this.balanceCache = { at: Date.now(), v };
    return v;
  }
  private async fetchBalance(): Promise<number | null> {
    try {
      const r = await fetch(`${BASE}/v1/wallet/balance`, { headers: { Authorization: `Bearer ${this.cfg.MEDO_MONID_API_KEY}`, 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
      if (!r.ok) return null;
      const d = (await r.json()) as Record<string, unknown>;
      // { balance: { value, currency }, held: { value, currency } }：可用余额是 balance 减掉在途占用的 held
      const bal = d.balance as { value?: unknown } | undefined, held = d.held as { value?: unknown } | undefined;
      const v = Number(bal?.value) - (Number(held?.value) || 0);
      return Number.isFinite(v) ? v : null;
    } catch { return null; }
  }
}
