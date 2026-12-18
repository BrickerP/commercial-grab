import { AUTH_CONTROLLERS, AUTH_PROVIDERS } from './auth';
import { MemberGuard } from './http/roles';
import { INTEL_CONTROLLERS, INTEL_PROVIDERS } from './intel';
import { LEADS_CONTROLLERS, LEADS_PROVIDERS } from './leads';
import { Module } from '@nestjs/common';
import { AdsController } from './ads/ads.controller';
import { AdsService } from './ads/ads.service';
import { AdsStore } from './ads/ads.store';
import { AnalyticsService } from './analytics/analytics.service';
import { RawLedgerService } from './analytics/raw-ledger.service';
import { ClickHouseModule } from './clickhouse/clickhouse.module';
import { MonidService } from './collectors/monid-client';
import { BackfillService } from './collectors/backfill.service';
import { FreeSourcesService } from './collectors/free-sources.service';
import { MonidCollectService } from './collectors/monid.service';
import { RedditHistory } from './collectors/reddit-history.service';
import { RedditService } from './collectors/reddit.service';
import { XService } from './collectors/x.service';
import { FileLocks } from './common/file-lock';
import { AppConfigModule } from './config/config.module';
import { BriefController } from './digest/brief.controller';
import { DigestService } from './digest/digest.service';
import { EvalService } from './evals/eval.service';
import { FeedbackService } from './feedback/feedback.service';
import { AdminController } from './http/admin.controller';
import { PublicController } from './http/public.controller';
import { SessionService } from './http/session.service';
import { SpaController } from './http/spa.controller';
import { WeeklyAdminController, WeeklyController } from './http/weekly.controller';
import { AdminApiKeysController } from './open-api/admin-keys.controller';
import { ApiAuthGuard } from './open-api/auth.guard';
import { ApiKeysService } from './open-api/keys.service';
import { RequestLogService } from './open-api/request-log.service';
import { SqlService } from './open-api/sql.service';
import { V1Controller } from './open-api/v1.controller';
import { V1Service } from './open-api/v1.service';
import { LabelingService } from './labeling/labeling.service';
import { LlmService } from './llm/llm.service';
import { PurseService } from './sources/purse.service';
import { EndpointHealthService } from './sources/endpoint-health.service';
import { StoreService } from './mentions/store.service';
import { WebHydrationService } from './mentions/web-hydration.service';
import { LessonsService } from './lessons/lessons.service';
import { AnnotationReplayService } from './review/annotation-replay.service';
import { ReviewService } from './review/review.service';
import { SourceStateService } from './sources/source-state.service';
import { StrategyService } from './strategy/strategy.service';
import { BackupService } from './tasks/backup.service';
import { PipelineService } from './tasks/pipeline.service';
import { SchedulerService } from './tasks/scheduler.service';
import { TaskContext } from './tasks/task-context';
import { TasksService } from './tasks/tasks.service';
import { WorkerService } from './tasks/worker.service';
import { TopicsService } from './topics/topics.service';
import { WeeklyService } from './weekly/weekly.service';

export const CORE_PROVIDERS = [TaskContext, FileLocks, StrategyService, StoreService, WebHydrationService, AnalyticsService, RawLedgerService, LlmService, LabelingService, TopicsService, DigestService, AnnotationReplayService, LessonsService, ReviewService,
  MonidService, XService, FreeSourcesService, RedditService, RedditHistory, MonidCollectService, BackfillService, SourceStateService, TasksService, PipelineService, SchedulerService, WorkerService, SessionService, FeedbackService, EvalService, WeeklyService,
  ApiKeysService, RequestLogService, V1Service, SqlService, PurseService, EndpointHealthService, AdsStore, AdsService, MemberGuard, BackupService, ...LEADS_PROVIDERS, ...INTEL_PROVIDERS, ...AUTH_PROVIDERS];

/** 业务服务：API、worker 与命令行共用。调度器和排队任务的认领只由 worker 入口启动（apps/api/src/worker.ts）。 */
@Module({ imports: [AppConfigModule, ClickHouseModule], providers: CORE_PROVIDERS, exports: CORE_PROVIDERS })
export class CoreModule {}

/** 网页与接口进程：控制器顺序决定路由优先级，SPA 兜底放最后。不调度、不执行任务，要跑的任务写成排队记录。 */
@Module({
  imports: [AppConfigModule, ClickHouseModule, CoreModule],
  controllers: [V1Controller, BriefController, PublicController, AdsController, AdminController, AdminApiKeysController, WeeklyController, WeeklyAdminController, ...AUTH_CONTROLLERS, ...LEADS_CONTROLLERS, ...INTEL_CONTROLLERS, SpaController],
  providers: [ApiAuthGuard],
})
export class AppModule {}
