// /v1 鉴权与限流。
// - 带 Key（Authorization: Bearer rdr_… 或 X-API-Key）：按 Key 的权限范围与每分钟限额放行。
// - 不带 Key：只有从办公网入口（MEDO_RADAR_OFFICE_HOSTS）进来的读请求放行，按 IP 每分钟限额；公网入口一律要 Key。
//   办公网入口挂在只对公司出口开放的负载均衡上（集群里另有一条同主机名、经 OAuth 门禁的公网 Ingress，目前没有 DNS 指向它）；公网入口的 Ingress 只转发 radar-api 主机名的 /v1。
//   判断用发到应用的 Host 头，不用 X-Forwarded-Host（trust proxy 下 req.hostname 会读它）。控制器开着 use-forwarded-headers，客户端的 X-Forwarded-Host
//   会被当成发给后端的 Host，所以公网 Ingress 用 upstream-vhost 把 Host 钉成 radar-api 主机名（deploy/kubernetes.yaml），两边缺一不可。
// - 无效 Key 按 IP 限流（每分钟 30 次），挡住在公网乱猜 Key 打满数据库。
// - SQL 接口另有每分钟限额，且必须带有 sql 权限的 Key。
// 每个响应都带 RateLimit-Limit / RateLimit-Remaining / RateLimit-Reset；超限 429 带 Retry-After。
import { CanActivate, ExecutionContext, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { API_ANON_RATE_PER_MIN, DATASETS, type ApiScope } from '@medo-radar/shared';
import type { Request, Response } from 'express';
import { RateLimiter } from '../common/rate-limit';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { SessionService } from '../http/session.service';
import { ApiKeysService, type ApiClient } from './keys.service';
import { ApiProblem } from './problem';
import { RequestLogService } from './request-log.service';

export const SCOPE_KEY = 'v1:scope';
/** 接口需要的权限：默认 read；SQL 接口标 sql。public = 不需要鉴权（文档、健康检查）。 */
export const Scope = (s: ApiScope | 'public') => SetMetadata(SCOPE_KEY, s);

export type V1Request = Request & { apiClient?: ApiClient; apiAnon?: boolean; ipHash?: string; startedAt?: number };

export const BAD_KEY_PER_MIN = 30;
/** 请求行里的 Host（去掉端口）。 */
export function hostOf(req: Request): string {
  return String(req.headers.host ?? '').trim().toLowerCase().replace(/:\d+$/, '');
}

export function keyOf(req: Request): string {
  const auth = String(req.headers.authorization ?? '');
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  return String(req.headers['x-api-key'] ?? '').trim();
}

@Injectable()
export class ApiAuthGuard implements CanActivate {
  private readonly perMin = new RateLimiter(API_ANON_RATE_PER_MIN, 60_000);
  private readonly sqlPerMin = new RateLimiter(60, 60_000);
  private readonly badKeys = new RateLimiter(BAD_KEY_PER_MIN, 60_000);
  private readonly office: Set<string>;
  constructor(private readonly reflector: Reflector, private readonly keys: ApiKeysService, private readonly session: SessionService, private readonly requests: RequestLogService, @Inject(APP_CONFIG) cfg: AppConfig) {
    this.office = new Set(cfg.MEDO_RADAR_OFFICE_HOSTS.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const scope = this.reflector.getAllAndOverride<ApiScope | 'public'>(SCOPE_KEY, [ctx.getHandler(), ctx.getClass()]) ?? 'read';
    const req = ctx.switchToHttp().getRequest<V1Request>();
    const res = ctx.switchToHttp().getResponse<Response>();
    req.startedAt = Date.now();
    req.ipHash = this.session.hashIp(req.ip ?? '');
    if (scope === 'public') return true;
    // 每次调用记一行（含被拒的）：谁、哪个接口、结果、耗时、返回条数（接口把条数写在 res.locals.rows）
    res.once('finish', () => this.requests.add({ ts: new Date(req.startedAt ?? Date.now()), key_id: req.apiClient?.key_id ?? '', ip_hash: req.ipHash ?? '', method: req.method,
      route: String((req.route as { path?: string } | undefined)?.path ?? req.path).slice(0, 120), status: res.statusCode, ms: Date.now() - (req.startedAt ?? Date.now()), rows: Number(res.locals.rows ?? 0) }));
    const secret = keyOf(req);
    const now = Date.now();
    if (secret) {
      const ipKey = `bad:${req.ipHash}`;
      if (this.badKeys.blocked(ipKey, now)) {
        const retry = String(this.badKeys.retryAfter(ipKey, now));
        throw new ApiProblem(429, 'rate_limited', `无效 Key 尝试太多，${retry} 秒后再试`, { 'Retry-After': retry });
      }
      const client = await this.keys.verify(secret);
      if (!client) { this.badKeys.hit(ipKey, now); throw new ApiProblem(401, 'invalid_key', 'API Key 无效、已过期或已吊销'); }
      req.apiClient = client;
      if (!client.scopes.includes(scope)) throw new ApiProblem(403, 'insufficient_scope', `这把 Key 没有 ${scope} 权限`);
      if (!client.datasets.includes('*') && !client.datasets.includes(DATASETS[0].id)) throw new ApiProblem(403, 'dataset_forbidden', `这把 Key 没有 ${DATASETS[0].id} 数据集的权限`);
      this.take(this.perMin, `k:${client.key_id}`, client.rate_per_min, res, now);
      if (scope === 'sql') this.take(this.sqlPerMin, `k:${client.key_id}`, client.sql_per_min, res, now, false);
      return true;
    }
    if (scope === 'sql') throw new ApiProblem(401, 'key_required', 'SQL 接口要带有 sql 权限的 API Key');
    if (!this.office.has(hostOf(req))) throw new ApiProblem(401, 'key_required', '公网访问要带 API Key（Authorization: Bearer rdr_…）');
    req.apiAnon = true;
    this.take(this.perMin, `ip:${req.ipHash}`, API_ANON_RATE_PER_MIN, res, now);
    return true;
  }

  private take(rl: RateLimiter, key: string, limit: number, res: Response, now: number, headers = true): void {
    if (rl.blocked(key, now, limit)) {
      const retry = String(rl.retryAfter(key, now));
      throw new ApiProblem(429, 'rate_limited', `超过每分钟 ${limit} 次的限额，${retry} 秒后再试`, { 'Retry-After': retry, 'RateLimit-Limit': String(limit), 'RateLimit-Remaining': '0', 'RateLimit-Reset': retry });
    }
    rl.hit(key, now);
    if (headers) {
      res.setHeader('RateLimit-Limit', String(limit));
      res.setHeader('RateLimit-Remaining', String(rl.remaining(key, now, limit)));
      res.setHeader('RateLimit-Reset', String(rl.retryAfter(key, now) || 60));
    }
  }
}
