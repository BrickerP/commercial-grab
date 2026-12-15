import { auditCounts, queueSummary, taskResult, taskState, taskSummary } from '@medo-radar/shared';

const ended = (kind: string, output: unknown) => ({ kind, output: JSON.stringify(output), status: 'done', error: '' });

test('商机调查正常退出仍展示完整积压，未派发项不被恢复键数量掩盖', () => {
  const row = ended('outreach', { pending: 24, screened: 6, remaining: 18, selected: 10, deferred: 3, errors: 1, incomplete: 4 });
  expect(taskState(row)).toBe('待续');
  expect(queueSummary([row])?.remaining).toBe(18);
  expect(taskSummary(row.kind, taskResult(row.output))).toContain('待处理 18');
  expect(taskState(ended('outreach', { remaining: 0, screened: 24 }))).toBe('已完成');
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
