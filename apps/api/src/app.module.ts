import { Module } from '@nestjs/common';
import { AnalyticsService } from './analytics/analytics.service';
import { BrandsService } from './brands/brands.service';
import { ClickHouseModule } from './clickhouse/clickhouse.module';
import { BrightDataService } from './collectors/brightdata.service';
import { FreeSourcesService } from './collectors/free-sources.service';
import { SeedImportService } from './collectors/seed-import.service';
import { XService } from './collectors/x.service';
import { AppConfigModule } from './config/config.module';
import { AdminController } from './http/admin.controller';
import { AdminSessionGuard, InternalTokenGuard } from './http/guards';
import { InternalController } from './http/internal.controller';
import { PublicController } from './http/public.controller';
import { SessionService } from './http/session.service';
import { SpaController } from './http/spa.controller';
import { LabelingService } from './labeling/labeling.service';
import { StoreService } from './mentions/store.service';
import { InfoflowService } from './notify/infoflow.service';
import { PushService } from './notify/push.service';

export const CORE_PROVIDERS = [BrandsService, StoreService, AnalyticsService, LabelingService, XService, BrightDataService, FreeSourcesService, SeedImportService, InfoflowService, PushService, SessionService, InternalTokenGuard, AdminSessionGuard];

/** HTTP 应用：控制器顺序决定路由优先级，SPA 兜底放最后。 */
@Module({
  imports: [AppConfigModule, ClickHouseModule],
  controllers: [PublicController, AdminController, InternalController, SpaController],
  providers: CORE_PROVIDERS,
})
export class AppModule {}

/** 命令行：没有控制器。 */
@Module({ imports: [AppConfigModule, ClickHouseModule], providers: CORE_PROVIDERS, exports: CORE_PROVIDERS })
export class CoreModule {}
