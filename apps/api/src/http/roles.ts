// 成员会话与角色：除健康检查和简报只读接口外，/api 都要登录；写操作按 PERMISSIONS 矩阵校验角色。
import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { can, type Permission, type Role } from '@medo-radar/shared';
import type { Request } from 'express';
import { SessionService } from './session.service';

export type MemberCtx = { email: string; role: Role };
export const PERMISSION_KEY = 'wz_permission';
/** 写接口要求的权限；不标的接口只要求登录 */
export const RequirePermission = (p: Permission) => SetMetadata(PERMISSION_KEY, p);

@Injectable()
export class MemberGuard implements CanActivate {
  constructor(private readonly session: SessionService, private readonly reflector: Reflector) {}
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request & { member?: MemberCtx; adminUser?: string }>();
    const user = this.session.verify((req as any).cookies?.radar_session);
    if (!user) throw new UnauthorizedException('login required');
    const member: MemberCtx = { email: user, role: 'admin' };
    req.member = member;
    req.adminUser = user;
    const need = this.reflector.getAllAndOverride<Permission | undefined>(PERMISSION_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (need && !can(member.role, need)) throw new ForbiddenException('没有权限');
    return true;
  }
}

export const CurrentMember = createParamDecorator((_: unknown, ctx: ExecutionContext): MemberCtx => ctx.switchToHttp().getRequest().member);
