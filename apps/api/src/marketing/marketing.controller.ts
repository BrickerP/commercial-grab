// 营销爆款数据集（marketing_ugc）的读接口。/v1/marketing 对外（按 Key 的数据集授权），/api/marketing 给雷达网页（办公网，与其他页面同样可见）。
// 两边同一套查询与口径；字段说明见 /v1/docs。
import { Controller, Get, NotFoundException, Param, Query, Res, UseFilters, UseGuards } from '@nestjs/common';
import { CREATOR_STATUS, UGC_DISCOVERY, UGC_OFFTOPIC, UGC_PLATFORMS, type CreatorWebView } from '@medo-radar/shared';
import type { Response } from 'express';
import { MemberGuard } from '../http/roles';
import { ApiAuthGuard, Dataset } from '../open-api/auth.guard';
import * as P from '../open-api/params';
import { ApiProblem, ProblemFilter } from '../open-api/problem';
import { UGC_SORTS, UgcQueryService, type UgcFilter } from './ugc-query.service';

const rows = (res: Response, n: number) => { res.locals.rows = n; };
export const AD_NETWORKS = ['meta', 'google'] as const;

function itemFilter(q: P.Q): UgcFilter {
  const score = P.str(q, 'min_score', 10);
  const minScore = score === undefined ? undefined : Number(score);
  if (minScore !== undefined && (!Number.isFinite(minScore) || minScore < 0 || minScore > 20)) throw new ApiProblem(400, 'invalid_param', 'min_score 要是 0～20 的数');
  return {
    platform: P.oneOf(q, 'platform', UGC_PLATFORMS), discovery: P.oneOf(q, 'discovery', UGC_DISCOVERY), theme: P.str(q, 'theme', 80), author: P.str(q, 'author', 80), words: P.words(q),
    days: P.int(q, 'days', 7, 1, 30), hitsOnly: P.bool(q, 'hits_only') ?? true, replicable: P.bool(q, 'replicable'), minScore, offtopic: P.oneOf(q, 'offtopic', UGC_OFFTOPIC) ?? 'hide',
  };
}
const adFilter = (q: P.Q) => ({ advertiser: P.str(q, 'advertiser', 80), network: P.oneOf(q, 'network', AD_NETWORKS), activeOnly: P.bool(q, 'active') ?? false, days: P.int(q, 'days', 30, 1, 365) });
function key(platform: string, id: string) {
  if (!(UGC_PLATFORMS as readonly string[]).includes(platform) || !id || id.length > 200) throw new ApiProblem(400, 'invalid_param', 'platform 或 external_id 格式不对');
}

@Controller('v1/marketing')
@Dataset('marketing_ugc')
@UseGuards(ApiAuthGuard)
@UseFilters(ProblemFilter)
export class V1MarketingController {
  constructor(private readonly q: UgcQueryService) {}

  @Get('items')
  async items(@Query() q: P.Q, @Res({ passthrough: true }) res: Response) {
    const out = await this.q.list(itemFilter(q), P.oneOf(q, 'sort', UGC_SORTS) ?? 'score', P.limit(q, 50), P.str(q, 'cursor', 500));
    rows(res, out.data.length);
    return out;
  }
  @Get('items/changes')
  async changes(@Query() q: P.Q, @Res({ passthrough: true }) res: Response) {
    const out = await this.q.changes(P.str(q, 'cursor', 500), P.str(q, 'since', 40), P.limit(q, 200), P.bool(q, 'include_offtopic') ?? false);
    rows(res, out.data.length);
    return out;
  }
  @Get('items/:platform/:external_id')
  async item(@Param('platform') platform: string, @Param('external_id') id: string, @Res({ passthrough: true }) res: Response) {
    key(platform, id);
    const data = await this.q.item(platform, id);
    if (!data) throw new ApiProblem(404, 'not_found', '没有这条内容');
    rows(res, 1);
    return { data };
  }
  @Get('creators')
  async creators(@Query() q: P.Q, @Res({ passthrough: true }) res: Response) {
    const data = await this.q.creators({ status: P.oneOf(q, 'status', CREATOR_STATUS), platform: P.oneOf(q, 'platform', UGC_PLATFORMS), category: P.str(q, 'category', 40) || undefined }, P.limit(q, 100));
    rows(res, data.length);
    return { data };
  }
  @Get('ads')
  async ads(@Query() q: P.Q, @Res({ passthrough: true }) res: Response) {
    const data = await this.q.ads(adFilter(q), P.limit(q, 100));
    rows(res, data.length);
    return { data };
  }
  @Get('picks')
  async picks(@Query() q: P.Q, @Res({ passthrough: true }) res: Response) {
    const out = await this.q.picks(P.str(q, 'day', 10));
    rows(res, out.data.length);
    return out;
  }
}

/** 雷达网页用：与 /v1/marketing 同口径；ApiProblem 也是 HttpException，网页拿到的是 Nest 的普通错误 JSON。 */
@Controller('api/marketing')
@UseGuards(MemberGuard)
export class MarketingController {
  constructor(private readonly q: UgcQueryService) {}

  /** 网页多给 offtopic：当前条件下判为无关、被隐藏的条数（爆款榜用：按 UGC 分排的第一页、没设分数下限、没在看无关条目时才给）。 */
  @Get('items')
  async items(@Query() q: P.Q) {
    const f = itemFilter(q), cursor = P.str(q, 'cursor', 500), sort = P.oneOf(q, 'sort', UGC_SORTS) ?? 'score';
    const count = !cursor && sort === 'score' && f.minScore === undefined && f.hitsOnly && f.offtopic === 'hide';
    const [out, offtopic] = await Promise.all([this.q.list(f, sort, P.limit(q, 50), cursor), count ? this.q.offtopicCount(f) : Promise.resolve(undefined)]);
    return offtopic === undefined ? out : { ...out, offtopic };
  }
  @Get('items/:platform/:external_id')
  async item(@Param('platform') platform: string, @Param('external_id') id: string) {
    key(platform, id);
    const data = await this.q.item(platform, id);
    if (!data) throw new NotFoundException('没有这条内容');
    return { data };
  }
  /**
   * 网页多给三样：各状态人数 counts（页签用，不受 limit 截断）、当前状态下各分类人数 categories（分组用，没有分类的记在 none），
   * 候选的待审批提案 id（有提案才给「去批准」入口）。/v1 不给提案 id。
   */
  @Get('creators')
  async creators(@Query() q: P.Q): Promise<{ data: CreatorWebView[]; counts: Record<string, number>; categories: Record<string, number> }> {
    const platform = P.oneOf(q, 'platform', UGC_PLATFORMS), status = P.oneOf(q, 'status', CREATOR_STATUS);
    const [list, counts, categories, props] = await Promise.all([this.q.creators({ status, platform, category: P.str(q, 'category', 40) || undefined }, P.limit(q, 200)), this.q.creatorCounts(platform), this.q.creatorCategories({ status, platform }), this.q.pendingCreatorProposals()]);
    return { data: list.map((c) => ({ ...c, pending_proposal_id: c.status === 'candidate' ? props.get(`${c.platform}:${c.handle}`) ?? '' : '' })), counts, categories };
  }
  /** per_advertiser：每个竞品最多几条；advertisers 是各竞品符合条件的总条数，网页据此说明有没有截断。 */
  @Get('ads')
  async ads(@Query() q: P.Q) {
    const f = adFilter(q);
    const per = q.per_advertiser === undefined ? undefined : P.int(q, 'per_advertiser', 12, 1, 100);
    const [data, advertisers] = await Promise.all([this.q.ads(f, P.limit(q, 100), per), this.q.adCounts(f)]);
    return { data, advertisers };
  }
  @Get('picks')
  picks(@Query() q: P.Q) { return this.q.picks(P.str(q, 'day', 10)); }
}
