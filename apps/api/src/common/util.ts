import { decodeEntities } from '@medo-radar/shared';
import { createHash, randomBytes } from 'node:crypto';

/** naive UTC 时间 → ClickHouse 字面量 'YYYY-MM-DD HH:MM:SS' */
export function chDateTime(d: Date): string {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}
export function chDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
/** SQL 字符串字面量转义（ClickHouse 反斜杠风格） */
export function esc(s: unknown): string {
  return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}
export function newRunId(prefix: string): string {
  const t = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `${prefix}-${t}-${randomBytes(3).toString('hex')}`;
}
export function sha1(s: string): string {
  return createHash('sha1').update(s).digest('hex');
}
export function md5(s: string): string {
  return createHash('md5').update(s).digest('hex');
}
export function clip(s: unknown, n = 20000): string {
  return (s === null || s === undefined ? '' : String(s)).slice(0, n);
}
export function toInt(v: unknown): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}
/** ISO / epoch / 'YYYY-MM-DD HH:MM:SS' → UTC Date；解析失败给当前时间 */
export function parseDate(v: unknown): Date {
  if (v === null || v === undefined || v === '') return new Date();
  if (typeof v === 'number') return new Date(v * 1000);
  const s = String(v).trim();
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (m) {
    const d = new Date(`${m[1]}T${m[2]}${m[3] ?? ''}${m[4] ? m[4].replace(/(\d{2})(\d{2})$/, '$1:$2') : 'Z'}`);
    if (!Number.isNaN(d.getTime())) return d;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}
/** 去标签并解实体：<p> 换成空格，&#x27; 还原成 '。 */
export function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, ' '));
}
export function daysAgo(n: number, from = new Date()): Date {
  return new Date(from.getTime() - n * 86400_000);
}

/** 模型批量返回的过滤器：只留这一批要的 id，同一个 id 返回多次只留第一条（重复会让「判了几条、漏了几条」算错）。 */
export function firstOf<T extends { id: string }>(want: ReadonlySet<string>): (x: T) => boolean {
  const got = new Set<string>();
  return (x) => { if (!want.has(x.id) || got.has(x.id)) return false; got.add(x.id); return true; };
}
