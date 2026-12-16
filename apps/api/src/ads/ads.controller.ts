// 产品情报的竞品在投广告：网页「产品情报」页读，成员登录即可。
import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import type { AdView } from '@medo-radar/shared';
import { MemberGuard } from '../http/roles';
import * as P from '../open-api/params';
import { AdsStore } from './ads.store';

@Controller('api/ads')
@UseGuards(MemberGuard)
export class AdsController {
  constructor(private readonly ads: AdsStore) {}

  /** product：竞品 slug（产品名单里的 name）；days：近多少天见到过的，默认 30。 */
  @Get()
  async list(@Query() q: P.Q): Promise<{ items: AdView[] }> {
    return { items: await this.ads.list({ product: P.str(q, 'product', 40), days: P.int(q, 'days', 30, 1, 365) }, P.limit(q, 200, 500), P.int(q, 'offset', 0, 0, 1000000)) };
  }
}
