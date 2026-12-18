// 定时任务（调度 v2）：只由 worker 入口启动（apps/api/src/worker.ts），MEDO_RADAR_SCHEDULER=0 时不启动。
// 时刻按北京时间写（固定 UTC+8，没有夏令时），只保留两类定时：
//   - 按信源类别的采集时刻：00:00 daily、01:00 / 07:00 / 13:00 / 19:00 community（每轮采完直接跑完整条链，不再有 08:00 morning）
//   - 固定发布与治理时刻：03:00 backup、09:00 digest（直接取库里已有内容，不等采集；失败每 15 分钟重试到 11:00）、周一 09:00 weekly、周日 22:00 review
// 补跑只认成功记录（status=done/ok）；失败按 15/30/60 分钟退避重试（最多 3 次）；被进程重启打断的立刻重跑。
import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { PipelineService } from './pipeline.service';
import { bjAt, bjDayStart } from './schedule';
import { OUTREACH_HISTORY_HOUR, PIPELINES_V2, duePipelinesV2, scheduledOutreachHistory, type PipelineV2Name } from './schedule-v2';
import { TasksService } from './tasks.service';

export function describePipelinesV2(): string {
  const wk = (d?: number) => (d === 0 ? '周日 ' : d === 1 ? '周一 ' : '');
  return PIPELINES_V2.map((p) => `${p.name} ${wk(p.weekday)}${p.hours.map((h) => `${String(h).padStart(2, '0')}:00`).join(' ')}`).join(' / ');
}

@Injectable()
export class SchedulerService implements OnModuleDestroy {
  private readonly log = new Logger('scheduler');
  private timer?: NodeJS.Timeout;
  private readonly inflight = new Set<PipelineV2Name>();
  private historyInflight = false;
  private ticking = false;
  private stopped = false;
  constructor(private readonly pipeline: PipelineService, private readonly tasks: TasksService, @Inject(APP_CONFIG) private readonly cfg: AppConfig) {}

  /** 先补出厂名单，再检查一次到期任务，之后每 30 秒检查一次。 */
  async start() {
    await this.pipeline.seedOnce().then((r) => this.log.log(`出厂名单 ${JSON.stringify(r).slice(0, 300)}`)).catch((e) => this.log.error(`出厂名单补齐失败: ${(e as Error).message}`));
    this.log.log(`定时任务已注册（北京时间，调度 v2）：${describePipelinesV2()}`);
    void this.tick(new Date());
    this.timer = setInterval(() => void this.tick(new Date()), 30_000);
    this.timer.unref();
  }
  /** worker 换版前调用：之后不再发起新的定时任务。 */
  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }
  /** 没有在检查到期，也没有由它发起、还没结束的任务。 */
  idle(): boolean { return !this.ticking && !this.inflight.size && !this.historyInflight; }
  onModuleDestroy() { this.stop(); }

  async tick(now: Date): Promise<PipelineV2Name[]> {
    if (this.ticking || this.stopped) return [];
    this.ticking = true;
    try {
      const runs = await this.tasks.runsSince(PIPELINES_V2.map((p) => p.kind), bjDayStart(now));
      const fire = duePipelinesV2(now, runs, (p) => this.inflight.has(p.name) || this.tasks.isRunning(p.kind));
      for (const name of fire) {
        this.inflight.add(name);
        this.pipeline.run(name, 'schedule')
          .then((r) => this.log.log(`${name} 完成 ${JSON.stringify(r.output).slice(0, 300)}`))
          .catch((e) => this.log.error(`${name} 失败: ${(e as Error).message}`))
          .finally(() => this.inflight.delete(name));
      }
      // 定时历史复核是显式启用的额外小批次：给常规流水线和任何人工 outreach 让路，同一时段只启动一次。
      if (this.cfg.MEDO_RADAR_OUTREACH_HISTORY_AUTO && !this.historyInflight && now.getTime() >= bjAt(now, OUTREACH_HISTORY_HOUR).getTime()) {
        const recent = await this.tasks.runsSince(['outreach'], bjAt(now, OUTREACH_HISTORY_HOUR));
        const busy = ['outreach', 'pipe_daily', 'pipe_community', 'backfill'].some((kind) => this.tasks.isRunning(kind));
        const plan = scheduledOutreachHistory(now, {
          enabled: this.cfg.MEDO_RADAR_OUTREACH_HISTORY_AUTO,
          days: this.cfg.MEDO_RADAR_OUTREACH_HISTORY_DAYS,
          limit: this.cfg.MEDO_RADAR_OUTREACH_HISTORY_LIMIT,
        }, recent, busy || this.historyInflight);
        if (plan) {
          this.historyInflight = true;
          this.pipeline.runScheduledHistory(plan)
            .then((r) => this.log.log(`outreach 定时历史复核完成 ${JSON.stringify(r.output).slice(0, 300)}`))
            .catch((e) => this.log.error(`outreach 定时历史复核失败: ${(e as Error).message}`))
            .finally(() => { this.historyInflight = false; });
        }
      }
      return fire;
    } catch (e) {
      this.log.error(`补跑检查失败: ${(e as Error).message}`);
      return [];
    } finally {
      this.ticking = false;
    }
  }
}
