// 本机文件锁：API、worker 和命令行是同一台机器上的几个进程，两边都会写的数据（策略版本、提案、商机事件）写之前先拿锁，
// 防止后写的覆盖先写的。锁是 SQLite 文件上的一个写事务（Node 内置的 node:sqlite），持有锁的进程退出或被杀时由系统释放，
// 不会留下要人清理的锁。只在一台机器上成立，见 docs/design/core/api-worker-split-prd.md「什么时候才需要多个 worker」。
import { Inject, Injectable } from '@nestjs/common';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { APP_CONFIG, type AppConfig } from '../config/config';

const SQLITE_BUSY = 5;

/** 一把锁：同一进程内先排队，再跨进程抢 SQLite 文件的写事务；fn 结束（含抛错）后放锁。 */
export class FileLock {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(readonly file: string) {}

  run<T>(fn: () => Promise<T>): Promise<T> {
    const job = this.tail.then(() => this.hold(fn));
    this.tail = job.catch(() => undefined);
    return job;
  }

  private async hold<T>(fn: () => Promise<T>): Promise<T> {
    const db = await this.acquire();
    try {
      return await fn();
    } finally {
      try { db.exec('ROLLBACK'); } finally { db.close(); }
    }
  }

  /** 被别的进程占着就隔一会儿再试。SQLite 自带的忙等是同步的，会卡住整个进程，所以不用。 */
  private async acquire(): Promise<DatabaseSync> {
    mkdirSync(dirname(this.file), { recursive: true });
    const db = new DatabaseSync(this.file);
    for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
      try {
        db.exec('BEGIN IMMEDIATE');
        return db;
      } catch (e) {
        // errcode 可能是扩展错误码，低 8 位是主错误码
        if (((e as { errcode?: number }).errcode ?? 0) % 256 !== SQLITE_BUSY) { db.close(); throw e; }
      }
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

/** 按库取锁：同一个库的同名锁在本机所有进程之间互斥，隔离库和测试库各用各的。 */
@Injectable()
export class FileLocks {
  private readonly dir = join(homedir(), '.local', 'state', 'medo-radar', 'locks');
  private readonly prefix: string;
  private readonly locks = new Map<string, FileLock>();
  constructor(db: ClickHouseService, @Inject(APP_CONFIG) cfg: AppConfig) {
    this.prefix = [cfg.MEDO_CH_HOST || 'localhost', cfg.MEDO_CH_PORT, db.database].join('-').replace(/[^A-Za-z0-9_.-]/g, '_');
  }

  get(name: string): FileLock {
    const found = this.locks.get(name);
    if (found) return found;
    const lock = new FileLock(join(this.dir, `${this.prefix}.${name}.lock`));
    this.locks.set(name, lock);
    return lock;
  }
}
