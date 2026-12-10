// 产品情报的存储：卡片、产品建议、能力基线、平台政策、变更建议，以及人工处理时顺带写的标注。
// 这些表都只增不删：改动写新行，读取用 FINAL 取每个主键的最新一行。
import { Injectable } from '@nestjs/common';
import type { Annotation, Capability, ChangeProposal, IntelCard, PlatformPolicy, Suggestion } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { esc } from '../common/util';
import type { EvidenceRef } from './rules';

const json = <T>(v: unknown, d: T): T => { try { return v ? (JSON.parse(String(v)) as T) : d; } catch { return d; } };
const bool = (v: unknown): boolean => v === true || Number(v) === 1;
const inList = (xs: readonly string[]) => xs.map((x) => `'${esc(x)}'`).join(',');

export type CardQuery = { kind?: string; kinds?: string[]; track?: string; status?: string; statuses?: string[]; product?: string; updatedAfter?: string; limit?: number };
export type AnnotationInput = Omit<Annotation, 'created_at' | 'prompt_version' | 'model_tier' | 'source_id' | 'track' | 'user_type'> & Partial<Pick<Annotation, 'prompt_version' | 'model_tier' | 'source_id' | 'track' | 'user_type'>>;

@Injectable()
export class IntelStore {
  constructor(private readonly db: ClickHouseService) {}
  private get d() { return this.db.database; }

  // ---------- 卡片 ----------
  async cards(q: CardQuery = {}): Promise<IntelCard[]> {
    const where = ['1'];
    if (q.kind) where.push(`kind = '${esc(q.kind)}'`);
    if (q.kinds?.length) where.push(`kind IN (${inList(q.kinds)})`);
    if (q.track) where.push(`track = '${esc(q.track)}'`);
    if (q.status) where.push(`status = '${esc(q.status)}'`);
    if (q.statuses?.length) where.push(`status IN (${inList(q.statuses)})`);
    if (q.product) where.push(`lower(product) = lower('${esc(q.product)}')`);
    if (q.updatedAfter) where.push(`updated_at > parseDateTime64BestEffort('${esc(q.updatedAfter)}', 3, 'UTC')`);
    const rows = await this.db.query(`SELECT * FROM ${this.d}.intel_cards FINAL WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT ${Math.trunc(q.limit ?? 1000)}`);
    return rows.map(parseCard);
  }
  async card(id: string): Promise<IntelCard | undefined> {
    const rows = await this.db.query(`SELECT * FROM ${this.d}.intel_cards FINAL WHERE card_id = '${esc(id)}'`);
    return rows.length ? parseCard(rows[0]) : undefined;
  }
  async writeCards(cards: IntelCard[]): Promise<number> {
    return this.db.insert('intel_cards', cards.map((c) => ({ ...c, fields: JSON.stringify(c.fields ?? {}) })));
  }

  // ---------- 产品建议 ----------
  async suggestions(q: { track?: string; status?: string; cardIds?: string[]; limit?: number } = {}): Promise<Suggestion[]> {
    const where = ['1'];
    if (q.track) where.push(`track = '${esc(q.track)}'`);
    if (q.status) where.push(`status = '${esc(q.status)}'`);
    if (q.cardIds) where.push(q.cardIds.length ? `card_id IN (${inList(q.cardIds)})` : '0');
    const rows = await this.db.query(`SELECT * FROM ${this.d}.product_suggestions FINAL WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT ${Math.trunc(q.limit ?? 1000)}`);
    return rows.map(parseSuggestion);
  }
  async suggestion(id: string): Promise<Suggestion | undefined> {
    const rows = await this.db.query(`SELECT * FROM ${this.d}.product_suggestions FINAL WHERE suggestion_id = '${esc(id)}'`);
    return rows.length ? parseSuggestion(rows[0]) : undefined;
  }
  async writeSuggestions(rows: Suggestion[]): Promise<number> { return this.db.insert('product_suggestions', rows); }

  // ---------- 能力基线与平台政策 ----------
  async capabilities(): Promise<Capability[]> {
    const rows = await this.db.query(`SELECT * FROM ${this.d}.capabilities FINAL ORDER BY domain, capability_id, basis`);
    return rows.map((r) => ({ ...r, verified_at: r.verified_at ? String(r.verified_at) : null, conflict: bool(r.conflict) }) as unknown as Capability);
  }
  async writeCapabilities(rows: Capability[]): Promise<number> { return this.db.insert('capabilities', rows); }
  async policies(): Promise<PlatformPolicy[]> {
    const rows = await this.db.query(`SELECT * FROM ${this.d}.platform_policies FINAL ORDER BY platform, market, policy_id`);
    return rows.map((r) => ({ ...r, verified_at: r.verified_at ? String(r.verified_at) : null, conflict: bool(r.conflict) }) as unknown as PlatformPolicy);
  }
  async writePolicies(rows: PlatformPolicy[]): Promise<number> { return this.db.insert('platform_policies', rows); }
  async count(table: 'capabilities' | 'platform_policies'): Promise<number> { return this.db.tableCount(table); }

  // ---------- 变更建议 ----------
  async proposals(status?: string): Promise<ChangeProposal[]> {
    const where = status ? `WHERE status = '${esc(status)}'` : '';
    const rows = await this.db.query(`SELECT * FROM ${this.d}.change_proposals FINAL ${where} ORDER BY created_at DESC LIMIT 1000`);
    return rows.map(parseProposal);
  }
  async proposal(id: string): Promise<ChangeProposal | undefined> {
    const rows = await this.db.query(`SELECT * FROM ${this.d}.change_proposals FINAL WHERE proposal_id = '${esc(id)}'`);
    return rows.length ? parseProposal(rows[0]) : undefined;
  }
  async proposalIds(ids: string[]): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const rows = await this.db.query<{ proposal_id: string }>(`SELECT DISTINCT proposal_id FROM ${this.d}.change_proposals WHERE proposal_id IN (${inList(ids)})`);
    return new Set(rows.map((r) => r.proposal_id));
  }
  async writeProposals(rows: (ChangeProposal & { updated_at: Date | string })[]): Promise<number> {
    return this.db.insert('change_proposals', rows.map((r) => ({ ...r, before: r.before ? JSON.stringify(r.before) : '', after: JSON.stringify(r.after) })));
  }

  // ---------- 标注 ----------
  async annotate(rows: AnnotationInput[]): Promise<number> {
    const now = new Date();
    return this.db.insert('annotations', rows.map((a) => ({ prompt_version: '', model_tier: '', source_id: '', track: '', user_type: '', ...a, created_at: now })));
  }

  // ---------- 证据 ----------
  /** 按 platform:external_id 取原文的链接、作者和出处标签（人工改过的出处标签优先） */
  async evidenceRefs(ids: string[], labeledViewSql: string): Promise<Map<string, EvidenceRef>> {
    const pairs = [...new Set(ids)].map((id) => { const i = id.indexOf(':'); return i > 0 ? [id.slice(0, i), id.slice(i + 1)] : null; }).filter((x): x is string[] => Boolean(x));
    const out = new Map<string, EvidenceRef>();
    for (let i = 0; i < pairs.length; i += 300) {
      const chunk = pairs.slice(i, i + 300).map(([p, e]) => `('${esc(p)}', '${esc(e)}')`).join(',');
      const rows = await this.db.query<Row>(`
        SELECT m.platform AS platform, m.external_id AS external_id, any(m.url) AS url, any(m.author) AS author, any(v.source_role) AS source_role
        FROM ${this.d}.mentions AS m LEFT JOIN ${labeledViewSql} AS v ON v.platform = m.platform AND v.external_id = m.external_id
        WHERE (m.platform, m.external_id) IN (${chunk}) GROUP BY m.platform, m.external_id`);
      for (const r of rows) { const id = `${r.platform}:${r.external_id}`; out.set(id, { id, url: String(r.url ?? ''), author: String(r.author ?? ''), source_role: String(r.source_role ?? '') }); }
    }
    return out;
  }
}

function parseCard(r: Row): IntelCard {
  return { ...r, fields: json<Record<string, unknown>>(r.fields, {}), decided_at: r.decided_at ? String(r.decided_at) : null } as unknown as IntelCard;
}
function parseSuggestion(r: Row): Suggestion {
  return { ...r, single_case: bool(r.single_case), independent_users: Number(r.independent_users ?? 0), reviewed_at: r.reviewed_at ? String(r.reviewed_at) : null } as unknown as Suggestion;
}
function parseProposal(r: Row): ChangeProposal {
  const { updated_at: _u, ...rest } = r;
  return { ...rest, before: json<Record<string, unknown> | null>(r.before, null), after: json<Record<string, unknown>>(r.after, {}), decided_at: r.decided_at ? String(r.decided_at) : null } as unknown as ChangeProposal;
}
