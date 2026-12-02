// /v1 调用日志：先攒在内存里，每 5 秒或攒够 500 条写一次库，不让每个请求都等一次 ClickHouse 写入。
// 进程退出时把剩下的写掉；写库失败只记日志，不影响调用方。
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ClickHouseService } from '../clickhouse/clickhouse.service';

export type ApiRequestRow = { ts: Date; key_id: string; ip_hash: string; method: string; route: string; status: number; ms: number; rows: number };

@Injectable()
export class RequestLogService implements OnModuleDestroy {
  private readonly log = new Logger('api-log');
  private buf: ApiRequestRow[] = [];
  private timer?: NodeJS.Timeout;
  constructor(private readonly db: ClickHouseService) {}

  add(row: ApiRequestRow): void {
    this.buf.push(row);
    if (this.buf.length >= 500) void this.flush();
    else if (!this.timer) this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, 5_000);
  }
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    const rows = this.buf.splice(0);
    if (!rows.length) return;
    try { await this.db.insert('api_requests', rows); } catch (e) { this.log.warn(`写调用日志失败（${rows.length} 条）：${(e as Error).message}`); }
  }
  async onModuleDestroy() { await this.flush(); }
}
