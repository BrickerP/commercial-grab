// 简报接口：简报页（成员登录）与给数字员工的两个只读接口。
// 只读接口不要求登录，两种方式放行：连接来自本机回环地址、且请求没有经过代理的痕迹（按连接的远端地址判断，不信转发头）；
// 或请求头 x-digest-token 等于 MEDO_RADAR_DIGEST_TOKEN（没配就只认回环）。
import { CanActivate, Controller, ExecutionContext, ForbiddenException, Get, Inject, Injectable, Logger, UseGuards } from '@nestjs/common';
import type { DailyEdition, DigestLatestView, FreshnessView, WizBriefItem } from '@medo-radar/shared';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { CurrentMember, MemberGuard, type MemberCtx } from '../http/roles';
import { bjDate } from '../tasks/schedule';
import { OutreachStore } from '../leads/outreach.store';
import { PIPELINES_V2, buildFreshnessMarks } from '../tasks/schedule-v2';
import { TasksService } from '../tasks/tasks.service';
import { WeeklyService } from '../weekly/weekly.service';
import { DigestService } from './digest.service';

/** 经过反向代理或隧道（cloudflared 等）进来的请求会带这些头：带了就不按本机回环放行。 */
const PROXY_HEADERS = ['cf-connecting-ip', 'x-forwarded-for', 'forwarded'];
const isLoopback = (addr: string) => /^(::ffff:)?127\.\d+\.\d+\.\d+$/.test(addr) || addr === '::1';
const sha = (s: string) => createHash('sha256').update(s).digest();

export function digestReadAllowed(req: { socket?: { remoteAddress?: string }; headers: Record<string, string | string[] | undefined> }, token: string): boolean {
  const presented = req.headers['x-digest-token'];
  // 先各自做摘要再比：长度不同也走同样耗时的比较
  if (token && typeof presented === 'string' && presented && timingSafeEqual(sha(presented), sha(token))) return true;
  return isLoopback(req.socket?.remoteAddress ?? '') && PROXY_HEADERS.every((h) => req.headers[h] === undefined);
}

@Injectable()
export class DigestReadGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig) {}
  canActivate(ctx: ExecutionContext): boolean {
    if (!digestReadAllowed(ctx.switchToHttp().getRequest<Request>(), this.cfg.MEDO_RADAR_DIGEST_TOKEN)) throw new ForbiddenException('只允许本机访问或带令牌访问');
    return true;
  }
}

const bullet = (h: { title: string; body: string }) => (h.body ? `${h.title}：${h.body}` : h.title);

@Controller('api')
export class BriefController {
  private readonly logger = new Logger(BriefController.name);
  constructor(private readonly digest: DigestService, private readonly weekly: WeeklyService,
    private readonly tasks: TasksService, private readonly outreach: OutreachStore) {}

  /** 今日实时可用的联系项目，与同日的产品要点在一个入口交付。早报缺席不能阻断人工跟进。 */
  @Get('brief')
  @UseGuards(MemberGuard)
  async brief(@CurrentMember() member: MemberCtx): Promise<DailyEdition> {
    const date = bjDate(new Date());
    let newsUnavailable = false;
    const [inbox, snapshot] = await Promise.all([
      this.outreach.inbox(member),
      this.digest.briefOf(date).catch((e: Error) => {
        this.logger.warn('日报产品要点加载失败 ' + e.name);
        newsUnavailable = true;
        return null;
      }),
    ]);
    const news = new Map<string, WizBriefItem>();
    // 本日旧快照中即使还有已停用的档案字段，也不得据此绕开实时权限或重复推荐。
    for (const it of [...(snapshot?.highlights ?? []), ...Object.values(snapshot?.sections ?? {}).flat()]) {
      if (!['card','suggestion','mention'].includes(it.ref_type)) continue;
      const urls = it.urls.filter((u) => /^https?:\/\/[^\s]+$/i.test(u));
      const key = it.ref_type + ':' + it.ref_id;
      if (urls.length && !news.has(key)) news.set(key, { ref_id: it.ref_id, ref_type: it.ref_type, title: it.title, body: it.body, urls });
    }
    return { date, items: inbox.items, generatedAt: snapshot?.generated_at ?? null, news: [...news.values()], newsUnavailable };
  }

  /** 各板块时间标记（上次成功更新时间 + 下一轮北京时间），前端直接展示，不写「批/流」。 */
  @Get('freshness')
  @UseGuards(MemberGuard)
  async freshness(): Promise<FreshnessView> {
    const kinds = PIPELINES_V2.map((p) => p.kind);
    const map = await this.tasks.lastDoneMap(kinds);
    return buildFreshnessMarks(new Date(), map);
  }

  /** 当天（北京日期）的每日简报：Markdown 与最多 8 条要点；当天还没出就返回空。 */
  @Get('digest/latest')
  @UseGuards(DigestReadGuard)
  async latest(): Promise<DigestLatestView> {
    const date = bjDate(new Date());
    const b = await this.digest.briefOf(date);
    return b ? { date, markdown: b.markdown, highlights: b.highlights.map(bullet) } : { date, markdown: '', highlights: [] };
  }

  /** 刚过去那一周的周报 Markdown；还没出就返回空字段。 */
  @Get('digest/weekly')
  @UseGuards(DigestReadGuard)
  async latestWeekly(): Promise<{ doc_id: string; markdown: string; headline: string }> {
    const doc = await this.weekly.latestWeek();
    return doc ? { doc_id: doc.doc_id, markdown: doc.markdown, headline: doc.headline } : { doc_id: '', markdown: '', headline: '' };
  }
}
