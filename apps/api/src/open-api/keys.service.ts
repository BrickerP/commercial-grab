// 对外 API 的 Key：生成、校验、吊销、用量。库里只存 sha256，明文只在创建时返回一次。
// 校验走内存缓存（60 秒），吊销与新建时立刻清缓存；单副本部署，不需要跨进程同步。
import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { ApiKeyCreate, ApiKeyView, ApiScope } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { esc } from '../common/util';

export const KEY_PREFIX = 'rdr_';
const EPOCH = '1970-01-01 00:00:00';
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
/** rdr_ + 40 位 base62（约 238 位熵）。 */
export function newSecret(): string {
  const bytes = randomBytes(40);
  let out = '';
  for (const b of bytes) out += B62[b % 62];
  return KEY_PREFIX + out;
}
const iso = (v: unknown) => { const s = String(v ?? ''); return !s || s.startsWith('1970-01-01') ? '' : s.replace(' ', 'T') + (s.includes('Z') ? '' : 'Z'); };

export type ApiClient = { key_id: string; name: string; scopes: ApiScope[]; datasets: string[]; rate_per_min: number; sql_per_min: number };

@Injectable()
export class ApiKeysService {
  private cache = new Map<string, { at: number; client: ApiClient | null }>();
  constructor(private readonly db: ClickHouseService) {}
  private get d() { return this.db.database; }

  private latestSql(where = '') {
    return `SELECT key_id, argMax(name, updated_at) AS name, argMax(owner, updated_at) AS owner, argMax(prefix, updated_at) AS prefix, argMax(secret_hash, updated_at) AS secret_hash,
      argMax(scopes, updated_at) AS scopes, argMax(datasets, updated_at) AS datasets, argMax(rate_per_min, updated_at) AS rate_per_min, argMax(sql_per_min, updated_at) AS sql_per_min,
      argMax(expires_at, updated_at) AS expires_at, argMax(revoked_at, updated_at) AS revoked_at, argMax(note, updated_at) AS note, argMax(created_by, updated_at) AS created_by,
      argMax(created_at, updated_at) AS created_at FROM ${this.d}.api_keys GROUP BY key_id ${where}`;
  }
  private view(r: Row): ApiKeyView {
    return { key_id: String(r.key_id), name: String(r.name), owner: String(r.owner), prefix: String(r.prefix), scopes: (r.scopes as ApiScope[]) ?? [], datasets: (r.datasets as string[]) ?? [],
      rate_per_min: Number(r.rate_per_min), sql_per_min: Number(r.sql_per_min), expires_at: iso(r.expires_at), revoked_at: iso(r.revoked_at), note: String(r.note), created_by: String(r.created_by), created_at: iso(r.created_at) };
  }

  async create(input: ApiKeyCreate, by: string, now = new Date()): Promise<{ key: string; view: ApiKeyView }> {
    const secret = newSecret();
    const keyId = 'k-' + randomBytes(6).toString('hex');
    const expires = input.expires_days > 0 ? new Date(now.getTime() + input.expires_days * 86400_000) : null;
    const row = { key_id: keyId, name: input.name, owner: input.owner, prefix: secret.slice(0, 12), secret_hash: sha256(secret), scopes: input.scopes, datasets: input.datasets,
      rate_per_min: input.rate_per_min, sql_per_min: input.sql_per_min, expires_at: expires ?? EPOCH, revoked_at: EPOCH, note: input.note, created_by: by, created_at: now, updated_at: now };
    await this.db.insert('api_keys', [row]);
    this.cache.clear();
    return { key: secret, view: (await this.get(keyId))! };
  }

  async get(keyId: string): Promise<ApiKeyView | undefined> {
    const rows = await this.db.query<Row>(this.latestSql(`HAVING key_id = '${esc(keyId)}'`));
    return rows[0] ? this.view(rows[0]) : undefined;
  }

  async list(): Promise<ApiKeyView[]> {
    const rows = await this.db.query<Row>(this.latestSql() + ' ORDER BY created_at DESC');
    const usage = new Map((await this.db.query<Row>(`SELECT key_id, count() AS n, max(ts) AS last FROM ${this.d}.api_requests WHERE ts >= now() - INTERVAL 7 DAY AND key_id != '' GROUP BY key_id`))
      .map((r) => [String(r.key_id), { n: Number(r.n), last: iso(r.last) }]));
    return rows.map((r) => ({ ...this.view(r), requests_7d: usage.get(String(r.key_id))?.n ?? 0, last_used_at: usage.get(String(r.key_id))?.last ?? '' }));
  }

  async revoke(keyId: string, by: string, now = new Date()): Promise<ApiKeyView | undefined> {
    const rows = await this.db.query<Row>(this.latestSql(`HAVING key_id = '${esc(keyId)}'`));
    if (!rows[0]) return undefined;
    const r = rows[0];
    await this.db.insert('api_keys', [{ ...r, expires_at: String(r.expires_at) || EPOCH, created_at: String(r.created_at), revoked_at: now, note: `${String(r.note)}${r.note ? '；' : ''}${by} 吊销`.slice(0, 500), updated_at: now }]);
    this.cache.clear();
    return this.get(keyId);
  }

  /** 明文 Key → 调用方；不认识、已吊销、已过期都返回 null。 */
  async verify(secret: string, now = new Date()): Promise<ApiClient | null> {
    if (!secret.startsWith(KEY_PREFIX) || secret.length < 20 || secret.length > 100) return null;
    const h = sha256(secret);
    const hit = this.cache.get(h);
    if (hit && now.getTime() - hit.at < 60_000) return hit.client;
    const rows = await this.db.query<Row>(this.latestSql(`HAVING secret_hash = '${esc(h)}'`));
    const r = rows[0];
    let client: ApiClient | null = null;
    if (r) {
      const v = this.view(r);
      const alive = !v.revoked_at && (!v.expires_at || Date.parse(v.expires_at) > now.getTime());
      if (alive) client = { key_id: v.key_id, name: v.name, scopes: v.scopes, datasets: v.datasets, rate_per_min: v.rate_per_min, sql_per_min: v.sql_per_min };
    }
    if (this.cache.size > 1000) this.cache.clear();
    this.cache.set(h, { at: now.getTime(), client });
    return client;
  }
}
