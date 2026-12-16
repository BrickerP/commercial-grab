// 原始提及账本：从 mentions、决定与未完成断点汇总每个平台的全漏斗数量，不调用模型也不改业务数据。
import { Injectable } from '@nestjs/common';
import type { RawLedgerReport } from '@medo-radar/shared';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { LeadStore } from '../leads/lead.store';
import { unavailableSql } from '../leads/outreach.rules';
import { candidateEvidence, DISCOVERY_ERROR_SCOPE, SCOPE, sourceMaterial } from '../leads/outreach.service';
import { buildRawLedger, type RawLedgerMentionRow, type RawLedgerRecord } from './raw-ledger.logic';

type StateRow = { key: string; value: string };

@Injectable()
export class RawLedgerService {
  constructor(private readonly db: ClickHouseService, private readonly leads: LeadStore) {}

  async report(now: Date = new Date()): Promise<RawLedgerReport> {
    const d = this.db.database;
    const [mentions, decisions, incomplete, errors, accounts, evidence] = await Promise.all([
      this.db.query<RawLedgerMentionRow>(`SELECT platform, external_id, source_id, source_run, keyword, community, kind, title,
          substringUTF8(text, 1, 3000) AS text, url, author, lang, published_at, fetched_at,
          (${unavailableSql(d)}) AS unavailable
        FROM ${d}.mentions FINAL`),
      this.db.query<StateRow>(`SELECT key, value FROM ${d}.state FINAL WHERE scope = '${SCOPE}'`),
      this.db.query<StateRow>(`SELECT key, value FROM ${d}.state FINAL WHERE scope = 'discovery_incomplete'`),
      this.db.query<StateRow>(`SELECT key, value FROM ${d}.state FINAL WHERE scope = '${DISCOVERY_ERROR_SCOPE}'`),
      this.leads.leads(),
      this.leads.evidenceRows('1', 100000),
    ]);
    const statusByOrigin = new Map<string, string>();
    for (const decision of decisions) {
      try {
        const parsed = JSON.parse(decision.value) as { status?: unknown } | null;
        if (parsed && typeof parsed.status === 'string') statusByOrigin.set(decision.key, parsed.status);
      } catch { /* 坏记录不当作终局，仍留在待处理里方便核对。 */ }
    }
    const rejectedOrigins = new Set<string>();
    for (const item of incomplete) {
      try {
        const parsed = JSON.parse(item.value) as { step?: unknown; rejected?: unknown } | null;
        if (parsed?.step !== 'outreach' || !Array.isArray(parsed.rejected)) continue;
        for (const origin of parsed.rejected) if (typeof origin === 'string') rejectedOrigins.add(origin);
      } catch { /* 未完成断点只用于补充技术失败证据，坏值不阻断主账本。 */ }
    }
    const erroredOrigins = new Set<string>();
    for (const item of errors) {
      try {
        const parsed = JSON.parse(item.value) as { errorKind?: unknown; cleared?: unknown } | null;
        if (!parsed || typeof parsed !== 'object' || parsed.cleared === true || typeof parsed.errorKind !== 'string') continue;
        erroredOrigins.add(item.key);
      } catch { /* 损坏的失败记录不猜测错误类型，不阻断主账本。 */ }
    }
    const gates = candidateEvidence(accounts, evidence);
    const records: RawLedgerRecord[] = mentions.map((row) => {
      const material = sourceMaterial(row);
      const origin = material.origin;
      return {
        row,
        evidenceReason: gates.match(material).reason,
        decisionStatus: statusByOrigin.get(origin) ?? null,
        rejected: rejectedOrigins.has(origin),
        discoveryError: erroredOrigins.has(origin),
      };
    });
    return buildRawLedger(records, now);
  }
}
