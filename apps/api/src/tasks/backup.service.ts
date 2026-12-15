// ClickHouse 每日备份（北京时间 03:00）：BACKUP DATABASE 到 ClickHouse 配置里登记的备份磁盘（默认 backups，
// 要在服务端 storage_configuration 里定义、并写进 backups.allowed_disk），北京日期加唯一后缀，保留 14 天。
// MEDO_RADAR_BACKUP_COPY_DIR 配了就再复制一份过去（外接盘或同步目录）。失败只让这条任务失败，不影响其它流水线。
import { Inject, Injectable } from '@nestjs/common';
import { constants, createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { esc } from '../common/util';
import { bjDate } from './schedule';

export const BACKUP_KEEP_DAYS = 14;
const BACKUP_FILE = /^(\d{4}-\d{2}-\d{2})(?:-[0-9a-f]{32})?\.zip$/;

async function digest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** 保留期外的备份文件名（按文件名里的北京日期算，今天算第 1 天）。 */
export function expiredBackups(files: string[], now: Date, keepDays = BACKUP_KEEP_DAYS): string[] {
  const cut = bjDate(new Date(now.getTime() - (keepDays - 1) * 86400_000));
  return files.filter((f) => { const m = BACKUP_FILE.exec(f); return m !== null && m[1] < cut; }).sort();
}

@Injectable()
export class BackupService {
  private readonly disk: string;
  private readonly hostDir: string;
  private readonly copyDir: string;
  /** 轮询间隔，测试里替换。 */
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  constructor(private readonly db: ClickHouseService, @Inject(APP_CONFIG) cfg: AppConfig) {
    this.disk = cfg.MEDO_RADAR_BACKUP_DISK;
    this.hostDir = cfg.MEDO_RADAR_BACKUP_DIR;
    this.copyDir = cfg.MEDO_RADAR_BACKUP_COPY_DIR;
  }

  /**
   * 用 ASYNC 发起、轮询 system.backups 等结果：库大了以后备份会超过 HTTP 客户端 60 秒的请求超时，同步写法会被切断。
   * 重跑保留上次成功副本。两处都写完并验证后才允许按保留期轮转。
   */
  async run(now = new Date()): Promise<Record<string, unknown>> {
    const file = `${bjDate(now)}-${randomUUID().replaceAll('-', '')}.zip`;
    const dir = await this.diskPath();
    const id = `medo-radar-${file}-${Date.now().toString(36)}`;
    await this.db.command(`BACKUP DATABASE ${this.db.database} TO Disk('${esc(this.disk)}', '${file}') SETTINGS id = '${esc(id)}' ASYNC`);
    const r = await this.wait(id);
    const out: Record<string, unknown> = { file, disk: this.disk, size: Number(r.total_size) };
    if (dir) out.sha256 = await digest(join(dir, file));
    if (this.copyDir) {
      if (!dir) throw new Error(`备份已写到磁盘 ${this.disk}，但 system.disks 里查不到它的路径，复制不了；检查 MEDO_RADAR_BACKUP_DISK`);
      await mkdir(this.copyDir, { recursive: true });
      await copyFile(join(dir, file), join(this.copyDir, file), constants.COPYFILE_EXCL);
      if (out.sha256 !== await digest(join(this.copyDir, file))) throw new Error('备份副本校验失败，保留既有恢复点');
      out.copied_to = this.copyDir;
      out.copy_pruned = await this.prune(this.copyDir, now);
    }
    if (dir) out.pruned = await this.prune(dir, now);
    return out;
  }

  private async wait(id: string, maxMs = 3 * 3600_000): Promise<Row> {
    for (let waited = 0; waited <= maxMs; waited += 5_000) {
      const [r] = await this.db.query<Row>(`SELECT status, error, total_size FROM system.backups WHERE id = '${esc(id)}' LIMIT 1`);
      if (!r) throw new Error(`system.backups 里查不到备份 ${id}`);
      const status = String(r.status);
      if (status === 'BACKUP_CREATED') return r;
      if (status !== 'CREATING_BACKUP') throw new Error(`备份失败（${status}）：${String(r.error ?? '').split('\n')[0].slice(0, 300)}`);
      await this.sleep(5_000);
    }
    throw new Error(`备份 ${maxMs / 3600_000} 小时还没完成`);
  }

  /** 备份磁盘在本机的目录；磁盘不是本地盘、或 ClickHouse 跑在容器里（给的是容器内路径）时返回 ''。 */
  private async diskPath(): Promise<string> {
    if (this.hostDir) return access(this.hostDir).then(() => this.hostDir).catch(() => '');
    const r = await this.db.queryOne<Row>(`SELECT path FROM system.disks WHERE name = '${esc(this.disk)}' AND type = 'Local' LIMIT 1`).catch(() => undefined);
    const path = r?.path ? String(r.path) : '';
    return path && (await access(path).then(() => true, () => false)) ? path : '';
  }

  private async prune(dir: string, now: Date): Promise<string[]> {
    const files = await readdir(dir).catch(() => [] as string[]);
    const old = expiredBackups(files, now);
    for (const f of old) await rm(join(dir, f), { force: true });
    return old;
  }
}
