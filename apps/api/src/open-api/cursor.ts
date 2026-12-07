// /v1 与网页接口共用的翻页游标：base64url 编码的小 JSON。游标来自客户端，解码时按形状校验，字段类型不对一律 400，绝不原样拼进 SQL。
import { ApiProblem } from './problem';

export function encodeCursor(o: Record<string, unknown>): string { return Buffer.from(JSON.stringify(o)).toString('base64url'); }
const BAD_CURSOR = () => new ApiProblem(400, 'invalid_cursor', 'cursor 无效：请原样传回上一页返回的 next_cursor');
export function decodeCursor<T>(c: string | undefined, valid: (v: Record<string, unknown>) => boolean): T | undefined {
  if (!c) return undefined;
  let v: unknown;
  try { v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')); } catch { throw BAD_CURSOR(); }
  if (!v || typeof v !== 'object' || Array.isArray(v) || !valid(v as Record<string, unknown>)) throw BAD_CURSOR();
  return v as T;
}
export const isOffsetCursor = (v: Record<string, unknown>) => Number.isSafeInteger(v.o) && (v.o as number) >= 0;
