// 命令行：本地开发与排障用。线上由进程内定时任务驱动，同一套 PipelineService。
import { Command, CommandRunner } from 'nest-commander';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { SeedImportService } from '../collectors/seed-import.service';
import { XService } from '../collectors/x.service';
import { SeedDownloadCommand } from './seed-download.command';
import { PipelineService } from '../tasks/pipeline.service';
import { TopicsService } from '../topics/topics.service';

const out = (o: unknown) => console.log(JSON.stringify(o, null, 2));

@Command({ name: 'ddl', description: '执行 ddl/*.sql（幂等）' })
export class DdlCommand extends CommandRunner {
  constructor(private readonly db: ClickHouseService) { super(); }
  async run() { out({ applied: (await this.db.applyDdl()).length }); }
}

@Command({ name: 'seed', arguments: '<dir>', description: '导入 Bright Data 快照种子（data/seed）' })
export class SeedCommand extends CommandRunner {
  constructor(private readonly seed: SeedImportService) { super(); }
  async run([dir]: string[]) { out(await this.seed.importDir(dir)); }
}

@Command({ name: 'run', arguments: '<kind> [json]', description: '跑一个任务：hourly / daily / morning / collect_hourly / collect_daily / label / cluster / digest / weekly_digest / review / pipeline；json 是参数' })
export class RunCommand extends CommandRunner {
  constructor(private readonly pipeline: PipelineService) { super(); }
  async run([kind, json = '{}']: string[]) {
    const params = JSON.parse(json) as Record<string, unknown>;
    if (kind === 'hourly') return out(await this.pipeline.hourly('manual:cli'));
    if (kind === 'daily') return out(await this.pipeline.daily('manual:cli'));
    if (kind === 'morning') return out(await this.pipeline.morning('manual:cli'));
    out(await this.pipeline.runOne(kind, 'cli', params));
  }
}

@Command({ name: 'topics-refresh', description: '全量重算话题统计' })
export class TopicsRefreshCommand extends CommandRunner {
  constructor(private readonly topics: TopicsService) { super(); }
  async run() { out({ refreshed: await this.topics.refresh() }); }
}

@Command({ name: 'counts', description: 'X 计数（不计费）' })
export class CountsCommand extends CommandRunner {
  constructor(private readonly x: XService) { super(); }
  async run() { out(await this.x.counts()); }
}

export const COMMANDS = [DdlCommand, SeedDownloadCommand, SeedCommand, RunCommand, TopicsRefreshCommand, CountsCommand];
