import { observationLedger } from '../src/commands/observation';

const page = { day: '2026-01-01', id: 'a', version: 3, path: 'initial', run: 'run-a', received: 6, freshOrigins: ['1','2'], amount: 0.01 };
const follow = { ...page, id: 'b', version: 4, path: 'child', run: 'run-b', freshOrigins: ['3','4','5'] };
const evidence = { ...follow, id: 'c', run: 'run-c', freshOrigins: ['6','7'] };
const orders = [page,follow,evidence].map((r) => ({ id: r.id, type: r.id === 'c' ? 'inquiry' : 'trial' }));
const proof = [{ request: follow.id, path: follow.path }];

test('回执按真实首次入库计数，补证不能替代首发调查，同一路径也要有相同请求', () => {
  const a = observationLedger(orders, [page,follow,evidence], proof, [
    { origin:'1', checked:true, status:'qualified' }, { origin:'2', checked:false, status:'stop' },
    { origin:'3', checked:true, status:'wait' }, { origin:'4', checked:false, status:'evidence', followup:true },
    { origin:'6', checked:false, status:'evidence', followup:true }, { origin:'7', checked:true, status:'stop', followup:true },
  ]);
  expect(a.settled).toBe(true);
  expect(a.primaryUndecided).toBe(2);
  expect(a.windows).toEqual(expect.arrayContaining([
    expect.objectContaining({source:'initial',fresh:2,decided:2,qualified:1,investigated:1}),
    expect.objectContaining({source:'learned',fresh:3,decided:1,wait:1,undecided:2,evidenceOnly:0}),
    expect.objectContaining({source:'evidence',fresh:2,decided:1,evidenceOnly:1,undecided:0}),
  ]));
  expect(observationLedger(orders,[page,follow], [{request:'wrong',path:'child'}],[]).windows.some((r) => r.source === 'learned')).toBe(false);
});

test('重复计费、待核账和归因冲突均阻止封存为正式达标', () => {
  const a = observationLedger(orders,[page,page,{...follow,freshOrigins:['2']},{...page,id:'unknown'}],proof,[]);
  expect(a).toMatchObject({ settled:false, duplicated:1, outstanding:1, unlinked:1, originConflicts:1 });
  expect(a.windows[0]).toMatchObject({ amount:0.01, requests:1, fresh:2 });
});
