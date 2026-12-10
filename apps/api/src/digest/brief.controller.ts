// 简报接口：简报页（成员登录）与给数字员工的两个只读接口。
// 只读接口不要求登录，两种方式放行：连接来自本机回环地址、且请求没有经过代理的痕迹（按连接的远端地址判断，不信转发头）；
// 或请求头 x-digest-token 等于 MEDO_RADAR_DIGEST_TOKEN（没配就只认回环）。
import { CanActivate, Controller, ExecutionContext, ForbiddenException, Get, Inject, Injectable, Query, UseGuards } from '@nestjs/common';
import type { DigestLatestView, FreshnessView, WeeklyDoc, WeeklyMeta, WizBrief, WizBriefItem } from '@medo-radar/shared';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { MemberGuard } from '../http/roles';
import { bjDate } from '../tasks/schedule';
import { Optional } from '@nestjs/common';
import { LeadStore } from '../leads/lead.store';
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
  constructor(private readonly digest: DigestService, private readonly weekly: WeeklyService, @Optional() private readonly tasks?: TasksService, @Optional() private readonly leadStore?: LeadStore) {}

  /** 简报页：daily 给最近一份每日简报和最近一份周报的摘要；weekly 给最近一份周报的正文。 */
  @Get('brief')
  @UseGuards(MemberGuard)
  async brief(@Query('type') type?: string): Promise<{ brief: WizBrief | null; weekly: WeeklyMeta | WeeklyDoc | null }> {
    const meta = (await this.weekly.list(1))[0] ?? null;
    if (type === 'weekly') {
      const doc = meta ? await this.weekly.get(meta.doc_id) : undefined;
      if (!doc) return { brief: null, weekly: null };
      const { data: _data, ...rest } = doc;
      return { brief: null, weekly: rest };
    }
    const brief = await this.digest.latestBrief();
    if (brief && this.leadStore) await this.attachCurrentStatuses(brief);
    return { brief, weekly: meta };
  }

  /** 各板块时间标记（上次成功更新时间 + 下一轮北京时间），前端直接展示，不写「批/流」。 */
  @Get('freshness')
  @UseGuards(MemberGuard)
  async freshness(): Promise<FreshnessView> {
    const kinds = PIPELINES_V2.map((p) => p.kind);
    const map = this.tasks ? await this.tasks.lastDoneMap(kinds) : {};
    return buildFreshnessMarks(new Date(), map);
  }

  /** 给简报里的线索条目补上「现在的状态与领取人」，与生成简报时的快照状态并列展示。 */
  private async attachCurrentStatuses(b: WizBrief): Promise<void> {
    const items: WizBriefItem[] = [...(b.highlights ?? []), ...Object.values(b.sections ?? {}).flat()];
    const leadIds = [...new Set(items.filter((it) => it.ref_type === 'lead' && it.ref_id).map((it) => it.ref_id))];
    if (!leadIds.length || !this.leadStore) return;
    const leads = await this.leadStore.leadsByIds(leadIds);
    const byId = new Map(leads.map((l) => [l.lead_id, l]));
    for (const it of items) {
      if (it.ref_type !== 'lead') continue;
      const cur = byId.get(it.ref_id);
      if (!cur) continue;
      it.snapshot_status ??= cur.queue === 'priority' ? '销售待领取' : '待评估';
      it.current_status = cur.status;
      it.current_owner = cur.owner_email;
    }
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
