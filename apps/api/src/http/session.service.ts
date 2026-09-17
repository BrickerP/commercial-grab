// 管理员会话：cookie radar_session = user|exp|hmac。
import { Inject, Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { APP_CONFIG, type AppConfig } from '../config/config';

const eq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

@Injectable()
export class SessionService {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig) {}
  private sign(payload: string) { return createHmac('sha256', this.cfg.MEDO_RADAR_SESSION_SECRET).update(payload).digest('hex'); }

  checkPassword(pw: string): boolean {
    return Boolean(this.cfg.MEDO_RADAR_ADMIN_PASSWORD) && eq(pw, this.cfg.MEDO_RADAR_ADMIN_PASSWORD);
  }
  issue(user: string): string {
    const payload = `${user}|${Math.floor(Date.now() / 1000) + 7 * 86400}`;
    return `${payload}|${this.sign(payload)}`;
  }
  /** 合法返回用户名，否则 null */
  verify(cookie: string | undefined): string | null {
    if (!cookie || !this.cfg.MEDO_RADAR_SESSION_SECRET) return null;
    const parts = cookie.split('|');
    if (parts.length !== 3) return null;
    const [user, exp, sig] = parts;
    if (!eq(sig, this.sign(`${user}|${exp}`)) || Number(exp) < Date.now() / 1000) return null;
    return user;
  }
  checkInternal(token: string | undefined): boolean {
    return Boolean(this.cfg.MEDO_RADAR_INTERNAL_TOKEN) && Boolean(token) && eq(token as string, this.cfg.MEDO_RADAR_INTERNAL_TOKEN);
  }
}
