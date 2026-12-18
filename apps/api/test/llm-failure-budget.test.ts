// 网关模型缺失与总预算：真实走 LlmService 的选择、计时和调用流水，仅替换网络边界。
import { APICallError, NoObjectGeneratedError } from 'ai';
import { z } from 'zod';
import { DispatchDeadline } from '../src/common/dispatch-deadline';
import { loadConfig } from '../src/config/config';
import { EFFORT_MID, LlmService, ModelRequestRejected, type GenArgs, type GenResult } from '../src/llm/llm.service';
import { TaskContext, newRunState } from '../src/tasks/task-context';

const Schema = z.object({ ok: z.boolean() });
const ok: GenResult = { object: { ok: true }, usage: { inputTokens: 100, outputTokens: 20 } };
const endpoint = 'https://oneapi.example/v1';
const unavailable = (status = 503) => new APICallError({
  message: 'private upstream marker', url: endpoint + '/chat/completions', requestBodyValues: { model: 'private-model' }, statusCode: status,
  responseHeaders: { 'x-request-id': 'req-503-primary' },
  responseBody: JSON.stringify({ error: { code: 'model_not_found', type: 'invalid_request_error', message: 'private upstream marker' } }),
  isRetryable: status >= 500,
});

class Gateway extends LlmService {
  sent: GenArgs[] = [];
  script: (input: GenArgs, index: number) => Promise<GenResult> = async () => ok;
  protected override generate(input: GenArgs): Promise<GenResult> {
    this.sent.push(input);
    return this.script(input, this.sent.length);
  }
}
const modelOf = (input: GenArgs) => (input.model as { modelId: string }).modelId;

test('503 model_not_found 立即切备用，只记一次失败且保留模型/attempt/HTTP/requestId 归因', async () => {
  const cfg = loadConfig({ MEDO_RADAR_LLM_API_KEY: 'fixture', MEDO_RADAR_LLM_ENDPOINT: endpoint,
    MEDO_RADAR_LLM_HEAVY_MODELS: 'DeepSeek-V4.1-Flash-1214,MiniMax-M4' });
  const ctx = new TaskContext(), state = newRunState('model-missing', 'cards'), llm = new Gateway(cfg, ctx);
  llm.sleep = jest.fn(async () => {});
  llm.script = async (_input, index) => { if (index === 1) throw unavailable(); return ok; };
  const result = await ctx.run(state, () => llm.object(Schema, 'system', 'cards input', { task: 'cards' }));
  expect(result.value).toEqual({ ok: true });
  expect(result.usage.model).toBe('MiniMax-M4');
  expect(llm.sent.map(modelOf)).toEqual(['DeepSeek-V4.1-Flash-1214', 'MiniMax-M4']);
  expect(llm.sleep).not.toHaveBeenCalled();
  expect(state.calls).toHaveLength(2);
  expect(state.calls[0]).toMatchObject({ model: 'DeepSeek-V4.1-Flash-1214', attempt: 1, outcome: 'error' });
  expect(state.calls[0].error).toContain('HTTP 503');
  expect(state.calls[0].error).toContain('model_not_found');
  expect(state.calls[0].error).toContain('req-503-primary');
  expect(state.calls[0].error).not.toContain('private upstream marker');
  expect(JSON.parse(state.calls[0].transport)).toEqual({ status: 503, code: 'model_not_found', type: 'invalid_request_error', requestId: 'req-503-primary' });
  expect(state.calls[1]).toMatchObject({ model: 'MiniMax-M4', attempt: 1, outcome: 'ok' });
});

test('链尾模型缺失立即熔断，503 model_not_found 不再按同一模型重试三次', async () => {
  const cfg = loadConfig({ MEDO_RADAR_LLM_API_KEY: 'fixture', MEDO_RADAR_LLM_ENDPOINT: endpoint,
    MEDO_RADAR_LLM_HEAVY_MODELS: 'DeepSeek-V4.1-Flash-1214' });
  const ctx = new TaskContext(), state = newRunState('model-missing-tail', 'cards'), llm = new Gateway(cfg, ctx);
  llm.sleep = jest.fn(async () => {});
  llm.script = async () => { throw unavailable(); };
  const error = await ctx.run(state, () => llm.object(Schema, 'system', 'cards input', { task: 'cards' })).then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(ModelRequestRejected);
  expect(error).toMatchObject({ statusCode: 503, code: 'model_not_found' });
  expect(JSON.parse((error as ModelRequestRejected).transport)).toEqual({ status: 503, code: 'model_not_found', type: 'invalid_request_error', requestId: 'req-503-primary' });
  expect((error as Error).message).not.toContain('private upstream marker');
  expect(llm.sent).toHaveLength(1);
  expect(llm.sleep).not.toHaveBeenCalled();
  expect(state.calls).toHaveLength(1);
  expect(state.calls[0]).toMatchObject({ model: 'DeepSeek-V4.1-Flash-1214', attempt: 1, outcome: 'error' });
});

test('非决策链任务也共享总预算：首轮超时耗尽后不再切备用或重发下一轮', async () => {
  const cfg = loadConfig({ MEDO_RADAR_LLM_API_KEY: 'fixture', MEDO_RADAR_LLM_ENDPOINT: endpoint,
    MEDO_RADAR_LLM_HEAVY_MODELS: 'DeepSeek-V4.1-Flash-1214,MiniMax-M4' });
  const ctx = new TaskContext(), state = newRunState('total-budget', 'cards'), llm = new Gateway(cfg, ctx);
  let now = 1_000_000;
  llm.now = () => now;
  llm.sleep = jest.fn(async (ms) => { now += ms; });
  llm.script = async () => { now += 1000; throw Object.assign(new Error('upstream timeout'), { name: 'TimeoutError' }); };
  await expect(ctx.run(state, () => llm.object(Schema, 'system', 'cards input', { task: 'cards', timeoutMs: 1000 })))
    .rejects.toBeInstanceOf(DispatchDeadline);
  expect(llm.sent).toHaveLength(1);
  expect(state.calls).toHaveLength(1);
  expect(state.calls[0]).toMatchObject({ model: 'DeepSeek-V4.1-Flash-1214', attempt: 1, outcome: 'error' });
});

const schemaFailure = () => new NoObjectGeneratedError({ message: 'schema invalid', text: '', finishReason: 'length',
  response: { id: 'r', timestamp: new Date(), modelId: 'm' },
  usage: { inputTokens: 5000, outputTokens: 16000, totalTokens: 21000, inputTokenDetails: { noCacheTokens: 5000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    outputTokenDetails: { textTokens: 0, reasoningTokens: 16000 } } });

const max = { deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'max' } };
const high = { deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'high' } };

test('buyer_scan 结构失败重试不降档：快速档单链保持调用点的档位，并追加严格结构与字段长度约束', async () => {
  const cfg = loadConfig({ MEDO_RADAR_LLM_API_KEY: 'fixture', MEDO_RADAR_LLM_ENDPOINT: endpoint });
  const ctx = new TaskContext(), state = newRunState('scan-schema-retry', 'outreach'), llm = new Gateway(cfg, ctx);
  llm.sleep = jest.fn(async () => {});
  llm.script = async (_input, index) => { if (index < 3) throw schemaFailure(); return ok; };
  const result = await ctx.run(state, () => llm.object(Schema, 'system', 'facts', { task: 'buyer_scan', thinking: EFFORT_MID }));
  expect(result.value).toEqual({ ok: true });
  expect(llm.sent.map(modelOf)).toEqual(['DeepSeek-V4.1-Flash-1214', 'DeepSeek-V4.1-Flash-1214', 'DeepSeek-V4.1-Flash-1214']);
  expect(llm.sent.map((input) => input.providerOptions)).toEqual([high, high, high]);
  expect(state.calls.map((call) => [call.model, call.attempt, call.effort, call.outcome])).toEqual([
    ['DeepSeek-V4.1-Flash-1214', 1, 'high', 'error'], ['DeepSeek-V4.1-Flash-1214', 2, 'high', 'error'], ['DeepSeek-V4.1-Flash-1214', 3, 'high', 'ok'],
  ]);
  for (const index of [1, 2]) {
    expect(llm.sent[index].prompt).toContain('字段不得超长、增补或改名');
    expect(llm.sent[index].prompt).toContain('JSON 完整闭合');
    expect(llm.sent[index].prompt).toContain('避免任何字段超长');
  }
  expect(llm.sleep).not.toHaveBeenCalled();
});

test('结构失败切到备用 MiniMax-M4 后仍保持 Max，第二次尝试才收紧结构约束', async () => {
  const cfg = loadConfig({ MEDO_RADAR_LLM_API_KEY: 'fixture', MEDO_RADAR_LLM_ENDPOINT: endpoint,
    MEDO_RADAR_LLM_HEAVY_MODELS: 'DeepSeek-V4.1-Flash-1214,MiniMax-M4' });
  const ctx = new TaskContext(), state = newRunState('max-schema-backup', 'cards'), llm = new Gateway(cfg, ctx);
  llm.sleep = jest.fn(async () => {});
  llm.script = async (_input, index) => { if (index < 4) throw schemaFailure(); return ok; };
  const result = await ctx.run(state, () => llm.object(Schema, 'system', 'cards input', { task: 'cards', thinking: 'max' }));
  expect(result.value).toEqual({ ok: true });
  expect(result.usage.model).toBe('MiniMax-M4');
  expect(llm.sent.map(modelOf)).toEqual(['DeepSeek-V4.1-Flash-1214', 'DeepSeek-V4.1-Flash-1214', 'MiniMax-M4', 'MiniMax-M4']);
  expect(llm.sent.map((input) => input.providerOptions)).toEqual([max, max, max, max]);
  expect(state.calls.map((call) => [call.model, call.attempt, call.effort, call.outcome])).toEqual([
    ['DeepSeek-V4.1-Flash-1214', 1, 'max', 'error'], ['DeepSeek-V4.1-Flash-1214', 2, 'max', 'error'],
    ['MiniMax-M4', 1, 'max', 'error'], ['MiniMax-M4', 2, 'max', 'ok'],
  ]);
  for (const index of [1, 3]) {
    expect(llm.sent[index].prompt).toContain('字段不得超长、增补或改名');
    expect(llm.sent[index].prompt).toContain('JSON 完整闭合');
    expect(llm.sent[index].prompt).toContain('避免任何字段超长');
  }
  expect(state.calls.every((call) => call.effort === 'max')).toBe(true);
  expect(llm.sleep).not.toHaveBeenCalled();
});
