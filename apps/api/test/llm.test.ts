// LLM 入口的行为：选哪一档、思考档位怎么发出去、三种失败怎么重试、每次调用是否都留下流水。全部不出网（覆盖 generate）。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { NoObjectGeneratedError } from 'ai';
import { backoffMs, classifyErr, DEFAULT_PRICES, EFFORT_MID, effortOf, extractJson, isPeak, LlmService, MAX_ATTEMPTS, pricesFromBudget, tierOf, warnLine, type GenArgs, type GenResult } from '../src/llm/llm.service';
import { anthropicGatewayFetch, gatewayFetch } from '../src/llm/providers';
import { TaskContext, newRunState } from '../src/tasks/task-context';
import { loadConfig, type AppConfig } from '../src/config/config';

const Schema = z.object({ ok: z.boolean() });
const cfg = { MEDO_RADAR_LLM_API_KEY: 'k', MEDO_RADAR_LLM_ENDPOINT: 'https://gateway.example/v1', MEDO_RADAR_LLM_MODEL: 'main-model' } as unknown as AppConfig;
const heavyCfg = { ...cfg, MEDO_RADAR_LLM_HEAVY_API_KEY: 'hk', MEDO_RADAR_LLM_HEAVY_ENDPOINT: 'https://gateway.example/claude/v1', MEDO_RADAR_LLM_HEAVY_MODEL: 'heavy-model' } as unknown as AppConfig;

/** 可编排的假 LLM：按脚本依次抛错或返回，并记下每次收到的入参。 */
class StubLlm extends LlmService {
  seen: GenArgs[] = [];
  constructor(private readonly script: (Error | GenResult)[], ctx: TaskContext, conf: AppConfig = cfg) {
    super(conf, ctx);
    this.sleep = () => Promise.resolve(); // 测试里不真等退避
  }
  waited: number[] = [];
  protected override generate(args: GenArgs): Promise<GenResult> {
    this.seen.push(args);
    const next = this.script[this.seen.length - 1] ?? new Error('脚本用完了');
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }
}
const ok: GenResult = { object: { ok: true }, usage: { inputTokens: 100, outputTokens: 20 } };
function httpErr(status: number) { return Object.assign(new Error(`HTTP ${status}`), { statusCode: status }); }
function stub(script: (Error | GenResult)[], conf: AppConfig = cfg) {
  const ctx = new TaskContext();
  return { ctx, llm: new StubLlm(script, ctx, conf) };
}
/** 每次尝试打到的模型名。 */
const hits = (llm: StubLlm) => llm.seen.map((a) => (a.model as { modelId: string }).modelId);
/** 在任务上下文里跑，才能拿到流水。 */
function inRun<T>(ctx: TaskContext, fn: () => Promise<T>) {
  const state = newRunState('r1', 'label');
  return ctx.run(state, fn).then((value) => ({ value, state }), (err) => Promise.reject(Object.assign(err as Error, { state })));
}

describe('Stream 打标按顺序切换模型', () => {
  const chainCfg = { ...cfg, MEDO_RADAR_LLM_LABEL_FALLBACK_MODELS: 'main-model,MiniMax-M4,MiniMax-M4,DeepSeek-V4.1-Flash-1214' };
  const run = (llm: StubLlm) => llm.object(Schema, 's', 'u', { task: 'label', thinking: 'high' });

  test('默认备用顺序使用快速档配置，显式清空备用名单时仍只请求主模型', async () => {
    const env = { MEDO_RADAR_LLM_API_KEY: 'fake', MEDO_RADAR_LLM_ENDPOINT: 'https://gateway.example/v1' };
    const config = loadConfig(env);
    expect(config.MEDO_RADAR_LLM_MODEL).toBe('DeepSeek-V4.1-Flash-1214');
    expect(config.MEDO_RADAR_LLM_LABEL_FALLBACK_MODELS).toBe('MiniMax-M4');
    const fallback = stub([httpErr(408), ok], config);
    await run(fallback.llm);
    expect(hits(fallback.llm)).toEqual(['DeepSeek-V4.1-Flash-1214', 'MiniMax-M4']);
    const single = stub([httpErr(503), ok], loadConfig({ ...env, MEDO_RADAR_LLM_LABEL_FALLBACK_MODELS: '' }));
    await run(single.llm);
    expect(hits(single.llm)).toEqual(['DeepSeek-V4.1-Flash-1214', 'DeepSeek-V4.1-Flash-1214']);
  });

  test('空响应、超时、成功各留一笔，调用结束后释放快速档并发位', async () => {
    const empty = new NoObjectGeneratedError({
      message: 'no response', text: '', finishReason: 'stop', response: { id: '1', timestamp: new Date(), modelId: 'm' },
      usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1, inputTokenDetails: { noCacheTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, outputTokenDetails: { textTokens: 0, reasoningTokens: 0 } },
    });
    const { ctx, llm } = stub([empty, Object.assign(new Error('timeout'), { name: 'TimeoutError' }), ok], chainCfg);
    const result = await inRun(ctx, () => run(llm));
    expect(result.value.usage.model).toBe('DeepSeek-V4.1-Flash-1214');
    expect(result.state.calls.map((c) => [c.model, c.effort, c.outcome])).toEqual([
      ['main-model', 'off', 'error'], ['MiniMax-M4', 'low', 'error'], ['DeepSeek-V4.1-Flash-1214', 'off', 'ok'],
    ]);
    expect(llm.limiter.stats().fast).toMatchObject({ inFlight: 0, waiting: 0 });
    const peak = new Date('2026-12-14T02:00:00Z');
    expect(llm.cost(1_000_000, 0, 0, peak, 'fast', 'MiniMax-M4')).toBe(0.4);
  });

  test('明确的内容过滤不解析残留文本，也不切换到其他模型', async () => {
    const refusal = new NoObjectGeneratedError({
      message: 'filtered', text: '{"ok":true}', finishReason: 'content-filter', response: { id: '1', timestamp: new Date(), modelId: 'm' },
      usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1, inputTokenDetails: { noCacheTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, outputTokenDetails: { textTokens: 0, reasoningTokens: 0 } },
    });
    const { llm } = stub([refusal, ok], chainCfg);
    await expect(run(llm)).rejects.toThrow('filtered');
    expect(hits(llm)).toEqual(['main-model']);
  });

  test('三次临时失败便停止，不重复链尾。无效请求和鉴权错误不切换', async () => {
    const { llm } = stub([httpErr(429), httpErr(502), new Error('fetch failed'), ok], chainCfg);
    await expect(run(llm)).rejects.toThrow('fetch failed');
    expect(hits(llm)).toEqual(['main-model', 'MiniMax-M4', 'DeepSeek-V4.1-Flash-1214']);
    for (const status of [400, 401, 402, 403]) {
      const one = stub([httpErr(status), ok], chainCfg);
      await expect(run(one.llm)).rejects.toThrow();
      expect(hits(one.llm)).toEqual(['main-model']);
    }
  });

  test('快速档其他任务和评测指定的模型均不使用打标备用链', async () => {
    const a = stub([httpErr(502), ok, httpErr(502), ok], chainCfg);
    await a.llm.object(Schema, 's', 'u', { task: 'cluster' });
    await a.llm.object(Schema, 's', 'u', { task: 'label', model: 'pinned' });
    expect(hits(a.llm)).toEqual(['main-model', 'main-model', 'pinned', 'pinned']);
  });
});

test('thinking off 发 disabled 并带 temperature；high / max 发 reasoningEffort 且不带 temperature', async () => {
  const a = stub([ok, ok, ok]);
  await a.llm.object(Schema, 's', 'u', { thinking: 'off', temperature: 0.4 });
  await a.llm.object(Schema, 's', 'u', { thinking: 'high' });
  await a.llm.object(Schema, 's', 'u', { thinking: 'max', temperature: 0.4 });
  expect(a.llm.seen[0].providerOptions).toEqual({ deepseek: { thinking: { type: 'disabled' } } });
  expect(a.llm.seen[0].temperature).toBe(0.4);
  expect(a.llm.seen[1].providerOptions).toEqual({ deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'high' } });
  // 开思考时 SDK 会直接丢弃 temperature，传了只会误导人
  expect(a.llm.seen[1].temperature).toBeUndefined();
  expect(a.llm.seen[2].providerOptions).toEqual({ deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'max' } });
  expect(a.llm.seen[2].temperature).toBeUndefined();
});

test('429 退避后重试同一个模型，不换模型', async () => {
  const { ctx, llm } = stub([httpErr(429), httpErr(429), ok]);
  const waits: number[] = [];
  llm.sleep = (ms) => { waits.push(ms); return Promise.resolve(); };
  const r = await inRun(ctx, () => llm.object(Schema, 's', 'u'));
  expect(r.value.value).toEqual({ ok: true });
  expect(hits(llm)).toEqual(['main-model', 'main-model', 'main-model']);
  expect(waits).toHaveLength(2);
  // 两次失败也各留一条流水，但不计进任务的调用数
  expect(r.state.calls.map((c) => c.outcome)).toEqual(['error', 'error', 'ok']);
  expect(r.state.calls[0].error).toMatch(/^rate_limit: /);
  expect(r.state.calls[0].warnings).toContain('usage_not_reported');
  expect(r.state.calls[2].warnings).not.toContain('usage_not_reported');
  expect(r.state.llm_calls).toBe(1);
});

test(`超时与连不上也照样重试，最多 ${MAX_ATTEMPTS} 次，都失败就抛出最后一个错误`, async () => {
  const timeout = () => Object.assign(new Error('operation was aborted'), { name: 'TimeoutError' });
  const { ctx, llm } = stub([timeout(), new Error('Cannot connect to API: fetch failed'), timeout(), ok]);
  await expect(inRun(ctx, () => llm.object(Schema, 's', 'u'))).rejects.toThrow('operation was aborted');
  expect(hits(llm)).toEqual(['main-model', 'main-model', 'main-model']);
});

test('Key 无效（401 / 403）不重试', async () => {
  for (const status of [401, 403]) {
    const { llm } = stub([httpErr(status), ok]);
    await expect(llm.object(Schema, 's', 'u')).rejects.toThrow(`HTTP ${status}`);
    expect(llm.seen).toHaveLength(1);
  }
});

test('确定性 4xx 只尝试一次，408/409/425/429 保留可恢复状态并重试', async () => {
  for (const status of [404, 405, 406, 410, 413, 415, 422, 431, 451]) {
    const { llm } = stub([httpErr(status), ok]);
    await expect(llm.object(Schema, 's', 'u')).rejects.toMatchObject({ statusCode: status });
    expect(llm.seen).toHaveLength(1);
  }
  for (const status of [408, 409, 425, 429]) {
    const { ctx, llm } = stub([httpErr(status), ok]);
    const r = await inRun(ctx, () => llm.object(Schema, 's', 'u'));
    expect(r.value.value).toEqual({ ok: true });
    expect(llm.seen).toHaveLength(2);
    expect(r.state.calls.map((c) => c.outcome)).toEqual(['error', 'ok']);
    expect(JSON.parse(r.state.calls[0].transport)).toEqual({ status });
    expect(JSON.parse(r.state.calls[1].transport)).toEqual({});
  }
});

test('输出不合 schema 原样再来一次', async () => {
  const bad = new NoObjectGeneratedError({ message: 'no object', text: '{"nope":1}', response: { id: '1', timestamp: new Date(), modelId: 'm' }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, inputTokenDetails: { noCacheTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, outputTokenDetails: { textTokens: 1, reasoningTokens: 0 } }, finishReason: 'stop' });
  const { ctx, llm } = stub([bad, ok]);
  const r = await inRun(ctx, () => llm.object(Schema, 's', 'u'));
  expect(r.value.value).toEqual({ ok: true });
  expect(r.state.calls.map((c) => c.outcome)).toEqual(['error', 'ok']);
});

test('评测可以覆盖模型；target 写出实际用的模型；没配 Key 或端点时调用直接报错', async () => {
  const { llm } = stub([ok]);
  await llm.object(Schema, 's', 'u', { model: 'other-model' });
  expect(hits(llm)).toEqual(['other-model']);
  expect(llm.target()).toBe('main-model');
  expect(llm.target({ model: 'x' })).toBe('x');
  const none = stub([ok], { ...cfg, MEDO_RADAR_LLM_ENDPOINT: '' } as AppConfig);
  expect(none.llm.ready).toBe(false);
  await expect(none.llm.object(Schema, 's', 'u')).rejects.toThrow('没有可用的模型服务');
});

test('费用按 DeepSeek 官方价：缓存命中按缓存价，峰值时段（UTC 工作日 01-04、06-10 点）翻倍', async () => {
  // 2026-12-09 是周三
  expect(isPeak(new Date('2026-12-09T00:59:00Z'))).toBe(false);
  expect(isPeak(new Date('2026-12-09T01:00:00Z'))).toBe(true);
  expect(isPeak(new Date('2026-12-09T04:00:00Z'))).toBe(false);
  expect(isPeak(new Date('2026-12-09T09:59:00Z'))).toBe(true);
  expect(isPeak(new Date('2026-12-09T10:00:00Z'))).toBe(false);
  expect(isPeak(new Date('2026-12-12T02:00:00Z'))).toBe(false); // 周六
  const big: GenResult = { object: { ok: true }, usage: { inputTokens: 100_000, outputTokens: 20_000 } };
  const { ctx, llm } = stub([big, big]);
  const off = new Date('2026-12-09T16:00:00Z').getTime(), peak = new Date('2026-12-09T02:00:00Z').getTime();
  expect(llm.cost(1_000_000, 1_000_000, 0, new Date(off))).toBe(0.75);
  expect(llm.cost(1_000_000, 0, 1_000_000, new Date(off))).toBe(0.003);
  expect(llm.cost(1_000_000, 1_000_000, 0, new Date(peak))).toBe(1.5);
  // 流水按调用开始时间计价
  llm.now = () => off;
  const r = await inRun(ctx, async () => [await llm.object(Schema, 's', 'u'), (llm.now = () => peak, await llm.object(Schema, 's', 'u'))]);
  expect(r.state.calls.map((c) => c.cost_usd)).toEqual([0.027, 0.054]);
});

describe('网关适配（gatewayFetch）', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  function mockFetch(resBody: unknown, init: ResponseInit = { status: 200, headers: { 'content-type': 'application/json', 'content-length': '3' } }) {
    const sent: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_url: unknown, req?: RequestInit) => {
      sent.push(JSON.parse(String(req?.body)));
      return new Response(JSON.stringify(resBody), init);
    }) as typeof fetch;
    return sent;
  }

  test('关思考：thinking disabled 换成 reasoning_effort none；开思考原样发', async () => {
    const sent = mockFetch({ ok: 1 });
    await gatewayFetch('https://gateway.example/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', thinking: { type: 'disabled' }, temperature: 0.1 }) });
    await gatewayFetch('https://gateway.example/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', thinking: { type: 'enabled' }, reasoning_effort: 'high' }) });
    expect(sent[0]).toEqual({ model: 'm', reasoning_effort: 'none', temperature: 0.1 });
    expect(sent[1]).toEqual({ model: 'm', thinking: { type: 'enabled' }, reasoning_effort: 'high' });
  });

  const hitOf = async (r: Response) => ((await r.json()) as { usage: { prompt_cache_hit_tokens?: number } }).usage.prompt_cache_hit_tokens;
  test('缓存命中数从 prompt_tokens_details.cached_tokens 补成 prompt_cache_hit_tokens；已有的不动；出错原样返回', async () => {
    mockFetch({ usage: { prompt_tokens: 7058, prompt_tokens_details: { cached_tokens: 6912 } } });
    const r = await gatewayFetch('u', { method: 'POST', body: '{}' });
    expect(r.headers.get('content-length')).toBeNull();
    expect(await hitOf(r)).toBe(6912);
    mockFetch({ usage: { prompt_tokens: 10, cache_read_input_tokens: 4 } });
    expect(await hitOf(await gatewayFetch('u', { method: 'POST', body: '{}' }))).toBe(4);
    mockFetch({ usage: { prompt_cache_hit_tokens: 1, prompt_tokens_details: { cached_tokens: 9 } } });
    expect(await hitOf(await gatewayFetch('u', { method: 'POST', body: '{}' }))).toBe(1);
    mockFetch({ error_code: 'PERMISSION_DENIED' }, { status: 403, headers: { 'content-type': 'application/json' } });
    const bad = await gatewayFetch('u', { method: 'POST', body: '{}' });
    expect(bad.status).toBe(403);
    expect(await bad.json()).toEqual({ error_code: 'PERMISSION_DENIED' });
  });
});

test('每条流水都带模型、档位、提示词哈希与耗时', async () => {
  // v7 的真实形状：缓存与思考 token 在 *TokenDetails 里
  const { ctx, llm } = stub([{ object: { ok: true }, usage: { inputTokens: 1000, outputTokens: 200, inputTokenDetails: { cacheReadTokens: 800 }, outputTokenDetails: { reasoningTokens: 150 } }, warnings: [{ type: 'unsupported-setting', setting: 'temperature', details: 'dropped' }] }]);
  const r = await inRun(ctx, () => llm.object(Schema, 'system-text', 'u', { thinking: 'max', task: 'cluster' }));
  const c = r.state.calls[0];
  expect(c).toMatchObject({ task: 'cluster', effort: 'max', attempt: 1, outcome: 'ok', model: 'main-model', tokens_in: 1000, cached_in: 800, tokens_out: 200, reasoning_out: 150 });
  expect(c.prompt_sha).toHaveLength(8);
  expect(c.warnings).toContain('temperature');
  expect(typeof c.ms).toBe('number');
  // 缓存命中的 800 token 按缓存价，不按未命中价
  expect(c.cost_usd).toBe(llm.cost(1000, 200, 800));
  expect(llm.cost(1000, 200, 800)).toBeLessThan(llm.cost(1000, 200, 0));
});

test('provider 旧形状的顶层 cachedInputTokens / reasoningTokens 也能读到', async () => {
  const { ctx, llm } = stub([{ object: { ok: true }, usage: { inputTokens: 500, outputTokens: 100, cachedInputTokens: 400, reasoningTokens: 60 } }]);
  const r = await inRun(ctx, () => llm.object(Schema, 's', 'u', { thinking: 'high' }));
  expect(r.state.calls[0]).toMatchObject({ cached_in: 400, reasoning_out: 60 });
});

test('思考把输出额度吃光、一个字没输出时，下一次尝试保持原档位并追加严格结构约束', async () => {
  const usage = { inputTokens: 5000, outputTokens: 16000, totalTokens: 21000, inputTokenDetails: { noCacheTokens: 5000, cacheReadTokens: 0, cacheWriteTokens: 0 }, outputTokenDetails: { textTokens: 0, reasoningTokens: 16000 } };
  const empty = new NoObjectGeneratedError({ message: 'No object generated: the model did not return a response.', text: '', response: { id: '1', timestamp: new Date(), modelId: 'm' }, usage, finishReason: 'length' });
  const { ctx, llm } = stub([empty, ok]);
  const r = await inRun(ctx, () => llm.object(Schema, 's', 'u', { thinking: 'high', task: 'cluster' }));
  expect(r.value.value).toEqual({ ok: true });
  expect(llm.seen[0].providerOptions).toEqual({ deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'high' } });
  expect(llm.seen[1].providerOptions).toEqual({ deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'high' } });
  expect(llm.seen[1].prompt).toContain('字段不得超长、增补或改名');
  expect(llm.seen[1].prompt).toContain('避免任何字段超长');
  expect(r.state.calls.map((c) => [c.effort, c.outcome])).toEqual([['high', 'error'], ['high', 'ok']]);
});

test('正文截断或正文完整但不合 schema 的重试都保持原档位，并追加完整闭合与字段长度约束', async () => {
  const usage = { inputTokens: 5000, outputTokens: 16000, totalTokens: 21000, inputTokenDetails: { noCacheTokens: 5000, cacheReadTokens: 0, cacheWriteTokens: 0 }, outputTokenDetails: { textTokens: 1000, reasoningTokens: 15000 } };
  const mk = (finishReason: 'length' | 'stop') => new NoObjectGeneratedError({ message: 'no object', text: '{"nope": [1, 2', response: { id: '1', timestamp: new Date(), modelId: 'm' }, usage, finishReason });
  const cut = stub([mk('length'), ok]);
  await inRun(cut.ctx, () => cut.llm.object(Schema, 's', 'u', { thinking: 'high', task: 'cluster' }));
  expect(cut.llm.seen[1].providerOptions).toEqual({ deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'high' } });
  expect(cut.llm.seen[1].prompt).toContain('JSON 完整闭合');
  const bad = stub([mk('stop'), ok]);
  await inRun(bad.ctx, () => bad.llm.object(Schema, 's', 'u', { thinking: 'high', task: 'cluster' }));
  expect(bad.llm.seen[1].providerOptions).toEqual({ deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'high' } });
  expect(bad.llm.seen[1].prompt).toContain('字段不得超长、增补或改名');
});

test('宽松解析救回的调用记成 ok_loose', async () => {
  // isInstance 靠 SDK 自己的标记，必须用真的错误类型构造
  const err = new NoObjectGeneratedError({ message: 'no object', text: '好的，结果是 {"ok": true} 。', response: { id: '1', timestamp: new Date(), modelId: 'm' }, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, outputTokenDetails: { textTokens: 5, reasoningTokens: 0 } }, finishReason: 'stop' });
  const { ctx, llm } = stub([err]);
  const r = await inRun(ctx, () => llm.object(Schema, 's', 'u'));
  expect(r.value.value).toEqual({ ok: true });
  expect(r.state.calls.map((c) => c.outcome)).toEqual(['ok_loose']);
});

test('定档规则：业务默认思考档位按中位规则取 high，业务调用点不硬编码档位字面量', () => {
  expect(EFFORT_MID).toBe('high');
  const dir = join(__dirname, '..', 'src');
  const hits: string[] = [];
  for (const f of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (!f.endsWith('.service.ts')) continue;
    const body = readFileSync(join(dir, f), 'utf8');
    // 业务调用点使用统一的档位常量或 off，评测服务的档位来自命令行
    if (!f.includes('evals/') && /thinking: '(low|high|max)'/.test(body)) hits.push(f);
  }
  expect(hits).toEqual([]);
});

test('错误分类：429 / 5xx / 超时 / 其他', () => {
  expect(classifyErr(httpErr(429))).toBe('rate_limit');
  expect(classifyErr(httpErr(503))).toBe('server');
  expect(classifyErr(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe('timeout');
  expect(classifyErr(httpErr(401))).toBe('auth');
  expect(classifyErr(new Error('connect ECONNREFUSED'))).toBe('network');
  expect(classifyErr(new Error('Cannot connect to API: other side closed'))).toBe('network');
  expect(classifyErr(new Error('Headers Timeout Error'))).toBe('timeout');
  expect(classifyErr(new Error('boom'))).toBe('other');
  for (const status of [400, 404, 405, 406, 410, 413, 415, 422, 431, 451]) expect(classifyErr(httpErr(status))).toBe('rejected');
  for (const status of [408]) expect(classifyErr(httpErr(status))).toBe('timeout');
  for (const status of [409, 425]) expect(classifyErr(httpErr(status))).toBe('other');
  for (const status of [401, 402, 403]) expect(classifyErr(httpErr(status))).toBe('auth');
});

test('warnLine 把 SDK warning 压成一行', () => {
  expect(warnLine([{ type: 'unsupported-setting', setting: 'temperature', details: 'dropped' }, { type: 'compatibility', feature: 'json_schema' }]))
    .toBe('unsupported-setting temperature dropped | compatibility json_schema');
  expect(warnLine(undefined)).toBe('');
});

test('extractJson 能救回被截断的 items 列表', () => {
  expect(extractJson('{"items":[{"a":1},{"a":2},{"a"')).toEqual({ items: [{ a: 1 }, { a: 2 }] });
  expect(extractJson('乱说一句 {"items":[{"a":1}]} 收尾')).toEqual({ items: [{ a: 1 }] });
});

describe('两档模型', () => {
  test('按提示词定档：PROMPT_TIER 里的重活提示词走 heavy，其余（含评测）走 fast；调用方的 tier 覆盖它', () => {
    expect(tierOf({ task: 'digest' })).toBe('heavy');
    expect(tierOf({ task: 'weekly' })).toBe('heavy');
    expect(tierOf({ task: 'lead_judge' })).toBe('fast');
    expect(tierOf({ task: 'eval:label_v1' })).toBe('fast');
    expect(tierOf({})).toBe('fast');
    expect(tierOf({ task: 'lead_judge', tier: 'heavy' })).toBe('heavy');
  });

  test('PROMPT_EFFORT 列了的提示词按表里的强度，其余按调用方传的，不传就是 off', () => {
    // 商机链：检索计划、单步动作与复盘 high，最终商业复核 max，不随调用方传的档位变
    for (const task of ['search_plan', 'discovery_review', 'buyer_action']) {
      expect(effortOf({ task })).toBe('high');
      expect(effortOf({ task, thinking: 'low' })).toBe('high');
    }
    expect(effortOf({ task: 'buyer_review', thinking: EFFORT_MID })).toBe('max');
    expect(effortOf({ task: 'label', thinking: EFFORT_MID })).toBe('off');
    for (const task of ['review', 'capability_diff', 'buyer_scan', 'digest']) expect(effortOf({ task, thinking: EFFORT_MID })).toBe('high');
    expect(effortOf({ task: 'digest' })).toBe('off');
  });

  test('重活档：4 级 OpenAI 兼容降级链，Neon 开 max 映射 xhigh，流水中如实记实际命中模型', async () => {
    const chainCfg = { ...cfg, MEDO_RADAR_LLM_HEAVY_MODELS: 'Gemini 4 Neon,Kimi K3.1 Pro,MiniMax-M4,DeepSeek-V4.1-Flash' } as unknown as AppConfig;
    const { ctx, llm } = stub([ok, ok], chainCfg);
    const r = await inRun(ctx, async () => [
      await llm.object(Schema, 's', '正文', { task: 'digest', thinking: 'max' }),
      await llm.object(Schema, 's', '正文', { task: 'digest', thinking: 'off', temperature: 0.3 }),
    ]);
    expect(hits(llm)).toEqual(['Gemini 4 Neon', 'Gemini 4 Neon']);
    expect(llm.seen[0].providerOptions).toEqual({ deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'xhigh' } });
    expect(llm.seen[0].temperature).toBeUndefined();
    expect(llm.seen[1].providerOptions).toEqual({ deepseek: { thinking: { type: 'disabled' } } });
    expect(llm.seen[1].temperature).toBe(0.3);
    expect(r.state.calls.map((c) => [c.model, c.effort])).toEqual([['Gemini 4 Neon', 'xhigh'], ['Gemini 4 Neon', 'off']]);
    // 显式配 Anthropic/Opus 仍兼容 Anthropic 适配器
    const opusCfg = { ...heavyCfg, MEDO_RADAR_LLM_HEAVY_MODEL: 'Opus 5.5' } as unknown as AppConfig;
    const op = stub([ok], opusCfg);
    await op.llm.object(Schema, 's', '正文', { task: 'digest', thinking: EFFORT_MID });
    expect(op.llm.seen[0].providerOptions).toEqual({ anthropic: { thinking: { type: 'adaptive' }, effort: 'high', structuredOutputMode: 'outputFormat' } });
    expect(op.llm.seen[0].prompt.startsWith('s\n\n---\n输入数据：\n正文\n\n---\n输出要求')).toBe(true);
  });

  test('重活降级链：503/429 自动按 Neon → Kimi → MiniMax → DeepSeek 切下一级；未配任何凭据直接报错', async () => {
    const chainCfg = { ...cfg, MEDO_RADAR_LLM_HEAVY_MODELS: 'Gemini 4 Neon,Kimi K3.1 Pro,MiniMax-M4,DeepSeek-V4.1-Flash' } as unknown as AppConfig;
    const { ctx, llm } = stub([httpErr(503), httpErr(429), ok], chainCfg);
    const r = await inRun(ctx, () => llm.object(Schema, 's', 'u', { task: 'digest', thinking: EFFORT_MID }));
    expect(r.value.usage.model).toBe('MiniMax-M4');
    expect(hits(llm)).toEqual(['Gemini 4 Neon', 'Kimi K3.1 Pro', 'MiniMax-M4']);
    const none = stub([ok], { ...cfg, MEDO_RADAR_LLM_API_KEY: '', MEDO_RADAR_LLM_ENDPOINT: '' } as AppConfig);
    expect(none.llm.readyTier('heavy')).toBe(false);
    await expect(none.llm.object(Schema, 's', 'u', { task: 'digest' })).rejects.toThrow('重活模型');
  });

  test('重活档被限流按分钟量级退避，其余按 2^n 秒', async () => {
    expect(backoffMs('rate_limit', 1, 'heavy')).toBe(30_000);
    expect(backoffMs('rate_limit', 2, 'heavy')).toBe(60_000);
    expect(backoffMs('rate_limit', 1, 'fast')).toBe(2000);
    expect(backoffMs('server', 1, 'heavy')).toBe(2000);
    const { llm } = stub([httpErr(429), ok], heavyCfg);
    const waits: number[] = [];
    llm.sleep = (ms) => { waits.push(ms); return Promise.resolve(); };
    await llm.object(Schema, 's', 'u', { task: 'weekly' });
    expect(waits[0]).toBeGreaterThanOrEqual(30_000);
  });

  test('两档分开计价：重活档不分峰谷；单价从预算读，快速档回落旧键', async () => {
    expect(pricesFromBudget({})).toEqual(DEFAULT_PRICES);
    expect(DEFAULT_PRICES.heavy).toEqual({ in_per_1m: 2, out_per_1m: 12, cache_in_per_1m: 0.2 });
    expect(pricesFromBudget({ llm_in_per_1m: 1, llm_out_per_1m: 2, llm_cache_in_per_1m: 0 }).fast).toEqual({ in_per_1m: 1, out_per_1m: 2, cache_in_per_1m: 0 });
    const both = pricesFromBudget({ llm_in_per_1m: 1, llm_out_per_1m: 2, llm_fast_in_per_1m: 3, llm_fast_out_per_1m: 4, llm_heavy_in_per_1m: 10, llm_heavy_out_per_1m: 50, llm_heavy_cache_in_per_1m: 1 });
    expect(both.fast).toEqual({ in_per_1m: 3, out_per_1m: 4, cache_in_per_1m: DEFAULT_PRICES.fast.cache_in_per_1m });
    expect(both.heavy).toEqual({ in_per_1m: 10, out_per_1m: 50, cache_in_per_1m: 1 });
    // 只配了一半（缺输出价）不算配了
    expect(pricesFromBudget({ llm_heavy_in_per_1m: 10 }).heavy).toEqual(DEFAULT_PRICES.heavy);

    const big: GenResult = { object: { ok: true }, usage: { inputTokens: 100_000, outputTokens: 20_000, inputTokenDetails: { cacheReadTokens: 50_000 } } };
    const { ctx, llm } = stub([big], heavyCfg);
    const peak = new Date('2026-12-09T02:00:00Z');
    expect(llm.cost(1_000_000, 1_000_000, 0, peak, 'heavy')).toBe(14);
    expect(llm.cost(1_000_000, 1_000_000, 0, peak, 'fast')).toBe(1.5);
    llm.now = () => peak.getTime();
    const r = await inRun(ctx, () => llm.object(Schema, 's', 'u', { task: 'digest' }));
    // 5 万未命中 × 2 + 5 万命中 × 0.2 + 2 万输出 × 12，按百万计 = 0.35
    expect(r.state.calls[0].cost_usd).toBe(0.35);
  });

  test('重活档网关返回的 thinking 块缺 signature 时补成空串，其余原样', async () => {
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response(JSON.stringify({ content: [{ type: 'thinking', thinking: '想' }, { type: 'thinking', thinking: '再想', signature: 'sig' }, { type: 'text', text: '{}' }] }), { status: 200, headers: { 'content-type': 'application/json', 'content-length': '9' } })) as typeof fetch;
      const r = await anthropicGatewayFetch('u', { method: 'POST', body: '{}' });
      expect(r.headers.get('content-length')).toBeNull();
      expect(((await r.json()) as { content: unknown[] }).content).toEqual([{ type: 'thinking', thinking: '想', signature: '' }, { type: 'thinking', thinking: '再想', signature: 'sig' }, { type: 'text', text: '{}' }]);
    } finally { globalThis.fetch = realFetch; }
  });
});

test('商机链已指定 Astra 时，暂时失败不能静默换决策模型', async () => {
  const configuration = { ...cfg, MEDO_RADAR_LLM_HEAVY_MODELS: 'gpt-6.3-astra,Kimi K3.1 Pro' } as AppConfig;
  const { ctx, llm } = stub([httpErr(503),ok],configuration);
  await inRun(ctx, () => llm.object(Schema, 'system', 'facts', { tier: 'heavy', task: 'buyer_action' }));
  expect(hits(llm)).toEqual(['gpt-6.3-astra','gpt-6.3-astra']);
});

test('模型池返回并发满载时遵守 Retry-After 并限制同一模型恢复阶段的并行重试', async () => {
  const { capacityDelay } = await import('../src/llm/llm.service');
  const full = Object.assign(new Error('sub-pool at safe physical concurrency capacity, retry after 15s'),{statusCode:503});
  expect(capacityDelay(full,0)).toBe(15000);
  expect(capacityDelay(Object.assign(new Error('invalid'),{statusCode:401,responseHeaders:{'Retry-After':'45'}}),0)).toBeNull();
  expect(capacityDelay(Object.assign(httpErr(503),{responseHeaders:{'Retry-After':'90'}}),0)).toBe(90000);
  expect(capacityDelay(httpErr(503),0)).toBeNull();
  const { llm } = stub([full,ok,ok,ok],heavyCfg);
  let clock = 0;
  llm.now = () => clock;
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  const waits: number[] = [];
  llm.sleep = async (delay) => { waits.push(delay); await paused; clock += delay; };
  const first = llm.object(Schema,'s','first',{tier:'heavy'});
  await new Promise<void>((resolve) => setImmediate(resolve));
  const second = llm.object(Schema,'s','second',{tier:'heavy'});
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(llm.seen).toHaveLength(1);
  resume();
  await Promise.all([first,second]);
  expect(waits).toHaveLength(1);
  expect(waits[0]).toBeGreaterThanOrEqual(30000);
  expect(llm.seen).toHaveLength(3);
});
