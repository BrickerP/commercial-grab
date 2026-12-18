// 分发脚本只计算链接；不加载设备配置、不触发分发和网络请求。
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { weeklyReceipt } from '@medo-radar/shared';

const target = {runId:'task-1',docId:'w-2026-11-09',previous:2};
const written = {doc_id:target.docId,version:3};
const run = {run_id:target.runId,kind:'weekly_report',status:'done',output:JSON.stringify(written)};

test('周报回执须匹配任务、期次和新版本，截断、跳过或其他操作不报成功', () => {
  expect(weeklyReceipt(run,target)).toEqual({status:'done',version:3});
  expect(weeklyReceipt({...run,status:'queued'},target)).toEqual({status:'queued'});
  expect(weeklyReceipt({...run,status:'running'},target)).toEqual({status:'running'});
  expect(weeklyReceipt({...run,status:'failed'},target)).toEqual({status:'failed'});
  expect(weeklyReceipt({...run,output:JSON.stringify({doc_id:target.docId,skipped:'no data'})},target)).toEqual({status:'skipped'});
  for (const patch of [
    {run_id:'other'}, {kind:'digest'}, {output:'{'}, {output:'null'},
    {output:JSON.stringify({...written,version:2})}, {output:JSON.stringify({...written,doc_id:'w-2026-11-16'})},
  ]) expect(weeklyReceipt({...run,...patch},target)).toEqual({status:'invalid'});
});

test('分发阅读地址进入指定期次，下载走成员接口，预算提醒直达预算视图', () => {
  const filename = resolve(__dirname,'../../../tools/radar-dist/radar_dist.py');
  const code = `
import runpy,sys
d=runpy.run_path(sys.argv[1])
cfg={'RADAR_URL':'https://radar.example.invalid/'}
print(*d['weekly_urls'](cfg,{'doc_id':'w-2026-11-09'}),sep=chr(10))
check=d['budget_check']
check.__globals__['api']=lambda *_:{'items':[]}
check(cfg,None,dry_run=True,test=True)
`;
  const output = execFileSync('python3',['-I','-B','-c',code,filename],{encoding:'utf8'});
  const [page,download] = output.split('\n');
  expect(page).toBe('https://radar.example.invalid/?period=week&doc=w-2026-11-09');
  expect(download).toBe('https://radar.example.invalid/api/weekly/w-2026-11-09/download');
  expect(output).toContain('https://radar.example.invalid/operations?view=budget');
});
