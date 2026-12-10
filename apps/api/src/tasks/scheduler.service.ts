// 进程内定时任务。MEDO_RADAR_SCHEDULER=0 时不注册（见 app.module）。时刻按北京时间写（固定 UTC+8，没有夏令时）：
//   00:00 daily：采全部「每天 1 次」的源 → 打标 → 线索判定与复核 → 能力与政策变更建议
//   01:00 07:00 13:00 19:00 community：采「每天 4 轮」的源 → 打标 → 线索判定与复核
//   03:00 backup：ClickHouse 备份
//   08:00 morning：等 07:00 那轮社区跑完 → 补打标、补判定 → 话题归并与去重 → 卡片 → 产品建议，09:00 前跑完
//   09:00 digest：每日简报 → 质检 → 重算信源状态与额度
//   周一 09:00 weekly（每日简报之后）；周一 10:00 review
// 不按「到点那一分钟」触发，按最近一次该跑的时刻补跑（Mac 会休眠、关机，错过的整点不能就这么没了）：
// 每 20 秒醒一次，对每条流水线算出当天最近一次该跑的时刻，tasks 表里那之后没有它的记录就立刻跑。
// 只补当天，跨天不补；社区错过多轮只补最近一轮。先后依赖（digest 前要有当天的 morning、weekly 前要有当天的 digest）由流水线自己保证。
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { PipelineService } from './pipeline.service';
import { PIPELINES, bjDayStart, describePipelines, duePipelines, type PipelineName } from './schedule';
import { TasksService } from './tasks.service';

@Injectable()
export class SchedulerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('scheduler');
  private timer?: NodeJS.Timeout;
  /** 已经启动、还没结束的流水线：weekly 先等 digest 再写 tasks 记录，这段时间里不能被下一轮再启动一次。 */
  private readonly inflight = new Set<PipelineName>();
  private ticking = false;
  constructor(private readonly pipeline: PipelineService, private readonly tasks: TasksService) {}

  /**
   * 等所有模块初始化完（建表、把上个进程留下的「运行中」任务标成失败都在 main.ts 里做完）再开始。
   * 先补齐出厂名单（第一轮打标要用上），再立刻做一次补跑检查，之后每 20 秒一次。
   */
  async onApplicationBootstrap() {
    await this.pipeline.seedOnce().then((r) => this.log.log(`出厂名单 ${JSON.stringify(r).slice(0, 300)}`)).catch((e) => this.log.error(`出厂名单补齐失败: ${(e as Error).message}`));
    this.log.log(`定时任务已注册（北京时间）：${describePipelines()}`);
    void this.tick(new Date());
    this.timer = setInterval(() => void this.tick(new Date()), 20_000);
    this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  /** 启动该跑的流水线，不 await 它们；返回这一轮启动了哪些。上一轮的检查还没做完就跳过这一轮。 */
  async tick(now: Date): Promise<PipelineName[]> {
    if (this.ticking) return [];
    this.ticking = true;
    try {
      const runs = await this.tasks.runsSince(PIPELINES.map((p) => p.kind), bjDayStart(now));
      const fire = duePipelines(now, runs, (p) => this.inflight.has(p.name) || this.tasks.isRunning(p.kind));
      for (const name of fire) {
        this.inflight.add(name);
        this.pipeline.run(name, 'schedule')
          .then((r) => this.log.log(`${name} 完成 ${JSON.stringify(r.output).slice(0, 300)}`))
          .catch((e) => this.log.error(`${name} 失败: ${(e as Error).message}`))
          .finally(() => this.inflight.delete(name));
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
