// 进程内定时任务（替代 K8s CronJob）。线上单副本 Recreate，MEDO_RADAR_SCHEDULER=0 时不注册（见 app.module）。
// 不依赖 cron 库：每分钟醒一次，按 UTC 的「时:分」匹配。时间全是 UTC：
//   每小时 :07 跑 hourly；16:00（北京 00:00）跑 daily 采集；00:30（北京 08:30）出简报 + 复盘；
//   10:20 与 22:20 跑 Reddit（后一轮带评论，赶在早上的简报之前）。
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { PipelineService } from './pipeline.service';

export type Schedule = { name: string; hour: number | '*'; minute: number; run: () => Promise<unknown> };

/** 日志里的时刻表：从 schedules 生成，改了时刻不会和日志对不上。同名的并成一项，例如 reddit 10:20 22:20。 */
export function describeSchedules(list: Schedule[]): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const by = new Map<string, string[]>();
  for (const s of list) by.set(s.name, [...(by.get(s.name) ?? []), s.hour === '*' ? `每小时 :${pad(s.minute)}` : `${pad(s.hour)}:${pad(s.minute)}`]);
  return [...by].map(([n, t]) => `${n} ${t.join(' ')}`).join(' / ');
}

export function due(s: Schedule, now: Date): boolean {
  return now.getUTCMinutes() === s.minute && (s.hour === '*' || now.getUTCHours() === s.hour);
}

@Injectable()
export class SchedulerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('scheduler');
  private timer?: NodeJS.Timeout;
  private lastKey = '';
  readonly schedules: Schedule[];
  constructor(private readonly pipeline: PipelineService) {
    this.schedules = [
      { name: 'hourly', hour: '*', minute: 7, run: () => this.pipeline.hourly() },
      { name: 'daily', hour: 16, minute: 0, run: () => this.pipeline.daily() },
      { name: 'morning', hour: 0, minute: 30, run: () => this.pipeline.morning() },
      { name: 'reddit', hour: 10, minute: 20, run: () => this.pipeline.redditRun(false) },
      { name: 'reddit', hour: 22, minute: 20, run: () => this.pipeline.redditRun(true) },
    ];
  }

  /** 等所有模块初始化完（建表已执行）再开始。 */
  async onApplicationBootstrap() {
    // 先补齐出厂名单再开定时：第一轮打标要用上新名单。失败不挡启动，下次启动再试
    await this.pipeline.seedOnce().then((r) => this.log.log(`出厂名单 ${JSON.stringify(r).slice(0, 300)}`)).catch((e) => this.log.error(`出厂名单补齐失败: ${(e as Error).message}`));
    this.timer = setInterval(() => this.tick(new Date()), 20_000);
    this.timer.unref();
    this.log.log(`定时任务已注册（UTC）：${describeSchedules(this.schedules)}`);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  /** 同一分钟只触发一次；任务本身不 await，互相不阻塞（同类任务由 TasksService 的锁防并发）。 */
  tick(now: Date): string[] {
    const key = now.toISOString().slice(0, 16);
    if (key === this.lastKey) return [];
    this.lastKey = key;
    const fired: string[] = [];
    for (const s of this.schedules) {
      if (!due(s, now)) continue;
      fired.push(s.name);
      s.run().then((r) => this.log.log(`${s.name} 完成 ${JSON.stringify(r).slice(0, 300)}`)).catch((e) => this.log.error(`${s.name} 失败: ${(e as Error).message}`));
    }
    return fired;
  }
}
