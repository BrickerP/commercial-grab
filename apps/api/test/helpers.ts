// 测试基座：对着本地 Docker ClickHouse 建独立库，每个测试文件一个库名。LLM 用假实现，不出网。
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import type { z } from 'zod';
import { AppModule, CoreModule } from '../src/app.module';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { LlmService, type LlmApi, type LlmResult } from '../src/llm/llm.service';
import { TaskContext } from '../src/tasks/task-context';

export function setTestEnv(dbName: string, extra: Record<string, string> = {}) {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    MEDO_CH_HOST: process.env.MEDO_CH_HOST || '127.0.0.1', MEDO_CH_PORT: process.env.MEDO_CH_PORT || '18123',
    MEDO_CH_USER: process.env.MEDO_CH_USER || 'xm', MEDO_CH_PASS: process.env.MEDO_CH_PASS || 'xmpass', MEDO_CH_SECURE: '0',
    MEDO_RADAR_DB_DATABASE: dbName, MEDO_RADAR_ADMIN_PASSWORD: 'pw', MEDO_RADAR_SESSION_SECRET: 's3', MEDO_RADAR_SCHEDULER: '0', MEDO_RADAR_AUTO_DDL: '0', MEDO_RADAR_LLM_API_KEY: 'test-key',
    ...extra,
  });
}

/** 假 LLM：按 system 提示词里的关键字或 handler 决定返回什么。 */
export class FakeLlm implements LlmApi {
  calls: { system: string; user: string }[] = [];
  ctx?: TaskContext;
  price = { in_per_1m: 0.15, out_per_1m: 0.6 };
  cost(tokensIn: number, tokensOut: number): number { return Math.round(((tokensIn * this.price.in_per_1m + tokensOut * this.price.out_per_1m) / 1e6) * 1e5) / 1e5; }
  constructor(public handler: (system: string, user: string) => unknown) {}
  async object<T>(schema: z.ZodType<T>, system: string, user: string): Promise<LlmResult<T>> {
    this.calls.push({ system, user });
    const usage = { model: 'fake', tokens_in: 100, tokens_out: 50, cost_usd: 0.00005, ms: 1 };
    this.ctx?.addLlm(usage, 'fake');
    return { value: schema.parse(this.handler(system, user)), usage };
  }
}

export async function coreModule(dbName: string, llm?: FakeLlm) {
  setTestEnv(dbName);
  const b = Test.createTestingModule({ imports: [CoreModule] });
  if (llm) b.overrideProvider(LlmService).useValue(llm);
  const mod = await b.compile();
  if (llm) llm.ctx = mod.get(TaskContext);
  const db = mod.get(ClickHouseService);
  await db.command(`DROP DATABASE IF EXISTS ${dbName}`);
  await db.applyDdl();
  return mod;
}

export async function apiApp(dbName: string, llm?: FakeLlm): Promise<INestApplication> {
  setTestEnv(dbName);
  const b = Test.createTestingModule({ imports: [AppModule] });
  if (llm) b.overrideProvider(LlmService).useValue(llm);
  const mod = await b.compile();
  if (llm) llm.ctx = mod.get(TaskContext);
  const app = mod.createNestApplication();
  app.use(cookieParser());
  await app.init();
  const db = app.get(ClickHouseService);
  await db.command(`DROP DATABASE IF EXISTS ${dbName}`);
  await db.applyDdl();
  return app;
}
