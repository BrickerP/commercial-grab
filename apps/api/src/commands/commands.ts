// 命令行：本地开发与排障用。线上由进程内定时任务驱动，同一套 PipelineService。
import { Command, CommandRunner, Option } from 'nest-commander';
import type { LlmEffort, ProviderName } from '../llm/llm.service';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { EvalService } from '../evals/eval.service';
import { PipelineService } from '../tasks/pipeline.service';
import { TopicsService } from '../topics/topics.service';

const out = (o: unknown) => console.log(JSON.stringify(o, null, 2));

@Command({ name: 'ddl', description: '执行 ddl/*.sql（幂等）' })
export class DdlCommand extends CommandRunner {
  constructor(private readonly db: ClickHouseService) { super(); }
  async run() { out({ applied: (await this.db.applyDdl()).length }); }
}

@Command({ name: 'run', arguments: '<kind> [json]', description: '跑一个任务：hourly / daily / morning / collect_hourly / collect_daily / collect_reddit / label / cluster / consolidate / digest / weekly_digest / review / pipeline / ugc_collect / ugc_snapshot / ugc_label / ugc_creators / ugc_picks / opp_collect / opp_judge；json 是参数。命令行起的任务在另一个进程里，花费闸门只按 usage 里已记下的花费判，看不见服务进程里在途的占位' })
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

@Command({ name: 'eval', arguments: '<what> [file]', description: '提示词评测：labels <enrich 文件名> / pairs <consolidate 文件名> / ugc <ugc_label 文件名> / opps <opp_judge 文件名> / merge（去重复核）/ frag（线上碎片化）。选项 --provider --model --effort --batch --limit --fetch --posts' })
export class EvalCommand extends CommandRunner {
  constructor(private readonly ev: EvalService) { super(); }
  @Option({ flags: '--provider <magpie|zenmux>', description: '钉死一家服务商，不跨家兜底；默认链上第一家' }) provider(v: string) { return v; }
  @Option({ flags: '--model <id>', description: '覆盖模型（标注 / 裁判用更强的模型）' }) model(v: string) { return v; }
  @Option({ flags: '--effort <off|low|high|max>', description: '思考档位，默认 off' }) effort(v: string) { return v; }
  @Option({ flags: '--batch <n>', description: '每次送几条，默认 40（与线上一致）' }) batch(v: string) { return Number(v); }
  @Option({ flags: '--limit <n>', description: '只跑前 n 条' }) limit(v: string) { return Number(v); }
  @Option({ flags: '--fetch', description: 'ugc 评测：库里没有的条目经 Glasser 单条回抓正文（花少量钱，不入库）' }) fetch() { return true; }
  @Option({ flags: '--posts <file>', description: 'opps 评测：库里没有的帖子从这个本地 JSON 取正文（[{id, sub, title, text}]），不回抓' }) posts(v: string) { return v; }
  async run([what, file]: string[], o: { model?: string; provider?: ProviderName; effort?: LlmEffort; batch?: number; limit?: number; fetch?: boolean; posts?: string } = {}) {
    if (what === 'frag') return out(await this.ev.fragmentation());
    if (what === 'merge') return out(await this.ev.mergeChecks(o));
    if (!file) throw new Error('要给提示词文件名，例如 eval labels enrich_v3');
    if (what === 'labels') return out(await this.ev.labels(file, o));
    if (what === 'pairs') return out(await this.ev.pairs(file, o));
    if (what === 'ugc') return out(await this.ev.ugc(file, o));
    if (what === 'opps') return out(await this.ev.opps(file, o));
    throw new Error(`未知评测 ${what}，可选 labels / pairs / ugc / opps / merge / frag`);
  }
}

export const COMMANDS = [DdlCommand, RunCommand, TopicsRefreshCommand, EvalCommand];
