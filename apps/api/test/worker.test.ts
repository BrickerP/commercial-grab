// API 与 worker 分成两个进程之后靠的几条约定：本机文件锁跨进程互斥、两个进程同时写策略不丢版本、
// 每次模型调用后就记账、worker 收到换版信号后不再认领排队任务并等手上的任务跑完。
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import { CoreModule } from '../src/app.module';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { FileLock } from '../src/common/file-lock';
import { StrategyService } from '../src/strategy/strategy.service';
import { TaskContext } from '../src/tasks/task-context';
import { TasksService } from '../src/tasks/tasks.service';
import { WorkerService } from '../src/tasks/worker.service';
import { coreModule } from './helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('本机文件锁', () => {
  let dir = '';
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'radar-lock-')); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test('同一个文件上的两把锁互斥，持锁的一方出错也会放锁', async () => {
    const file = join(dir, 'a.lock');
    const a = new FileLock(file), b = new FileLock(file);
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const first = a.run(async () => { order.push('a'); await held; order.push('a done'); });
    while (!order.length) await sleep(5);
    const second = b.run(async () => { order.push('b'); });
    await sleep(200);
    expect(order).toEqual(['a']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['a', 'a done', 'b']);
    await expect(a.run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(b.run(async () => 'ok')).resolves.toBe('ok');
  });

  test('别的进程持锁时等待，持锁的进程被杀后立即拿到', async () => {
    const file = join(dir, 'b.lock');
    const holder = spawn(process.execPath, ['-e',
      "const { DatabaseSync } = require('node:sqlite'); new DatabaseSync(process.argv[1]).exec('BEGIN IMMEDIATE'); console.log('held'); setInterval(() => {}, 1000);",
      file], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout!.on('data', (d) => { if (String(d).includes('held')) resolve(); });
        holder.on('exit', (code) => reject(new Error(`持锁进程提前退出：${code}`)));
      });
      let got = false;
      const waiting = new FileLock(file).run(async () => { got = true; });
      await sleep(300);
      expect(got).toBe(false);
      holder.kill('SIGKILL');
      await waiting;
      expect(got).toBe(true);
    } finally {
      holder.kill('SIGKILL');
    }
  });
});

describe('API 与 worker 共用一个库', () => {
  const name = 'radar_test_worker';
  let mod: TestingModule, other: TestingModule;
  beforeAll(async () => {
    mod = await coreModule(name);
    // 另一个进程：连同一个库，服务实例和进程内的锁都是自己的
    other = await Test.createTestingModule({ imports: [CoreModule] }).compile();
  });
  afterAll(async () => {
    await mod.get(ClickHouseService).command(`DROP DATABASE IF EXISTS ${name}`);
    await other.close();
    await mod.close();
  });

  test('两个进程同时改策略的不同键，后写的不覆盖先写的', async () => {
    const a = mod.get(StrategyService), b = other.get(StrategyService);
    const base = await a.get();
    const before = await a.currentVersion();
    await Promise.all([
      a.set('budget', { ...base.budget, monthly_cap_usd: 123 }, 'member'),
      b.set('prompts', { review: '自定义复盘提示词' }, 'system'),
    ]);
    const { version, strategy } = await a.pinned();
    expect(version).toBe(before + 2);
    expect(strategy.budget.monthly_cap_usd).toBe(123);
    expect(strategy.prompts.review).toBe('自定义复盘提示词');
    expect((await a.versions(2)).map((v) => v.created_by).sort()).toEqual(['member', 'system']);
  });

  test('每次模型调用后就写进 llm_calls；被打断的任务按明细补记到所属数据集', async () => {
    const tasks = mod.get(TasksService), ctx = mod.get(TaskContext), db = mod.get(ClickHouseService);
    const call = { model:'agent', tokens_in:12, cached_in:0, tokens_out:3, reasoning_out:0, cost_usd:0.007, ms:2, transport:'{}',
      task:'enrich', effort:'max', attempt:1, outcome:'ok' as const, prompt_sha:'test', warnings:'', error:'' };
    await tasks.run('label', 'test', {}, async (s) => {
      ctx.addCall(call);
      await s.checkpoint!();
      expect((await db.query(`SELECT seq FROM ${db.database}.llm_calls WHERE run_id='${s.runId}'`)).map((r) => r.seq)).toEqual([1]);
      return {};
    });
    const id = 'label-interrupted';
    const started = new Date(Date.now() - 10_000);
    await db.insert('tasks', [{ run_id: id, kind: 'label', status: 'running', trigger: 'schedule', input: '{}', output: '{}', error: '',
      started_at: started, finished_at: null, updated_at: started, cost_usd: 0, tokens_in: 0, tokens_out: 0 }]);
    await db.insert('llm_calls', [{ ...call, kind: 'label', run_id: id, seq: 1, dt: started.toISOString().slice(0, 10), ran_at: started }]);
    expect(await tasks.sweepInterrupted(new Date())).toBe(1);
    const bill = await db.query<{ dataset: string; cost_usd: number }>(`SELECT dataset, cost_usd FROM ${db.database}.usage FINAL WHERE run_id='${id}'`);
    expect(bill).toEqual([{ dataset: 'product_intel', cost_usd: expect.closeTo(0.007, 6) }]);
  });

  // 放最后：换版之后这个 worker 不再认领
  test('收到换版信号后不再认领排队的任务，等手上的任务跑完才放行', async () => {
    const tasks = mod.get(TasksService), worker = mod.get(WorkerService);
    expect(await worker.status()).toMatchObject({ version: '', beatAt: null, draining: false, stale: true });
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const running = tasks.run('label', 'test', {}, () => held);
    let drained = false;
    const drain = worker.drain().then(() => { drained = true; });
    await sleep(1500);
    expect(drained).toBe(false);
    expect(await worker.status()).toMatchObject({ draining: true, stale: false });
    const id = await tasks.submit('cluster', 'manual:test', {});
    await worker.claim();
    expect((await tasks.get(id))?.status).toBe('queued');
    release();
    await running;
    await drain;
    expect(drained).toBe(true);
  });
});
