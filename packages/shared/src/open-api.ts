// 对外 API（/v1）的常量、类型与入参校验：服务端校验、管理页与文档共用。
import { z } from 'zod';
import { isDatasetId } from './datasets';

/** Key 的权限范围：read = 全部读接口；sql = 额外允许只读 SQL（直接查库，成本最高，单独限流） */
export const API_SCOPES = ['read', 'sql'] as const;
export type ApiScope = (typeof API_SCOPES)[number];
export const API_SCOPE_LABEL: Record<ApiScope, string> = { read: '读接口', sql: '只读 SQL' };

/** 限额（每分钟）：普通读接口每个 Key、办公网匿名每个 IP 都是 1200；SQL 每个 Key 60 */
export const API_DEFAULT_RATE_PER_MIN = 1200;
export const API_ANON_RATE_PER_MIN = 1200;
export const API_DEFAULT_SQL_PER_MIN = 60;
/** 单页最多几条；SQL 最多返回几行、最长跑几秒 */
export const API_PAGE_MAX = 500;
export const API_SQL_MAX_ROWS = 10_000;
export const API_SQL_TIMEOUT_S = 30;


export type ApiKeyView = {
  key_id: string; name: string; owner: string; prefix: string; scopes: ApiScope[]; datasets: string[];
  rate_per_min: number; sql_per_min: number; expires_at: string; revoked_at: string; note: string; created_by: string; created_at: string;
  /** 近 7 天调用次数与最近一次调用时间（管理页用） */
  requests_7d?: number; last_used_at?: string;
};

export const ApiKeyCreateSchema = z.object({
  name: z.string().trim().min(2).max(60).regex(/^[a-z0-9][a-z0-9._-]*$/, '用小写字母、数字、点、横线，例如 growth-console'),
  owner: z.string().trim().min(1).max(100),
  scopes: z.array(z.enum(API_SCOPES)).min(1).default(['read']).transform((s) => [...new Set(s.includes('sql') ? [...s, 'read' as const] : s)]),
  /** '*' = 全部数据集（含以后开放的）；也可以预先授权还没开放的数据集 */
  datasets: z.array(z.string().max(60).refine((d) => d === '*' || isDatasetId(d), '没有这个数据集')).min(1).default(['*']),
  rate_per_min: z.number().int().min(1).max(100_000).default(API_DEFAULT_RATE_PER_MIN),
  sql_per_min: z.number().int().min(0).max(10_000).default(API_DEFAULT_SQL_PER_MIN),
  /** 0 = 不过期 */
  expires_days: z.number().int().min(0).max(3650).default(0),
  note: z.string().max(500).default(''),
});
export type ApiKeyCreate = z.infer<typeof ApiKeyCreateSchema>;
export const ApiKeyRevokeSchema = z.object({ key_id: z.string().min(1).max(64) });
export const SqlQuerySchema = z.object({ query: z.string().min(1).max(20_000), max_rows: z.number().int().min(1).max(API_SQL_MAX_ROWS).default(1000) });
export type SqlQuery = z.infer<typeof SqlQuerySchema>;
