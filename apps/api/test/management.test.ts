import { auditCounts, queueSummary, taskResult, taskState, taskSummary } from '@medo-radar/shared';

const ended = (kind: string, output: unknown) => ({ kind, output: JSON.stringify(output), status: 'done', error: '' });

test('商机调查正常退出仍展示完整积压，未派发项不被恢复键数量掩盖', () => {
  const row = ended('outreach', { pending: 24, screened: 6, remaining: 18, selected: 10, deferred: 3, errors: 1, incomplete: 4 });
  expect(taskState(row)).toBe('待续');
  expect(queueSummary([row])?.remaining).toBe(18);
  expect(taskSummary(row.kind, taskResult(row.output))).toContain('待处理 18');
  expect(taskState(ended('outreach', { remaining: 0, screened: 24 }))).toBe('已完成');
  expect(taskSummary('outreach',{ screened:24, evidenceOnly:15 })).toContain('其中只作佐证 15');
  expect(taskState(ended('discovery_search', { incomplete: 3 }))).toBe('待续');
  expect(taskState(ended('pipe_daily', { incomplete: ['outreach'] }))).toBe('待续');
  expect(taskState(ended('label', { errors: ['不可用'], remaining: 0 }))).toBe('待续');
  expect(taskState(ended('collect_community', { web: { sources: { a: { partial: '分页失败' } } } }))).toBe('有异常');
  expect(taskState(ended('pipe_daily', { collect: { error: '采集受限' } }))).toBe('有异常');
});

test('损坏或缺失的调查结果显示待核对，不能把上次队列当成这轮结果', () => {
  const ok = ended('outreach', { remaining: 0 });
  const partial = { ...ok, output: '{"remaining":1' };
  expect(taskState(partial)).toBe('待核对');
  expect(taskState(ended('outreach', {}))).toBe('待核对');
  expect(queueSummary([partial, ok])).toBeNull();
  const manual = { ...ok, input: JSON.stringify({ origin: 'web:test' }) };
  expect(queueSummary([manual, ended('outreach', { remaining: 5 })])?.remaining).toBe(5);
  expect(queueSummary([{ ...ok, status: 'failed', error: 'timeout' }, ok])).toBeNull();
  expect(taskState({ ...ok, status: 'running' })).toBe('运行中');
  expect(taskState({ ...ok, status: 'failed' })).toBe('失败');
});

test('按请求回执核算探索成本与独立试抓，排除补证、共享和没有回执的请求', () => {
  const first = { id: '1', amount: 0.25, added: 4, path: 'a', outcome: 'ok' };
  const actual = auditCounts({
    requests: [first, first, { ...first, id: '2', added: 15, path: 'b' }, { ...first, id: '3', path: 'c', added: 5 }],
    intents: [{ id: '1', type: 'regular' }, { id: '2', type: 'inquiry' }, { id: '3', type: 'trial' }, { id: '4', type: 'trial' }],
    attempts: [
      { path: 'a', pages: ['1'], error: '' }, { path: 'c', followup: true, pages: ['3'], error: '' },
      { path: 'd', followup: true, pages: ['1'], error: '' }, { path: 'e', followup: true, pages: [], error: '暂不可用' },
    ],
  });
  expect(actual).toMatchObject({ returned: 3, pending: 1, collected: 0.75, raw: 9, inquiry: 1, trial: 1, failed: 1 });
});

test('整轮核对到具体采集源，分页异常只计一次，调查余量单列待续', () => {
  const pipe = ended('pipe_daily', {
    collect: { x: { sources:{ a:{ partial:'分页中断' }, b:{ got:3 } }, failed:1 }, reddit:{ error:'请求失败' } },
    outreach:{ remaining:3 }, label:{ remaining:0 }, history:{ prior:{ error:'旧轮次' } },
  });
  expect(taskState(pipe)).toBe('有异常');
  const summary = taskSummary(pipe.kind,taskResult(pipe.output));
  expect(summary).toContain('异常子项 2');
  expect(summary).toContain('待续子项 1');
  expect(taskState(ended('pipe_community',{collect:{x:{sources:{a:{got:0}}}},outreach:{remaining:2}}))).toBe('待续');
});

test('部分源按计划或预算跳过不等于整轮未执行，空返回也算已执行', () => {
  const sample = { skipped:{ wait:'尚未到期' }, x:{ sources:{ a:'skipped: budget', b:{ got:0 } } } };
  const row = ended('collect_daily', sample);
  expect(taskState(row)).toBe('已完成');
  expect(taskSummary(row.kind,taskResult(row.output))).toContain('跳过信源 2');
  expect(taskState(ended('collect_community',{skipped:{a:'停用'}}))).toBe('已跳过');
  expect(taskState(ended('collect_daily',{x:{sources:{a:'skipped: budget'}}}))).toBe('已跳过');
  expect(taskState(ended('pipe_daily',{collect:{skipped:{a:'停用'}}, label:{labeled:2}}))).toBe('已完成');
  expect(taskState(ended('weekly_report',{skipped:'exists'}))).toBe('已跳过');
});
