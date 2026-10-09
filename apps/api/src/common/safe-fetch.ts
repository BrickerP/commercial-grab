// 抓外部页面 / 订阅源用的 fetch：信息源的地址来自策略（人填的、复盘 Agent 提的、访客建议间接带进来的），
// 不能让它把请求打到集群内网或云厂商的元数据地址上。每一跳（含重定向）都先解析域名、只放行公网地址。
// 解析与连接之间仍有时间差（DNS 重绑定），这里挡的是写错的和顺手试探的地址，不当成唯一防线。
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x.startsWith('::ffff:')) return isPrivateAddress(x.slice(7));
    return x === '::' || x === '::1' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe8') || x.startsWith('fe9') || x.startsWith('fea') || x.startsWith('feb') || x.startsWith('ff');
  }
  return true;   // 不是 IP 字面量：调用方应该先解析
}

export type Resolver = (host: string) => Promise<string[]>;
const dnsResolve: Resolver = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

export async function assertPublicUrl(url: string, resolve: Resolver = dnsResolve): Promise<URL> {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error('地址不合法'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只支持 http(s) 地址');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [host] : await resolve(host);
  if (!addrs.length || addrs.some(isPrivateAddress)) throw new Error('地址指向内网，已拦截');
  return u;
}

/** 手动跟随重定向（最多 maxHops 跳），每一跳都检查目标是不是公网地址。 */
export async function safeFetch(url: string, init: { headers?: Record<string, string>; timeoutMs?: number } = {}, resolve: Resolver = dnsResolve, maxHops = 5): Promise<Response> {
  let cur = url;
  for (let i = 0; i <= maxHops; i++) {
    await assertPublicUrl(cur, resolve);
    const r = await fetch(cur, { headers: init.headers, redirect: 'manual', signal: AbortSignal.timeout(init.timeoutMs ?? 40_000) });
    const loc = r.status >= 300 && r.status < 400 && r.status !== 304 ? r.headers.get('location') : null;
    if (!loc) return r;
    cur = new URL(loc, cur).toString();
  }
  throw new Error('重定向次数过多');
}
