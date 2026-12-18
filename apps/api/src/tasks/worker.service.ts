// worker 进程的认领循环与心跳：每 3 秒认领网页排进队列的任务，每 30 秒把版本和状态写进 state（scope worker）。
// 收到换版信号后不再认领，定时任务照常跑；本进程没有任务在跑、调度器也没有在发起任务时停掉调度器，交给入口退出，
// 由 launchd 按新版本拉起。API 进程只用 status() 读心跳给任务页。
import { INTERNAL_TASK_KINDS, TASK_KINDS, WORKER_STALE_MS, type WorkerStatus } from '@medo-radar/shared';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { releaseVersion } from '../common/release';
import { StoreService } from '../mentions/store.service';
import { PipelineService } from './pipeline.service';
import { SchedulerService } from './scheduler.service';
import { TaskBusyError, TasksService, type QueuedTask } from './tasks.service';

/** 本版本认识的任务种类。新版本 API 排进来的新种类留在队列里，等新版本的 worker 执行。 */
const KNOWN = new Set<string>([...TASK_KINDS, ...INTERNAL_TASK_KINDS]);
const CLAIM_MS = 3_000;
const BEAT_MS = 30_000;
const DRAIN_CHECK_MS = 1_000;

type Beat = { version: string; startedAt: string; beatAt: string; draining: boolean };

@Injectable()
export class WorkerService implements OnModuleDestroy {
  private readonly log = new Logger('worker');
  private readonly version = releaseVersion();
  private readonly startedAt = new Date().toISOString();
  private readonly timers: NodeJS.Timeout[] = [];
  private claiming = false;
  private draining = false;
  private readonly waiters: (() => void)[] = [];
  constructor(private readonly tasks: TasksService, private readonly pipeline: PipelineService, private readonly store: StoreService,
    private readonly scheduler: SchedulerService) {}

  /** 开始认领排队任务并写心跳。定时器不 unref：worker 进程没有 HTTP 端口，靠它们保持运行。 */
  start(): void {
    this.timers.push(setInterval(() => void this.claim(), CLAIM_MS), setInterval(() => void this.beat(), BEAT_MS));
    void this.beat();
    void this.claim();
  }

  /** 认领一轮：按提交顺序，跳过本版本不认识的种类和本进程正在跑的种类。 */
  async claim(): Promise<void> {
    if (this.claiming || this.draining) return;
    this.claiming = true;
    try {
      for (const t of await this.tasks.queued()) {
        if (this.draining) break;
        if (!KNOWN.has(t.kind) || this.tasks.isRunning(t.kind)) continue;
        await this.begin(t);
      }
    } catch (e) {
      this.log.error(`读取排队任务失败: ${(e as Error).message}`);
    } finally {
      this.claiming = false;
      this.check();
    }
  }

  private async begin(t: QueuedTask): Promise<void> {
    try {
      await this.pipeline.runQueued(t);
    } catch (e) {
      // 同类任务刚被定时任务占上：留在队列里，下一轮再认领
      if (e instanceof TaskBusyError) return;
      const msg = `${(e as Error).name}: ${(e as Error).message}`;
      this.log.warn(`排队任务 ${t.run_id} 没有执行: ${msg.slice(0, 300)}`);
      await this.tasks.reject(t, msg).catch((err) => this.log.error(`排队任务 ${t.run_id} 记失败没写进去: ${(err as Error).message}`));
    }
  }

  /**
   * 收到换版信号：不再认领排队任务，定时任务照常跑，先写一次心跳让任务页显示在等换版。
   * 本进程没有任务、调度器也空闲时 resolve，之后不会再发起任务。
   */
  async drain(): Promise<void> {
    if (!this.draining) {
      this.draining = true;
      this.log.log('收到换版信号：不再认领排队任务，手上的任务跑完后退出');
      this.timers.push(setInterval(() => this.check(), DRAIN_CHECK_MS));
      await this.beat();
    }
    return new Promise((resolve) => { this.waiters.push(resolve); this.check(); });
  }

  /** 同一轮事件里判定空闲并停掉调度器，判定之后不会再有新任务开始。 */
  private check(): void {
    if (!this.draining || this.claiming || !this.tasks.idle() || !this.scheduler.idle()) return;
    this.scheduler.stop();
    for (const resolve of this.waiters.splice(0)) resolve();
  }

  private async beat(): Promise<void> {
    const value: Beat = { version: this.version, startedAt: this.startedAt, beatAt: new Date().toISOString(), draining: this.draining };
    await this.store.setState('worker', 'status', value).catch((e) => this.log.warn(`心跳没写进去: ${(e as Error).message}`));
  }

  /** 任务页显示的 worker 状态。apiVersion 是调用方（API 进程）自己的版本。 */
  async status(): Promise<WorkerStatus> {
    const b = await this.store.getState<Beat | null>('worker', 'status', null);
    const beatAt = b?.beatAt ?? null;
    return { version: b?.version ?? '', apiVersion: this.version, startedAt: b?.startedAt ?? null, beatAt, draining: Boolean(b?.draining),
      stale: !beatAt || Date.now() - Date.parse(beatAt) > WORKER_STALE_MS };
  }

  onModuleDestroy() {
    for (const t of this.timers.splice(0)) clearInterval(t);
  }
}
