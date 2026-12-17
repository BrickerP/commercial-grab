// 定时历史复核：默认关闭、授权边界显式、临期优先、不与任何 outreach 并发，且沿用原任务和执行链。
import type { AppConfig } from '../src/config/config';
import { loadConfig } from '../src/config/config';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { IntelJobsService } from '../src/intel/intel-jobs.service';
import { mention, mentionRow } from '../src/mentions/types';
import type { TaskRun } from '../src/tasks/schedule';
import { PIPELINES_V2, scheduledOutreachHistory, type OutreachHistoryBatch } from '../src/tasks/schedule-v2';
import { PipelineService } from '../src/tasks/pipeline.service';
import { SchedulerService } from '../src/tasks/scheduler.service';
import { TasksService } from '../src/tasks/tasks.service';
import { coreModule, FakeLlm } from './helpers';

const bj = (s: string) => new Date(`${s.replace(' ', 'T')}:00+08:00`);
const ago = (days: number) => new Date(Date.now() - 86400_000 * days);
const cfg = { enabled: true, days: 30, limit: 20 };
const run = (kind: string, started: string, status = 'done'): TaskRun => ({ run_id: `${kind}-${started}`, kind, status, error: '', started_at: bj(started) });

test('定时历史复核必须显式启用并写明授权天数、条数，非法范围在加载配置时失败', () => {
  expect(loadConfig({}).MEDO_RADAR_OUTREACH_HISTORY_AUTO).toBe(false);
  expect(() => loadConfig({ MEDO_RADAR_OUTREACH_HISTORY_AUTO: '1' })).toThrow('必须显式设置');
  expect(() => loadConfig({ MEDO_RADAR_OUTREACH_HISTORY_AUTO: '1', MEDO_RADAR_OUTREACH_HISTORY_DAYS: '31', MEDO_RADAR_OUTREACH_HISTORY_LIMIT: '10' })).toThrow('1 至 30');
  expect(() => loadConfig({ MEDO_RADAR_OUTREACH_HISTORY_AUTO: '1', MEDO_RADAR_OUTREACH_HISTORY_DAYS: '30', MEDO_RADAR_OUTREACH_HISTORY_LIMIT: '501' })).toThrow('1 至 500');
  const enabled = loadConfig({ MEDO_RADAR_OUTREACH_HISTORY_AUTO: 'true', MEDO_RADAR_OUTREACH_HISTORY_DAYS: '30', MEDO_RADAR_OUTREACH_HISTORY_LIMIT: '20' });
  expect(enabled).toMatchObject({ MEDO_RADAR_OUTREACH_HISTORY_AUTO: true, MEDO_RADAR_OUTREACH_HISTORY_DAYS: 30, MEDO_RADAR_OUTREACH_HISTORY_LIMIT: 20 });
});

test('到期只在每天 04:00 后给出一个临期优先的显式批次；关闭、忙或当天已有任何 outreach 记录都不启动', () => {
  const now = bj('2026-12-14 04:00');
  expect(scheduledOutreachHistory(now, { ...cfg, enabled: false }, [], false)).toBeNull();
  expect(scheduledOutreachHistory(now, { ...cfg, days: null }, [], false)).toBeNull();
  expect(scheduledOutreachHistory(now, { ...cfg, limit: null }, [], false)).toBeNull();
  expect(scheduledOutreachHistory(bj('2026-12-14 03:59'), cfg, [], false)).toBeNull();
  expect(scheduledOutreachHistory(now, cfg, [], true)).toBeNull();
  expect(scheduledOutreachHistory(now, cfg, [], false)).toEqual({ scope: 'history', days: 30, limit: 20, order: 'expiry' });
  // 04:00 后的任何 outreach（含手动、增量、失败或正在跑）都让定时历史批次当天让路，避免重复付费请求。
  for (const status of ['running', 'done', 'failed']) {
    expect(scheduledOutreachHistory(bj('2026-12-14 05:00'), cfg, [run('outreach', '2026-12-14 04:00', status)], false)).toBeNull();
  }
  expect(scheduledOutreachHistory(bj('2026-12-14 04:10'), cfg, [run('outreach', '2026-12-14 03:59')], false)).not.toBeNull();
  expect(scheduledOutreachHistory(bj('2026-12-15 04:00'), cfg, [run('outreach', '2026-12-14 04:00')], false)).not.toBeNull();
});

test('调度器只在配置开启且没有人工或常规调查占用时提交历史批次', async () => {
  const done = PIPELINES_V2.map((p) => ({ ...run(p.kind, '2026-12-14 03:00'), run_id: 'pipe-' + p.name }));
  const make = (enabled: boolean, busyKind = '') => {
    const pipeline = { run: jest.fn(async () => ({ run_id: 'x', output: {} })), runScheduledHistory: jest.fn(async (_plan: OutreachHistoryBatch) => ({ run_id: 'history', output: {} })) };
    const tasks = { runsSince: jest.fn(async (kinds: string[]) => kinds.includes('outreach') ? [] : done), isRunning: jest.fn((kind: string) => kind === busyKind) };
    const config = { MEDO_RADAR_OUTREACH_HISTORY_AUTO: enabled, MEDO_RADAR_OUTREACH_HISTORY_DAYS: 30, MEDO_RADAR_OUTREACH_HISTORY_LIMIT: 20 } as unknown as AppConfig;
    return { pipeline, tasks, scheduler: new SchedulerService(pipeline as unknown as PipelineService, tasks as unknown as TasksService, config) };
  };
  const on = make(true);
  await on.scheduler.tick(bj('2026-12-14 04:10'));
  expect(on.pipeline.runScheduledHistory).toHaveBeenCalledTimes(1);
  expect(on.pipeline.runScheduledHistory).toHaveBeenCalledWith({ scope: 'history', days: 30, limit: 20, order: 'expiry' });
  const off = make(false);
  await off.scheduler.tick(bj('2026-12-14 04:10'));
  expect(off.pipeline.runScheduledHistory).not.toHaveBeenCalled();
  for (const kind of ['outreach', 'pipe_daily', 'pipe_community', 'backfill']) {
    const busy = make(true, kind);
    await busy.scheduler.tick(bj('2026-12-14 04:10'));
    expect(busy.pipeline.runScheduledHistory).not.toHaveBeenCalled();
  }
});

test('定时历史批次进入真实 outreach 执行链：显式范围、临期优先，已完成项下一批不再付费', async () => {
  const name = 'radar_test_history_schedule', read: string[] = [];
  const llm = new FakeLlm((_system, raw) => {
    const input = JSON.parse(raw);
    if (!Array.isArray(input)) throw new Error('不应触发额外模型动作');
    for (const item of input) read.push(item.text);
    return { items: input.map((item) => ({ id: item.id, kind: 'exclude', reason: '已核实为无关项目' })) };
  });
  const mod = await coreModule(name, llm);
  const db = mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    const job = (id: string, days: number) => mention({ platform: 'jobs', external_id: id, source_id: 'board-a', source_run: 'incoming', title: 'Open position', kind: '招聘',
      text: 'Editing work to check for ' + id, url: 'https://example.org/jobs/' + id, published_at: ago(days) });
    const rows = [job('late', 2), job('mid', 6), job('expiring', 12)];
    await db.insert('mentions', rows.map((m) => ({ ...mentionRow(m), fetched_at: ago(1) })));
    const pipe = mod.get(PipelineService), tasks = mod.get(TasksService);
    const plan: OutreachHistoryBatch = { scope: 'history', days: 30, limit: 1, order: 'expiry' };
    await expect(pipe.runScheduledHistory({ ...plan, order: 'priority' } as unknown as OutreachHistoryBatch)).rejects.toThrow('临期优先');
    const first = await pipe.runScheduledHistory(plan);
    expect(first.output).toMatchObject({ scope: 'history', selected: 1, screened: 1, incomplete: 0, outsideBatch: 2,
      history: { pending: 3, windowPending: 3, selected: 1, screened: 1, remaining: 2, windowRemaining: 2 } });
    expect(read).toEqual([expect.stringMatching(/expiring$/)]);
    const saved = await tasks.get(first.run_id);
    expect(saved).toMatchObject({ kind: 'outreach', trigger: 'schedule:history', status: 'done' });
    expect(JSON.parse(saved!.input)).toEqual(plan);
    const second = await pipe.runScheduledHistory(plan);
    expect(second.output).toMatchObject({ scope: 'history', selected: 1, screened: 1, incomplete: 0, outsideBatch: 1 });
    expect(read).toEqual([expect.stringMatching(/expiring$/), expect.stringMatching(/mid$/)]);
  } finally {
    await db.command('DROP DATABASE IF EXISTS ' + name);
    await mod.close();
  }
});
