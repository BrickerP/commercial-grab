// /v1 查询参数的解析：非法值一律 400（problem+json），不默默改成默认值。
import { API_PAGE_MAX, SIGNAL_TYPES, TRACKS } from '@medo-radar/shared';
import { ApiProblem } from './problem';

export type Q = Record<string, string | string[] | undefined>;
export const ROLES = ['user', 'official', 'media', 'ad', 'promo'] as const;

const one = (q: Q, k: string): string | undefined => { const v = q[k]; const s = Array.isArray(v) ? v[v.length - 1] : v; return s === undefined || s === '' ? undefined : String(s); };

export function int(q: Q, k: string, def: number, min: number, max: number): number {
  const s = one(q, k);
  if (s === undefined) return def;
  const n = Number(s);
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiProblem(400, 'invalid_param', `${k} 要是 ${min}～${max} 的整数`);
  return n;
}
export const days = (q: Q, def = 7) => int(q, 'days', def, 1, 365);
export const limit = (q: Q, def = 50, max = API_PAGE_MAX) => int(q, 'limit', def, 1, max);

export function str(q: Q, k: string, max = 200): string | undefined {
  const s = one(q, k);
  if (s !== undefined && s.length > max) throw new ApiProblem(400, 'invalid_param', `${k} 太长（最多 ${max} 字符）`);
  return s;
}
export function oneOf<T extends string>(q: Q, k: string, allowed: readonly T[]): T | undefined {
  const s = one(q, k);
  if (s === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(s)) throw new ApiProblem(400, 'invalid_param', `${k} 只能是 ${allowed.join(' / ')}`);
  return s as T;
}
export function bool(q: Q, k: string): boolean | undefined {
  const s = one(q, k);
  if (s === undefined) return undefined;
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  throw new ApiProblem(400, 'invalid_param', `${k} 只能是 true / false`);
}
/** 关键词：q 可重复（q=额度&q=credits），每个值是一个词或短语。 */
export function words(q: Q, k = 'q'): string[] {
  const v = q[k];
  const list = (Array.isArray(v) ? v : v === undefined ? [] : [v]).map((x) => String(x).trim()).filter(Boolean);
  if (list.length > 20) throw new ApiProblem(400, 'invalid_param', `${k} 最多 20 个`);
  if (list.some((w) => w.length > 100)) throw new ApiProblem(400, 'invalid_param', `${k} 每个最多 100 字符`);
  return list;
}
export function ids(q: Q, k: string): string[] {
  const list = (str(q, k, 4000) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (list.length > 100) throw new ApiProblem(400, 'invalid_param', `${k} 最多 100 个`);
  if (list.some((s) => !/^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(s))) throw new ApiProblem(400, 'invalid_param', `${k} 里有非法 id`);
  return list;
}

export const signal = (q: Q, k = 'signal') => oneOf(q, k, SIGNAL_TYPES);
export const track = (q: Q) => oneOf(q, 'track', TRACKS);
export const role = (q: Q) => oneOf(q, 'role', ROLES);
export function platform(q: Q): string | undefined {
  const s = str(q, 'platform', 40);
  if (s !== undefined && !/^[a-z][a-z0-9_]*$/.test(s)) throw new ApiProblem(400, 'invalid_param', 'platform 写平台标识，例如 x、reddit、reddit_comment、hn');
  return s;
}
