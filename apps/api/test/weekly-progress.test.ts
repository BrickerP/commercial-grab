import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { confirmedProgress } from '../src/leads/outreach.store';
import { conversionOf, projectProgress, weekRangeOf, WeeklyService } from '../src/weekly/weekly.service';
import { coreModule, FakeLlm } from './helpers';

const period = weekRangeOf('2026-11-09');
const start = period.start.getTime();
const event = (opportunity_id:string,action:string,ms:number,human = 1) =>
  ({ opportunity_id, action, at_ms:start + ms, human });

test('推荐、复制、打开、过期检查和自动写入均不算联系，未经推荐的孤立动作不计', () => {
  const progress = projectProgress([
    event('published','review',0,0),event('published','review',4,0),event('published','open',5),
    event('published','copy',6),event('published','verify',7,0),event('published','contacted',8,0),
    event('orphan','contacted',9),event('published','withdraw',10,0),
  ],period);
  expect(progress).toEqual({contacted:0,replied:0,demo:0,won:0});
});

test('按项目去重，跳到演示、成交不补推回复或其他阶段，刷新不重置人工状态', () => {
  const events = [
    event('one','review',-2,0),event('two','review',-1,0),
    event('one','contacted',0),event('two','contacted',1),event('one','contacted',2),event('one','review',3,0),
    event('one','demo',4),event('two','won',5),event('one','withdraw',6,0),
    event('one','won',period.end.getTime()-start),
  ];
  expect(projectProgress(events,period)).toEqual({contacted:2,replied:0,demo:1,won:1});
});

test('跨周撤销保留先前事件的时间。回到待联系再重开，只算重开后的真实确认', () => {
  const events = [event('a','review',-9,0),event('a','contacted',-8),event('a','replied',-7),
    event('a','contacted',10),event('a','skipped',12),event('a','contacted',14)];
  expect(projectProgress(events,weekRangeOf('2026-11-02'))).toEqual({contacted:1,replied:1,demo:0,won:0});
  expect(projectProgress(events,period)).toEqual({contacted:0,replied:0,demo:0,won:0});
  const opened = [...events,event('a','new',30),event('a','contacted',40),event('a','replied',50),event('a','demo',60),
    event('a','replied',70)];
  expect(projectProgress(opened,period)).toEqual({contacted:1,replied:1,demo:0,won:0});
  expect(confirmedProgress([{stage:'contacted',at:1},{stage:'replied',at:2},{stage:'contacted',at:3}]))
    .toEqual([{stage:'contacted',at:1}]);
  expect(projectProgress([...opened,event('a','contacted',80),event('a','new',90)],period))
    .toEqual({contacted:0,replied:0,demo:0,won:0});
});

test('档案有效性撤销不冒充新建联，先前的无效原因不再计入本周', () => {
  const entry = {lead_id:'legacy',actor:'reviewer',action:'status'};
  const outcome = conversionOf([
    {...entry,from_status:'已建联',to_status:'无效',invalid_reason:'非目标'},
    {...entry,from_status:'无效',to_status:'已建联'},
  ]);
  expect(outcome.total).toMatchObject({invalid:0,contact:0});
  expect(outcome.by_person).toEqual([]);
  expect(outcome.invalid_reasons).toEqual([]);
});

test('仅有项目人工跟进也能出周报，正文、Markdown 使用同一账本，本周后续操作不改动历史版本', async () => {
  const llm = new FakeLlm(() => ({ title:'雷达周报', headline:'按历史记录核查', markdown:'# 雷达周报\n\n本周有人跟进。',
    body_html:'<section class="wk-sec"><h2>本周关键进展</h2><p>'+'按当时保留的记录观察进度，不能据此推断采购意图。'.repeat(12)+'</p></section>' }));
  const mod = await coreModule('radar_test_weekly_progress',llm);
  const db = mod.get(ClickHouseService);
  const weekly = mod.get(WeeklyService);
  try {
    const project = (stage: string, ms:number, actor = 'owner@example.org') => ({
      opportunity_id:'registered',action:stage,at:new Date(start + ms),revision:'rev-'+ms,actor,
      source_id:'source',origin:'test:original',snapshot:'',lead_id:'historical',subject:'web:fixture.example.org',
    });
    await db.insert('outreach_events',[
      project('review',-100,'system'),project('contacted',-5),project('replied',0),
      project('demo',1),project('replied',2),project('review',3,'system'),project('won',4,'system'),
    ]);
    const d = await weekly.weekData(period);
    expect(d.project_progress.this_week).toEqual({contacted:0,replied:1,demo:0,won:0});
    expect(d.project_progress.last_week).toEqual({contacted:1,replied:0,demo:0,won:0});
    expect(d.conversion.this_week.contact).toBe(0);
    expect(WeeklyService.hasData(d)).toBe(true);
    expect(await weekly.build({weekStart:'2026-11-09'})).toMatchObject({version:1});
    expect(llm.calls[0].user).not.toContain('owner@example.org');
    const first = (await weekly.get('w-2026-11-09'))!;
    expect(first.body_html).toContain('<td>有回复</td><td class="wk-num">1</td><td>0</td>');
    expect(first.markdown).toContain('| 有回复 | 1 | 0 |');
    expect(first.markdown).toContain('| 已联系 | 0 | 1 |');
    expect(first.markdown).not.toContain('历史档案变化');
    await db.insert('outreach_events',[project('contacted',5)]);
    expect(await weekly.build({weekStart:'2026-11-09'})).toMatchObject({skipped:'exists'});
    expect(await weekly.get('w-2026-11-09',1)).toEqual(first);
    expect(llm.calls).toHaveLength(1);
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_weekly_progress');
    await mod.close();
  }
});
