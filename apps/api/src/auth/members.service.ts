// 成员白名单（members 表）：邮箱 + 角色 + scrypt 密码哈希。读取取每个邮箱的最新一行。
import { Inject, Injectable } from '@nestjs/common';
import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { z } from 'zod';
import { ROLES, type Member, type Role } from '@medo-radar/shared';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { esc, parseDate } from '../common/util';
import { APP_CONFIG, type AppConfig } from '../config/config';

const scrypt = (pw: string, salt: Buffer, len: number, opts: ScryptOptions) =>
  new Promise<Buffer>((ok, fail) => scryptCb(pw, salt, len, opts, (e, k) => (e ? fail(e) : ok(k))));
const COST = 1 << 15, R = 8, P = 1, KEY_LEN = 32;
// scrypt 要 128 * N * r 字节内存，Node 默认上限 32MB 刚好不够 N = 2^15
const maxmem = (n: number) => 256 * n * R;

/** 加盐慢哈希，格式 scrypt$N$salt$hash（hex）。 */
export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, KEY_LEN, { N: COST, r: R, p: P, maxmem: maxmem(COST) });
  return `scrypt$${COST}$${salt.toString('hex')}$${key.toString('hex')}`;
}
/** 常量时间比较；格式不对或参数离谱的哈希一律不通过，不抛错。 */
export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, salt, hash] = stored.split('$');
  const N = Number(n);
  if (alg !== 'scrypt' || !salt || !hash || !Number.isInteger(N) || N < 2 || N > 1 << 20 || (N & (N - 1)) !== 0) return false;
  const want = Buffer.from(hash, 'hex');
  if (!want.length) return false;
  const got = await scrypt(pw, Buffer.from(salt, 'hex'), want.length, { N, r: R, p: P, maxmem: maxmem(N) });
  return timingSafeEqual(got, want);
}

export const normEmail = (s: string) => s.trim().toLowerCase();
const EMAIL = z.string().email();
const CACHE_MS = 10_000;

type MemberRow = Member & { password_hash: string };
export type MemberUpsert = { email: string; role: Role; password?: string; enabled: boolean };

@Injectable()
export class MembersService {
  private readonly cache = new Map<string, { m: MemberRow | null; at: number }>();
  // 邮箱不存在时也算一次哈希，响应时间不暴露邮箱在不在白名单里
  private dummy?: Promise<string>;
  constructor(private readonly db: ClickHouseService, @Inject(APP_CONFIG) private readonly cfg: AppConfig) {}

  private async rows(email?: string): Promise<MemberRow[]> {
    const rows = await this.db.query<Record<string, unknown>>(`SELECT email, role, password_hash, enabled, added_by, toString(added_at) AS added_at, toString(updated_at) AS updated_at
      FROM ${this.db.database}.members FINAL ${email === undefined ? '' : `WHERE email = '${esc(email)}'`} ORDER BY email`);
    return rows.map((r) => ({ email: String(r.email), role: (ROLES as readonly string[]).includes(String(r.role)) ? (r.role as Role) : 'sales', password_hash: String(r.password_hash),
      enabled: Number(r.enabled) === 1, added_by: String(r.added_by), added_at: String(r.added_at), updated_at: String(r.updated_at) }));
  }
  private async get(email: string): Promise<MemberRow | null> { return (await this.rows(normEmail(email)))[0] ?? null; }
  private async write(m: MemberRow): Promise<Member> {
    const now = new Date();
    await this.db.insert('members', [{ ...m, added_at: m.added_at ? parseDate(m.added_at) : now, updated_at: now }]);
    this.cache.delete(m.email);
    const { password_hash: _h, ...view } = (await this.get(m.email))!;
    return view;
  }

  async list(): Promise<Member[]> { return (await this.rows()).map(({ password_hash: _h, ...m }) => m); }

  /** 守卫用：启用的成员返回邮箱与角色，否则 null。带短缓存；本进程里的改动立即生效。 */
  async active(email: string): Promise<{ email: string; role: Role } | null> {
    const key = normEmail(email);
    let hit = this.cache.get(key);
    if (!hit || Date.now() - hit.at > CACHE_MS) {
      hit = { m: await this.get(key), at: Date.now() };
      this.cache.set(key, hit);
    }
    return hit.m?.enabled ? { email: hit.m.email, role: hit.m.role } : null;
  }

  /** 邮箱与密码都对、成员启用才返回；任何一项不对都是 null，调用方不区分原因。 */
  async authenticate(email: string, pw: string): Promise<Member | null> {
    const m = await this.get(email);
    if (!m?.password_hash) { await verifyPassword(pw, await (this.dummy ??= hashPassword(randomBytes(16).toString('hex')))); return null; }
    if (!(await verifyPassword(pw, m.password_hash)) || !m.enabled) return null;
    const { password_hash: _h, ...view } = m;
    return view;
  }

  /** 管理员新增或修改成员；带 password 即设置或重置密码。至少留一个启用的管理员。 */
  async upsert(body: MemberUpsert, by: string): Promise<Member> {
    const email = normEmail(body.email);
    const old = await this.get(email);
    if (!old && !body.password) throw new Error('新增成员必须设置密码');
    if (old?.role === 'admin' && old.enabled && !(body.role === 'admin' && body.enabled)) {
      const others = (await this.rows()).filter((m) => m.role === 'admin' && m.enabled && m.email !== email);
      if (!others.length) throw new Error('至少要留一个启用的管理员');
    }
    return this.write({ email, role: body.role, enabled: body.enabled, password_hash: body.password ? await hashPassword(body.password) : old!.password_hash,
      added_by: old?.added_by ?? by, added_at: old?.added_at ?? '', updated_at: '' });
  }

  /** 成员改自己的密码；原密码不对返回 false。 */
  async changePassword(email: string, oldPw: string, newPw: string): Promise<boolean> {
    const m = await this.get(email);
    if (!m?.enabled || !(await verifyPassword(oldPw, m.password_hash))) return false;
    await this.write({ ...m, password_hash: await hashPassword(newPw) });
    return true;
  }

  /** 启动时调用：没有启用的管理员就按 MEDO_RADAR_ADMIN_USER / MEDO_RADAR_ADMIN_PASSWORD 建号。返回建出的邮箱，没建返回空串。 */
  async ensureFirstAdmin(): Promise<string> {
    if ((await this.rows()).some((m) => m.role === 'admin' && m.enabled)) return '';
    const email = normEmail(this.cfg.MEDO_RADAR_ADMIN_USER), pw = this.cfg.MEDO_RADAR_ADMIN_PASSWORD;
    if (!email || !pw) return '';
    if (!EMAIL.safeParse(email).success) throw new Error('MEDO_RADAR_ADMIN_USER 要是邮箱');
    const old = await this.get(email);
    await this.write({ email, role: 'admin', enabled: true, password_hash: await hashPassword(pw), added_by: old?.added_by ?? 'system', added_at: old?.added_at ?? '', updated_at: '' });
    return email;
  }
}
