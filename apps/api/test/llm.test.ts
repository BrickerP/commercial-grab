// LLM 入口的行为：思考档位怎么发出去、三种失败怎么重试、每次调用是否都留下流水。全部不出网（覆盖 generate）。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { NoObjectGeneratedError } from 'ai';
import { BREAKER_FAILS, BREAKER_MS, classifyErr, EFFORT_MID, extractJson, LlmService, warnLine, type GenArgs, type GenResult } from '../src/llm/llm.service';
import { TaskContext, newRunState } from '../src/tasks/task-context';
import type { AppConfig } from '../src/config/config';

const Schema = z.object({ ok: z.boolean() });
const cfg = { MEDO_RADAR_LLM_API_KEY: 'k', MEDO_RADAR_LLM_ENDPOINT: 'https://api.deepseek.com/v1', MEDO_RADAR_LLM_MODEL: 'main-model', MEDO_RADAR_LLM_FALLBACK_MODEL: 'backup-model' } as unknown as AppConfig;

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
/** 两家都配上：中转在前、ZenMux 兜底。 */
const both = { ...cfg, MEDO_RADAR_OPENAI_API_KEY: 'ok', MEDO_RADAR_OPENAI_ENDPOINT: 'https://relay.example/v1', MEDO_RADAR_OPENAI_MODEL: 'relay-model' } as AppConfig;
/** 每次尝试打到的是哪家的哪个模型：provider 形如 openai.chat / deepseek.chat。 */
const hits = (llm: StubLlm) => llm.seen.map((a) => { const m = a.model as { provider: string; modelId: string }; return `${m.provider.split('.')[0]}:${m.modelId}`; });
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

test('429 退避后重试同一个模型，仍失败才换兜底模型', async () => {
  const { ctx, llm } = stub([httpErr(429), httpErr(429), ok]);
  const r = await inRun(ctx, () => llm.object(Schema, 's', 'u'));
  expect(r.value.value).toEqual({ ok: true });
  expect(llm.seen.map((a) => (a.model as { modelId?: string }).modelId)).toEqual(['main-model', 'main-model', 'backup-model']);
  // 两次失败也各留一条流水，但不计进任务的调用数与费用
  expect(r.state.calls.map((c) => c.outcome)).toEqual(['error', 'error', 'ok']);
  expect(r.state.calls[0].error).toMatch(/^rate_limit: /);
  expect(r.state.llm_calls).toBe(1);
});

test('超时不重试同一个模型，直接换兜底', async () => {
  const { ctx, llm } = stub([Object.assign(new Error('operation was aborted'), { name: 'TimeoutError' }), ok]);
  await inRun(ctx, () => llm.object(Schema, 's', 'u'));
  expect(llm.seen.map((a) => (a.model as { modelId?: string }).modelId)).toEqual(['main-model', 'backup-model']);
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

describe('两家服务商：中转在前、ZenMux 兜底', () => {
  test('只配 ZenMux 时尝试顺序和接入中转之前一样', async () => {
    const { llm } = stub([httpErr(500), httpErr(500), ok]);
    await llm.object(Schema, 's', 'u');
    expect(hits(llm)).toEqual(['deepseek:main-model', 'deepseek:main-model', 'deepseek:backup-model']);
  });

  test('中转成功就不碰 ZenMux，费用记 0；不思考发 none，要思考一律 medium', async () => {
    const { ctx, llm } = stub([ok, ok, ok], both);
    const r = await inRun(ctx, async () => [
      await llm.object(Schema, 's', 'u', { thinking: 'off', temperature: 0.4 }),
      await llm.object(Schema, 's', 'u', { thinking: EFFORT_MID }),
      await llm.object(Schema, 's', 'u', { thinking: 'max' }),
    ]);
    expect(hits(llm)).toEqual(['openai:relay-model', 'openai:relay-model', 'openai:relay-model']);
    expect(llm.seen.map((a) => a.providerOptions)).toEqual([{ openai: { reasoningEffort: 'none' } }, { openai: { reasoningEffort: 'medium' } }, { openai: { reasoningEffort: 'medium' } }]);
    expect(llm.seen[0].temperature).toBe(0.4);
    expect(llm.seen[1].temperature).toBeUndefined();
    expect(r.state.calls.map((c) => [c.effort, c.cost_usd])).toEqual([['off', 0], ['medium', 0], ['medium', 0]]);
    expect(r.state.cost_usd).toBe(0);
  });

  test('中转超时或连不上：不重试中转，直接换 ZenMux，ZenMux 照常计费', async () => {
    const timeout = Object.assign(new Error('operation was aborted'), { name: 'TimeoutError' });
    const { ctx, llm } = stub([timeout, ok], both);
    const r = await inRun(ctx, () => llm.object(Schema, 's', 'u', { thinking: EFFORT_MID }));
    expect(hits(llm)).toEqual(['openai:relay-model', 'deepseek:main-model']);
    // 换到 ZenMux 时档位按它自己的规矩发
    expect(llm.seen[1].providerOptions).toEqual({ deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'high' } });
    expect(r.state.calls.map((c) => [c.model, c.outcome, c.effort])).toEqual([['relay-model', 'error', 'medium'], ['main-model', 'ok', 'high']]);
    expect(r.state.calls[1].cost_usd).toBeGreaterThan(0);
    const net = stub([new Error('Cannot connect to API: fetch failed'), ok], both);
    await net.llm.object(Schema, 's', 'u');
    expect(hits(net.llm)).toEqual(['openai:relay-model', 'deepseek:main-model']);
  });

  test('中转 5xx 退避后再试一次中转，仍失败才换 ZenMux', async () => {
    const { llm } = stub([httpErr(502), httpErr(502), ok], both);
    await llm.object(Schema, 's', 'u');
    expect(hits(llm)).toEqual(['openai:relay-model', 'openai:relay-model', 'deepseek:main-model']);
  });

  test('输出不合 schema 先在中转上再试一次，不算服务挂了', async () => {
    const bad = new NoObjectGeneratedError({ message: 'no object', text: '{"nope":1}', response: { id: '1', timestamp: new Date(), modelId: 'm' }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, inputTokenDetails: { noCacheTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, outputTokenDetails: { textTokens: 1, reasoningTokens: 0 } }, finishReason: 'stop' });
    const { llm } = stub([...Array(BREAKER_FAILS + 1).fill([bad, bad, ok]).flat(), ok], both);
    await llm.object(Schema, 's', 'u');
    expect(hits(llm)).toEqual(['openai:relay-model', 'openai:relay-model', 'deepseek:main-model']);
    // 再连着几次都是 schema 问题，也不会熔断：下一次仍先打中转
    for (let i = 0; i < BREAKER_FAILS; i++) await llm.object(Schema, 's', 'u');
    await llm.object(Schema, 's', 'u');
    expect(hits(llm).at(-1)).toBe('openai:relay-model');
  });

  test('鉴权失败：跳过中转剩下的尝试并立刻熔断，熔断期内直接走 ZenMux', async () => {
    const { llm } = stub([httpErr(401), ok, ok], both);
    await llm.object(Schema, 's', 'u');
    await llm.object(Schema, 's', 'u');
    expect(hits(llm)).toEqual(['openai:relay-model', 'deepseek:main-model', 'deepseek:main-model']);
  });

  test(`连续 ${BREAKER_FAILS} 次调用在中转失败就熔断；到点放一次，成了恢复，失败再熔断`, async () => {
    const down = new Error('Cannot connect to API: other side closed');
    let t = 1_000_000;
    // 前三次：中转连不上 → ZenMux；第四次熔断中直接 ZenMux；到点后半开放一次（再失败）→ 续熔断；再到点放一次成功 → 恢复成两次机会
    const { llm } = stub([down, ok, down, ok, down, ok, ok, down, ok, ok, ok, httpErr(500), httpErr(500), ok], both);
    llm.now = () => t;
    for (let i = 0; i < BREAKER_FAILS; i++) await llm.object(Schema, 's', 'u');
    expect(hits(llm).filter((h) => h.startsWith('openai'))).toHaveLength(BREAKER_FAILS);
    await llm.object(Schema, 's', 'u');
    expect(hits(llm).at(-1)).toBe('deepseek:main-model');
    t += BREAKER_MS;
    await llm.object(Schema, 's', 'u'); // 半开：只试一次中转，失败后走 ZenMux
    expect(hits(llm).slice(-2)).toEqual(['openai:relay-model', 'deepseek:main-model']);
    await llm.object(Schema, 's', 'u'); // 又熔断了
    expect(hits(llm).at(-1)).toBe('deepseek:main-model');
    t += BREAKER_MS;
    await llm.object(Schema, 's', 'u'); // 半开放一次，成功 → 恢复
    expect(hits(llm).at(-1)).toBe('openai:relay-model');
    await llm.object(Schema, 's', 'u'); // 恢复后中转又有两次机会
    expect(hits(llm).slice(-3)).toEqual(['openai:relay-model', 'openai:relay-model', 'deepseek:main-model']);
  });

  test('评测钉死一家：不跨家兜底，target 写出实际用的服务商与模型', async () => {
    const { llm } = stub([httpErr(500), httpErr(500), httpErr(500)], both);
    await expect(llm.object(Schema, 's', 'u', { provider: 'openai' })).rejects.toThrow('HTTP 500');
    expect(hits(llm)).toEqual(['openai:relay-model', 'openai:relay-model', 'openai:relay-model']);
    expect(llm.target({})).toBe('openai/relay-model');
    expect(llm.target({ provider: 'zenmux' })).toBe('zenmux/main-model');
    expect(llm.target({ provider: 'zenmux', model: 'x' })).toBe('zenmux/x');
  });

  test('中转把 schema 写进 system、只发 json_object（它会忽略 json_schema）', async () => {
    const { schemaInSystem } = await import('../src/llm/providers');
    const params = { prompt: [{ role: 'system', content: 'sys' }, { role: 'user', content: [{ type: 'text', text: 'u' }] }], responseFormat: { type: 'json', schema: { type: 'object' } } };
    const out = await schemaInSystem.transformParams!({ type: 'generate', params, model: {} } as never);
    expect(out.responseFormat).toEqual({ type: 'json' });
    expect(out.prompt[0]).toEqual({ role: 'system', content: 'Return JSON that conforms to the following schema: {"type":"object"}' });
    expect(out.prompt.slice(1)).toEqual(params.prompt);
  });
});
