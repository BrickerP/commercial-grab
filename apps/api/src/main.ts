import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module';
import { MembersService } from './auth/members.service';
import { ClickHouseService } from './clickhouse/clickhouse.service';
import { APP_CONFIG, type AppConfig } from './config/config';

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

/** 网页与接口进程（launchd 作业 com.wizstar.radar.api）。任务由 worker 进程执行（apps/api/src/worker.ts），这里只写排队记录。 */
async function bootstrap() {
  const app = await createApp();
  const cfg = app.get<AppConfig>(APP_CONFIG);
  if (cfg.MEDO_RADAR_AUTO_DDL) {
    // DDL 全部幂等（CREATE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS），每次启动跑一遍，发版不需要人工执行迁移。
    // 发版先重启 API，新 DDL 在 worker 换到新版本之前执行
    const applied = await app.get(ClickHouseService).applyDdl();
    console.log(`ddl applied: ${applied.length} statements`);
  }
  const admin = await app.get(MembersService).ensureFirstAdmin();
  if (admin) console.log(`first admin created: ${admin}`);
  await app.listen(cfg.PORT, cfg.MEDO_RADAR_HOST);
  console.log(`medo-radar api listening on ${cfg.MEDO_RADAR_HOST}:${cfg.PORT}`);
}
if (require.main === module) bootstrap();
