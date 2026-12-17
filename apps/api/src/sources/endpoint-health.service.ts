// Monid 端点健康服务：把纯规则落到现有 state 表（scope=endpoint_health），并包装 MonidApi 做调用前熔断与调用后记账。
// 健康台账只辅助调度，不代替业务错误与费用账：记录失败时不改写回执费用，也不吞掉原错误。
import { Injectable, Logger } from '@nestjs/common';
import { StoreService } from '../mentions/store.service';
import { EndpointCoolingError, runOk, type MonidApi, type MonidRun } from '../collectors/monid-client';
import { applyEndpointFailure, applyEndpointSuccess, classifyError, classifyRunFailure, effectiveEndpointHealth, endpointKey, isEndpointFailureKind, newEndpointHealth, type EndpointDiagnostic, type EndpointHealth, type EndpointHealthStatus } from './endpoint-health';

const SCOPE = 'endpoint_health';

@Injectable()
export class EndpointHealthService {
  private readonly log = new Logger('endpoint-health');
  /** 测试里替换成固定时钟。 */
  now: () => number = () => Date.now();
  private readonly queues = new Map<string, Promise<unknown>>();
  constructor(private readonly store: StoreService) {}

  private normalize(provider: string, endpoint: string, raw: Partial<EndpointHealth> | null | undefined): EndpointHealth {
    const base = newEndpointHealth(provider, endpoint);
    if (!raw || typeof raw !== 'object') return base;
    const health: EndpointHealthStatus = raw.health === 'open' || raw.health === 'degraded' || raw.health === 'healthy' ? raw.health : 'healthy';
    const failure = isEndpointFailureKind(raw.failure_kind) ? raw.failure_kind : '';
    return { ...base, health, failure_kind: failure, consecutive_failures: Math.max(0, Math.trunc(Number(raw.consecutive_failures) || 0)),
      last_success: String(raw.last_success ?? ''), last_failure_at: String(raw.last_failure_at ?? ''), next_retry: String(raw.next_retry ?? ''),
      ...(typeof raw.status === 'number' ? { status: raw.status } : {}), ...(typeof raw.code === 'string' ? { code: raw.code } : {}),
      ...(typeof raw.type === 'string' ? { type: raw.type } : {}), ...(typeof raw.request_id === 'string' ? { request_id: raw.request_id } : {}),
      updated_at: String(raw.updated_at ?? '') };
  }

  private async read(provider: string, endpoint: string): Promise<EndpointHealth> {
    const raw = await this.store.getState<Partial<EndpointHealth> | null>(SCOPE, endpointKey(provider, endpoint), null);
    return this.normalize(provider, endpoint, raw);
  }

  /** 某个端点的当前健康；next_retry 到期后按半开探测解释为 degraded。 */
  async get(provider: string, endpoint: string, now = this.now()): Promise<EndpointHealth> {
    return effectiveEndpointHealth(await this.read(provider, endpoint), now);
  }

  /** 所有已记录端点的健康快照，供 source_state 调度与运维核对。 */
  async snapshot(now = this.now()): Promise<Record<string, EndpointHealth>> {
    const rows = await this.store.db.query<{ key: string; value: string }>(`SELECT key, value FROM ${this.store.d}.state FINAL WHERE scope = '${SCOPE}'`);
    const out: Record<string, EndpointHealth> = {};
    for (const row of rows) {
      try {
        const raw = JSON.parse(String(row.value)) as Partial<EndpointHealth>;
        const provider = String(raw.provider ?? '');
        const endpoint = String(raw.endpoint ?? '');
        if (!provider || !endpoint) continue;
        const normalized = this.normalize(provider, endpoint, raw);
        out[normalized.key] = effectiveEndpointHealth(normalized, now);
      } catch { /* 损坏的观测行忽略，不让健康台账影响主采集 */ }
    }
    return out;
  }

  /** 冷却期内不允许发 POST；到期后放行一次半开探测。 */
  async gate(provider: string, endpoint: string): Promise<{ allowed: boolean; state: EndpointHealth }> {
    const now = this.now();
    const state = await this.get(provider, endpoint, now);
    const retryAt = Date.parse(state.next_retry);
    return { allowed: !(Number.isFinite(retryAt) && retryAt > now), state };
  }

  private serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    this.queues.set(key, next);
    next.finally(() => { if (this.queues.get(key) === next) this.queues.delete(key); }).catch(() => undefined);
    return next;
  }

  async recordSuccess(provider: string, endpoint: string, at = this.now()): Promise<EndpointHealth> {
    return this.serialized(endpointKey(provider, endpoint), async () => {
      const current = await this.read(provider, endpoint);
      const next = applyEndpointSuccess(current, at);
      await this.store.setState(SCOPE, next.key, next);
      return effectiveEndpointHealth(next, at);
    });
  }

  /** 本地预检/Unicode 不改端点记录；其余失败落 failure_kind、last_success、next_retry 与 health。 */
  async recordFailure(provider: string, endpoint: string, diagnostic: EndpointDiagnostic, at = this.now()): Promise<EndpointHealth> {
    return this.serialized(endpointKey(provider, endpoint), async () => {
      const current = await this.read(provider, endpoint);
      const next = applyEndpointFailure(current, diagnostic, at);
      if (next !== current) await this.store.setState(SCOPE, next.key, next);
      return effectiveEndpointHealth(next, at);
    });
  }

  /** 给服务商的 MonidApi 套上熔断与记账；receipt 是只读恢复通道，不按端点冷却拦截。 */
  wrap(upstream: MonidApi): MonidApi {
    const wrapped: MonidApi = {
      run: async (provider: string, endpoint: string, input: Record<string, unknown>, opts?: Parameters<MonidApi['run']>[3]): Promise<MonidRun> => {
        const key = endpointKey(provider, endpoint);
        let state: EndpointHealth | undefined;
        try { state = (await this.gate(provider, endpoint)).state;
          const retryAt = Date.parse(state.next_retry);
          if (Number.isFinite(retryAt) && retryAt > this.now()) {
            const kind = state.failure_kind || 'unknown';
            throw new EndpointCoolingError(`端点 ${key} 退避中，${state.next_retry} 后再试（${kind}）`, provider, endpoint, state.next_retry, kind);
          }
        } catch (error) {
          if (error instanceof EndpointCoolingError) throw error;
          this.log.warn(`读取端点健康失败 ${key}: ${(error as Error).message}`);
        }
        try {
          const run = await upstream.run(provider, endpoint, input, opts);
          if (runOk(run) && run.billing !== 'pending') {
            try { await this.recordSuccess(provider, endpoint); } catch (error) { this.log.warn(`写入端点健康失败 ${key}: ${(error as Error).message}`); }
            return run;
          }
          const diagnostic: EndpointDiagnostic = runOk(run)
            ? { kind: 'billing_uncertain', charge: 'unknown', retryable: false, ...(run.http >= 100 ? { status: run.http } : {}), ...(run.providerCode ? { code: run.providerCode } : {}), ...(run.providerType ? { type: run.providerType } : {}) }
            : classifyRunFailure(run);
          let recorded: EndpointHealth | undefined;
          try { recorded = await this.recordFailure(provider, endpoint, diagnostic); } catch (error) { this.log.warn(`写入端点健康失败 ${key}: ${(error as Error).message}`); }
          return recorded?.next_retry ? { ...run, next_retry: recorded.next_retry } : run;
        } catch (error) {
          if (error instanceof EndpointCoolingError) throw error;
          const diagnostic = classifyError(error);
          try { await this.recordFailure(provider, endpoint, diagnostic); } catch (recordError) { this.log.warn(`写入端点健康失败 ${key}: ${(recordError as Error).message}`); }
          throw error;
        }
      },
      ...(upstream.receipt ? { receipt: (id: string) => upstream.receipt!(id) } : {}),
      ...(upstream.inspect ? { inspect: (provider: string, endpoint: string) => upstream.inspect!(provider, endpoint) } : {}),
      ...(upstream.discover ? { discover: (query: string) => upstream.discover!(query) } : {}),
    };
    return wrapped;
  }
}
