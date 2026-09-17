// /api/* 网页读接口，办公网内网可达即可读。
import { Controller, Get, Query } from '@nestjs/common';
import { PROMPT_VERSION, SIGNAL_TYPES } from '@medo-radar/shared';
import { AnalyticsService, type Range } from '../analytics/analytics.service';
import { BrandsService } from '../brands/brands.service';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { StoreService } from '../mentions/store.service';

export function rangeOf(days: number, start?: string, end?: string): Range {
  if (start && end) return { start: new Date(start + 'T00:00:00Z'), end: new Date(new Date(end + 'T00:00:00Z').getTime() + 86400_000) };
  const e = new Date(Date.now() + 3600_000);
  return { start: new Date(e.getTime() - days * 86400_000), end: e };
}
const num = (v: unknown, d: number) => { const n = Number(v); return Number.isFinite(n) && v !== '' && v !== undefined ? n : d; };
const bool = (v: unknown, d: boolean) => (v === undefined || v === '' ? d : !['0', 'false', 'no'].includes(String(v).toLowerCase()));

@Controller('api')
export class PublicController {
  constructor(private readonly db: ClickHouseService, private readonly analytics: AnalyticsService, private readonly brands: BrandsService, private readonly store: StoreService) {}

  @Get('health')
  health() { return { status: 'ok', ts: new Date().toISOString().replace('Z', ''), db: 'clickhouse' }; }

  @Get('overview')
  overview(@Query() q: Record<string, string>) {
    return this.analytics.overview(rangeOf(num(q.days, 7), q.start, q.end), q.brand ?? '');
  }

  @Get('mentions')
  async mentions(@Query() q: Record<string, string>) {
    return { items: await this.analytics.mentionsQuery(rangeOf(num(q.days, 7), q.start, q.end), {
      brand: q.brand, platform: q.platform, signal_type: q.signal_type, q: q.q, relevant_only: bool(q.relevant_only, true),
      order: q.order ?? 'published_at', kind: q.kind, limit: Math.min(200, num(q.limit, 50)), offset: num(q.offset, 0) }) };
  }

  @Get('demands')
  async demands(@Query() q: Record<string, string>) {
    return { items: await this.analytics.demandsList(q.status ?? '', q.signal_type ?? '', Math.min(500, num(q.limit, 100))) };
  }

  @Get('reports')
  async reports(@Query() q: Record<string, string>) {
    const d = this.db.database;
    const where = q.report_type === 'daily' || q.report_type === 'weekly' ? `WHERE report_type = '${q.report_type}'` : '';
    const rows = await this.db.query(`SELECT report_type, period_start, period_end, summary_md, stats, ku_doc_url, built_last AS built_at FROM (
        SELECT report_type, period_start, argMax(period_end, built_at) AS period_end, argMax(summary_md, built_at) AS summary_md,
               argMax(stats, built_at) AS stats, argMax(ku_doc_url, built_at) AS ku_doc_url, max(built_at) AS built_last
        FROM ${d}.reports ${where} GROUP BY report_type, period_start) ORDER BY period_start DESC LIMIT ${Math.trunc(num(q.limit, 30))}`);
    return { items: rows };
  }

  @Get('usage')
  async usage(@Query('month') month?: string) {
    const u = await this.analytics.usageSummary(month || undefined);
    const b = await this.brands.budget();
    u.budget = b;
    u.competitors_stopped = (await this.store.monthSpend()) >= Number(b.competitor_stop_usd);
    return u;
  }

  @Get('config')
  async config() {
    return { brands: await this.brands.brands(false), budget: await this.brands.budget(), industry_subreddits: await this.brands.industrySubreddits(),
      prompt_version: PROMPT_VERSION, signal_types: SIGNAL_TYPES };
  }
}
