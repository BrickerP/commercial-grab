// 模型网关的连接与 Key 池：只替换网络边界，真实走 LlmService、SDK 请求序列化、网关改写与 Key 轮换。
import { Logger } from '@nestjs/common';
import { z } from 'zod';
import { loadConfig } from '../src/config/config';
import { KEY_PAUSE_MS, KeyPool, modelFetch, parseKeys, pooledFetch } from '../src/llm/gateway';
import { LlmService } from '../src/llm/llm.service';
import { TaskContext, newRunState } from '../src/tasks/task-context';

const endpoint = 'https://gateway.example.invalid/v1';
const realFetch = globalThis.fetch;
const quota = () => Response.json({ error: { message: 'user quota is not enough', type: 'one_api_error', code: 'insufficient_user_quota' } }, { status: 403 });
const reply = (content: string) => Response.json({ object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
const keyOf = (init?: RequestInit) => String(new Headers(init?.headers).get('authorization')).replace('Bearer ', '');

let warn: ReturnType<typeof jest.spyOn>;
beforeEach(() => { warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); });
afterEach(() => { globalThis.fetch = realFetch; warn.mockRestore(); });

test('逗号分隔的 Key 去空白、去重、保序', () => {
  expect(parseKeys(' key-a, key-b ,,key-a,key-c ')).toEqual(['key-a', 'key-b', 'key-c']);
  expect(parseKeys('')).toEqual([]);
  expect(parseKeys(undefined)).toEqual([]);
});

test('模型请求带上专用连接池，不走 fetch 的默认连接', async () => {
  let seen: RequestInit | undefined;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => { seen = init; return reply('{}'); }) as typeof fetch;
  await modelFetch(endpoint + '/chat/completions', { method: 'POST', body: '{}' });
  expect(seen?.dispatcher).toBeDefined();
  expect(seen?.body).toBe('{}');
});

describe('Key 池', () => {
  function harness(keys: string[], answer: (key: string) => Response) {
    let clock = 0;
    const sent: string[] = [];
    const send = (async (_url: unknown, init?: RequestInit) => { sent.push(keyOf(init)); return answer(keyOf(init)); }) as typeof fetch;
    const pooled = pooledFetch(new KeyPool(keys, () => clock), send);
    const call = () => pooled(endpoint + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer key-a' }, body: '{}' });
    return { call, sent, advance: (ms: number) => { clock += ms; } };
  }

  test('按请求轮流使用每个 Key', async () => {
    const h = harness(['key-a', 'key-b', 'key-c'], () => reply('{}'));
    for (let i = 0; i < 4; i++) expect((await h.call()).status).toBe(200);
    expect(h.sent).toEqual(['key-a', 'key-b', 'key-c', 'key-a']);
  });

  test('额度用完的 Key 暂停，同一请求立即换下一个 Key；到期后再用真实请求探测', async () => {
    const empty = new Set(['key-a']);
    const h = harness(['key-a', 'key-b', 'key-c'], (key) => empty.has(key) ? quota() : reply('{}'));
    expect((await h.call()).status).toBe(200);
    expect(h.sent).toEqual(['key-a', 'key-b']);
    for (let i = 0; i < 3; i++) await h.call();
    expect(h.sent.slice(2)).toEqual(['key-c', 'key-b', 'key-c']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('第 1 个 Key');
    h.advance(KEY_PAUSE_MS);
    expect((await h.call()).status).toBe(200);
    expect(h.sent.slice(5)).toEqual(['key-a', 'key-b']);
    expect(warn).toHaveBeenCalledTimes(2);
    empty.clear();
    h.advance(KEY_PAUSE_MS);
    for (let i = 0; i < 3; i++) await h.call();
    expect(h.sent.slice(7)).toEqual(['key-c', 'key-a', 'key-b']);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/key-a|key-b|key-c/);
  });

  test('所有 Key 的额度都用完时各试一次，把网关的 403 原样交回', async () => {
    const h = harness(['key-a', 'key-b'], () => quota());
    const res = await h.call();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'insufficient_user_quota' } });
    expect(h.sent).toEqual(['key-a', 'key-b']);
    expect((await h.call()).status).toBe(403);
    expect(h.sent).toHaveLength(3);
  });

  test('其他 403 不换 Key', async () => {
    const h = harness(['key-a', 'key-b'], () => Response.json({ error: { code: 'invalid_api_key' } }, { status: 403 }));
    expect((await h.call()).status).toBe(403);
    expect(h.sent).toEqual(['key-a']);
    expect(warn).not.toHaveBeenCalled();
  });
});

test('快速档与同网关的重活档共用 Key 池：换 Key 不占重试次数，全部用完时按鉴权错误停止', async () => {
  const empty = new Set(['key-a']);
  const sent: string[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url) !== endpoint + '/chat/completions') throw new Error('测试只能访问模拟地址');
    sent.push(keyOf(init));
    return empty.has(keyOf(init)) ? quota() : reply('{"ok":true}');
  }) as typeof fetch;
  const ctx = new TaskContext(), state = newRunState('key-pool', 'label');
  const llm = new LlmService(loadConfig({ MEDO_RADAR_LLM_API_KEY: 'key-a,key-b', MEDO_RADAR_LLM_ENDPOINT: endpoint,
    MEDO_RADAR_LLM_LABEL_FALLBACK_MODELS: '' }), ctx);
  const Schema = z.object({ ok: z.boolean() });
  const ask = (task: string) => ctx.run(state, () => llm.object(Schema, 'system', 'input', { task }));
  expect((await ask('merge_check')).value).toEqual({ ok: true });
  expect((await ask('digest')).value).toEqual({ ok: true });
  expect(sent).toEqual(['key-a', 'key-b', 'key-b']);
  expect(state.calls.map((c) => [c.task, c.attempt, c.outcome])).toEqual([['merge_check', 1, 'ok'], ['digest', 1, 'ok']]);
  empty.add('key-b');
  await expect(ask('digest')).rejects.toMatchObject({ statusCode: 403 });
  expect(sent.slice(3)).toEqual(['key-b']);
  expect(state.calls.at(-1)).toMatchObject({ task: 'digest', attempt: 1, outcome: 'error' });
  expect(state.calls.at(-1)?.error).toMatch(/^auth: HTTP 403/);
  expect(JSON.stringify(state.calls)).not.toMatch(/key-a|key-b/);
});
