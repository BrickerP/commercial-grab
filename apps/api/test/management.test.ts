import { buildRawLedger } from '../src/analytics/raw-ledger.logic';
import { auditCounts, historyReviewBounds, historyReviewRequest, historySummary, isQueueRun, ledgerFocus, outreachScope, platformLedger, queueChange, queueSummary, taskResult, taskState, taskSummary } from '@medo-radar/shared';

const ended = (kind: string, output: unknown) => ({ kind, output: JSON.stringify(output), status: 'done', error: '' });

test('商机调查正常退出仍展示完整积压，未派发项不被恢复键数量掩盖', () => {
  const row = ended('outreach', { pending: 24, screened: 6, remaining: 18, selected: 10, deferred: 3, errors: 1, incomplete: 4 });
  expect(taskState(row)).toBe('待续');
  expect(queueSummary([row])?.remaining).toBe(18);
  expect(taskSummary(row.kind, taskResult(row.output))).toContain('原记录剩余 18');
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
  expect(taskState({ ...ok, status: 'queued' })).toBe('排队中');
  expect(taskState({ ...ok, status: 'failed' })).toBe('失败');
  // 排队中的调查还没开始，不能当成这一轮的结果
  expect(queueSummary([{ ...ok, status: 'queued', output: '{}' }, ended('outreach', { remaining: 5 })])?.remaining).toBe(5);
});

test('按请求回执核算探索成本与独立试抓，排除补证、共享和没有回执的请求', () => {
  const first = { id: '1', amount: 0.25, added: 4, path: 'a', outcome: 'ok' };
  const actual = auditCounts({
    contractBlocks:['1','4','5','5','6'].map((request) => ({request,channel:'jobs',reason:'供应商暂时不可用'})),
    requests: [first, first, { ...first, id: '2', added: 15, path: 'b' }, { ...first, id: '3', path: 'c', added: 5 }],
    intents: [{ id: '1', type: 'regular' }, { id: '2', type: 'inquiry' }, { id: '3', type: 'trial' }, { id: '4', type: 'trial' }],
    attempts: [
      { path: 'a', pages: ['1'], error: '' }, { path: 'c', followup: true, pages: ['3'], error: '' },
      { path: 'd', followup: true, pages: ['1'], error: '' }, { path: 'e', followup: true, pages: [], error: '暂不可用' },
    ],
  });
  expect(actual).toMatchObject({ returned: 3, pending: 1, collected: 0.75, raw: 9, inquiry: 1, trial: 1, failed: 1,
    blocked:2, blockReasons:[{channel:'jobs',reason:'供应商暂时不可用',count:2}] });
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

const history = {
  activatedAt: '2026-01-01T00:00:00Z', pending: 40, unjudged: 12, previouslyJudged: 28, delivered: 7,
  reactivated: 3, days: 0, selected: 0, screened: 0, remaining: 40, windowPending: 0, windowRemaining: 0,
};

test('增量可独立清空，历史未判与沿用旧结论单列，已交付和唤醒不计入历史待判', () => {
  const active = ended('outreach', { scope: 'incremental', remaining: 0, history });
  expect(isQueueRun(active)).toBe(true);
  expect(taskState(active)).toBe('已完成');
  expect(queueSummary([active])?.remaining).toBe(0);
  expect(historySummary(queueSummary([active]))?.remaining).toBe(40);
  expect(historySummary(taskResult('{}'))).toBeNull();
  expect(historySummary({ history: { ...history, remaining: 0 } })).toBeNull();
  expect(historySummary({ history: { ...history, unjudged: 0 } })).toBeNull();
  expect(historySummary({ history: { ...history, activatedAt: '未知' } })).toBeNull();
  expect(taskState(ended('pipe_daily', { outreach: { remaining: 0, history }, history }))).toBe('已完成');
});

test('历史任务、回填、单条及限定范围复核不会挤掉最近一轮增量的真实余量', () => {
  const active = ended('outreach', { scope: 'incremental', remaining: 31, history });
  for (const scope of ['history', 'origin', 'backfill']) {
    const recent = ended('outreach', { scope, remaining: 0 });
    expect(isQueueRun(recent)).toBe(false);
    expect(outreachScope(recent)).toBe(scope);
    const failed = { ...recent, status: 'failed', input: JSON.stringify({ scope }), output: '' };
    expect(queueSummary([failed, recent, active])?.remaining).toBe(31);
    expect(queueSummary([recent])).toBeNull();
  }
  expect(queueSummary([{ ...active, input: '{"days":1}', output: '{"remaining":0}' }, active])?.remaining).toBe(31);
  expect(isQueueRun({ ...active, input: '{"source_ids":["test"]}' })).toBe(false);
  expect(isQueueRun({ ...active, input: '{"scope":"history"}' })).toBe(false);
  expect(queueSummary([{ ...active, output: '{"remaining":-1}' }])).toBeNull();
});

test('限量复核成功仅代表已选范围完成，区分 7 天与 30 天余量', () => {
  const window = { ...history, selected: 5, screened: 5, remaining: 35, days: 7, windowPending: 8, windowRemaining: 3 };
  const row = ended('outreach', { scope: 'history', history: window, remaining: 0 });
  const details = taskSummary(row.kind, taskResult(row.output));
  expect(taskState(row)).toBe('已完成');
  expect(details).toContain('近 7 天可复核 8');
  expect(details).toContain('所选范围剩余 3');
  expect(details).toContain('近 30 天历史余额 35');
  expect(taskState(ended('outreach', { scope: 'history', history: { ...window, selected: 6 } }))).toBe('待续');
  expect(taskState(ended('outreach', { scope: 'history', history: { ...window, windowRemaining: 0 } }))).toBe('待核对');
});

test('显式输入有效整数并确认才生成历史复核参数，无客户指定或回填开关', () => {
  expect(historyReviewBounds('7', '20')).toEqual({ days: 7, limit: 20 });
  expect(historyReviewRequest('7', '20', false,'expiry')).toBeNull();
  expect(historyReviewRequest('1', '1', true,'priority')).toEqual({ scope: 'history', days: 1, limit: 1, order:'priority' });
  expect(historyReviewRequest('30', '500', true,'expiry')).toEqual({ scope: 'history', days: 30, limit: 500, order:'expiry' });
  expect(historyReviewRequest('7','20',true,'company')).toBeNull();
  for (const [days, limit] of [['', '1'], ['1', ''], ['0', '5'], ['31', '20'], ['1', '501'], ['1', '-1'],
    ['7', '0'], ['1.5', '20'], ['1', '2e2'], ['1', '20.5'], ['7', '20,foo']]) {
    expect(historyReviewRequest(days, limit, true,'expiry')).toBeNull();
  }
});

test('全库按原文去重显示未结，技术失败与等待分开筛选，额外平台和零值可见', () => {
  const report=buildRawLedger([]);
  const base=report.rows[0];
  const original=report.rows.map(r=>r.platform);
  const extra={ ...base,platform:'meta_ad',label:'Meta 广告', raw:17,eligible:14,
    waiting:3,pending:2,technicalFailure:1,terminal:8,expiredInQueue:3 };
  report.rows.push(extra);
  report.totals={...extra};
  report.checks={...report.checks,returnedPlatforms:report.rows.length,extraPlatforms:['meta_ad']};
  expect(platformLedger(report,'open')).toMatchObject({outstanding:6,rows:[extra]});
  for(const mode of ['failure','waiting','expired']) expect(platformLedger(report,mode)?.rows).toEqual([extra]);
  expect(platformLedger(report,'all')?.rows).toHaveLength(original.length+1);
  expect(ledgerFocus(extra,'waiting')).toEqual({ label:'等待复查',count:3 });
  expect(ledgerFocus(extra,'failure')).toEqual({ label:'技术失败',count:1 });
  expect(ledgerFocus(extra,'expired')).toEqual({ label:'排队时过期',count:3 });
  expect(ledgerFocus(extra,'open')).toEqual({ label:'未结',count:6 });
  expect(report.rows.map(r=>r.platform)).toEqual([...original,'meta_ad']);
  expect(platformLedger({...report,checks:{...report.checks,totalsConserved:false}},'all')).toBeNull();
  expect(platformLedger({...report,checks:{...report.checks,missingPlatforms:['web']}},'all')).toBeNull();
  expect(platformLedger({...report,totals:{...report.totals,waiting:2}},'all')).toBeNull();
});

test('新口径把等待复查计入未结，不拿旧的技术队列推算净变化',()=>{
  const current={scope:'incremental',pending:18,screened:10,waiting:3,unselected:1,deferred:2,errors:2,remaining:8};
  const row=ended('outreach',current);
  const result=queueSummary([row]);
  expect(result?.remaining).toBe(8);
  expect(taskSummary('outreach',result)).toContain('等待复查 3');
  expect(queueSummary([ended('outreach',{...current,remaining:5})])).toBeNull();
  const old=queueSummary([ended('outreach',{scope:'incremental',remaining:4})]);
  expect(queueChange(result,old)).toBeNull();
  expect(queueChange(result,{...result,remaining:11})).toBe(-3);
  expect(queueChange(result,{...result,scope:'history'})).toBeNull();
});
