// LLM 入口的行为：思考档位怎么发出去、三种失败怎么重试、每次调用是否都留下流水。全部不出网（覆盖 generate）。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { NoObjectGeneratedError } from 'ai';
import { classifyErr, EFFORT_MID, extractJson, isPeak, LlmService, MAX_ATTEMPTS, warnLine, type GenArgs, type GenResult } from '../src/llm/llm.service';
import { gatewayFetch } from '../src/llm/providers';
import { TaskContext, newRunState } from '../src/tasks/task-context';
import type { AppConfig } from '../src/config/config';

const Schema = z.object({ ok: z.boolean() });
const cfg = { MEDO_RADAR_LLM_API_KEY: 'k', MEDO_RADAR_LLM_ENDPOINT: 'https://gateway.example/v1', MEDO_RADAR_LLM_MODEL: 'main-model' } as unknown as AppConfig;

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
  const r = await inRun(ctx, () => llm.object(Schema, 'system-text', 'u', { thinking: 'max', task: 'review' }));
  const c = r.state.calls[0];
  expect(c).toMatchObject({ task: 'review', effort: 'max', attempt: 1, outcome: 'ok', model: 'main-model', tokens_in: 1000, cached_in: 800, tokens_out: 200, reasoning_out: 150 });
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

test('思考把输出额度吃光、一个字没输出时，下一次尝试自动关掉思考', async () => {
  const usage = { inputTokens: 5000, outputTokens: 16000, totalTokens: 21000, inputTokenDetails: { noCacheTokens: 5000, cacheReadTokens: 0, cacheWriteTokens: 0 }, outputTokenDetails: { textTokens: 0, reasoningTokens: 16000 } };
  const empty = new NoObjectGeneratedError({ message: 'No object generated: the model did not return a response.', text: '', response: { id: '1', timestamp: new Date(), modelId: 'm' }, usage, finishReason: 'length' });
  const { ctx, llm } = stub([empty, ok]);
  const r = await inRun(ctx, () => llm.object(Schema, 's', 'u', { thinking: 'high', task: 'cluster' }));
  expect(r.value.value).toEqual({ ok: true });
  expect(llm.seen[0].providerOptions).toEqual({ deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'high' } });
  expect(llm.seen[1].providerOptions).toEqual({ deepseek: { thinking: { type: 'disabled' } } });
  expect(r.state.calls.map((c) => [c.effort, c.outcome])).toEqual([['high', 'error'], ['off', 'ok']]);
});

test('正文写到一半被截断（finishReason=length）同样关思考重试；正文完整但不合 schema 的保持原档位', async () => {
  const usage = { inputTokens: 5000, outputTokens: 16000, totalTokens: 21000, inputTokenDetails: { noCacheTokens: 5000, cacheReadTokens: 0, cacheWriteTokens: 0 }, outputTokenDetails: { textTokens: 1000, reasoningTokens: 15000 } };
  const mk = (finishReason: 'length' | 'stop') => new NoObjectGeneratedError({ message: 'no object', text: '{"nope": [1, 2', response: { id: '1', timestamp: new Date(), modelId: 'm' }, usage, finishReason });
  const cut = stub([mk('length'), ok]);
  await inRun(cut.ctx, () => cut.llm.object(Schema, 's', 'u', { thinking: 'high', task: 'cluster' }));
  expect(cut.llm.seen[1].providerOptions).toEqual({ deepseek: { thinking: { type: 'disabled' } } });
  const bad = stub([mk('stop'), ok]);
  await inRun(bad.ctx, () => bad.llm.object(Schema, 's', 'u', { thinking: 'high', task: 'cluster' }));
  expect(bad.llm.seen[1].providerOptions).toEqual({ deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'high' } });
});

test('宽松解析救回的调用记成 ok_loose', async () => {
  // isInstance 靠 SDK 自己的标记，必须用真的错误类型构造
  const err = new NoObjectGeneratedError({ message: 'no object', text: '好的，结果是 {"ok": true} 。', response: { id: '1', timestamp: new Date(), modelId: 'm' }, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, outputTokenDetails: { textTokens: 5, reasoningTokens: 0 } }, finishReason: 'stop' });
  const { ctx, llm } = stub([err]);
  const r = await inRun(ctx, () => llm.object(Schema, 's', 'u'));
  expect(r.value.value).toEqual({ ok: true });
  expect(r.state.calls.map((c) => c.outcome)).toEqual(['ok_loose']);
});

test('定档规则：deepseek-flash 的 low / high / max 三档取正中间，且没有环节用 max', () => {
  expect(EFFORT_MID).toBe('high');
  const dir = join(__dirname, '..', 'src');
  const hits: string[] = [];
  for (const f of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (!f.endsWith('.service.ts')) continue;
    const body = readFileSync(join(dir, f), 'utf8');
    // 业务调用点只允许 'off' 或 EFFORT_MID；评测服务的档位来自命令行，不算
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
