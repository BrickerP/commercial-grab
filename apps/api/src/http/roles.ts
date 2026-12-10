// 成员会话与角色：除健康检查和简报只读接口外，/api 都要登录；写操作按 PERMISSIONS 矩阵校验角色。
import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { can, type Permission, type Role } from '@medo-radar/shared';
import type { Request } from 'express';
import { MembersService } from '../auth/members.service';
import { SessionService } from './session.service';

export type MemberCtx = { email: string; role: Role };
export const PERMISSION_KEY = 'wz_permission';
/** 写接口要求的权限；不标的接口只要求登录 */
export const RequirePermission = (p: Permission) => SetMetadata(PERMISSION_KEY, p);

/** 会话签名合法、成员在白名单里且启用才放行；成员停用后已签发的会话随即失效，改角色随即生效（成员信息有 10 秒缓存）。 */
@Injectable()
export class MemberGuard implements CanActivate {
  constructor(private readonly session: SessionService, private readonly members: MembersService, private readonly reflector: Reflector) {}
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request & { member?: MemberCtx; adminUser?: string }>();
    const email = this.session.verify((req as Request & { cookies?: Record<string, string> }).cookies?.radar_session);
    const member = email ? await this.members.active(email) : null;
    if (!member) throw new UnauthorizedException('login required');
    req.member = member;
    req.adminUser = member.email;
    const need = this.reflector.getAllAndOverride<Permission | undefined>(PERMISSION_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (need && !can(member.role, need)) throw new ForbiddenException('没有权限');
    return true;
  }
}

export const CurrentMember = createParamDecorator((_: unknown, ctx: ExecutionContext): MemberCtx => ctx.switchToHttp().getRequest().member);
