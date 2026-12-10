// 成员会话：cookie radar_session = email|exp|hmac。是谁、什么角色、是否启用由 MemberGuard 每次从 members 读。
import { Inject, Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { clientIp } from './client-ip';

const eq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

@Injectable()
export class SessionService {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig) {}
  private sign(payload: string) { return createHmac('sha256', this.cfg.MEDO_RADAR_SESSION_SECRET).update(payload).digest('hex'); }

  /** 带密钥的哈希：限流与识别刷屏用，不落原始 IP。 */
  hashIp(ip: string): string { return this.sign(`ip|${ip}`).slice(0, 16); }
  /** 这个请求的客户端地址哈希（登录锁定、限流的计数键）。 */
  ipKey(req: Request): string { return this.hashIp(clientIp(req, this.cfg.MEDO_RADAR_CLIENT_IP_HEADER)); }
  issue(email: string): string {
    const payload = `${email}|${Math.floor(Date.now() / 1000) + 7 * 86400}`;
    return `${payload}|${this.sign(payload)}`;
  }
  /** 签名合法且没过期返回邮箱，否则 null */
  verify(cookie: string | undefined): string | null {
    if (!cookie || !this.cfg.MEDO_RADAR_SESSION_SECRET) return null;
    const parts = cookie.split('|');
    if (parts.length !== 3) return null;
    const [email, exp, sig] = parts;
    if (!eq(sig, this.sign(`${email}|${exp}`)) || Number(exp) < Date.now() / 1000) return null;
    return email;
  }
}
