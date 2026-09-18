// 管理员会话：cookie radar_session = user|exp|hmac。
import { Inject, Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { APP_CONFIG, type AppConfig } from '../config/config';

const eq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

@Injectable()
export class SessionService {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig) {}
  private sign(payload: string) { return createHmac('sha256', this.cfg.MEDO_RADAR_SESSION_SECRET).update(payload).digest('hex'); }

  /** 账号与口令都对才返回规范化的账号名；配置了 MEDO_RADAR_ADMIN_USER 时账号必须是它（不分大小写）。 */
  checkLogin(user: string, pw: string): string | null {
    const expected = this.cfg.MEDO_RADAR_ADMIN_USER;
    const userOk = !expected || user.trim().toLowerCase() === expected.toLowerCase();
    const pwOk = Boolean(this.cfg.MEDO_RADAR_ADMIN_PASSWORD) && eq(pw, this.cfg.MEDO_RADAR_ADMIN_PASSWORD);
    return userOk && pwOk ? (expected || user.trim()) : null;
  }
  /** 带密钥的哈希：限流与识别刷屏用，不落原始 IP。 */
  hashIp(ip: string): string { return this.sign(`ip|${ip}`).slice(0, 16); }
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
    // 配了固定账号后，之前用别的名字签发的会话一律作废
    const expected = this.cfg.MEDO_RADAR_ADMIN_USER;
    if (expected && user.toLowerCase() !== expected.toLowerCase()) return null;
    return user;
  }
}
