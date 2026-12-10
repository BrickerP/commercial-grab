import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module';
import { MembersService } from './auth/members.service';
import { ClickHouseService } from './clickhouse/clickhouse.service';
import { APP_CONFIG, type AppConfig } from './config/config';
import { TasksService } from './tasks/tasks.service';

/** HTTP 中间件与 Express 设置；测试用同一份。 */
export function configureApp(app: NestExpressApplication, cfg: AppConfig): NestExpressApplication {
  app.use(cookieParser());
  app.set('trust proxy', cfg.MEDO_RADAR_TRUST_PROXY ? 1 : false);
  app.disable('x-powered-by');
  app.use((_req: unknown, res: { setHeader: (k: string, v: string) => void }, next: () => void) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });
  return app;
}

export async function createApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: process.env.NODE_ENV === 'test' ? ['error'] : ['error', 'warn', 'log'] });
  configureApp(app, app.get<AppConfig>(APP_CONFIG));
  app.enableShutdownHooks();
  return app;
}

async function bootstrap() {
  const startedAt = new Date();
  const app = await createApp();
  const cfg = app.get<AppConfig>(APP_CONFIG);
  if (cfg.MEDO_RADAR_AUTO_DDL) {
    // DDL 全部幂等（CREATE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS），每次启动跑一遍，发版不需要人工执行迁移
    const applied = await app.get(ClickHouseService).applyDdl();
    console.log(`ddl applied: ${applied.length} statements`);
  }
  const admin = await app.get(MembersService).ensureFirstAdmin();
  if (admin) console.log(`first admin created: ${admin}`);
  const interrupted = await app.get(TasksService).sweepInterrupted(startedAt).catch((e) => { console.warn(`sweep interrupted tasks failed: ${(e as Error).message}`); return 0; });
  if (interrupted) console.log(`marked ${interrupted} interrupted task(s) as failed`);
  await app.listen(cfg.PORT, cfg.MEDO_RADAR_HOST);
  console.log(`medo-radar api listening on ${cfg.MEDO_RADAR_HOST}:${cfg.PORT}`);
}
if (require.main === module) bootstrap();
