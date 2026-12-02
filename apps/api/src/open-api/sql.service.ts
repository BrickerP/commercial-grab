// /v1/sql：用只读账号执行一条查询。只读、超时和行数上限由账号本身保证（服务端拒写），这里的校验只为报错清楚。
// {items} / {topics} 两个占位符与 /v1 接口同口径：原文 + 最新标签（含人工改动）+ 话题归属；每个话题的最新版本。
import { Inject, Injectable } from '@nestjs/common';
import { API_SQL_MAX_ROWS, API_SQL_TIMEOUT_S } from '@medo-radar/shared';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { ApiProblem } from './problem';
import { V1Service } from './v1.service';

/** 只读账号能查的表（账号授权与此一致；topics 不含改动人列，reports_public 是去掉花费的日报视图）。 */
export const SQL_TABLES = ['mentions', 'labels', 'label_overrides', 'topics', 'topic_assignments', 'reports_public', 'weekly_reports'] as const;
/** 不授权的列：改动人（管理员邮箱）与周报生成数据（只给管理员）。只读账号按列授权，与此一致。 */
export const SQL_HIDDEN_COLUMNS: Record<string, string[]> = { label_overrides: ['updated_by'], topics: ['updated_by'], weekly_reports: ['built_by', 'data'] };

export type SqlResult = { columns: { name: string; type: string }[]; rows: unknown[][]; truncated: boolean; elapsed_ms: number; rows_read: number };

/** 校验一条查询并返回去掉结尾分号的文本。 */
export function checkSql(query: string): string {
  const text = query.trim().replace(/;\s*$/, '').trim();
  if (!text) throw new ApiProblem(400, 'invalid_sql', 'query 不能为空');
  if (!/^(select|with|describe|desc|show|explain)\b/i.test(text)) throw new ApiProblem(400, 'invalid_sql', '只接受一条 SELECT / WITH / DESCRIBE / SHOW / EXPLAIN 查询');
  if (/;\s*\S/.test(stripStrings(text))) throw new ApiProblem(400, 'invalid_sql', '一次只能执行一条查询');
  if (/\bformat\s+[a-z]+\s*$/i.test(text) || /\binto\s+outfile\b/i.test(stripStrings(text))) throw new ApiProblem(400, 'invalid_sql', '不要写 FORMAT / INTO OUTFILE，输出格式固定为 JSON');
  return text;
}
function stripStrings(s: string): string { return s.replace(/'(?:[^'\\]|\\.)*'/g, "''"); }

@Injectable()
export class SqlService {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig, private readonly v1: V1Service) {}

  get available(): boolean { return Boolean(this.cfg.MEDO_RADAR_READER_USER && this.cfg.MEDO_RADAR_READER_PASS && this.cfg.MEDO_CH_HOST); }

  async expand(text: string): Promise<string> {
    let out = text;
    if (out.includes('{items}')) out = out.split('{items}').join(await this.v1.itemsSql());
    if (out.includes('{topics}')) out = out.split('{topics}').join(this.v1.topicsSql());
    return out;
  }

  async run(query: string, maxRows: number): Promise<SqlResult> {
    if (!this.available) throw new ApiProblem(503, 'sql_unavailable', 'SQL 接口暂不可用（服务端没配只读账号）');
    const limit = Math.min(Math.max(1, Math.trunc(maxRows)), API_SQL_MAX_ROWS);
    const text = await this.expand(checkSql(query));
    // SELECT / WITH 外面包一层 LIMIT，多取一行判断是否截断；DESCRIBE / SHOW / EXPLAIN 原样执行
    const sql = /^(select|with)\b/i.test(text) ? `SELECT * FROM (\n${text}\n) LIMIT ${limit + 1}` : text;
    const c = this.cfg;
    const url = `${c.MEDO_CH_SECURE ? 'https' : 'http'}://${c.MEDO_CH_HOST}:${c.MEDO_CH_PORT}/?${new URLSearchParams({ database: c.MEDO_RADAR_DB_DATABASE })}`;
    const auth = Buffer.from(`${c.MEDO_RADAR_READER_USER}:${c.MEDO_RADAR_READER_PASS}`).toString('base64');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), (API_SQL_TIMEOUT_S + 5) * 1000);
    const started = Date.now();
    let body: string;
    let status: number;
    try {
      const res = await fetch(url, { method: 'POST', body: `${sql}\nFORMAT JSONCompact`, headers: { Authorization: `Basic ${auth}` }, signal: ctl.signal });
      status = res.status;
      body = await res.text();
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw new ApiProblem(504, 'sql_timeout', `查询超过 ${API_SQL_TIMEOUT_S} 秒：缩小时间范围，或先聚合再取明细`);
      throw new ApiProblem(502, 'sql_upstream', '连不上数据库，稍后再试');
    } finally { clearTimeout(timer); }
    let parsed: { meta?: { name: string; type: string }[]; data?: unknown[][]; statistics?: { rows_read?: number } } | undefined;
    if (status === 200) { try { parsed = JSON.parse(body); } catch { parsed = undefined; } }
    if (!parsed) throw new ApiProblem(status === 200 ? 400 : status >= 500 && !/Code: \d+/.test(body) ? 502 : 400, 'sql_error', explain(body));
    const rows = parsed.data ?? [];
    return { columns: parsed.meta ?? [], rows: rows.slice(0, limit), truncated: rows.length > limit, elapsed_ms: Date.now() - started, rows_read: Number(parsed.statistics?.rows_read ?? 0) };
  }
}

/** 把 ClickHouse 的报错收成一句话：去掉堆栈和版本号，权限与超时给出可操作的提示。 */
export function explain(body: string): string {
  let msg = body.trim().replace(/\s+/g, ' ');
  msg = msg.replace(/^.*?Code: \d+\. DB::Exception: /, '').replace(/\s*\(version [\d.]+[^)]*\)*\)?\s*$/, '').replace(/\s*Stack trace:.*$/i, '');
  const code = /\(([A-Z_]+)\)\s*$/.exec(msg)?.[1] ?? '';
  msg = msg.replace(/\s*\([A-Z_]+\)\s*$/, '').slice(0, 400);
  if (code === 'ACCESS_DENIED' || /Not enough privileges/i.test(msg)) return `没有权限：只能查 ${SQL_TABLES.join('、')}，且只读。${msg}`;
  if (code === 'TIMEOUT_EXCEEDED') return `查询超过 ${API_SQL_TIMEOUT_S} 秒：缩小时间范围，或先聚合再取明细`;
  if (code === 'READONLY') return '账号只读，不能写入或改设置';
  return msg || '查询失败';
}
