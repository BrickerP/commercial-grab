// 测试基座：对着本地 Docker ClickHouse 建独立库，每个测试文件一个库名。LLM 用假实现，不出网。
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { z } from 'zod';
import { AppModule, CoreModule } from '../src/app.module';
import { MembersService } from '../src/auth/members.service';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import type { MonidApi, MonidRun } from '../src/collectors/monid-client';
import { APP_CONFIG, type AppConfig } from '../src/config/config';
import { LlmService, type LlmApi, type LlmOpts, type LlmResult } from '../src/llm/llm.service';
import { configureApp } from '../src/main';
import { TaskContext } from '../src/tasks/task-context';
import { WorkerService } from '../src/tasks/worker.service';
import { isTaskPending, type Source, type SourceType } from '@medo-radar/shared';
import type { StrategyService } from '../src/strategy/strategy.service';

/** 采集与信源状态测试用的固定信源（沿用 MeDo 时期的名字与 id），不依赖出厂名单 */
const fx = (id: string, type: SourceType, name: string, params: Record<string, string>, product: string, cap: number): Source =>
  ({ id, type, name, enabled: true, dataset: 'product_intel', params, product, cap, schedule: 'daily', track: '', language: '', note: '', added_by: 'test', added_at: '2026-09-17' });
export const FIXTURE_SOURCES: Source[] = [
  fx('x_search-001', 'x_search', 'X · MeDo 提及', { query: '(medo.dev OR "medo ai" OR miaoda OR @Medo_CodeFree) -lang:pt -lang:es -lang:in' }, 'medo', 0),
  fx('x_search-002', 'x_search', 'X · Lovable 提及', { query: '(lovable.dev OR "lovable ai" OR "lovable app" OR "lovable dev" OR @Lovable)' }, 'lovable', 60),
  fx('x_search-003', 'x_search', 'X · Bolt 提及', { query: '(bolt.new OR @boltdotnew)' }, 'bolt', 60),
  fx('x_search-004', 'x_search', 'X · Replit 提及', { query: '(replit.com OR "replit agent" OR "replit ai")' }, 'replit', 60),
  fx('x_search-005', 'x_search', 'X · Cursor 提及', { query: '(cursor.com OR "cursor ai" OR "cursor agent")' }, 'cursor', 60),
  fx('x_account-012', 'x_account', 'X 官号 @Medo_CodeFree', { handle: 'Medo_CodeFree' }, 'medo', 20),
  fx('x_account-015', 'x_account', 'X 官号 @v0', { handle: 'v0' }, 'v0', 20),
  fx('reddit_subreddit-023', 'reddit_subreddit', 'r/lovable', { subreddit: 'lovable' }, 'lovable', 25),
  fx('reddit_subreddit-025', 'reddit_subreddit', 'r/boltnewbuilders', { subreddit: 'boltnewbuilders' }, 'bolt', 25),
  fx('x_blogger-op7418', 'x_account', 'X 博主 @op7418（歸藏）', { handle: 'op7418', kind: 'blogger', display: '歸藏', group: '中文博主' }, '', 15),
  fx('reddit_keyword-041', 'reddit_keyword', 'Reddit 关键词 medo.dev', { keyword: 'medo.dev' }, 'medo', 10),
  fx('hn_query-049', 'hn_query', 'HN · lovable', { query: 'lovable' }, 'lovable', 50),
  fx('changelog-063', 'changelog', 'lovable.dev/changelog', { url: 'https://lovable.dev/changelog' }, 'lovable', 10),
  fx('feed-087', 'feed', 'dev.to/feed/tag/nocode', { url: 'https://dev.to/feed/tag/nocode' }, '', 20),
  fx('feed-089', 'feed', 'dev.to/feed/tag/lowcode', { url: 'https://dev.to/feed/tag/lowcode' }, '', 20),
  fx('feed-090', 'feed', 'latent.space/feed', { url: 'https://www.latent.space/feed' }, '', 20),
];
/** 有限预算：出厂预算是 -1（不限），测闸门的用例按这组值测 */
export const LIMITED_BUDGET = { monthly_cap_usd: 45, competitor_stop_usd: 40, glasser_daily_usd: 1, leads_monthly_usd: 30, leads_daily_usd: 1, product_suggestions_monthly_usd: -1, product_suggestions_daily_usd: -1 };
/** 把固定信源加进策略；budget 为真时预算改成 LIMITED_BUDGET */
export async function seedFixtures(strategy: StrategyService, budget = true): Promise<void> {
  const cur = await strategy.get();
  await strategy.setMany({ sources: [...cur.sources, ...FIXTURE_SOURCES], ...(budget ? { budget: { ...cur.budget, ...LIMITED_BUDGET } } : {}) }, 'test', '测试用固定信源');
}

/** setTestEnv 配的首个管理员，密码 pw；apiApp 建库后按它建号。 */
export const ADMIN = 'admin@example.com';

export function setTestEnv(dbName: string, extra: Record<string, string> = {}) {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    MEDO_CH_HOST: process.env.MEDO_CH_HOST || '127.0.0.1', MEDO_CH_PORT: process.env.MEDO_CH_PORT || '18123',
    MEDO_CH_USER: process.env.MEDO_CH_USER || 'xm', MEDO_CH_PASS: process.env.MEDO_CH_PASS || 'xmpass', MEDO_CH_SECURE: '0',
    MEDO_RADAR_DB_DATABASE: dbName, MEDO_RADAR_ADMIN_USER: ADMIN, MEDO_RADAR_ADMIN_PASSWORD: 'pw', MEDO_RADAR_SESSION_SECRET: 's3', MEDO_RADAR_SCHEDULER: '0', MEDO_RADAR_AUTO_DDL: '0', MEDO_RADAR_LLM_API_KEY: 'test-key',
    ...extra,
  });
}

/** 假 LLM：按 system 提示词里的关键字或 handler 决定返回什么。 */
export class FakeLlm implements LlmApi {
  calls: { system: string; user: string; opts: LlmOpts }[] = [];
  ctx?: TaskContext;
  price = { in_per_1m: 0.15, out_per_1m: 0.6, cache_in_per_1m: 0.003 };
  /** 每次调用报的模型费。 */
  callCost = 0.00005;
  cost(tokensIn: number, tokensOut: number, cachedIn = 0): number {
    const cached = Math.min(Math.max(cachedIn, 0), tokensIn);
    const usd = ((tokensIn - cached) * this.price.in_per_1m + cached * this.price.cache_in_per_1m + tokensOut * this.price.out_per_1m) / 1e6;
    return Math.round(usd * 1e5) / 1e5;
  }
  constructor(public handler: (system: string, user: string) => unknown) {}
  async object<T>(schema: z.ZodType<T>, system: string, user: string, opts: LlmOpts = {}): Promise<LlmResult<T>> {
    this.calls.push({ system, user, opts });
    const usage = { model: 'fake', tokens_in: 100, cached_in: 0, tokens_out: 50, reasoning_out: 0, cost_usd: this.callCost, ms: 1, transport: '{}' };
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

export async function apiApp(dbName: string, llm?: FakeLlm, env: Record<string, string> = {}): Promise<INestApplication> {
  setTestEnv(dbName, env);
  const b = Test.createTestingModule({ imports: [AppModule] });
  if (llm) b.overrideProvider(LlmService).useValue(llm);
  const mod = await b.compile();
  if (llm) llm.ctx = mod.get(TaskContext);
  const app = configureApp(mod.createNestApplication<NestExpressApplication>(), mod.get<AppConfig>(APP_CONFIG));
  await app.init();
  const db = app.get(ClickHouseService);
  await db.command(`DROP DATABASE IF EXISTS ${dbName}`);
  await db.applyDdl();
  await app.get(MembersService).ensureFirstAdmin();
  return app;
}

/** 测试里没有 worker 进程：替它认领一轮排队的任务。认领后任务在后台跑。 */
export const claimQueued = (app: INestApplication) => app.get(WorkerService).claim();

export type TaskRecord = { run_id: string; kind: string; status: string; trigger: string; error: string; tokens_in: number; output: Record<string, unknown> };
/** 等网页提交的任务结束：每轮先认领排队的任务，再读任务记录。 */
export async function waitForTask(app: INestApplication, cookie: string, runId: string): Promise<TaskRecord> {
  for (let i = 0; i < 600; i++) {
    await claimQueued(app);
    const t = (await request(app.getHttpServer()).get(`/api/admin/tasks/${runId}`).set('Cookie', cookie)).body;
    if (t.status && !isTaskPending(t.status)) return { ...t, output: typeof t.output === 'string' ? JSON.parse(t.output) : t.output };
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('任务没结束');
}

/** 登录拿会话 cookie（「radar_session=…」）。 */
export async function login(app: INestApplication, user = ADMIN, password = 'pw'): Promise<string> {
  const r = await request(app.getHttpServer()).post('/api/admin/login').send({ user, password });
  if (r.status !== 200) throw new Error(`登录失败 ${r.status}: ${JSON.stringify(r.body)}`);
  return String(r.headers['set-cookie'][0]).split(';')[0];
}
/** 管理员加一个成员并以他登录。 */
export async function memberCookie(app: INestApplication, adminCookie: string, email: string, role: 'admin' | 'sales' | 'product', password = 'member-pass'): Promise<string> {
  const r = await request(app.getHttpServer()).post('/api/admin/members').set('Cookie', adminCookie).send({ email, role, password });
  if (r.status !== 200) throw new Error(`加成员失败 ${r.status}: ${JSON.stringify(r.body)}`);
  return login(app, email, password);
}

/** 假 Monid：按「服务商 + 端点」交给 handler 决定返回什么；handler 抛错或返回 { http } 模拟失败。 */
export class FakeMonid implements MonidApi {
  calls: { provider: string; endpoint: string; input: Record<string, unknown> }[] = [];
  constructor(public handler: (provider: string, endpoint: string, input: Record<string, unknown>) => unknown, public price = 0.0005) {}
  async run(provider: string, endpoint: string, input: Record<string, unknown>): Promise<MonidRun> {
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
