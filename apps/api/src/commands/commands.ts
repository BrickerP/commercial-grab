// 命令行：本地开发与排障用。线上由 worker 进程的定时任务驱动，同一套 PipelineService；命令行在自己的进程里跑，不经排队。
import { Command, CommandRunner, Option } from 'nest-commander';
import { ObserveCommand } from './observe.command';
import { DATASET_IDS, RunTaskSchema, TASK_KINDS, type DatasetId } from '@medo-radar/shared';
import type { LlmEffort } from '../llm/llm.service';
import { BackfillService } from '../collectors/backfill.service';
import { ClickHouseService } from '../clickhouse/clickhouse.service';
import { EvalService } from '../evals/eval.service';
import { OutreachService } from '../leads/outreach.service';
import { PipelineService } from '../tasks/pipeline.service';
import { TasksService } from '../tasks/tasks.service';
import { TopicsService } from '../topics/topics.service';
import { WEB_HYDRATION_MAX_LIMIT } from '../mentions/web-hydration';
import { WebHydrationService } from '../mentions/web-hydration.service';

const out = (o: unknown) => console.log(JSON.stringify(o, null, 2));

@Command({ name: 'ddl', description: '执行 ddl/*.sql（幂等）' })
export class DdlCommand extends CommandRunner {
  constructor(private readonly db: ClickHouseService) { super(); }
  async run() { out({ applied: (await this.db.applyDdl()).length }); }
}

@Command({ name: 'run', arguments: '<kind> [json]', description: `运行任务，可选 ${TASK_KINDS.join(' / ')}。命令行进程只看已记账的花费，无法获知服务进程仍在途的预算占位。` })
export class RunCommand extends CommandRunner {
  constructor(private readonly pipeline: PipelineService) { super(); }
  async run([kind, json = '{}']: string[]) {
    const parsed = RunTaskSchema.parse({ kind, params: JSON.parse(json) });
    out(await this.pipeline.runOne(parsed.kind, 'cli', parsed.params));
  }
}

@Command({ name: 'topics-refresh', description: '全量重算话题统计' })
export class TopicsRefreshCommand extends CommandRunner {
  constructor(private readonly topics: TopicsService) { super(); }
  async run() { out({ refreshed: await this.topics.refresh() }); }
}

@Command({ name: 'eval', arguments: '<what> [file]', description: '提示词评测：labels <enrich 文件名> / pairs <consolidate 文件名> / merge（去重复核）/ frag（线上碎片化）。选项 --model --effort --batch --limit' })
export class EvalCommand extends CommandRunner {
  constructor(private readonly ev: EvalService) { super(); }
  @Option({ flags: '--model <id>', description: '覆盖模型（标注 / 裁判用更强的模型）' }) model(v: string) { return v; }
  @Option({ flags: '--effort <off|low|high|max>', description: '思考档位，打标默认与主模型打标配置一致' }) effort(v: string) { return v; }
  @Option({ flags: '--batch <n>', description: '打标评测每批条数，默认读取当前策略' }) batch(v: string) { return Number(v); }
  @Option({ flags: '--limit <n>', description: '只跑前 n 条' }) limit(v: string) { return Number(v); }
  async run([what, file]: string[], o: { model?: string; effort?: LlmEffort; batch?: number; limit?: number } = {}) {
    if (what === 'frag') return out(await this.ev.fragmentation());
    if (what === 'merge') return out(await this.ev.mergeChecks(o));
    if (!file) throw new Error('要给提示词文件名，例如 eval labels enrich_v3');
    if (what === 'labels') return out(await this.ev.labels(file, o));
    if (what === 'pairs') return out(await this.ev.pairs(file, o));
    throw new Error(`未知评测 ${what}，可选 labels / pairs / merge / frag`);
  }
}

@Command({ name: 'backfill', description: '回灌过去 N 天：支持时间窗的源按窗口抓，其余正常抓一轮；每个源条数有上限，结束时按源输出条数与花费。选项 --days（默认 30）--dataset（product_intel / leads）--source（源 id）' })
export class BackfillCommand extends CommandRunner {
  constructor(private readonly tasks: TasksService, private readonly backfill: BackfillService,
    private readonly outreach: OutreachService) { super(); }
  @Option({ flags: '--days <n>', description: '回看天数，默认 30' }) days(v: string) { return Number(v); }
  @Option({ flags: '--dataset <id>', description: '只回灌这个数据集' }) dataset(v: string) { return v; }
  @Option({ flags: '--source <id>', description: '只回灌这个源' }) source(v: string) { return v; }
  async run(_: string[], o: { days?: number; dataset?: string; source?: string } = {}) {
    if (o.dataset && !(DATASET_IDS as readonly string[]).includes(o.dataset)) throw new Error(`未知数据集 ${o.dataset}，可选 ${DATASET_IDS.join(' / ')}`);
    const days = o.days || 30;
    await this.outreach.start();
    const r = await this.tasks.run('backfill', 'manual:cli', { days, dataset: o.dataset, source: o.source }, (st) => this.backfill.backfill(st.runId, days, { dataset: o.dataset as DatasetId | undefined, source: o.source }));
    out({ run_id: r.run_id, days: r.output.days, total: r.output.total, sources: r.output.sources, ms: r.ms });
  }
}

@Command({ name: 'hydrate-web', description: `受控补全历史 Web 提及正文：只读公开 HTML，不调用模型、不自动调度。必须显式传 --limit（1～${WEB_HYDRATION_MAX_LIMIT}），默认只处理新候选；传 --retry-transient 才重试临时失败` })
export class HydrateWebCommand extends CommandRunner {
  constructor(private readonly hydration: WebHydrationService, private readonly tasks: TasksService) { super(); }
  @Option({ flags: '--limit <n>', description: `本次最多处理的记录数，必填，范围 1～${WEB_HYDRATION_MAX_LIMIT}` }) limit(v: string) { return Number(v); }
  @Option({ flags: '--retry-transient', description: '显式重试历史临时失败（timeout、HTTP 408/429/5xx、fetch_failed）；每条累计最多 3 次尝试，默认关闭' })
  retryTransient() { return true; }
  async run(_: string[], o: { limit?: number; retryTransient?: boolean } = {}) {
    const limit = Number(o.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > WEB_HYDRATION_MAX_LIMIT) {
      throw new Error(`hydrate-web 必须用 --limit 明确指定本次处理条数（1～${WEB_HYDRATION_MAX_LIMIT}）`);
    }
    const retryTransient = o.retryTransient === true;
    const r = await this.tasks.run('raw_hydration', 'manual:cli', { limit, retry_transient: retryTransient },
      (state) => this.hydration.hydrate(limit, state.runId, { retryTransient }));
    out({ run_id: r.run_id, ...r.output, ms: r.ms });
  }
}

export const COMMANDS = [ObserveCommand, DdlCommand, RunCommand, TopicsRefreshCommand, EvalCommand, BackfillCommand, HydrateWebCommand];
