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
  /** 串行写队列：timer、批量阈值和显式 flush 只能排队，不能并发 splice/insert。 */
  private writes: Promise<void> = Promise.resolve();
  constructor(private readonly db: ClickHouseService) {}

  add(row: ApiRequestRow): void {
    this.buf.push(row);
    if (this.buf.length >= 500) void this.flush();
    else if (!this.timer) this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, 5_000);
  }
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    const rows = this.buf.splice(0);
    if (rows.length) this.writes = this.writes.then(() => this.write(rows));
    // 即使本轮没有新行，也要等待先前 timer/阈值触发的在途写入，调用方回读才有线性一致性。
    await this.writes;
  }
  private async write(rows: ApiRequestRow[]) {
    try { await this.db.insert('api_requests', rows); } catch (e) { this.log.warn(`写调用日志失败（${rows.length} 条）：${(e as Error).message}`); }
  }
  async onModuleDestroy() { await this.flush(); }
}
