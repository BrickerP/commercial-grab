// 客户端地址：登录锁定、限流按它计数。
import type { Request } from 'express';

export const isLoopback = (addr: string | undefined): boolean => addr === '::1' || /^(::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr ?? '');

/**
 * 经本机隧道对外时所有连接都来自回环，只能靠隧道写入的头（header，小写）区分真实客户端；
 * 连接不是回环时这个头可以被客户端随意伪造，一律用 req.ip（trust proxy 关着时就是连接地址）。
 */
export function clientIp(req: Request, header: string): string {
  const remote = req.socket?.remoteAddress ?? '';
  if (header && isLoopback(remote)) {
    const v = String(req.headers[header] ?? '').split(',')[0].trim();
    if (v) return v;
  }
  return req.ip ?? remote;
}
