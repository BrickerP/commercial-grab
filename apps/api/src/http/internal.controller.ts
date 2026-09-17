// /api/internal/* 给数字员工工作流用，Header X-Internal-Token。
import { BadRequestException, Body, Controller, Get, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { LabelsInSchema, ReportInSchema } from '@medo-radar/shared';
import { AnalyticsService } from '../analytics/analytics.service';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { LabelingService, PROMPT_VERSION, parseLabels } from '../labeling/labeling.service';
import { StoreService } from '../mentions/store.service';
import { label, type Label } from '../mentions/types';
import { PushService } from '../notify/push.service';
import { InternalTokenGuard } from './guards';
import { ZodPipe } from './zod.pipe';

@Controller('api/internal') @UseGuards(InternalTokenGuard)
export class InternalController {
  constructor(private readonly db: ClickHouseService, private readonly store: StoreService, private readonly labeling: LabelingService, private readonly analytics: AnalyticsService, private readonly push: PushService) {}

  @Get('unlabeled')
  async unlabeled(@Query('limit') limit?: string) {
    const rows = await this.labeling.unlabeledForModel(Math.min(200, Number(limit) || 40));
    return { items: rows.map((r) => ({ ...r, id: `${r.platform}:${r.external_id}` })), prompt_version: PROMPT_VERSION };
  }

  @Get('prompt')
  prompt(@Query('version') version?: string) {
    const v = version || PROMPT_VERSION;
    try { return { version: v, system: this.labeling.promptText(v) }; } catch { throw new BadRequestException('unknown prompt version'); }
  }

  @Post('labels') @HttpCode(200)
  async labels(@Body(new ZodPipe(LabelsInSchema)) body: { model: string; prompt_version: string; raw?: string; labels?: Record<string, unknown>[]; ids?: string[] }) {
    let labels: Label[] = [];
    if (body.raw !== undefined) {
      const rows = (body.ids ?? []).filter((i) => i.includes(':')).map((i) => { const [p, x] = [i.slice(0, i.indexOf(':')), i.slice(i.indexOf(':') + 1)]; return { platform: p, external_id: x }; });
      labels = parseLabels(body.raw, rows, body.model, body.prompt_version);
    } else {
      for (const it of body.labels ?? []) {
        const pid = String(it.id ?? '');
        if (!pid.includes(':')) continue;
        const [p, x] = [pid.slice(0, pid.indexOf(':')), pid.slice(pid.indexOf(':') + 1)];
        const allowed = ['relevant', 'confidence', 'brand', 'sentiment', 'signal_type', 'direction', 'impact', 'module', 'summary_zh', 'pain_point', 'has_comparison'];
        labels.push(label({ platform: p, external_id: x, model: body.model, prompt_version: body.prompt_version, ...Object.fromEntries(Object.entries(it).filter(([k]) => allowed.includes(k))) } as any));
      }
    }
    return { written: await this.store.upsertLabels(labels) };
  }

  @Get('report-input')
  reportInput(@Query('report_type') reportType = 'daily', @Query('day') day?: string) {
    return this.analytics.reportInput(reportType, day ? new Date(day + 'T00:00:00Z') : new Date());
  }

  @Post('reports') @HttpCode(200)
  async reports(@Body(new ZodPipe(ReportInSchema)) body: { report_type: string; period_start: string; period_end: string; summary_md: string; stats: Record<string, unknown>; ku_doc_url: string; sent: boolean }) {
    await this.db.insert('reports', [{ report_type: body.report_type, period_start: body.period_start, period_end: body.period_end, summary_md: body.summary_md,
      stats: JSON.stringify(body.stats), ku_doc_url: body.ku_doc_url, sent_at: body.sent ? new Date() : null, built_at: new Date() }]);
    if (body.report_type === 'daily') await this.analytics.rebuildDemands();
    return { ok: true };
  }

  @Get('push-candidates')
  async pushCandidates(@Query('hours') hours?: string) { return { items: await this.push.candidates(Number(hours) || 1) }; }
}
