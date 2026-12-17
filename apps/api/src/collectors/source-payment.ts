import type { Source } from '@medo-radar/shared';
import { chDate, esc, newRunId, sha1 } from '../common/util';
import type { StoreService } from '../mentions/store.service';
import { CALL_RESERVE_USD, type PurseService } from '../sources/purse.service';
import { MonidError, runOk, type CatalogEntry, type MonidApi, type MonidRun } from './monid-client';
import { boundedCount, monidEndpoint } from './monid';

/** 同一批里完全相同的真实请求只发一次。不同归属仍各自记命中，只有首次发起方记账。 */
const signature = (provider: string, endpoint: string, input: Record<string, unknown>) =>
  sha1(JSON.stringify([provider, endpoint, input], (_key, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
  }));

export function sharedPages(upstream: MonidApi) {
  const seen = new Map<string, Promise<MonidRun>>();
  const contracts = new Map<string, Promise<CatalogEntry>>();
  return () => {
    let calls = 0, paid = 0;
    const api: MonidApi = {
      async inspect(provider, endpoint) {
        if (!upstream.inspect) throw new Error('无法查验该端点的计价和参数');
        const key = provider + endpoint;
        const saved = contracts.get(key);
        if (saved) return saved;
        const entry = upstream.inspect(provider, endpoint);
        contracts.set(key, entry);
        return entry;
      },
      async run(provider, endpoint, input) {
        const key = signature(provider, endpoint, input);
        const prior = seen.get(key);
        if (prior) return { ...await prior, charge: 0 };
        calls++;
        const run = upstream.run(provider, endpoint, input);
        seen.set(key, run);
        const result = await run;
        if (result.billing !== 'pending' && Number.isFinite(result.charge) && result.charge >= 0) paid += result.charge;
        return result;
      },
    };
    return { api, issued: () => calls > 0, paid: () => paid,
      has: (provider: string, endpoint: string, input: Record<string, unknown>) => seen.has(signature(provider,endpoint,input)) };
  };
}

/** 手动预览只调用首选端点一页，不能因为空返回或错误再购买备用页。 */
const nativeCeiling: Record<string, number> = {
  'anyapi/twitter.search': 0.00046, 'anyapi/twitter.user_posts': CALL_RESERVE_USD,
  'anyapi/reddit.search': 0.00085, 'anyapi/reddit.subreddit_posts': 0.00085,
};

/** 脱敏的合同核对诊断：只含本地合同与目录元数据、布尔值和计数，不带请求原文、查询词或上游响应。 */
export type ContractDiagnostic = {
  code: string; provider: string; endpoint: string;
  billing?: string; currency?: string; amount?: number | null; approvedMax?: number | null;
  input?: string; limit?: 'absent' | 'integer' | 'other'; maxCostUsd?: boolean; requestedLimit?: boolean;
  missing?: number; unexpected?: number;
};
const safeProvider = (v: unknown) => typeof v === 'string' && /^[a-z0-9_.-]{1,40}$/i.test(v) ? v : 'invalid';
const safeEndpoint = (v: unknown) => typeof v === 'string' && /^\/[a-z0-9/._-]{1,120}$/i.test(v) ? v : 'invalid';
const safeRate = (v: unknown) => typeof v === 'string' && /^[A-Z][A-Z_]{1,31}$/.test(v) ? v : 'invalid';
const safeCurrency = (v: unknown) => typeof v === 'string' && /^[A-Z]{3}$/.test(v) ? v : 'invalid';
const finiteOrNull = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;

export function formatContractDiagnostic(d: ContractDiagnostic): string {
  const parts = [d.code, `${d.provider} ${d.endpoint}`];
  if (d.billing) parts.push(`billing=${d.billing}`);
  if (d.limit) parts.push(`limit=${d.limit}`);
  if (d.maxCostUsd !== undefined) parts.push(`max_cost_usd=${d.maxCostUsd ? 'declared' : 'absent'}`);
  if (d.requestedLimit !== undefined) parts.push(`requestedLimit=${d.requestedLimit}`);
  if (d.missing !== undefined) parts.push(`missing=${d.missing}`);
  if (d.unexpected !== undefined) parts.push(`unexpected=${d.unexpected}`);
  if (d.amount !== undefined) parts.push(`amount=${d.amount === null ? 'invalid' : d.amount}`);
  return parts.join('; ');
}

export class PurchaseContractError extends Error {
  readonly diagnostic: ContractDiagnostic;
  constructor(message: string, diagnostic: ContractDiagnostic) {
    super(`${message}（contract=${formatContractDiagnostic(diagnostic)}）`);
    this.name = 'PurchaseContractError';
    this.diagnostic = diagnostic;
  }
}

export function purchaseContract(provider: string, endpoint: string, input: Record<string, unknown>, cap: number, info: CatalogEntry) {
  const e = monidEndpoint(provider, endpoint);
  const maximum = e?.price ?? nativeCeiling[provider + endpoint];
  const amount = info.price?.amount;
  const rate = info.price?.type;
  const providerLabel = safeProvider(provider), endpointLabel = safeEndpoint(endpoint);
  const priceType = safeRate(rate), currency = safeCurrency(amount?.currency);
  const observed = finiteOrNull(amount?.value), approved = finiteOrNull(maximum);
  const unitPrice = amount?.value;
  const fail = (message: string, diagnostic: Omit<ContractDiagnostic, 'provider' | 'endpoint'>) =>
    new PurchaseContractError(message, { provider: providerLabel, endpoint: endpointLabel, ...diagnostic });
  const identity = info.provider !== provider || info.endpoint !== endpoint;
  const unavailable = Boolean(info.outage || info.metrics?.status === 'outage');
  let priceCode = '';
  if (identity) priceCode = 'identity_mismatch';
  else if (unavailable) priceCode = 'endpoint_unavailable';
  else if (!(typeof maximum === 'number' && Number.isFinite(maximum) && maximum > 0)) priceCode = 'approved_price_missing';
  else if (amount?.currency !== 'USD') priceCode = 'currency_mismatch';
  else if (!(typeof unitPrice === 'number' && Number.isFinite(unitPrice) && unitPrice >= 0)) priceCode = 'price_invalid';
  else if (unitPrice > maximum) priceCode = 'price_above_approved';
  if (priceCode || typeof unitPrice !== 'number' || typeof maximum !== 'number') {
    throw fail('服务商、可用状态或单价未通过核对，未发起付费请求',
      { code: priceCode || 'price_invalid', billing: priceType, currency, amount: observed, approvedMax: approved });
  }
  const schemaLocation = e?.input === 'query' ? 'queryParams' : 'body';
  const schema = info.input?.[schemaLocation];
  const wrapper = e?.input === 'query' && provider !== 'scrapecreators' ? 'queryParams' :
    Object.hasOwn(input, 'body') ? 'body' : '';
  const raw = wrapper ? input[wrapper] : input;
  if (!schema?.properties || !raw || typeof raw !== 'object' || Array.isArray(raw) ||
      (wrapper && Object.keys(input).length !== 1)) {
    const code = !schema?.properties ? 'schema_missing' :
      !raw || typeof raw !== 'object' || Array.isArray(raw) ? 'request_shape_invalid' : 'input_envelope_invalid';
    throw fail('无法核实该接口的请求方式',
      { code, billing: priceType, amount: observed, currency, approvedMax: approved, input: schemaLocation,
        maxCostUsd: Boolean(schema?.properties && Object.hasOwn(schema.properties, 'max_cost_usd')) });
  }
  const params = { ...raw } as Record<string, unknown>;
  let maxUsd = maximum;
  const declared = schema.properties[e?.limit?.param ?? 'limit'] as { type?: string; minimum?: number; maximum?: number } | undefined;
  const declaredLimit = declared === undefined ? 'absent' : declared.type === 'integer' ? 'integer' : 'other';
  const hasMaxCostUsd = Object.hasOwn(schema.properties, 'max_cost_usd');
  const limit = (e?.limit || (e?.per === 'item' && declared?.type === 'integer'))
    ? { param:e?.limit?.param ?? 'limit', min:Math.max(e?.limit?.min ?? 1, declared?.minimum ?? 1),
      max:Math.min(e?.limit?.max ?? cap, declared?.maximum ?? cap) } : undefined;
  const quote = { billing: priceType, amount: observed, currency, approvedMax: approved, input: schemaLocation };
  if (limit) {
    let n: number;
    try { n = boundedCount(limit, params[limit.param], cap); } catch (error) {
      throw fail((error as Error).message, { code: 'limit_unverifiable', ...quote, limit: declaredLimit,
        maxCostUsd: hasMaxCostUsd, requestedLimit: Object.hasOwn(params, limit.param) });
    }
    params[limit.param] = n;
    if (e?.per === 'item') maxUsd = Math.round(maximum * n * 1e8) / 1e8;
  } else if (e?.per === 'item') {
    // AnyAPI 的按条端点在目录里报 PER_UNIT_MATRIX，且不总是给 limit；此时只能用已声明的金额上限把本次 cap 封顶。
    const supported = rate === 'PER_ITEM' || rate === 'PER_UNIT' || rate === 'PER_UNIT_MATRIX';
    if (Object.hasOwn(params,'limit') || !supported || !(unitPrice > 0) || !hasMaxCostUsd) {
      throw fail('按条收费的端点无法验证单页上限，未发起付费请求',
        { code: 'item_ceiling_unverifiable', ...quote, limit: declaredLimit, maxCostUsd: hasMaxCostUsd,
          requestedLimit: Object.hasOwn(params, 'limit') });
    }
    maxUsd = Math.floor((unitPrice * cap + Number.EPSILON) * 1e8) / 1e8;
    params.max_cost_usd ??= maxUsd;
  } else if (typeof params.limit === 'number' && params.limit > cap) {
    params.limit = cap;
  }
  if (rate === 'PER_UNIT_MATRIX' || Object.hasOwn(params, 'max_cost_usd')) {
    const ceiling = Number(params.max_cost_usd ?? maxUsd);
    if (!(ceiling > 0) || !Number.isFinite(ceiling)) {
      throw fail('无法核实请求金额上限', { code: 'ceiling_invalid', ...quote, limit: declaredLimit, maxCostUsd: hasMaxCostUsd });
    }
    maxUsd = Math.min(maxUsd, ceiling);
    if (rate === 'PER_CALL' && maxUsd < unitPrice) {
      throw fail('请求金额上限低于已核实单价', { code: 'ceiling_below_price', ...quote, limit: declaredLimit, maxCostUsd: hasMaxCostUsd });
    }
    params.max_cost_usd = maxUsd;
  }
  if (rate !== 'PER_UNIT_MATRIX' && !(e?.per === 'item' ? rate === 'PER_ITEM' || rate === 'PER_UNIT' : rate === 'PER_CALL')) {
    throw fail('计费单位与已核准的规则不一致', { code: 'billing_mismatch', ...quote, limit: declaredLimit, maxCostUsd: hasMaxCostUsd });
  }
  const missing = Array.isArray(schema.required) ? schema.required.filter((k) => !Object.hasOwn(params,k) || params[k] == null || params[k] === '') : [];
  const unexpected = Object.keys(params).filter((k) => !Object.hasOwn(schema.properties!, k));
  if (missing.length || unexpected.length) {
    throw fail('请求参数与接口声明不符',
      { code: missing.length ? 'required_fields' : 'unexpected_fields', ...quote, limit: declaredLimit,
        maxCostUsd: hasMaxCostUsd, missing: missing.length, unexpected: unexpected.length });
  }
  return { input: wrapper ? { [wrapper]: params } : params, maxUsd };
}

type Pending = { token: string; at: string; source: string; dataset: Source['dataset']; product: string; run: string; maxUsd: number };

/** 只持久化试抓收据和账目，绝不保存原文。结果不明时，下一次只能按原编号读回。 */
export async function paidPreview<T>(
  store: StoreService, purse: PurseService, upstream: MonidApi, active: Set<string>, source: Source, cap: number,
  read: (api: MonidApi) => Promise<T[]>,
) {
  let attempted = false;
  const tx: { key: string; lock?: string; receipt?: MonidRun; pending?: Pending; release?: () => void; releaseEndpoint?: () => void } = { key: '' };
  const client: MonidApi = {
    async run(provider, endpoint, args) {
      if (attempted) throw new MonidError('不重复提交试抓付款', true);
      attempted = true;
      try {
        // 前一笔还在核对目录时就拦截重复点击。规范化后相同的实际输入也共用一把锁。
        const lock = signature(provider, endpoint, args);
        if (active.has(lock)) throw new Error('相同的试抓请求仍在处理');
        active.add(lock);
        tx.lock = lock;
        if (!upstream.inspect) throw new Error('无法查验该端点的计价和参数');
        const quote = purchaseContract(provider, endpoint, args, cap, await upstream.inspect(provider, endpoint));
        const hash = signature(provider, endpoint, quote.input);
        if (hash !== lock && active.has(hash)) throw new Error('相同的试抓请求仍在处理');
        active.add(hash);
        tx.key = hash;
        const old = await store.getState<Pending | null>('sample_pending',hash,null);
        const name = 'monid:' + provider + endpoint;
        const request = old ?? { token:newRunId('sample'), at:new Date().toISOString(), source:name, dataset:source.dataset,
          product:source.product, run:'', maxUsd:quote.maxUsd };
        tx.pending = request;
        let result: MonidRun;
        if (old) {
          if (!old.run || !upstream.receipt || old.dataset !== source.dataset || old.product !== source.product) {
            throw new Error('上次试抓费用尚未核对，不能重复提交');
          }
          result = await upstream.receipt(old.run);
        } else {
          const e = monidEndpoint(provider, endpoint);
          if (await store.getState('sample_anomaly',name,false)) throw new Error('该端点实收曾超过核准金额，请先核账');
          if (e?.dailyMax) tx.releaseEndpoint = await purse.reserveEndpoint(name, Math.min(source.cap,e.dailyMax));
          // 未返回费用的旧请求保留当月最高可能金额。进程中已占位的请求不重复预留。
          const unknown = await store.db.query<{ key:string; amount:number }>(`SELECT key,JSONExtractFloat(value,'maxUsd') AS amount
            FROM ${store.d}.state FINAL WHERE scope='sample_pending' AND JSONExtractString(value,'dataset')='${esc(source.dataset)}'
            AND startsWith(JSONExtractString(value,'at'),'${chDate(new Date()).slice(0,7)}')`);
          const held = unknown.reduce((sum,r) => sum + (active.has(r.key) ? 0 : Number(r.amount)),0);
          tx.release = await purse.reserve(source.dataset,quote.maxUsd + held, e ? undefined : '');
          await store.setState('sample_pending',hash,request);
          try {
            result = await upstream.run(provider, endpoint, quote.input, {
              idempotencyKey:request.token, onAccepted:async (id) => {
                request.run = id;
                await store.setState('sample_pending',hash,request);
              },
            });
          } catch (error) {
            if (!request.run && error instanceof MonidError && !error.uncertain) await store.setState('sample_pending',hash,null);
            throw error;
          }
        }
        if (!result.id || request.run && result.id !== request.run || result.provider !== provider || result.endpoint !== endpoint ||
          !['FAILED','COMPLETED'].includes(result.status) || result.billing !== 'confirmed' ||
          !Number.isFinite(result.charge) || result.charge < 0) throw new Error('试抓回执或费用待核对，禁止重发');
        tx.receipt = result;
        if (result.charge > request.maxUsd + 1e-9) {
          await store.setState('sample_anomaly',name,{ run:result.id, ceiling:request.maxUsd, charged:result.charge });
          throw new Error('试抓费用超出核准金额，已记录实收，请核对单价');
        }
        if (!runOk(result)) throw new Error(`试抓未成功，服务商实收 $${result.charge}`);
        return result;
      } catch (error) {
        // runChain 默认切到下一端点。预览的校验失败、预算不足或已发请求均必须在此收住。
        throw new MonidError((error as Error).message, true);
      }
    },
  };
  let items: T[] = [];
  try {
    items = await read(client);
    if (!tx.receipt) throw new Error('未收到试抓回执');
    return { items, costUsd: tx.receipt.charge };
  } finally {
    const { pending, receipt, key } = tx;
    try {
      if (pending && receipt) {
        await store.recordUsage({ provider:'glasser', source:'sample', brand:pending.product, dataset:pending.dataset,
          records:items.length, newRecords:0, sourceId:'monid:' + receipt.provider + receipt.endpoint,
          runId:'sample:' + receipt.provider + ':' + receipt.id, costUsd:receipt.charge, occurredAt:new Date(pending.at) });
        await store.setState('sample_pending',key,null);
      }
    } finally {
      tx.release?.();
      tx.releaseEndpoint?.();
      if (tx.lock) active.delete(tx.lock);
      if (key) active.delete(key);
    }
  }
}
