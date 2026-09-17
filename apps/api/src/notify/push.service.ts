// 把新判定为相关的 MeDo 提及推到如流通知群（每小时，紧跟打标之后）。去重靠 state.pushed；没配如流时只返回候选。
import { Inject, Injectable } from '@nestjs/common';
import { AnalyticsService } from '../analytics/analytics.service';
import type { Row } from '../clickhouse/clickhouse.service';
import { chDateTime } from '../common/util';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { StoreService } from '../mentions/store.service';
import { formatMentionMd, InfoflowService } from './infoflow.service';

@Injectable()
export class PushService {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig, private readonly store: StoreService, private readonly analytics: AnalyticsService, private readonly infoflow: InfoflowService) {}

  async candidates(hours = 1, limit = 50): Promise<Row[]> {
    const since = new Date(Date.now() - hours * 3600_000);
    return this.store.db.query(`
      SELECT m.platform AS platform, m.external_id AS external_id, m.author AS author, m.url AS url, m.published_at AS published_at,
             v.sentiment AS sentiment, v.signal_type AS signal_type, v.impact AS impact, v.summary_zh AS summary_zh
      FROM ${this.store.d}.mentions AS m INNER JOIN ${this.analytics.labeledViewSql()} AS v ON v.platform = m.platform AND v.external_id = m.external_id
      WHERE v.relevant = 1 AND v.brand = 'medo' AND v.judged_at >= '${chDateTime(since)}'
      ORDER BY v.impact DESC LIMIT ${Math.trunc(limit)}`);
  }

  async pushRecent(hours = 1): Promise<Record<string, unknown>> {
    const rows: Row[] = [];
    for (const r of await this.candidates(hours)) if (!(await this.store.getState('pushed', `${r.platform}:${r.external_id}`, null))) rows.push(r);
    if (!rows.length) return { candidates: 0, sent: 0 };
    if (!this.infoflow.enabled() || !this.cfg.MEDO_INFOFLOW_GROUP_ID) return { candidates: rows.length, sent: 0, reason: 'infoflow not configured' };
    let md = `**MeDo 雷达 · 新提及 ${rows.length} 条**\n\n` + rows.slice(0, 10).map(formatMentionMd).join('\n\n---\n\n');
    if (rows.length > 10) md += `\n\n…还有 ${rows.length - 10} 条，见网页实时流`;
    const resp = await this.infoflow.sendMarkdown(this.cfg.MEDO_INFOFLOW_GROUP_ID, md);
    for (const r of rows) await this.store.setState('pushed', `${r.platform}:${r.external_id}`, { at: new Date().toISOString() });
    return { candidates: rows.length, sent: rows.length, resp };
  }
}
