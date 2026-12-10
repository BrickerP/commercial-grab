// 账号：成员用邮箱与密码登录，会话 cookie 见 SessionService；管理员在这里管成员（新增、改角色、停用、重置密码）。
import { BadRequestException, Body, Controller, Get, HttpCode, HttpException, HttpStatus, Inject, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { LoginSchema, MemberUpsertBody, PasswordChangeBody, type MeView } from '@medo-radar/shared';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { RateLimiter } from '../common/rate-limit';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { CurrentMember, MemberGuard, RequirePermission, type MemberCtx } from '../http/roles';
import { SessionService } from '../http/session.service';
import { ZodPipe } from '../http/zod.pipe';
import { MembersService } from './members.service';

@Controller('api/admin')
export class AuthController {
  // 登录失败：同一 IP 15 分钟内最多 5 次，之后锁到窗口过去；成功即清零
  private readonly loginFails = new RateLimiter(5, 15 * 60_000);
  // 换 IP 也挡住：全站每小时最多 50 次失败，超过后所有登录暂停到窗口过去
  private readonly globalFails = new RateLimiter(50, 3600_000);
  constructor(private readonly session: SessionService, private readonly members: MembersService, @Inject(APP_CONFIG) private readonly cfg: AppConfig) {}

  /** 锁定中直接 429；返回这次请求的计数键。 */
  private guardAttempt(req: Request): string {
    const key = this.session.ipKey(req);
    const lock = this.loginFails.blocked(key) ? this.loginFails.retryAfter(key) : this.globalFails.blocked('all') ? this.globalFails.retryAfter('all') : 0;
    if (lock) throw new HttpException(`尝试次数太多，${Math.ceil(lock / 60)} 分钟后再试`, HttpStatus.TOO_MANY_REQUESTS);
    return key;
  }
  private fail(key: string) { this.loginFails.hit(key); this.globalFails.hit('all'); }

  @Post('login') @HttpCode(200)
  async login(@Body(new ZodPipe(LoginSchema)) body: z.infer<typeof LoginSchema>, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const key = this.guardAttempt(req);
    const m = await this.members.authenticate(body.user, body.password);
    if (!m) { this.fail(key); throw new UnauthorizedException('账号或密码不对'); }
    this.loginFails.reset(key);
    res.cookie('radar_session', this.session.issue(m.email), { httpOnly: true, sameSite: 'lax', secure: this.cfg.MEDO_RADAR_COOKIE_SECURE, maxAge: 7 * 86400_000, path: '/' });
    return { ok: true, user: m.email, role: m.role };
  }
  @Post('logout') @HttpCode(200)
  logout(@Res({ passthrough: true }) res: Response) { res.clearCookie('radar_session', { path: '/' }); return { ok: true }; }

  @Get('me') @UseGuards(MemberGuard)
  me(@CurrentMember() m: MemberCtx): MeView { return { user: m.email, role: m.role }; }

  /** 改自己的密码：原密码输错和登录失败一起计数。 */
  @Post('password') @HttpCode(200) @UseGuards(MemberGuard)
  async password(@Body(new ZodPipe(PasswordChangeBody)) body: z.infer<typeof PasswordChangeBody>, @CurrentMember() m: MemberCtx, @Req() req: Request) {
    const key = this.guardAttempt(req);
    if (!(await this.members.changePassword(m.email, body.old_password, body.new_password))) { this.fail(key); throw new BadRequestException('原密码不对'); }
    return { ok: true };
  }

  @Get('members') @UseGuards(MemberGuard) @RequirePermission('admin')
  async list() { return { items: await this.members.list() }; }
  @Post('members') @HttpCode(200) @UseGuards(MemberGuard) @RequirePermission('admin')
  async upsert(@Body(new ZodPipe(MemberUpsertBody)) body: z.infer<typeof MemberUpsertBody>, @CurrentMember() m: MemberCtx) {
    try { return { ok: true, item: await this.members.upsert(body, m.email) }; } catch (e) { throw new BadRequestException((e as Error).message); }
  }
}
