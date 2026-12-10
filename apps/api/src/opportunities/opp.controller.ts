// 社区机会帖数据集（opportunities）的读接口。/v1/opportunities 对外（按 Key 的数据集授权），/api/opportunities 给雷达网页（办公网，与其他页面同样可见）。
// 两边同一套查询与口径；字段说明见 /v1/docs。
import { Controller, Get, NotFoundException, Param, Query, Res, UseFilters, UseGuards } from '@nestjs/common';
import { OPP_SCENARIOS, REPLY_POLICIES } from '@medo-radar/shared';
import type { Response } from 'express';
import { MemberGuard } from '../http/roles';
import { ApiAuthGuard, Dataset } from '../open-api/auth.guard';
import * as P from '../open-api/params';
import { ApiProblem, ProblemFilter } from '../open-api/problem';
import { OppQueryService, type OppFilter } from './opp-query.service';

const rows = (res: Response, n: number) => { res.locals.rows = n; };

function filter(q: P.Q): OppFilter {
  const community = P.str(q, 'community', 60);
  if (community !== undefined && !/^(r\/)?[A-Za-z0-9_]{2,40}$/.test(community)) throw new ApiProblem(400, 'invalid_param', 'community 写版块名，例如 smallbusiness');
  return {
    scenario: P.oneOf(q, 'scenario', OPP_SCENARIOS), community, replyPolicy: P.oneOf(q, 'reply_policy', REPLY_POLICIES),
    days: P.int(q, 'days', 7, 1, 30), qualified: P.bool(q, 'qualified') ?? true, openOnly: P.bool(q, 'open') ?? false, includePlanted: P.bool(q, 'include_planted') ?? false,
  };
}
function id(v: string): string {
  if (!/^[a-z0-9]{3,16}$/i.test(v ?? '')) throw new ApiProblem(400, 'invalid_param', 'external_id 写 Reddit 帖子 id，例如 1yekwxr');
  return v;
}

@Controller('v1/opportunities')
@Dataset('opportunities')
@UseGuards(ApiAuthGuard)
@UseFilters(ProblemFilter)
export class V1OpportunitiesController {
  constructor(private readonly q: OppQueryService) {}

  @Get('items')
  async items(@Query() q: P.Q, @Res({ passthrough: true }) res: Response) {
    const out = await this.q.list(filter(q), P.limit(q, 50), P.str(q, 'cursor', 500));
    rows(res, out.data.length);
    return out;
  }
  @Get('items/changes')
  async changes(@Query() q: P.Q, @Res({ passthrough: true }) res: Response) {
    const out = await this.q.changes(P.str(q, 'cursor', 500), P.str(q, 'since', 40), P.limit(q, 200), P.bool(q, 'include_planted') ?? false);
    rows(res, out.data.length);
    return out;
  }
  @Get('items/reddit/:external_id')
  async item(@Param('external_id') ext: string, @Query() q: P.Q, @Res({ passthrough: true }) res: Response) {
    const data = await this.q.item(id(ext), P.bool(q, 'include_planted') ?? false);
    if (!data) throw new ApiProblem(404, 'not_found', '没有这条机会帖（疑似托帖要带 include_planted=true）');
    rows(res, 1);
    return { data };
  }
}

/** 雷达网页用：与 /v1/opportunities 同口径；ApiProblem 也是 HttpException，网页拿到的是 Nest 的普通错误 JSON。 */
@Controller('api/opportunities')
@UseGuards(MemberGuard)
export class OpportunitiesController {
  constructor(private readonly q: OppQueryService) {}

  @Get('items')
  items(@Query() q: P.Q) { return this.q.list(filter(q), P.limit(q, 100), P.str(q, 'cursor', 500)); }
  @Get('items/reddit/:external_id')
  async item(@Param('external_id') ext: string, @Query() q: P.Q) {
    const data = await this.q.item(id(ext), P.bool(q, 'include_planted') ?? false);
    if (!data) throw new NotFoundException('没有这条机会帖');
    return { data };
  }
  @Get('communities')
  async communities(@Query() q: P.Q) { return { data: await this.q.communities(P.int(q, 'days', 30, 1, 30)) }; }
}
