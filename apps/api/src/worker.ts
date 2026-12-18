// worker 进程入口（launchd 作业 com.wizstar.radar.worker）：调度并执行全部任务，认领网页排进队列的任务，不开 HTTP 端口。
// 收到 SIGHUP 后不再认领排队任务，定时任务照常跑；手上没有任务时退出，由 launchd 按 app 链接指向的版本重新拉起。
// 被强杀、崩溃或断电时，下次启动把还标着「运行中」的任务记为被打断，调度器重跑这一轮。
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { CoreModule } from './app.module';
import { APP_CONFIG, type AppConfig } from './config/config';
import { SchedulerService } from './tasks/scheduler.service';
import { TasksService } from './tasks/tasks.service';
import { WorkerService } from './tasks/worker.service';

// 先装信号处理：启动过程中收到的换版信号也要记住。Node 对 SIGHUP 的默认动作是直接退出，会打断任务。
let hup = false;
let onHup = () => { hup = true; };
process.on('SIGHUP', () => onHup());

async function bootstrap() {
  const startedAt = new Date();
  // 不调 enableShutdownHooks：Nest 默认会把 SIGHUP 也当成关闭信号
  const app = await NestFactory.createApplicationContext(CoreModule, { logger: ['error', 'warn', 'log'] });
  const cfg = app.get<AppConfig>(APP_CONFIG);
  const interrupted = await app.get(TasksService).sweepInterrupted(startedAt).catch((e) => { console.warn(`sweep interrupted tasks failed: ${(e as Error).message}`); return 0; });
  if (interrupted) console.log(`marked ${interrupted} interrupted task(s) as failed`);
  const worker = app.get(WorkerService);
  if (!hup) {
    worker.start();
    if (cfg.MEDO_RADAR_SCHEDULER) await app.get(SchedulerService).start();
    console.log(`medo-radar worker started${cfg.MEDO_RADAR_SCHEDULER ? '' : ' (scheduler off)'}`);
  }
  let exiting = false;
  onHup = () => {
    if (exiting) return;
    exiting = true;
    worker.drain().then(() => app.close()).then(() => {
      console.log('worker idle, exiting for the new release');
      process.exit(0);
    }, (e) => {
      console.error(`worker exit failed: ${(e as Error).message}`);
      process.exit(1);
    });
  };
  if (hup) onHup();
}
if (require.main === module) bootstrap();
