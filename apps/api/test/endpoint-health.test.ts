import type { TestingModule } from '@nestjs/testing';
import type { Source } from '@medo-radar/shared';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { MonidClient, MonidError, type CatalogEntry, type MonidApi, type MonidRun } from '../src/collectors/monid-client';
import { MonidCollectService } from '../src/collectors/monid.service';
import { PurchaseContractError } from '../src/collectors/source-payment';
import { StoreService } from '../src/mentions/store.service';
import { applyEndpointFailure, applyEndpointSuccess, boundedRetryDelay, classifyError, classifyHttpRejection, classifyRunFailure, effectiveEndpointHealth, ENDPOINT_BACKOFF_BASE_MS, ENDPOINT_BACKOFF_MAX_MS, endpointBackoffMs, endpointKey, extractMonidPayloadDiagnostic, failureSummary, newEndpointHealth, parseRetryAfterMs } from '../src/sources/endpoint-health';
import { EndpointHealthService } from '../src/sources/endpoint-health.service';
import { BudgetStop } from '../src/sources/purse.service';
import { SourceStateService } from '../src/sources/source-state.service';
import { StrategyService } from '../src/strategy/strategy.service';
import { anyapi, coreModule } from './helpers';

describe('Monid 端点失败分类', () => {
  test('只有明确未扣费的已知上游瞬态可重试；计费、缺失费用、余额和本地错误不进入退避', () => {
    const zero = { status: 'COMPLETED', charge: 0, billing: 'confirmed' as const };
    expect(classifyRunFailure({ ...zero, http: 502, providerCode: 'provider_failure' })).toMatchObject({ kind: 'provider_failure', charge: 'none', retryable: true, status: 502 });
    expect(classifyRunFailure({ ...zero, http: 502, providerCode: 'provider_timeout' })).toMatchObject({ kind: 'provider_timeout', charge: 'none', retryable: true });
    expect(classifyRunFailure({ ...zero, http: 502, providerCode: 'malformed' })).toMatchObject({ kind: 'malformed', charge: 'none', retryable: true });
    expect(classifyRunFailure({ ...zero, http: 429 })).toMatchObject({ kind: 'rate_limited', charge: 'none', retryable: true });
    expect(classifyRunFailure({ ...zero, http: 402 })).toMatchObject({ kind: 'balance', charge: 'none', retryable: false });
    expect(classifyRunFailure({ ...zero, http: 502, providerCode: 'provider_failure', charge: 0.001 })).toMatchObject({ kind: 'provider_failure', charge: 'positive', retryable: false });
    expect(classifyRunFailure({ status: 'COMPLETED', http: 502, charge: 0, providerCode: 'provider_failure' })).toMatchObject({ kind: 'provider_failure', charge: 'unknown', retryable: false });
    expect(classifyRunFailure({ status: 'FAILED', http: 0, charge: 0, billing: 'pending' })).toMatchObject({ kind: 'billing_uncertain', charge: 'unknown', retryable: false });
    expect(classifyError(new MonidError('Monid 150 秒没返回结果', true))).toMatchObject({ kind: 'billing_uncertain', charge: 'unknown', retryable: false });
  });

  test('Monid 网关在创建 Run 前拒绝：429 无 Run 可退避，402/5xx/4xx 不盲重试，等待有上限', () => {
    expect(classifyHttpRejection(429, {}, '1')).toMatchObject({ kind: 'rate_limited', charge: 'none', retryable: true, retryAfterMs: 1000 });
    expect(parseRetryAfterMs('5')).toBe(5000);
    expect(parseRetryAfterMs('not-a-date')).toBeUndefined();
    expect(classifyHttpRejection(402, { message: 'insufficient balance' })).toMatchObject({ kind: 'balance', charge: 'none', retryable: false });
    expect(classifyHttpRejection(502, {})).toMatchObject({ kind: 'provider_failure', charge: 'unknown', retryable: false });
    expect(classifyHttpRejection(400, { code: 'bad_request' })).toMatchObject({ kind: 'rejected', retryable: false });
    expect(boundedRetryDelay(1, { baseMs: 250, maxMs: 2000 })).toBe(250);
    expect(boundedRetryDelay(2, { baseMs: 250, maxMs: 2000 })).toBe(500);
    expect(boundedRetryDelay(1, { baseMs: 250, maxMs: 2000, retryAfterMs: 5000 })).toBeNull();
  });

  test('本地预检/Unicode 与上游失败分开；上游诊断脱敏，不写响应正文、参数或凭据', () => {
    const contract = new PurchaseContractError('无法核实', { code: 'item_ceiling_unverifiable', provider: 'anyapi', endpoint: '/x' });
    expect(classifyError(contract)).toMatchObject({ kind: 'local_preflight', retryable: false });
    expect(classifyError(new BudgetStop('日预算已到'))).toMatchObject({ kind: 'local_preflight' });
    expect(classifyError(new Error('max_cost_usd ceiling rejected before dispatch'))).toMatchObject({ kind: 'local_preflight' });
    expect(classifyError(Object.assign(new Error('Invalid UTF-8 sequence in raw'), { name: 'UnicodeEncodeError' }))).toMatchObject({ kind: 'local_unicode', retryable: false });
    expect(classifyError(new Error('clickhouse rejected lone surrogate'))).toMatchObject({ kind: 'local_unicode' });
    const payload = { providerResponse: { httpStatus: 502, error: { code: 'provider_failure', type: 'upstream', requestId: 'req-1', message: 'private query details', authorization: 'Bearer fixture' } } };
    expect(extractMonidPayloadDiagnostic(payload)).toEqual({ status: 502, code: 'provider_failure', type: 'upstream', requestId: 'req-1' });
    expect(extractMonidPayloadDiagnostic({ error: { code: 'sk-secret-token-value' } }).code).toBeUndefined();
    const summary = failureSummary(classifyRunFailure({ status: 'COMPLETED', http: 502, charge: 0, billing: 'confirmed', providerCode: 'provider_failure', providerRequestId: 'req-1' }));
    expect(summary).toMatchObject({ failure_kind: 'provider_failure', charge: 'none', http_status: 502, provider_code: 'provider_failure', provider_request_id: 'req-1', retryable: true });
    expect(JSON.stringify(summary)).not.toContain('private query');
  });
});

describe('端点健康与退避状态机', () => {
  const t0 = Date.parse('2026-12-17T00:00:00Z');
  const transient = classifyRunFailure({ status: 'COMPLETED', http: 502, charge: 0, billing: 'confirmed', providerCode: 'provider_failure' });
  test('未扣费瞬态按连续失败指数退避并保留 last_success；成功后清零', () => {
    const healthy = applyEndpointSuccess(newEndpointHealth('anyapi', '/x'), t0 - 1000);
    expect(healthy.last_success).toBe(new Date(t0 - 1000).toISOString());
    const open = applyEndpointFailure(healthy, transient, t0);
    expect(open).toMatchObject({ health: 'open', failure_kind: 'provider_failure', consecutive_failures: 1, last_success: healthy.last_success, code: 'provider_failure' });
    expect(Date.parse(open.next_retry) - t0).toBe(ENDPOINT_BACKOFF_BASE_MS);
    expect(effectiveEndpointHealth(open, t0 + ENDPOINT_BACKOFF_BASE_MS - 1).health).toBe('open');
    expect(effectiveEndpointHealth(open, t0 + ENDPOINT_BACKOFF_BASE_MS).health).toBe('degraded');
    const secondAt = t0 + ENDPOINT_BACKOFF_BASE_MS;
    const second = applyEndpointFailure(effectiveEndpointHealth(open, secondAt), transient, secondAt);
    expect(second.consecutive_failures).toBe(2);
    expect(Date.parse(second.next_retry) - secondAt).toBe(ENDPOINT_BACKOFF_BASE_MS * 4);
    let capped = healthy;
    for (let i = 0; i < 20; i++) capped = applyEndpointFailure(capped, transient, t0);
    expect(capped.consecutive_failures).toBe(20);
    expect(Date.parse(capped.next_retry) - t0).toBe(ENDPOINT_BACKOFF_MAX_MS);
    expect(endpointBackoffMs(1, 20 * 60_000)).toBe(20 * 60_000);
    const recovered = applyEndpointSuccess(open, t0 + 1000);
    expect(recovered).toMatchObject({ health: 'healthy', failure_kind: '', consecutive_failures: 0, next_retry: '', last_success: new Date(t0 + 1000).toISOString() });
  });

  test('余额、已扣费失败不安排自动退避；本地预检/Unicode 不改端点记录', () => {
    const healthy = applyEndpointSuccess(newEndpointHealth('anyapi', '/x'), t0 - 1000);
    const balance = applyEndpointFailure(healthy, classifyRunFailure({ status: 'COMPLETED', http: 402, charge: 0, billing: 'confirmed' }), t0);
    expect(balance).toMatchObject({ health: 'degraded', failure_kind: 'balance', next_retry: '', consecutive_failures: 0, last_success: healthy.last_success });
    const billed = applyEndpointFailure(healthy, classifyRunFailure({ status: 'FAILED', http: 500, charge: 0.01, billing: 'confirmed' }), t0);
    expect(billed).toMatchObject({ failure_kind: 'upstream_billed', next_retry: '', health: 'degraded' });
    const uncertain = applyEndpointFailure(healthy, classifyError(new MonidError('network timeout', true)), t0);
    expect(uncertain).toMatchObject({ failure_kind: 'billing_uncertain', next_retry: '', health: 'degraded' });
    const open = applyEndpointFailure(healthy, transient, t0);
    expect(applyEndpointFailure(healthy, classifyError(new Error('invalid UTF-8')) , t0)).toBe(healthy);
    expect(applyEndpointFailure(open, classifyError(new BudgetStop('预算到了')), t0)).toBe(open);
  });
});

describe('MonidClient 传输边界', () => {
  const failure = (code: string, http = 502, cost: unknown = { value: 0, currency: 'USD' }) => ({
    runId: 'r1', status: 'COMPLETED', provider: 'anyapi', endpoint: '/twitter.search',
    providerResponse: { httpStatus: http, error: { code } }, ...(cost === undefined ? {} : { cost }),
  });
  const success = { runId: 'r2', status: 'COMPLETED', provider: 'anyapi', endpoint: '/twitter.search',
    output: anyapi({ items: [] }), providerResponse: { httpStatus: 200 }, cost: { value: 0.00046, currency: 'USD' } };
  const clientWith = (fetcher: (url: string, init?: RequestInit) => Promise<Response>) => {
    const waits: number[] = [];
    const client = new MonidClient('fixture', fetcher as unknown as typeof fetch);
    client.wait = async (ms: number) => { waits.push(ms); };
    return { client, waits };
  };

  test.each(['provider_failure', 'provider_timeout', 'malformed'])('明确未扣费的 %s 502 有界退避一次后重试', async (code) => {
    let posts = 0;
    const { client, waits } = clientWith(async (_url, init) => {
      if (init?.method === 'POST') { posts++; return Response.json(posts === 1 ? failure(code) : success); }
      throw new Error('不应发 GET');
    });
    const run = await client.run('anyapi', '/twitter.search', { query: 'fixture' });
    expect(posts).toBe(2);
    expect(waits).toEqual([250]);
    expect(run).toMatchObject({ id: 'r2', status: 'COMPLETED', charge: 0.00046 });
  });

  test('已扣费、费用不明或请求超时绝不重发 POST；费用不明只读原回执', async () => {
    let billedPosts = 0;
    const billed = clientWith(async (_url, init) => {
      if (init?.method === 'POST') billedPosts++;
      return Response.json(failure('provider_failure', 502, { value: 0.001, currency: 'USD' }));
    });
    expect(await billed.client.run('anyapi', '/twitter.search', {})).toMatchObject({ http: 502, charge: 0.001, billing: 'confirmed' });
    expect(billedPosts).toBe(1);
    expect(billed.waits).toEqual([]);

    let missingPosts = 0, missingReads = 0;
    const missing = clientWith(async (_url, init) => {
      if (init?.method === 'POST') missingPosts++; else missingReads++;
      return Response.json(failure('provider_failure', 502, null));
    });
    await expect(missing.client.run('anyapi', '/twitter.search', {})).rejects.toThrow('费用待核对');
    expect(missingPosts).toBe(1);
    expect(missingReads).toBe(1);
    expect(missing.waits).toEqual([]);

    let timeoutPosts = 0;
    const timeout = clientWith(async () => { timeoutPosts++; throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); });
    await expect(timeout.client.run('anyapi', '/twitter.search', {})).rejects.toMatchObject({ uncertain: true });
    expect(timeoutPosts).toBe(1);
    expect(timeout.waits).toEqual([]);
  });

  test('网关 429 未创建 Run 时遵守有界 Retry-After 重试一次；过长等待直接失败', async () => {
    let posts = 0;
    const { client, waits } = clientWith(async (_url, init) => {
      if (init?.method === 'POST') {
        posts++;
        return posts === 1 ? Response.json({ message: 'too many requests' }, { status: 429, headers: { 'retry-after': '1' } }) : Response.json(success);
      }
      throw new Error('不应发 GET');
    });
    expect(await client.run('anyapi', '/twitter.search', {})).toMatchObject({ id: 'r2', status: 'COMPLETED' });
    expect(posts).toBe(2);
    expect(waits).toEqual([1000]);

    let limitedPosts = 0;
    const limited = clientWith(async () => { limitedPosts++; return Response.json({ message: 'too many requests' }, { status: 429, headers: { 'retry-after': '3600' } }); });
    await expect(limited.client.run('anyapi', '/twitter.search', {})).rejects.toMatchObject({ uncertain: false, diagnostic: { kind: 'rate_limited', status: 429, retryable: true, charge: 'none' } });
    expect(limitedPosts).toBe(1);
    expect(limited.waits).toEqual([]);
  });

  test('402 余额拒绝不重试，诊断归为 balance', async () => {
    let posts = 0;
    const { client, waits } = clientWith(async () => { posts++; return Response.json({ message: 'insufficient balance' }, { status: 402 }); });
    const error = await client.run('anyapi', '/twitter.search', {}).catch((e) => e);
    expect(error).toBeInstanceOf(MonidError);
    expect((error as MonidError).diagnostic).toMatchObject({ kind: 'balance', status: 402, charge: 'none', retryable: false });
    expect(posts).toBe(1);
    expect(waits).toEqual([]);
  });

  test('回执 GET 对 5xx/断连有界重试且从不 POST；耗尽后仍为 uncertain', async () => {
    let gets = 0, posts = 0;
    const { client, waits } = clientWith(async (_url, init) => {
      if (init?.method === 'POST') { posts++; throw new Error('不应 POST'); }
      gets++;
      if (gets === 1) return new Response('', { status: 503 });
      if (gets === 2) throw new TypeError('fetch failed');
      return Response.json({ runId: 'r1', status: 'COMPLETED', provider: 'anyapi', endpoint: '/x', output: { ok: 1 }, providerResponse: { httpStatus: 200 }, cost: { value: 0.001, currency: 'USD' } });
    });
    expect(await client.receipt('r1')).toMatchObject({ id: 'r1', status: 'COMPLETED', charge: 0.001 });
    expect(gets).toBe(3);
    expect(posts).toBe(0);
    expect(waits).toEqual([250, 500]);

    let exhaustedReads = 0;
    const exhausted = clientWith(async () => { exhaustedReads++; return new Response('', { status: 503 }); });
    await expect(exhausted.client.receipt('r1')).rejects.toMatchObject({ uncertain: true });
    expect(exhaustedReads).toBe(3);
    expect(exhausted.waits).toEqual([250, 500]);

    let deniedReads = 0;
    const denied = clientWith(async () => { deniedReads++; return new Response('', { status: 402 }); });
    await expect(denied.client.receipt('r1')).rejects.toMatchObject({ uncertain: true });
    expect(deniedReads).toBe(1);
    expect(denied.waits).toEqual([]);
  });
});

describe('端点健康接入采集与 source_state（隔离 ClickHouse）', () => {
  const name = 'radar_test_endpoint_health';
  let mod: TestingModule, db: ClickHouseService, store: StoreService, strategy: StrategyService, health: EndpointHealthService, monid: MonidCollectService, state: SourceStateService;
  beforeAll(async () => {
    mod = await coreModule(name);
    db = mod.get(ClickHouseService); store = mod.get(StoreService); strategy = mod.get(StrategyService);
    health = mod.get(EndpointHealthService); monid = mod.get(MonidCollectService); state = mod.get(SourceStateService);
    await strategy.set('budget', { ...await strategy.budget(), leads_daily_usd: -1, leads_monthly_usd: -1 }, 'test');
  });
  afterAll(async () => { await db.command('DROP DATABASE IF EXISTS ' + name); await mod.close(); });

  const source = (id: string, endpoint = '/google.search', input: Record<string, unknown> = { query: 'industry update' }, cap = 10): Source => ({
    id, type: 'monid', name: id, enabled: true, dataset: 'leads', cap, product: '', schedule: 'daily', added_by: 'test', added_at: '', note: '',
    params: { provider: 'anyapi', endpoint, platform: endpoint.includes('tiktok') ? 'tiktok' : 'web', input: JSON.stringify(endpoint.includes('tiktok') ? { query: 'industry update', sortBy: 'date-posted', datePosted: 7 } : input) },
  });
  const failedRun = (provider: string, endpoint: string): MonidRun => ({
    provider, endpoint, id: 'failed-1', status: 'COMPLETED', http: 502, output: null, charge: 0, billing: 'confirmed', error: 'provider_failure', providerCode: 'provider_failure',
  });
  const okRun = (provider: string, endpoint: string, id = 'g1'): MonidRun => ({
    provider, endpoint, id: 'ok-1', status: 'COMPLETED', http: 200, charge: 0.0009, billing: 'confirmed', error: '',
    output: anyapi({ items: [{ id, title: 'Public item ' + id, text: 'About the public product', url: 'https://example.org/' + id }] }),
  });

  test('未扣费瞬态写入 failure_kind/last_success/next_retry/health；冷却内采集与 source_state 都不再打端点，到期恢复成功', async () => {
    const t0 = Date.parse('2026-12-17T02:00:00Z');
    health.now = () => t0;
    const src = source('health-transient');
    let runs = 0;
    const failing: MonidApi = { run: async (provider, endpoint) => { runs++; return failedRun(provider, endpoint); } };
    const first = await monid.runSources([src], failing) as { sources: Record<string, any>; failed?: number };
    expect(runs).toBe(1);
    expect(first.sources[src.id]).toMatchObject({ failure_kind: 'provider_failure', charge: 'none', http_status: 502, provider_code: 'provider_failure', retryable: true });
    expect(first.sources[src.id].error).toContain('502');
    expect(first.sources[src.id].next_retry).toBe(new Date(t0 + ENDPOINT_BACKOFF_BASE_MS).toISOString());
    expect(first.failed).toBe(1);
    const key = endpointKey('anyapi', '/google.search');
    const open = await health.snapshot(t0);
    expect(open[key]).toMatchObject({ health: 'open', failure_kind: 'provider_failure', consecutive_failures: 1, last_success: '', next_retry: new Date(t0 + ENDPOINT_BACKOFF_BASE_MS).toISOString() });
    // 记录在现有 state 表里，进程内另一实例也能读到；不依赖内存闭包。
    const reread = await new EndpointHealthService(store).snapshot(t0);
    expect(reread[key]).toMatchObject({ health: 'open', failure_kind: 'provider_failure', consecutive_failures: 1 });

    const coolingPlan = await state.plan([src], new Date(t0));
    expect(coolingPlan.run).toEqual([]);
    expect(coolingPlan.skipped[src.id]).toContain('端点退避中');
    expect(coolingPlan.skipped[src.id]).toContain('provider_failure');
    const second = await monid.runSources([src], failing) as { sources: Record<string, any>; failed?: number };
    expect(runs).toBe(1);
    expect(typeof second.sources[src.id]).toBe('string');
    expect(second.sources[src.id]).toContain('skipped:');
    expect(second.sources[src.id]).toContain('退避中');
    expect(second.failed).toBeUndefined();

    const t1 = t0 + ENDPOINT_BACKOFF_BASE_MS;
    health.now = () => t1;
    const probePlan = await state.plan([src], new Date(t1));
    expect(probePlan.run.map((s) => s.id)).toEqual([src.id]);
    const succeeded: MonidApi = { run: async (provider, endpoint) => okRun(provider, endpoint) };
    const third = await monid.runSources([src], succeeded) as { sources: Record<string, any> };
    expect(third.sources[src.id]).toMatchObject({ got: 1, kept: 1, new: 1 });
    const closed = await health.snapshot(t1);
    expect(closed[key]).toMatchObject({ health: 'healthy', failure_kind: '', consecutive_failures: 0, next_retry: '', last_success: new Date(t1).toISOString() });
  });

  test('本地 Unicode 写入失败保留错误与 failure_kind，但端点仍记为成功可用', async () => {
    const t = Date.parse('2026-12-17T03:00:00Z');
    health.now = () => t;
    const src = source('health-unicode');
    let runs = 0;
    const api: MonidApi = { run: async (provider, endpoint) => { runs++; return okRun(provider, endpoint, 'unicode-1'); } };
    const failed = Object.assign(new Error('Invalid UTF-8 byte sequence in raw'), { name: 'UnicodeEncodeError' });
    const spy = jest.spyOn(store, 'upsertMentions').mockRejectedValueOnce(failed);
    try {
      const result = await monid.runSources([src], api) as { sources: Record<string, any>; failed?: number };
      expect(runs).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.sources[src.id]).toMatchObject({ failure_kind: 'local_unicode', charge: 'none' });
      expect(result.sources[src.id].error).toContain('Invalid UTF-8');
      expect(result.sources[src.id]).not.toHaveProperty('retryable');
      expect((await health.snapshot(t))[endpointKey('anyapi', '/google.search')]).toMatchObject({ health: 'healthy', failure_kind: '', consecutive_failures: 0, next_retry: '', last_success: new Date(t).toISOString() });
    } finally { spy.mockRestore(); }
    const again = await monid.runSources([src], api) as { sources: Record<string, any> };
    expect(runs).toBe(2);
    expect(again.sources[src.id]).toMatchObject({ got: 1, new: 1 });
  });

  test('本地按条合同预检失败在任何 POST 前归类 local_preflight，零请求且不污染端点健康', async () => {
    const t = Date.parse('2026-12-17T04:00:00Z');
    health.now = () => t;
    const src = source('health-preflight', '/tiktok.search_keyword');
    const catalog: CatalogEntry = {
      provider: 'anyapi', endpoint: '/tiktok.search_keyword', metrics: { status: 'healthy' },
      price: { type: 'PER_UNIT_MATRIX', amount: { value: 0.0003, currency: 'USD' } },
      input: { body: { required: ['query'], properties: { query: { type: 'string' }, cursor: { type: 'string' }, sortBy: { type: 'string' }, datePosted: { type: 'integer' } } } },
    };
    let runs = 0;
    const api: MonidApi = { inspect: async (provider, endpoint) => ({ ...catalog, provider, endpoint }), run: async () => { runs++; throw new Error('不应发付费请求'); } };
    const result = await monid.runSources([src], api) as { sources: Record<string, any>; failed?: number };
    expect(runs).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.sources[src.id]).toMatchObject({ failure_kind: 'local_preflight', charge: 'none' });
    expect(result.sources[src.id].error).toContain('item_ceiling_unverifiable');
    expect(result.sources[src.id]).not.toHaveProperty('next_retry');
    expect((await health.snapshot(t))[endpointKey('anyapi', '/tiktok.search_keyword')]).toBeUndefined();
  });
});
