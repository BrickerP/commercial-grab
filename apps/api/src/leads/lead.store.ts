// 线索读写：leads、lead_evidence、lead_events、annotations，外加判定要读的能力基线、平台政策和「哪些内容已判过」的游标。
// 改动写新行、读取取每个主键的最新一行（FINAL）；JSON 字段在这里序列化与解析，上层只见 shared 的类型。
import { Injectable } from '@nestjs/common';
import type { Annotation, Capability, Lead, LeadEvent, LeadEvidence, PlatformPolicy } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { esc } from '../common/util';
import { applyLeadEventsState } from './lead-state';

const JSON_COLS = ['wizstar_support', 'policy_risk', 'business_contacts'] as const;
const parseJson = (v: unknown): unknown[] => { try { const x = JSON.parse(String(v || '[]')); return Array.isArray(x) ? x : []; } catch { return []; } };
const list = (ids: readonly string[]) => ids.map((x) => `'${esc(x)}'`).join(',');
/** 判过的内容记在 state 表的这个 scope 下，值里带提示词版本：换版后重判 */
export const JUDGED_SCOPE = 'lead_judge';

export function toLead(r: Row): Lead {
  const o = { ...r } as Record<string, unknown>;
  for (const c of JSON_COLS) o[c] = parseJson(r[c]);
  o.suppressed = Number(r.suppressed) === 1;
  o.lessons_version = Number(r.lessons_version ?? 0) || 0;
  for (const c of ['tracks', 'platforms', 'markets', 'profile_urls', 'current_tools', 'pain_points', 'locked_fields', 'draft_evidence_ids']) o[c] = Array.isArray(r[c]) ? r[c] : [];
  return o as Lead;
}
function leadRow(l: Lead, at: Date): Row {
  const o: Row = { ...l, updated_at: at, suppressed: l.suppressed ? 1 : 0, lessons_version: Number(l.lessons_version ?? 0) || 0 };
  for (const c of JSON_COLS) o[c] = JSON.stringify(l[c] ?? []);
  return o;
}
export function toEvidence(r: Row): LeadEvidence {
  return { ...(r as unknown as LeadEvidence), irrelevant: Number(r.irrelevant) === 1, title: String(r.title ?? '') };
}

@Injectable()
export class LeadStore {
  private last = 0;
  constructor(readonly db: ClickHouseService) {}
  get d() { return this.db.database; }
  /** 版本列：同一进程里严格递增，同一毫秒连写两次也能分出先后 */
  stamp(): Date { this.last = Math.max(Date.now(), this.last + 1); return new Date(this.last); }

  async leads(where = '1'): Promise<Lead[]> {
    const raw = (await this.db.query(`SELECT * FROM ${this.d}.leads FINAL WHERE ${where}`)).map(toLead);
    return this.overlayEvents(raw);
  }
  async lead(id: string): Promise<Lead | undefined> { return (await this.leads(`lead_id = '${esc(id)}'`))[0]; }
  async leadsByIds(ids: readonly string[]): Promise<Lead[]> { return ids.length ? this.leads(`lead_id IN (${list(ids)})`) : []; }
  /** 页面上能看到的档案：没被屏蔽、没被合并（以 lead_events 覆盖后的状态为准） */
  async activeLeads(): Promise<Lead[]> {
    return (await this.leads(`merged_into = ''`)).filter((l) => !l.suppressed);
  }
  /** 批量用 lead_events 的 claim / status / suppress 覆盖 leads 表副本字段，防模型重判把并发人工操作盖掉。 */
  async overlayEvents(rows: Lead[]): Promise<Lead[]> {
    if (!rows.length) return rows;
    const ids = rows.map((r) => r.lead_id);
    const evRows = await this.db.query<LeadEvent & Row>(
      `SELECT * FROM ${this.d}.lead_events WHERE lead_id IN (${list(ids)}) AND action IN ('claim', 'status', 'suppress') ORDER BY at`
    );
    if (!evRows.length) return rows;
    const byLead = new Map<string, LeadEvent[]>();
    for (const e of evRows) {
      let arr = byLead.get(e.lead_id);
      if (!arr) { arr = []; byLead.set(e.lead_id, arr); }
      arr.push(e);
    }
    return rows.map((l) => {
      const ev = byLead.get(l.lead_id);
      return ev ? applyLeadEventsState(l, ev) : l;
    });
  }
  async eventsFor(leadIds: readonly string[]): Promise<Map<string, LeadEvent[]>> {
    const map = new Map<string, LeadEvent[]>();
    if (!leadIds.length) return map;
    const rows = await this.db.query<LeadEvent & Row>(`SELECT * FROM ${this.d}.lead_events WHERE lead_id IN (${list(leadIds)}) ORDER BY at`);
    for (const e of rows) {
      let arr = map.get(e.lead_id);
      if (!arr) { arr = []; map.set(e.lead_id, arr); }
      arr.push(e);
    }
    return map;
  }
  async recentAnnotations(days = 90, limit = 5000): Promise<Annotation[]> {
    return this.db.query<Annotation & Row>(
      `SELECT * FROM ${this.d}.annotations WHERE created_at >= now() - INTERVAL ${Math.max(1, Math.trunc(days))} DAY ORDER BY created_at DESC LIMIT ${Math.trunc(limit)}`
    );
  }
  async saveLeads(ls: Lead[]): Promise<Lead[]> {
    const out = ls.map((l) => { const at = this.stamp(); return { lead: { ...l, updated_at: at.toISOString().slice(0, 23).replace('T', ' ') }, row: leadRow(l, at) }; });
    await this.db.insert('leads', out.map((x) => x.row));
    return out.map((x) => x.lead);
  }

  async evidence(leadIds: readonly string[]): Promise<LeadEvidence[]> {
    if (!leadIds.length) return [];
    return (await this.db.query(`SELECT * FROM ${this.d}.lead_evidence FINAL WHERE lead_id IN (${list(leadIds)}) ORDER BY observed_at DESC`)).map(toEvidence);
  }
  async evidenceRows(where: string, limit: number): Promise<LeadEvidence[]> {
    return (await this.db.query(`SELECT * FROM ${this.d}.lead_evidence FINAL WHERE ${where} ORDER BY coalesce(observed_at, updated_at) DESC LIMIT ${Math.trunc(limit)}`)).map(toEvidence);
  }
  async saveEvidence(rows: LeadEvidence[]): Promise<void> {
    await this.db.insert('lead_evidence', rows.map((e) => ({ ...e, irrelevant: e.irrelevant ? 1 : 0, updated_at: this.stamp() })));
  }

  async events(leadId: string): Promise<LeadEvent[]> {
    return this.db.query<LeadEvent & Row>(`SELECT * FROM ${this.d}.lead_events WHERE lead_id = '${esc(leadId)}' ORDER BY at`);
  }
  async addEvents(rows: Omit<LeadEvent, 'at'>[]): Promise<void> {
    await this.db.insert('lead_events', rows.map((e) => ({ ...e, at: this.stamp() })));
  }

  async annotations(targetType: string, targetIds: readonly string[] | null, limit = 500): Promise<Annotation[]> {
    const ids = targetIds === null ? '' : targetIds.length ? ` AND target_id IN (${list(targetIds)})` : ' AND 0';
    return this.db.query<Annotation & Row>(`SELECT * FROM ${this.d}.annotations WHERE target_type = '${esc(targetType)}'${ids} ORDER BY created_at DESC LIMIT ${Math.trunc(limit)}`);
  }
  async leadAnnotations(leadId: string): Promise<Annotation[]> {
    return this.db.query<Annotation & Row>(`SELECT * FROM ${this.d}.annotations WHERE (target_type = 'lead' AND target_id = '${esc(leadId)}') OR (target_type = 'evidence' AND startsWith(target_id, '${esc(leadId)}:')) ORDER BY created_at DESC`);
  }
  async addAnnotation(a: Omit<Annotation, 'created_at'>): Promise<Annotation> {
    const at = this.stamp();
    await this.db.insert('annotations', [{ ...a, created_at: at }]);
    return { ...a, created_at: at.toISOString().slice(0, 23).replace('T', ' ') };
  }

  /** 能力基线与平台政策由产品情报块写入；表还没建或读不到时按空处理，只影响展示和排序 */
  async capabilities(): Promise<Capability[]> {
    try { return (await this.db.query(`SELECT * FROM ${this.d}.capabilities FINAL`)).map((r) => ({ ...(r as unknown as Capability), conflict: Number(r.conflict) === 1 })); } catch { return []; }
  }
  async policies(): Promise<PlatformPolicy[]> {
    try { return (await this.db.query(`SELECT * FROM ${this.d}.platform_policies FINAL`)).map((r) => ({ ...(r as unknown as PlatformPolicy), conflict: Number(r.conflict) === 1 })); } catch { return []; }
  }

  /** 已用 promptVersion 判过的内容 id（platform:external_id） */
  judgedKeysSql(promptVersion: string): string {
    return `(SELECT key FROM ${this.d}.state WHERE scope = '${JUDGED_SCOPE}' GROUP BY key HAVING JSONExtractString(argMax(value, updated_at), 'pv') = '${esc(promptVersion)}')`;
  }
  async markJudged(entries: { mention_id: string; lead_id: string }[], promptVersion: string): Promise<void> {
    if (!entries.length) return;
    const at = new Date();
    await this.db.insert('state', entries.map((e) => ({ scope: JUDGED_SCOPE, key: e.mention_id, value: JSON.stringify({ pv: promptVersion, lead_id: e.lead_id }), updated_at: at })));
  }
}
