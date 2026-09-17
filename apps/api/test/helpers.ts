// 测试基座：对着本地 Docker ClickHouse（compose.test.yaml）建独立库，每个测试文件一个库名。
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { CoreModule } from '../src/app.module';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';

export function setTestEnv(dbName: string, extra: Record<string, string> = {}) {
  Object.assign(process.env, {
    MEDO_CH_HOST: process.env.MEDO_CH_HOST || '127.0.0.1', MEDO_CH_PORT: process.env.MEDO_CH_PORT || '18123',
    MEDO_CH_USER: process.env.MEDO_CH_USER || 'xm', MEDO_CH_PASS: process.env.MEDO_CH_PASS || 'xmpass', MEDO_CH_SECURE: '0',
    MEDO_RADAR_DB_DATABASE: dbName, MEDO_RADAR_INTERNAL_TOKEN: 't-internal', MEDO_RADAR_ADMIN_PASSWORD: 'pw', MEDO_RADAR_SESSION_SECRET: 's3',
    ...extra,
  });
}

export async function coreModule(dbName: string) {
  setTestEnv(dbName);
  const mod = await Test.createTestingModule({ imports: [CoreModule] }).compile();
  const db = mod.get(ClickHouseService);
  await db.command(`DROP DATABASE IF EXISTS ${dbName}`);
  await db.applyDdl();
  return mod;
}
