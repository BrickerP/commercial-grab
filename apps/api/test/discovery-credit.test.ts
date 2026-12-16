import { DiscoveryPolicy, SearchSpec, type SearchPath } from '@medo-radar/shared';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { GlasserService } from '../src/collectors/glasser';
import { DiscoveryService } from '../src/discovery/discovery.service';
import { learnFromReceipts, type LearningDecision } from '../src/discovery/learning';
import { advance, pathKey } from '../src/discovery/paths';
import type { PageReceipt } from '../src/discovery/requests.service';
import { StoreService } from '../src/mentions/store.service';
import { StrategyService } from '../src/strategy/strategy.service';
import { TasksService } from '../src/tasks/tasks.service';
import { coreModule, FakeGlasser, FakeLlm } from './helpers';

const day = '2026-12-11';
const policy = DiscoveryPolicy.parse({ channels:['x_groups','x_community','linkedin_groups','linkedin','reddit'],
  dailyCalls:8, dailyUsd:0.1, exploratoryCalls:5 });
function route(channel: SearchPath['channel'], parent = '', target = ''): SearchPath {
  const query = SearchSpec.parse({ channel, parent, target, term:'monthly revisions', language:'en', market:'US',
    sort:'new', days:7, pages:1, question:'核对公开的业务变化', stop:'尚无实际变化' });
  return { ...query, id:pathKey(query), status:'trial', misses:1, successes:0, next:day, reason:'' };
}
function receipt(path: string, overrides: Partial<PageReceipt> = {}): PageReceipt {
  return { id:day + ':' + path, path, run:'provider-run', rank:1, issued:true, version:4, day, type:'trial',
    amount:0.0003, status:'charged', outcome:'ok', received:1, admitted:1, added:1, missingDate:0,
    oldest:'', lower:'', upper:day+'T04:00:00Z', receivedAt:day+'T04:02:00Z', origins:['a'],
    freshOrigins:['a'], hints:[], cursor:'', truncated:false, ...overrides };
}
function decision(sourceId: string, overrides: Partial<LearningDecision> = {}): LearningDecision {
  return { day, scope:'incremental', sourceId, subject:'web:public.example', entity:'web:public.example', checked:true,
    confirmed:true, cross:true, corroborated:true, status:'qualified', result:'已核实', attempt:'check',
    origin:'a', opportunities:['project'], ...overrides };
}

test.each(['x_groups','linkedin_groups'] as const)('%s 目录首次命中待验证，重复命中降频，真实衍生试抓只奖励原始目录一次', (channel) => {
  const directory = route(channel);
  const child = channel === 'x_groups' ? route('x_community',directory.id,'1234567') : route('linkedin','linkedin_groups:1234567');
  const paths = new Map([directory,child].map((p) => [p.id,p]));
  const first = receipt(directory.id,{ version:3, upper:day+'T02:00:00Z', receivedAt:day+'T02:10:00Z',
    origins:[], freshOrigins:[], added:0, admitted:0, hints:[{ name:'Public directory', channel, id:'1234567', url:'' }] });
  const repeat = { ...first, day:'2026-12-12', id:'another-request' };
  const post = receipt(child.id);
  const assess = (source = post, judged = decision(child.id), credited = new Set<string>()) =>
    learnFromReceipts(paths,[repeat,first,source].map((page) => ({ page, pendingOrigins:[] })),[judged,judged],credited);
  const result = assess();
  expect(result.measure([first])).toMatchObject({ newDirectoryHints:1, subjects:0, deliveredSubjects:0 });
  expect(result.measure([repeat]).newDirectoryHints).toBe(0);
  const empty = { issued:1, hits:1, fresh:0, subjects:0, reason:'目录', failed:false };
  const held = advance(directory,{ ...empty, newDirectoryHints:1 },day,policy);
  expect(held).toMatchObject({ misses:1, successes:0 });
  expect(advance(held,empty,repeat.day,policy)).toMatchObject({ misses:2, status:'cooldown' });
  expect(result.contributions).toEqual([{ kind:'directory', path:directory.id, trial:day+':'+directory.id,
    hint:channel+':1234567', trigger:first.id, request:post.id, attempt:'check' }]);
  expect(assess(post,decision(child.id),new Set([day+':'+directory.id])).contributions).toEqual([]);
  for (const patch of [{ run:'' }, { issued:false }, { type:'inquiry' as const }, { version:3 }, { freshOrigins:[] },
    { upper:first.receivedAt! }, { outcome:'unavailable' as const }]) {
    expect(assess({ ...post,...patch }).contributions).toEqual([]);
  }
  for (const patch of [{ subject:'post:a' }, { confirmed:false }, { checked:false }, { sourceId:directory.id },
    { followup:true }, { scope:'origin' }, { scope:'history' }, { scope:'backfill' }]) {
    expect(assess(post,decision(child.id,patch)).contributions).toEqual([]);
  }
});

test('迟到贡献只认首入待判原文，匿名项目可阅读，核实缺口只按程序事实和原文去重', () => {
  const p = route('reddit');
  const ids = ['a','b','c','d','e'];
  const page = receipt(p.id,{ origins:ids, freshOrigins:ids, added:ids.length });
  const decisions = [
    decision(p.id), decision(p.id,{ origin:'b' }), decision(p.id,{ origin:'c', subject:'post:c' }),
    decision(p.id,{ origin:'d', confirmed:false, opportunities:[], result:'没有核实到联系入口', missingContactRoute:false,
      unverifiedOriginal:true }),
    decision(p.id,{ origin:'e', confirmed:false, opportunities:[], result:'没有核实到联系入口' }),
  ];
  const learning = (pendingOrigins: string[]) => learnFromReceipts(new Map([[p.id,p]]),[{ page,pendingOrigins }],
    [...decisions,...decisions],new Set());
  expect(learning(['c','d','e']).contributions).toEqual([]);
  const report = learning([]);
  expect(report.measure([page])).toMatchObject({ read:new Set(ids), subjects:1,
    deliveredSubjects:1, unverifiedOriginals:1, missingContactRoutes:1 });
  expect(learning(['a','b']).contributions).toEqual([{ kind:'delayed', trial:day+':'+p.id, path:p.id, request:page.id, attempt:'check' }]);
  const asleep = { ...p, status:'paused' as const, last:day, next:'2026-12-29', misses:5 };
  expect(advance(asleep,{ contribution:'delayed', reason:'首入已核实' },'2026-12-15',policy))
    .toMatchObject({ status:'paused', last:day, next:'2026-12-16', successes:1, misses:5 });
});

test('跨日复盘使用自动回执和断点补判，跳过人工与回填，重启后不重记请求、费用或调度贡献', async () => {
  const model = new FakeLlm(() => ({ paths:[] }));
  const mod = await coreModule('radar_test_delayed_learning',model);
  const db = mod.get(ClickHouseService);
  try {
    const service = mod.get(DiscoveryService), journal = mod.get(StoreService), strategy = mod.get(StrategyService);
    const tasks = mod.get(TasksService), provider = new FakeGlasser(() => ({}));
    mod.get(GlasserService).override = provider;
    const p = route('reddit'), page = receipt(p.id);
    await strategy.set('discovery',policy,'admin');
    const version = await strategy.publishPaths(await strategy.currentVersion(),[p],day);
    await tasks.run('discovery_search','schedule',{ day },async ({ runId }) => {
      await journal.setState('discovery_intent',page.id,{ task:runId, source:p.id, type:'trial' });
      await journal.setState('discovery_page',page.id,{ ...page, version });
      await journal.setState('discovery_trial',day+':'+p.id,{ day, version, path:p.id, pages:[page.id], hits:1, fresh:1, stage:'ok', error:'' });
    });
    const record = async (at: string, trigger: string, scope = 'incremental') =>
      tasks.run('outreach',trigger,{ day:at },async ({ runId }) => {
        await journal.setState('discovery_decision',runId,{ ...decision(p.id,{ day:at, scope, attempt:runId }), runId });
      });
    const review = async (at: string, recovery = '') => {
      const pinned = await strategy.pinned();
      const end = at+'T05:00:00Z';
      await journal.setState('discovery_window',at,{ day:at, paths:pinned.strategy.paths, version:pinned.version, policy, end, task:'plan' });
      await journal.setState('discovery_searched',at,{ day:at });
      return service.review('review',new Date(end),recovery);
    };
    await record(day,'manual:staff');
    await record(day,'schedule','backfill');
    await journal.setState('discovery_incomplete','unfinished',{ day, ids:['a'] });
    await journal.setState('discovery_contract_block',day+':block',{ code:'billing' });
    expect(await review(day,'unfinished')).toMatchObject({ contributions:[], requests:1, amount:page.amount });
    const audit = await service.audit(day);
    expect(audit.contractBlocks).toEqual([{ code:'billing' }]);
    expect(audit.paths).toMatchObject([{ score:{ pending:1, subjects:0, fresh:1 } }]);
    expect(JSON.parse(model.calls[0].user).outcomes[0]).toMatchObject({ read:0, pending:1, deliveredSubjects:0 });
    expect(model.calls[0].user).not.toContain('public.example');
    // 日复盘后的社区轮做完判断。下一次复盘中间隔了两天。
    await record(day,'schedule');
    const laterDay = '2026-12-14';
    expect(await review(laterDay)).toMatchObject({ requests:0, amount:0,
      contributions:[{ kind:'delayed', trial:day+':'+p.id, request:page.id }] });
    expect((await strategy.get()).paths).toMatchObject([{ successes:1, last:day }]);
    expect(await service.review('retry',new Date(laterDay+'T08:00:00Z'))).toMatchObject({ replay:true });
    await record(laterDay,'observation');
    expect(await review('2026-12-15')).toMatchObject({ contributions:[], requests:0, amount:0 });
    expect((await strategy.get()).paths).toMatchObject([{ successes:1, last:day }]);
    expect((await service.audit(day)).paths).toEqual(audit.paths);
    expect(provider.calls).toEqual([]);
  } finally {
    await db.command('DROP DATABASE IF EXISTS radar_test_delayed_learning');
    await mod.close();
  }
});
