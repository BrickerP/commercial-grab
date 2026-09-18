// 存储层：只走 ClickHouse（线上 Cloud，本地 / 测试用 Docker）。DDL 文件里的库名 medo_radar 按配置替换，测试可用独立库。
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_CONFIG, type AppConfig } from '../config/config';

export type Row = Record<string, unknown>;

function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let buf: string[] = [];
  for (const line of sql.split('\n')) {
    if (line.trim().startsWith('--')) continue;
    buf.push(line);
    if (line.trimEnd().endsWith(';')) {
      const stmt = buf.join('\n').trim().replace(/;$/, '').trim();
      if (stmt) out.push(stmt);
      buf = [];
    }
  }
  return out;
}

@Injectable()
export class ClickHouseService implements OnModuleDestroy {
  readonly database: string;
  private readonly cfg: AppConfig;
  private readonly ddlDir: string;
  private _client?: ClickHouseClient;
  private typesCache = new Map<string, Record<string, string>>();

  constructor(@Inject(APP_CONFIG) cfg: AppConfig) {
    this.cfg = cfg;
    this.database = cfg.MEDO_RADAR_DB_DATABASE;
    this.ddlDir = cfg.MEDO_RADAR_DDL_DIR || join(__dirname, '..', '..', 'ddl');
  }

  /** 连接按需建立：`--help` 之类不碰库的命令不需要配置。 */
  private get client(): ClickHouseClient {
    if (!this._client) {
      const cfg = this.cfg;
      if (!cfg.MEDO_CH_HOST) throw new Error('缺 MEDO_CH_HOST');
      this._client = createClient({
        url: `${cfg.MEDO_CH_SECURE ? 'https' : 'http'}://${cfg.MEDO_CH_HOST}:${cfg.MEDO_CH_PORT}`,
        username: cfg.MEDO_CH_USER,
        password: cfg.MEDO_CH_PASS,
        request_timeout: 60_000,
        // 去重 / 取未打标都是写完立刻读；Cloud 多副本下要求顺序一致性。64 位整数按数字输出，前端才能直接用。
        clickhouse_settings: { select_sequential_consistency: 1 as any, date_time_input_format: 'best_effort', output_format_json_quote_64bit_integers: 0 },
      });
    }
    return this._client;
  }

  async onModuleDestroy() {
    await this._client?.close();
  }

  async command(sql: string): Promise<void> {
    await this.client.command({ query: sql });
  }

  async query<T extends Row = Row>(sql: string): Promise<T[]> {
    const rs = await this.client.query({ query: sql, format: 'JSONEachRow' });
    return (await rs.json()) as T[];
  }

  async queryOne<T extends Row = Row>(sql: string): Promise<T> {
    const rows = await this.query<T>(sql);
    if (!rows.length) throw new Error('query returned no rows');
    return rows[0];
  }

  /** 按列类型把 Date 对象转成 ClickHouse 能接收的字符串（UTC），其余原样。 */
  private async columnTypes(table: string): Promise<Record<string, string>> {
    let t = this.typesCache.get(table);
    if (!t) {
      const rows = await this.query<{ name: string; type: string }>(
        `SELECT name, type FROM system.columns WHERE database = '${this.database}' AND table = '${table}'`,
      );
      t = Object.fromEntries(rows.map((r) => [r.name, r.type]));
      this.typesCache.set(table, t);
    }
    return t;
  }

  async insert(table: string, rows: Row[], columns?: string[]): Promise<number> {
    if (!rows.length) return 0;
    const cols = columns ?? Object.keys(rows[0]);
    const types = await this.columnTypes(table);
    const values = rows.map((r) => {
      const o: Row = {};
      for (const c of cols) o[c] = coerce(r[c], types[c] ?? '');
      return o;
    });
    await this.client.insert({ table: `${this.database}.${table}`, values, format: 'JSONEachRow' });
    return rows.length;
  }

  async applyDdl(): Promise<string[]> {
    const applied: string[] = [];
    if (!existsSync(this.ddlDir)) throw new Error(`DDL 目录不存在: ${this.ddlDir}`);
    for (const name of readdirSync(this.ddlDir).filter((f) => f.endsWith('.sql')).sort()) {
      let sql = readFileSync(join(this.ddlDir, name), 'utf8').replace(/\{\{ENGINE\}\}\(/g, 'ReplacingMergeTree(');
      if (this.database !== 'medo_radar') sql = sql.replace(/\bmedo_radar\b/g, this.database);
      for (const stmt of splitStatements(sql)) {
        await this.command(stmt);
        applied.push(stmt.slice(0, 60).replace(/\s+/g, ' '));
      }
    }
    this.typesCache.clear();
    return applied;
  }

  async tableCount(table: string): Promise<number> {
    return Number((await this.queryOne<{ c: string | number }>(`SELECT count() AS c FROM ${this.database}.${table}`)).c);
  }
}

function coerce(v: unknown, ctype: string): unknown {
  if (v === null || v === undefined) return ctype.startsWith('Nullable') ? null : v;
  const base = ctype.replace('Nullable(', '').replace(/\)$/, '');
  if (v instanceof Date) {
    if (base === 'Date') return v.toISOString().slice(0, 10);
    if (base.startsWith('DateTime64')) return v.toISOString().slice(0, 23).replace('T', ' ');
    return v.toISOString().slice(0, 19).replace('T', ' ');
  }
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}
