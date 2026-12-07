// 测试基座：对着本地 Docker ClickHouse 建独立库，每个测试文件一个库名。LLM 用假实现，不出网。
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import type { z } from 'zod';
import { AppModule, CoreModule } from '../src/app.module';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import type { GlasserApi, GlasserRun } from '../src/collectors/glasser';
import { LlmService, type LlmApi, type LlmOpts, type LlmResult } from '../src/llm/llm.service';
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
  calls: { system: string; user: string; opts: LlmOpts }[] = [];
  ctx?: TaskContext;
  price = { in_per_1m: 0.15, out_per_1m: 0.6, cache_in_per_1m: 0.003 };
  /** 每次调用报的模型费；设成 0 模拟订阅制（不按量收费）的模型。 */
  callCost = 0.00005;
  cost(tokensIn: number, tokensOut: number, cachedIn = 0): number {
    const cached = Math.min(Math.max(cachedIn, 0), tokensIn);
    const usd = ((tokensIn - cached) * this.price.in_per_1m + cached * this.price.cache_in_per_1m + tokensOut * this.price.out_per_1m) / 1e6;
    return Math.round(usd * 1e5) / 1e5;
  }
  constructor(public handler: (system: string, user: string) => unknown) {}
  async object<T>(schema: z.ZodType<T>, system: string, user: string, opts: LlmOpts = {}): Promise<LlmResult<T>> {
    this.calls.push({ system, user, opts });
    const usage = { model: 'fake', tokens_in: 100, cached_in: 0, tokens_out: 50, reasoning_out: 0, cost_usd: this.callCost, ms: 1 };
    this.ctx?.addCall({ ...usage, task: opts.task ?? 'fake', effort: opts.thinking ?? 'off', attempt: 1, outcome: 'ok', prompt_sha: 'faketest', warnings: '', error: '' });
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

/** 假 Glasser：按「服务商 + 端点」交给 handler 决定返回什么；handler 抛错或返回 { http } 模拟失败。 */
export class FakeGlasser implements GlasserApi {
  calls: { provider: string; endpoint: string; input: Record<string, unknown> }[] = [];
  constructor(public handler: (provider: string, endpoint: string, input: Record<string, unknown>) => unknown, public price = 0.0005) {}
  async run(provider: string, endpoint: string, input: Record<string, unknown>): Promise<GlasserRun> {
    this.calls.push({ provider, endpoint, input });
    const out = this.handler(provider, endpoint, input) as { http?: number; charge?: number } | null;
    if (out && typeof out === 'object' && 'http' in out && typeof out.http === 'number') {
      return { id: `run${this.calls.length}`, provider, endpoint, status: 'COMPLETED', output: null, http: out.http, charge: out.charge ?? 0, error: 'provider error' };
    }
    return { id: `run${this.calls.length}`, provider, endpoint, status: 'COMPLETED', output: out, http: 200, charge: this.price, error: '' };
  }
}
/** AnyAPI 的外层包装 */
export const anyapi = (data: Record<string, unknown>) => ({ items: 1, output: { data, found: true }, provider: 'AnyAPI' });
