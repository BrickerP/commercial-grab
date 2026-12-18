// 只替换 HTTP 边界，真实走模型选择、SDK 请求序列化、事件解码、校验与计费。
import { z } from 'zod';
import { APICallError } from 'ai';
import type { AppConfig } from '../src/config/config';
import { LlmService, ModelRequestRejected, classifyErr, extractTransport } from '../src/llm/llm.service';
import { TaskContext, newRunState } from '../src/tasks/task-context';

const astra = 'gpt-6.3-astra';
const endpoint = 'https://gateway.example.invalid/v1';
const originalFetch = globalThis.fetch;
const schema = z.object({ paths: z.array(z.object({ term: z.string() })).min(1) });
const plan = { paths: [{ term: '多语内容更新' }] };
const text = JSON.stringify(plan);
const usage = {
  prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 800 },
  completion_tokens_details: { reasoning_tokens: 120 },
};

afterEach(() => { globalThis.fetch = originalFetch; });

function scenario(answer: () => Response, model = astra) {
  const sent: Record<string, unknown>[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url) !== endpoint + '/chat/completions') throw new Error('测试只能访问模拟地址');
    sent.push(JSON.parse(String(init?.body)));
    return answer();
  };
  const ctx = new TaskContext();
  const state = newRunState('transport', 'discovery_search');
  const llm = new LlmService({
    MEDO_RADAR_LLM_API_KEY: 'fixture', MEDO_RADAR_LLM_ENDPOINT: endpoint, MEDO_RADAR_LLM_MODEL: 'fast',
    MEDO_RADAR_LLM_HEAVY_API_KEY: 'fixture', MEDO_RADAR_LLM_HEAVY_ENDPOINT: endpoint,
    MEDO_RADAR_LLM_HEAVY_MODELS: model,
  } as AppConfig, ctx);
  let clock = Date.parse('2026-12-10T12:00:00Z');
  llm.now = () => clock;
  llm.sleep = async (ms) => { clock += ms; };
  const run = (task: string) => ctx.run(state, () =>
    llm.object(schema, '给出检索计划', '{}', { task, maxOutputTokens: 10000 }));
  return { run, sent, state, llm, ctx };
}

const chunk = (delta: Record<string, string>, finish: string | null = null) =>
  ({ object:'chat.completion.chunk', choices:[{ index:0, delta, finish_reason:finish }] });

function events(frames: unknown[], done = true) {
  const body = frames.map((value) => 'data: ' + JSON.stringify(value) + '\n\n').join('') + (done ? 'data: [DONE]\n\n' : '');
  const bytes = new TextEncoder().encode(body);
  // 真实网络块和事件边界不相同，特意把第一个非 ASCII 字符拆在两个块里。
  const cut = Math.max(1, bytes.findIndex((v) => v >= 128) + 1);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, cut));
      controller.enqueue(bytes.slice(cut));
      controller.close();
    },
  }), { headers: { 'content-type':'text/event-stream; charset=utf-8' } });
}

function jsonReply() {
  return Response.json({ object:'chat.completion',
    choices:[{ index:0, message:{role:'assistant',content:text}, finish_reason:'stop' }], usage });
}

test.each(['search_plan','discovery_review','buyer_review'])('%s 完整消费 Astra 流，忽略推理增量，按末帧真实用量只记一笔', async (task) => {
  const effort = task === 'buyer_review' ? 'max' : 'high';
  const { run, sent, llm, state } = scenario(() => events([
    chunk({ role:'assistant', reasoning_content:'内部步骤，不属于结果' }),
    chunk({ content:text.slice(0,13) }), chunk({ content:text.slice(13) }), chunk({},'stop'),
    { choices:[], usage },
  ]));
  const result = await run(task);
  expect(result.value).toEqual(plan);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ model:astra, stream:true, stream_options:{include_usage:true},
    reasoning_effort:effort, max_tokens:10000, response_format:{type:'json_object'} });
  expect(sent[0]).not.toHaveProperty('thinking');
  expect(state.calls).toHaveLength(1);
  expect(state.calls[0]).toMatchObject({ model:astra, task, outcome:'ok', effort,
    tokens_in:1000, tokens_out:200, cached_in:800, reasoning_out:120 });
  expect(state.calls[0].warnings).not.toContain('usage_not_reported');
  expect(state.llm_cost_usd).toBe(llm.cost(1000,200,800,new Date(llm.now()),'heavy',astra));
  expect(llm.limiter.stats().heavy).toMatchObject({inFlight:0,waiting:0});
});

test.each([
  ['buyer_action',astra,'high'], ['buyer_review','gpt-6.2-sol','max'], ['search_plan','gpt-6.2-sol','high'],
])('%s 使用 %s 时保留单次 JSON 传输与对应推理强度', async (task, model, effort) => {
  const { run, sent } = scenario(jsonReply,model);
  expect((await run(task)).value).toEqual(plan);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({model,reasoning_effort:effort});
  expect(sent[0].stream).not.toBe(true);
  expect(sent[0]).not.toHaveProperty('thinking');
});

test.each([429,504])('HTTP %i 不丢失原始状态，每次发出均有独立失败记录', async (status) => {
  const { run, sent, state, llm } = scenario(() => Response.json(
    { error:{ message:'网关暂时繁忙',code:status } },
    { status, headers:status === 429 ? {'retry-after':'41'} : {} },
  ));
  await expect(run('search_plan')).rejects.toMatchObject({statusCode:status});
  expect(sent.length).toBeGreaterThan(0);
  expect(state.calls).toHaveLength(sent.length);
  expect(state.calls.every((v) => v.outcome === 'error' && v.error.includes('HTTP ' + status) &&
    v.warnings.includes('usage_not_reported'))).toBe(true);
  expect(llm.limiter.stats().heavy).toMatchObject({inFlight:0,waiting:0});
});

test.each([
  { name:'无结束帧', reply:() => events([chunk({content:text})],false) },
  { name:'达到长度上限', reply:() => events([chunk({content:text},'length'),{choices:[],usage}]) },
  { name:'内容被过滤', reply:() => events([chunk({content:text},'content_filter')]) },
  { name:'JSON 截断但可补齐', reply:() => events([chunk({content:text.slice(0,-2)},'stop')]) },
  { name:'结构校验未通过', reply:() => events([chunk({content:'{"paths":[]}'},'stop'),{choices:[],usage}]) },
  { name:'已收到完整 JSON 随后返回流内错误', reply:() => events([
    chunk({content:text}), { error:{type:'rate_limit_error',message:'上游繁忙'} }, chunk({},'stop'),
  ]) },
])('规划输出异常必须保留失败，不采纳部分结果：$name', async ({reply}) => {
  const { run, sent, state } = scenario(reply);
  await expect(run('discovery_review')).rejects.toBeDefined();
  expect(sent.length).toBeGreaterThan(0);
  expect(state.calls).toHaveLength(sent.length);
  expect(state.calls.every((v) => v.outcome === 'error')).toBe(true);
});

test.each([
  { name:'没有用量尾包', frames:[] },
  { name:'只提供输入用量', frames:[{ choices:[],usage:{ prompt_tokens:1000 } }] },
])('结构完整但$name时，明确标记费用未知', async ({frames}) => {
  const { run, state } = scenario(() => events([chunk({content:text},'stop'),...frames]));
  expect((await run('search_plan')).value).toEqual(plan);
  expect(state.calls).toHaveLength(1);
  expect(state.calls[0].warnings).toContain('usage_not_reported');
});

test.each(['buyer_action','buyer_review','search_plan','buyer_scan'])('%s 收到 400 后不原样重发，拒绝日志不带请求和上游正文', async (task) => {
  const { run, sent, state } = scenario(() => Response.json({error:{message:'private response marker',code:400}},{status:400}));
  await expect(run(task)).rejects.toMatchObject({statusCode:400});
  expect(sent).toHaveLength(1);
  expect(state.calls).toHaveLength(1);
  expect(state.calls[0].error).toMatch(/^rejected: HTTP 400 .*KiB，([a-f0-9]{16})/);
  expect(state.calls[0].error).not.toMatch(/private response marker|给出检索计划/);
  expect(state.calls[0].warnings).toContain('usage_not_reported');
});

test('调查不接受被截断的动作，第二次必须补全输出约束并沿用同一模型', async () => {
  let first = true;
  const { run, sent, state } = scenario(() => {
    if (!first) return jsonReply();
    first = false;
    return Response.json({ object:'chat.completion', choices:[{ index:0, message:{role:'assistant',
      content:text.slice(0,-2)}, finish_reason:'length' }], usage });
  });
  expect((await run('buyer_action')).value).toEqual(plan);
  expect(sent).toHaveLength(2);
  expect(sent.every((r) => r.model === astra && r.reasoning_effort === 'high')).toBe(true);
  expect(JSON.stringify(sent[1].messages)).toContain('字段不得超长、增补或改名');
  expect(state.calls.map((v) => v.outcome)).toEqual(['error','ok']);
});

test.each(['buyer_action','buyer_review','buyer_scan'])('%s 非流式返回完整对象也必须正常结束，失败照计用量', async (task) => {
  for (const finishReason of ['length','content_filter','tool_calls','insufficient_system_resource',null]) {
    const { run, state, sent } = scenario(() => Response.json({
      choices:[{index:0,message:{role:'assistant',content:text},finish_reason:finishReason}], usage,
    }),task === 'buyer_review' ? 'gpt-6.2-sol' : astra);
    const err = await run(task).then(() => null, (e: unknown) => e);
    expect(err).toBeDefined();
    expect(err).not.toBeNull();
    if (finishReason === 'content_filter') {
      expect(err).toBeInstanceOf(ModelRequestRejected);
      expect(err).toMatchObject({code:'content_filter'});
      expect(classifyErr(err)).toBe('rejected');
    }
    expect(sent).toHaveLength(1);
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toMatchObject({outcome:'error',tokens_in:1000,tokens_out:200,cached_in:800,reasoning_out:120});
    expect(state.llm_cost_usd).toBeGreaterThan(0);
    expect(state.llm_calls).toBe(0);
  }
});

test.each(['buyer_action','buyer_review','buyer_scan'])('%s 过滤的残缺响应不能宽松修复或重发', async (task) => {
  const { run, state, sent } = scenario(() => task === 'buyer_review'
    ? events([chunk({content:text.slice(0,-2)},'content_filter'),{choices:[],usage}])
    : Response.json({choices:[{index:0,message:{role:'assistant',content:text.slice(0,-2)},finish_reason:'content_filter'}],usage}));
  await expect(run(task)).rejects.toMatchObject({code:'content_filter'});
  expect(sent).toHaveLength(1);
  expect(state.calls[0]).toMatchObject({outcome:'error',tokens_in:1000,tokens_out:200});
});

test('拒绝摘要绑定同一请求合同及输入，只有已知错误代码可以离开 SDK 边界', async () => {
  const { llm, ctx, state, sent } = scenario(() => Response.json({ error:{
    message:'private upstream marker',code:'context_length_exceeded',type:'untrusted response type',
    param:'private argument',
  } },{status:400}));
  const marker = 'private payload';
  const seen: string[] = [];
  const blocked = async (input = marker, shape: z.ZodType = schema, limit = 10000, model = astra) => {
    const err = await ctx.run(state,() => llm.object(shape,'private system',input,{
      task:'buyer_action', model, maxOutputTokens:limit, beforeRequest:(id) => { seen.push(id); },
    })).then(() => null,(e:unknown) => e);
    if (!(err instanceof ModelRequestRejected)) throw new Error('未返回结构化拒绝标记');
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe('context_length_exceeded');
    expect(err.fingerprint).toBe(seen.at(-1));
    expect(err.fingerprint).toMatch(/^[a-f0-9]{16}$/);
    expect(err.message + JSON.stringify(err)).not.toMatch(/private|untrusted|fixture/);
    return err;
  };
  const first = await blocked(), repeated = await blocked(), different = await blocked('other document');
  expect(repeated.fingerprint).toBe(first.fingerprint);
  expect(different.contract).toBe(first.contract);
  expect(different.inputHash).not.toBe(first.inputHash);
  expect(different.fingerprint).not.toBe(first.fingerprint);
  for (const changed of [await blocked(marker,z.object({ key:z.string() })),await blocked(marker,schema,4000),
    await blocked(marker,schema,10000,'gpt-6.2-sol')]) {
    expect(changed.inputHash).toBe(first.inputHash);
    expect(changed.contract).not.toBe(first.contract);
    expect(changed.fingerprint).not.toBe(first.fingerprint);
  }
  expect(sent).toHaveLength(6);
  expect(state.calls).toHaveLength(6);
  expect(JSON.stringify(state.calls)).not.toMatch(/private|untrusted|fixture/);
});

test('未知上游代码与正文不进入拒绝异常或任务日志', async () => {
  const { run, state } = scenario(() => Response.json({error:{
    message:'private details',code:'untrusted_code',type:'untrusted_type',
  }},{status:422}));
  await expect(run('buyer_action')).rejects.toMatchObject({code:'unknown',statusCode:422});
  expect(state.calls).toHaveLength(1);
  expect(state.calls[0].error).not.toMatch(/private|untrusted/);
});

test('未知上游代码保留在清理后的结构化诊断里，不改变异常仍用安全枚举', async () => {
  const { run, sent, state } = scenario(() => Response.json({ error:{
    message:'private details', code:'gateway_quota_rule', type:'upstream_policy_error', param:'private parameter',
  }, request_id:'req_body_unknown' },{status:400}));
  const err = await run('buyer_action').then(() => null,(e:unknown) => e);
  expect(err).toBeInstanceOf(ModelRequestRejected);
  expect(err).toMatchObject({code:'unknown',statusCode:400});
  const expected = { status:400, code:'gateway_quota_rule', type:'upstream_policy_error', requestId:'req_body_unknown' };
  expect(JSON.parse(state.calls[0].transport)).toEqual(expected);
  expect(JSON.parse((err as ModelRequestRejected).transport)).toEqual(expected);
  expect(state.calls[0].error).not.toMatch(/private|gateway_quota_rule|upstream_policy_error/);
  expect(sent).toHaveLength(1);
  expect(state.calls).toHaveLength(1);
});

test.each(['x-request-id','request-id','openai-request-id'])('%s 响应头提取请求号，错误 data 提供安全 code/type', async (header) => {
  const requestId = 'req_header_123';
  const { run, sent, state } = scenario(() => Response.json({ error:{
    message:'private upstream marker', code:'gateway_policy_denied', type:'upstream_policy_error', param:'private argument',
  }, request_id:'req_body_ignored' },{status:400, headers:{[header]:requestId}}));
  await expect(run('buyer_action')).rejects.toMatchObject({statusCode:400,code:'unknown'});
  expect(sent).toHaveLength(1);
  expect(state.calls).toHaveLength(1);
  expect(state.calls[0]).toMatchObject({outcome:'error',attempt:1});
  expect(JSON.parse(state.calls[0].transport)).toEqual({status:400,code:'gateway_policy_denied',type:'upstream_policy_error',requestId});
  expect(state.calls[0].error).not.toMatch(/private|gateway_policy_denied|upstream_policy_error|req_body_ignored/);
});

test('SDK 无法解析错误 data 时仍从响应体提取 code/type/request-id', async () => {
  const { run, sent, state } = scenario(() => Response.json({
    error:{code:'request_rejected_by_gateway',type:'gateway_policy'}, request_id:'req_body_only_789',
    prompt:'private customer prompt', authorization:'Bearer sk-live-body-secret',
  },{status:400}));
  await expect(run('buyer_action')).rejects.toMatchObject({statusCode:400});
  expect(sent).toHaveLength(1);
  expect(state.calls).toHaveLength(1);
  expect(JSON.parse(state.calls[0].transport)).toEqual({status:400,code:'request_rejected_by_gateway',type:'gateway_policy',requestId:'req_body_only_789'});
  expect(state.calls[0].transport + state.calls[0].error).not.toMatch(/private|Bearer|sk-live/);
});

test('APICallError 的 data 可独立提取诊断，响应头优先且不保存原始请求或响应正文', () => {
  const base = {
    message:'private upstream marker', url:'https://gateway.example.invalid/v1/chat/completions', statusCode:400,
    requestBodyValues:{prompt:'private customer prompt', api_key:'sk-live-request-secret'},
  };
  const full = new APICallError({ ...base,
    responseHeaders:{'X-Request-Id':'req_header_1', 'openai-request-id':'req_other'},
    responseBody: JSON.stringify({error:{message:'private body',code:'body_code',type:'body_type'},request_id:'req_body'}),
    data:{error:{code:'data_code',type:'data_type',param:'private parameter'},request_id:'req_data'},
  });
  expect(extractTransport(full)).toEqual({status:400,code:'data_code',type:'data_type',requestId:'req_header_1'});
  const fromData = new APICallError({ ...base, data:{error:{code:'data_code',type:'data_type'},request_id:'req_data'} });
  expect(extractTransport(fromData)).toEqual({status:400,code:'data_code',type:'data_type',requestId:'req_data'});
  expect(JSON.stringify(extractTransport(full))).not.toMatch(/private|sk-live|req_other|req_body/);
});

test('本地超时/取消错误的 errno 与包装层不冒充上游 code/type', () => {
  const timeout = Object.assign(new Error('aborted'), { name: 'TimeoutError', code: '23', type: 'system' });
  expect(extractTransport(timeout)).toEqual({});
  expect(extractTransport(new Error('wrapper', { cause: timeout }))).toEqual({});
  expect(extractTransport({ code: 'ECONNABORTED', type: 'system' })).toEqual({});
  const upstream = new APICallError({ message:'rejected', url:'https://gateway.example/v1/chat', requestBodyValues:{ model:'x' },
    statusCode:400, responseHeaders:{ 'x-request-id':'req-native-1' }, responseBody:'{"error":{"code":"23","type":"api_error"}}',
    isRetryable:false });
  expect(extractTransport(upstream)).toMatchObject({ status:400, code:'23', type:'api_error', requestId:'req-native-1' });
});

test('敏感值剔除并截断过长的 code/request-id，不落整段响应或凭据', async () => {
  const longCode = 'gateway_code_'.repeat(12);
  const longId = 'req_'.repeat(60);
  const privateMessage = 'private customer marker';
  const { run, sent, state } = scenario(() => new Response(JSON.stringify({
    error:{message:privateMessage,code:longCode,type:'invalid_request_error',param:'sk-live-param-secret'},
    request_id:longId, prompt:privateMessage, messages:[{role:'user',content:privateMessage}],
    authorization:'Bearer sk-live-auth-secret', api_key:'sk-live-api-secret',
  }), {status:400, headers:{'content-type':'application/json', 'x-request-id':'sk-live-header-secret',
    'set-cookie':'session=private-cookie'}}));
  await expect(run('buyer_action')).rejects.toMatchObject({statusCode:400});
  expect(sent).toHaveLength(1);
  expect(state.calls).toHaveLength(1);
  expect(JSON.parse(state.calls[0].transport)).toEqual({status:400,code:longCode.slice(0,80),type:'invalid_request_error',requestId:longId.slice(0,128)});
  expect(state.calls[0].transport + state.calls[0].error).not.toMatch(/sk-live|Bearer|private|customer marker|set-cookie|authorization|api_key|messages/);
  const secretFields = scenario(() => Response.json({error:{message:'private',code:'sk-live-code-secret',type:'Bearer secret type'},
    request_id:'sk-live-request-secret'},{status:400,headers:{'x-request-id':'eyJhbGciOiJIUzI1NiJ9.private.signature'}}));
  await expect(secretFields.run('buyer_action')).rejects.toMatchObject({statusCode:400});
  expect(JSON.parse(secretFields.state.calls[0].transport)).toEqual({status:400});
  expect(secretFields.state.calls[0].transport + secretFields.state.calls[0].error).not.toMatch(/sk-live|Bearer|secret|eyJ/);
});

test.each([
  [404,'model_not_found'],[405,'method_not_allowed'],[406,'not_acceptable'],[410,'resource_gone'],
  [413,'request_too_large'],[415,'unsupported_media_type'],[422,'unprocessable_entity'],[431,'headers_too_large'],
  [451,'legal_unavailable'],
] as Array<[number, string]>)('确定性 HTTP %i 不重试，只发一次并留下带诊断的拒绝记录', async (status, code) => {
  const { run, sent, state } = scenario(() => Response.json({error:{message:'private upstream marker',code,type:'gateway_rejection'}},
    {status, headers:{'request-id':'req_status_'+status}}));
  const err = await run('buyer_action').then(() => null,(e:unknown) => e);
  expect(err).toBeInstanceOf(ModelRequestRejected);
  expect(classifyErr(err)).toBe('rejected');
  expect(err).toMatchObject({statusCode:status});
  expect(sent).toHaveLength(1);
  expect(state.calls).toHaveLength(1);
  expect(state.calls[0]).toMatchObject({outcome:'error',attempt:1});
  expect(JSON.parse(state.calls[0].transport)).toEqual({status,code,type:'gateway_rejection',requestId:'req_status_'+status});
  expect(state.calls[0].error).toMatch(new RegExp('^rejected: HTTP '+status+' '));
  expect(state.calls[0].error).not.toContain('private upstream marker');
});

test.each([408,409,425,429])('可恢复 HTTP %i 不当作确定性拒绝，保留原状态并重试成功', async (status) => {
  let calls = 0;
  const { run, sent, state } = scenario(() => {
    calls++;
    return calls === 1 ? Response.json({error:{message:'暂时繁忙',code:String(status)}},{status}) : jsonReply();
  });
  const result = await run('digest');
  expect(result.value).toEqual(plan);
  expect(sent).toHaveLength(2);
  expect(state.calls.map((v) => v.outcome)).toEqual(['error','ok']);
  expect(state.calls[0].error).toContain('HTTP '+status);
  expect(JSON.parse(state.calls[0].transport)).toMatchObject({status});
  expect(JSON.parse(state.calls[1].transport)).toEqual({});
  expect(result.usage.model).toBe(astra);
  expect(result.usage.transport).toBe('{}');
});

test('首发前的同步拒绝原样冒泡，零排队、零网络、零费用', async () => {
  const { llm, ctx, state, sent } = scenario(jsonReply);
  const gate = jest.spyOn(llm.limiter,'run');
  const held = new Error('上轮拒绝仍待核实');
  const check = jest.fn((_id:string) => { throw held; });
  try {
    await expect(ctx.run(state,() => llm.object(schema,'system','prompt',{
      task:'buyer_action',beforeRequest:check,
    }))).rejects.toBe(held);
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{16}$/));
    expect(gate).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect(state.calls).toHaveLength(0);
    expect(state.llm_cost_usd).toBe(0);
    expect(state.llm_calls).toBe(0);
  } finally { gate.mockRestore(); }
});

test.each(['buyer_scan','buyer_action','buyer_review'])('%s 结构校验耗尽仍保留原错误类别且只检查一次派发前条件', async (task) => {
  const { llm, ctx, state, sent } = scenario(() => task === 'buyer_review'
    ? events([chunk({content:'{"paths":[]}'},'stop'),{choices:[],usage}])
    : Response.json({choices:[{index:0,message:{role:'assistant',content:'{"paths":[]}'},finish_reason:'stop'}],usage}));
  const check = jest.fn();
  const error = await ctx.run(state,() => llm.object(schema,'system','prompt',{task,beforeRequest:check}))
    .then(() => null,(e:unknown) => e);
  expect(classifyErr(error)).toBe('schema');
  expect(check).toHaveBeenCalledTimes(1);
  expect(sent.length).toBeGreaterThan(0);
  expect(state.calls).toHaveLength(sent.length);
  expect(state.calls.every((v) => v.outcome === 'error' && v.cost_usd > 0)).toBe(true);
});
