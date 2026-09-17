// MeDo 雷达 前端数据层：所有请求走同源 /api，写接口带 cookie。类型与枚举来自 @medo-radar/shared。
import type { Brand, Config, Demand, Mention, Overview, Report, Usage } from '@medo-radar/shared';
export type { Brand, Config, Demand, Mention, Overview, Report, Usage };

export class ApiError extends Error { status: number; constructor(status: number, msg: string) { super(msg); this.status = status; } }

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...init });
  if (!r.ok) throw new ApiError(r.status, (await r.text()) || r.statusText);
  return r.json() as Promise<T>;
}
const qs = (o: Record<string, unknown>) =>
  Object.entries(o).filter(([, v]) => v !== '' && v !== undefined && v !== null && v !== false).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');

export const api = {
  overview: (p: { days?: number; brand?: string } = {}) => call<Overview>(`/api/overview?${qs(p)}`),
  mentions: (p: Record<string, unknown>) => call<{ items: Mention[] }>(`/api/mentions?${qs(p)}`),
  demands: (p: { status?: string; signal_type?: string } = {}) => call<{ items: Demand[] }>(`/api/demands?${qs(p)}`),
  reports: (report_type = '') => call<{ items: Report[] }>(`/api/reports?${qs({ report_type })}`),
  usage: () => call<Usage>('/api/usage'),
  config: () => call<Config>('/api/config'),
  me: () => call<{ user: string }>('/api/admin/me'),
  login: (user: string, password: string) => call<{ ok: boolean; user: string }>('/api/admin/login', { method: 'POST', body: JSON.stringify({ user, password }) }),
  putConfig: (key: string, value: unknown) => call<{ ok: boolean }>('/api/admin/config', { method: 'PUT', body: JSON.stringify({ key, value }) }),
  override: (b: { platform: string; external_id: string; field: string; value: string }) => call<{ ok: boolean }>('/api/admin/overrides', { method: 'POST', body: JSON.stringify(b) }),
  updateDemand: (b: Partial<Demand> & { demand_id: string }) => call<{ ok: boolean }>('/api/admin/demands', { method: 'POST', body: JSON.stringify(b) }),
  rebuildDemands: () => call<{ clusters: number }>('/api/admin/demands/rebuild', { method: 'POST' }),
};

export { BRAND_LABEL, PLATFORM_LABEL, SENTIMENT_LABEL, DIRECTION_LABEL, DEMAND_STATUS } from '@medo-radar/shared';
export { SIGNAL_TYPES as SIGNALS } from '@medo-radar/shared';
export const SIGNAL_COLOR: Record<string, string> = {
  用户诉求: 'bg-signal-demand', 使用受阻: 'bg-signal-blocker', 定价与额度: 'bg-signal-pricing',
  口碑评价: 'bg-signal-sentiment', 竞品动作: 'bg-signal-competitor', 赛道事件: 'bg-signal-industry',
};
