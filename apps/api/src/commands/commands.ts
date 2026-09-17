// 命令行入口：CronJob 与本地开发都用它。
//   node dist/cli.js ddl                 建库建表（幂等）
//   node dist/cli.js seed-download       下载 Bright Data 全部 ready 快照到 data/seed
//   node dist/cli.js seed data/seed      导入历史快照
//   node dist/cli.js collect hourly      MeDo 小时级 X 采集 + Bright Data 收集
//   node dist/cli.js collect daily       竞品 X + 官号 + Reddit 触发 + 免费源
//   node dist/cli.js label [N]           本地用 OneAPI 打标 N 批（公司网络；先规则预筛）
//   node dist/cli.js prefilter           只跑规则预筛
//   node dist/cli.js push [hours]        把近 N 小时相关的 MeDo 提及推到如流群
//   node dist/cli.js demands             重建需求池
//   node dist/cli.js counts              X 计数（不计费）
import { Command, CommandRunner } from 'nest-commander';
import { AnalyticsService } from '../analytics/analytics.service';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { BrightDataService } from '../collectors/brightdata.service';
import { FreeSourcesService } from '../collectors/free-sources.service';
import { SeedImportService } from '../collectors/seed-import.service';
import { XService } from '../collectors/x.service';
import { LabelingService, rulePrefilter } from '../labeling/labeling.service';
import { StoreService } from '../mentions/store.service';
import { PushService } from '../notify/push.service';
import { SeedDownloadCommand } from './seed-download.command';

const out = (v: unknown) => console.log(JSON.stringify(v));

@Command({ name: 'ddl', description: '建库建表（幂等）' })
export class DdlCommand extends CommandRunner {
  constructor(private readonly db: ClickHouseService) { super(); }
  async run() { out(await this.db.applyDdl()); }
}

@Command({ name: 'seed', arguments: '[dir]', description: '导入历史快照' })
export class SeedCommand extends CommandRunner {
  constructor(private readonly seed: SeedImportService) { super(); }
  async run([dir]: string[]) { out(await this.seed.importDir(dir || 'data/seed')); }
}

@Command({ name: 'collect', arguments: '[mode]', description: 'hourly | daily | x | x_official | bd_trigger | bd_comments | bd_collect | hn | ph | changelog' })
export class CollectCommand extends CommandRunner {
  constructor(private readonly x: XService, private readonly bd: BrightDataService, private readonly free: FreeSourcesService) { super(); }
  async run([mode = 'hourly']: string[]) {
    const steps: Record<string, [string, () => Promise<unknown>][]> = {
      hourly: [['x_mentions', () => this.x.runMentions(true)], ['bd_collect', () => this.bd.collect()]],
      daily: [['x_mentions', () => this.x.runMentions(false)], ['x_official', () => this.x.runOfficial()], ['bd_reddit_posts', () => this.bd.triggerRedditPosts()],
              ['bd_reddit_comments', () => this.bd.triggerRedditComments()], ['hn', () => this.free.runHn()], ['producthunt', () => this.free.runProductHunt()], ['changelogs', () => this.free.runChangelogs()]],
      x: [['x', () => this.x.runMentions(false)]], x_official: [['x_official', () => this.x.runOfficial()]],
      bd_trigger: [['bd_trigger', () => this.bd.triggerRedditPosts()]], bd_comments: [['bd_comments', () => this.bd.triggerRedditComments()]],
      bd_collect: [['bd_collect', () => this.bd.collect()]], hn: [['hn', () => this.free.runHn()]], ph: [['ph', () => this.free.runProductHunt()]], changelog: [['changelog', () => this.free.runChangelogs()]],
    };
    if (!steps[mode]) { console.error('unknown collect mode', mode); process.exitCode = 1; return; }
    // 每一步独立失败：一个源挂了不影响其它源，最后汇总非零退出让 CronJob 记失败
    const res: Record<string, unknown> = {};
    let failed = 0;
    for (const [name, fn] of steps[mode]) {
      try { res[name] = await fn(); } catch (e) { res[name] = { error: `${(e as Error).name}: ${String((e as Error).message).slice(0, 300)}` }; failed++; }
    }
    out(res);
    if (failed) process.exitCode = 2;
  }
}

@Command({ name: 'label', arguments: '[batches]', description: '本地用 OneAPI 打标 N 批' })
export class LabelCommand extends CommandRunner {
  constructor(private readonly labeling: LabelingService, private readonly store: StoreService) { super(); }
  async run([batches = '1']: string[]) {
    let total = 0;
    for (let i = 0; i < Number(batches); i++) {
      const rows = await this.labeling.unlabeledForModel(40);
      if (!rows.length) break;
      const [labels, usage] = await this.labeling.labelBatch(rows);
      total += await this.store.upsertLabels(labels);
      out({ batch: rows.length, labeled: labels.length, usage });
    }
    out({ total_labeled: total });
  }
}

@Command({ name: 'prefilter', description: '规则预筛：不含品牌词的历史记录直接标成不相关' })
export class PrefilterCommand extends CommandRunner {
  constructor(private readonly store: StoreService) { super(); }
  async run() {
    const total = { rules: 0, kept: 0 };
    for (;;) {
      const [keep, rules] = rulePrefilter(await this.store.unlabeled(2000));
      if (!rules.length) { total.kept = keep.length; break; }
      total.rules += await this.store.upsertLabels(rules);
    }
    out(total);
  }
}

@Command({ name: 'push', arguments: '[hours]', description: '推送近 N 小时 MeDo 提及到如流群' })
export class PushCommand extends CommandRunner {
  constructor(private readonly push: PushService) { super(); }
  async run([hours = '1']: string[]) { out(await this.push.pushRecent(Number(hours))); }
}

@Command({ name: 'demands', description: '重建需求池' })
export class DemandsCommand extends CommandRunner {
  constructor(private readonly analytics: AnalyticsService) { super(); }
  async run() { out(await this.analytics.rebuildDemands()); }
}

@Command({ name: 'counts', description: 'X 计数（不计费）' })
export class CountsCommand extends CommandRunner {
  constructor(private readonly x: XService) { super(); }
  async run() { out(await this.x.counts()); }
}

export const COMMANDS = [DdlCommand, SeedDownloadCommand, SeedCommand, CollectCommand, LabelCommand, PrefilterCommand, PushCommand, DemandsCommand, CountsCommand];
