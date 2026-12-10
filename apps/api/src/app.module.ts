import { AUTH_CONTROLLERS, AUTH_PROVIDERS } from './auth';
import { MemberGuard } from './http/roles';
import { INTEL_CONTROLLERS, INTEL_PROVIDERS } from './intel';
import { LEADS_CONTROLLERS, LEADS_PROVIDERS } from './leads';
import { Module } from '@nestjs/common';
import { AnalyticsService } from './analytics/analytics.service';
import { DatasetOverviewService } from './analytics/dataset-overview.service';
import { ClickHouseModule } from './clickhouse/clickhouse.module';
import { GlasserService } from './collectors/glasser';
import { BackfillService } from './collectors/backfill.service';
import { FreeSourcesService } from './collectors/free-sources.service';
import { MonidCollectService } from './collectors/monid.service';
import { RedditService } from './collectors/reddit.service';
import { XService } from './collectors/x.service';
import { AppConfigModule } from './config/config.module';
import { loadConfig } from './config/config';
import { DigestService } from './digest/digest.service';
import { EvalService } from './evals/eval.service';
import { FeedbackService } from './feedback/feedback.service';
import { AdminController } from './http/admin.controller';
import { AdminSessionGuard } from './http/guards';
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
import { MarketingController, V1MarketingController } from './marketing/marketing.controller';
import { UgcCollectService } from './marketing/ugc-collect.service';
import { UgcCurateService } from './marketing/ugc-curate.service';
import { UgcQueryService } from './marketing/ugc-query.service';
import { UgcStore } from './marketing/ugc.store';
import { LlmService } from './llm/llm.service';
import { OpportunitiesController, V1OpportunitiesController } from './opportunities/opp.controller';
import { OppQueryService } from './opportunities/opp-query.service';
import { OppService } from './opportunities/opp.service';
import { OppStore } from './opportunities/opp.store';
import { PurseService } from './sources/purse.service';
import { StoreService } from './mentions/store.service';
import { ReviewService } from './review/review.service';
import { SourceStateService } from './sources/source-state.service';
import { StrategyService } from './strategy/strategy.service';
import { PipelineService } from './tasks/pipeline.service';
import { SchedulerService } from './tasks/scheduler.service';
import { TaskContext } from './tasks/task-context';
import { TasksService } from './tasks/tasks.service';
import { TopicsService } from './topics/topics.service';
import { WeeklyService } from './weekly/weekly.service';

export const CORE_PROVIDERS = [TaskContext, StrategyService, StoreService, AnalyticsService, LlmService, LabelingService, TopicsService, DigestService, ReviewService,
  GlasserService, XService, FreeSourcesService, RedditService, MonidCollectService, BackfillService, SourceStateService, TasksService, PipelineService, SessionService, AdminSessionGuard, FeedbackService, EvalService, WeeklyService,
  ApiKeysService, RequestLogService, V1Service, SqlService, DatasetOverviewService, PurseService, UgcStore, UgcCollectService, UgcCurateService, UgcQueryService,
  OppStore, OppService, OppQueryService, MemberGuard, ...LEADS_PROVIDERS, ...INTEL_PROVIDERS, ...AUTH_PROVIDERS];

const scheduler = loadConfig().MEDO_RADAR_SCHEDULER && process.env.NODE_ENV !== 'test';

/** HTTP 应用：控制器顺序决定路由优先级，SPA 兜底放最后。定时任务只在这里注册。 */
@Module({
  imports: [AppConfigModule, ClickHouseModule],
  controllers: [V1MarketingController, V1OpportunitiesController, V1Controller, PublicController, MarketingController, OpportunitiesController, AdminController, AdminApiKeysController, WeeklyController, WeeklyAdminController, ...AUTH_CONTROLLERS, ...LEADS_CONTROLLERS, ...INTEL_CONTROLLERS, SpaController],
  providers: [...CORE_PROVIDERS, ApiAuthGuard, ...(scheduler ? [SchedulerService] : [])],
})
export class AppModule {}

/** 命令行 / 测试：没有控制器、没有定时任务。 */
@Module({ imports: [AppConfigModule, ClickHouseModule], providers: CORE_PROVIDERS, exports: CORE_PROVIDERS })
export class CoreModule {}
