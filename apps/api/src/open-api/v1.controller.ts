// 对外 API：/v1/*。鉴权、限流与调用日志在 ApiAuthGuard，错误统一 RFC 9457 problem+json。
// 接口只读；SQL 走单独的只读数据库账号。字段与口径说明见 /v1/docs 与 /v1/openapi.json。
import { Body, Controller, Get, Header, HttpCode, Inject, Param, Post, Query, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import { DATASETS, SqlQuerySchema, type SqlQuery } from '@medo-radar/shared';
import type { Response } from 'express';
import { ZodPipe } from '../http/zod.pipe';
import { ApiAuthGuard, Dataset, Scope, type V1Request } from './auth.guard';
import { API_DISPLAY_NAME, docsHtml, openApiSpec } from './spec';
import { APP_CONFIG, type AppConfig } from '../config/config';
import * as P from './params';
import { ApiProblem, ProblemFilter } from './problem';
import { SQL_HIDDEN_COLUMNS, SQL_TABLES, SqlService } from './sql.service';
import { V1Service, slugOr400 } from './v1.service';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { PurseService } from '../sources/purse.service';

const rows = (res: Response, n: number) => { res.locals.rows = n; };

/** 现有的 /v1 接口都是产品情报这个数据集的；以后开放的数据集用自己的路由前缀和控制器。 */
const OPEN_DATASETS = DATASETS.filter((d) => d.open).map(({ id, name, description }) => ({ id, name, description }));

@Controller('v1')
@Dataset('product_intel')
@UseGuards(ApiAuthGuard)
@UseFilters(ProblemFilter)
export class V1Controller {
  constructor(private readonly v1: V1Service, private readonly sql: SqlService, private readonly db: ClickHouseService, private readonly purse: PurseService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig) {}

  @Get() @Scope('public')
  index() {
    return { name: API_DISPLAY_NAME, version: '1', docs: '/v1/docs', openapi: '/v1/openapi.json', datasets: OPEN_DATASETS.map((d) => d.id) };
  }
  @Get('openapi.json') @Scope('public')
  spec() { return openApiSpec(this.cfg.MEDO_RADAR_PUBLIC_API_URL); }
  @Get('docs') @Scope('public') @Header('Content-Type', 'text/html; charset=utf-8') @Header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:")
  docs() { return docsHtml(this.cfg.MEDO_RADAR_PUBLIC_API_URL); }

  /** 我是谁：调用方名称、权限、限额（匿名时 anonymous = true）。 */
  @Get('me') @Dataset(null)
  me(@Req() req: V1Request) {
    const c = req.apiClient;
    return c ? { anonymous: false, key_id: c.key_id, name: c.name, scopes: c.scopes, datasets: c.datasets, rate_per_min: c.rate_per_min, sql_per_min: c.sql_per_min } : { anonymous: true, scopes: ['read'] };
  }
  @Get('datasets') @Dataset(null)
  datasets() { return { data: OPEN_DATASETS }; }
  @Get('status')
  status() { return this.v1.status(); }
  /** 各数据集的预算状态（花费、闸门、是否已停）。花费不对匿名开放：办公网也要带 Key。开发机上的如流预算提醒读它。 */
  @Get('budget') @Dataset(null)
  budget(@Req() req: V1Request) {
    if (!req.apiClient) throw new ApiProblem(401, 'key_required', '预算状态要带 API Key');
    return this.purse.status();
  }

  @Get('items')
  async items(@Query() q: P.Q, @Res({ passthrough: true }) res: Response) {
    const out = await this.v1.items(this.filter(q), P.limit(q, 50), P.str(q, 'cursor', 500), P.bool(q, 'stats') ?? false, P.bool(q, 'full_text') ?? false);
    rows(res, (out.data as unknown[]).length);
    return out;
  }
  @Get('items/changes')
  async changes(@Query() q: P.Q, @Res({ passthrough: true }) res: Response) {
    const out = await this.v1.changes(P.str(q, 'cursor', 500), P.str(q, 'since', 40), P.limit(q, 200), P.bool(q, 'useful'), P.bool(q, 'full_text') ?? false);
    rows(res, out.data.length);
    return out;
  }
  @Get('items/:platform/:external_id')
  async item(@Param('platform') platform: string, @Param('external_id') id: string, @Res({ passthrough: true }) res: Response) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(platform) || !id || id.length > 200) throw new ApiProblem(400, 'invalid_param', 'platform 或 external_id 格式不对');
    const out = await this.v1.oneItem(platform, id);
    rows(res, 1);
    return out;
  }

  @Get('topics')
  async topics(@Query() q: P.Q, @Res({ passthrough: true }) res: Response) {
    const product = P.str(q, 'product', 80);
    const out = await this.v1.topicRank({ days: P.days(q), product: product && slugOr400(product), kind: P.signal(q, 'kind'), track: P.track(q), words: P.words(q),
      sort: P.oneOf(q, 'sort', ['n', 'people', 'growth'] as const), limit: P.limit(q, 20), ids: P.ids(q, 'ids') });
    rows(res, out.data.length);
    return out;
  }
  @Get('topics/:id')
  async topic(@Param('id') id: string, @Query() q: P.Q, @Res({ passthrough: true }) res: Response) {
    const product = P.str(q, 'product', 80);
    const has = P.str(q, 'days', 10) !== undefined;
    const out = await this.v1.topic(id, { product: product && slugOr400(product), role: P.role(q), days: has ? P.days(q) : undefined, limit: P.limit(q, 20) });
    rows(res, out.items.length);
    return out;
  }

  @Get('products')
  async products(@Res({ passthrough: true }) res: Response) { const out = await this.v1.products(); rows(res, out.data.length); return out; }
  @Get('products/:slug/summary')
  productSummary(@Param('slug') slug: string, @Query() q: P.Q) { return this.v1.productSummary(slug, P.days(q, 30), P.limit(q, 8, 100)); }
  @Get('overview')
  overview(@Query() q: P.Q) { return this.v1.overview(P.days(q), P.track(q)); }
  @Get('sources')
  async sources(@Res({ passthrough: true }) res: Response) { const out = await this.v1.sources(); rows(res, out.data.length); return out; }

  @Get('reports')
  async reports(@Query() q: P.Q, @Res({ passthrough: true }) res: Response) {
    const out = await this.v1.reports(P.oneOf(q, 'type', ['daily', 'weekly'] as const) ?? 'daily', P.limit(q, 7, 60), P.str(q, 'day', 10));
    rows(res, out.data.length);
    return out;
  }
  @Get('weekly')
  async weeklyList(@Query() q: P.Q, @Res({ passthrough: true }) res: Response) { const out = await this.v1.weeklyList(P.limit(q, 20, 100)); rows(res, out.data.length); return out; }
  @Get('weekly/:doc_id')
  weekly(@Param('doc_id') id: string) {
    if (!/^[ws]-\d{4}-\d{2}-\d{2}$/.test(id)) throw new ApiProblem(400, 'invalid_param', 'doc_id 形如 w-2026-11-26（周报）或 s-2026-11-30（汇总）');
    return this.v1.weeklyGet(id);
  }

  /** SQL 能查的表和列（与只读账号的授权一致）。 */
  @Get('schema') @Scope('sql')
  async schema(@Res({ passthrough: true }) res: Response) {
    const cols = await this.db.query<Row>(`SELECT table, name, type, comment FROM system.columns WHERE database = '${this.db.database}' AND table IN (${SQL_TABLES.map((t) => `'${t}'`).join(',')}) ORDER BY table, position`);
    const visible = cols.filter((c) => !SQL_HIDDEN_COLUMNS[String(c.table)]?.includes(String(c.name)));
    rows(res, visible.length);
    return { tables: SQL_TABLES, macros: { '{items}': '原文 + 最新标签（含人工改动）+ 话题归属 + 赛道，一条内容一行，列与 /v1/items 一致', '{topics}': '每个话题的最新版本，total_* 为全部时间累计' },
      columns: visible.map((c) => ({ table: String(c.table), name: String(c.name), type: String(c.type), comment: String(c.comment ?? '') })) };
  }
  @Post('sql') @Scope('sql') @HttpCode(200)
  async runSql(@Body(new ZodPipe(SqlQuerySchema)) body: SqlQuery, @Res({ passthrough: true }) res: Response) {
    const out = await this.sql.run(body.query, body.max_rows);
    rows(res, out.rows.length);
    return out;
  }

  private filter(q: P.Q) {
    const product = P.str(q, 'product', 80);
    const brand = P.str(q, 'brand', 80);
    return { product: product && slugOr400(product), brand: brand && slugOr400(brand), signal: P.signal(q), role: P.role(q), track: P.track(q), platform: P.platform(q),
      source_id: P.str(q, 'source_id', 120), topic_id: P.str(q, 'topic_id', 40), useful: P.bool(q, 'useful'), words: P.words(q), match: P.oneOf(q, 'match', ['any', 'all'] as const),
      in: P.oneOf(q, 'in', ['summary', 'all'] as const), days: P.days(q), since: P.str(q, 'since', 40), until: P.str(q, 'until', 40) };
  }
}
