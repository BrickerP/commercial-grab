import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import type { Request } from 'express';
import { SessionService } from './session.service';

@Injectable()
export class InternalTokenGuard implements CanActivate {
  constructor(private readonly session: SessionService) {}
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request>();
    if (!this.session.checkInternal(req.header('x-internal-token'))) throw new UnauthorizedException('internal token required');
    return true;
  }
}

@Injectable()
export class AdminSessionGuard implements CanActivate {
  constructor(private readonly session: SessionService) {}
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request & { adminUser?: string }>();
    const user = this.session.verify((req as any).cookies?.radar_session);
    if (!user) throw new UnauthorizedException('login required');
    req.adminUser = user;
    return true;
  }
}

export const AdminUser = createParamDecorator((_: unknown, ctx: ExecutionContext): string => ctx.switchToHttp().getRequest().adminUser);
