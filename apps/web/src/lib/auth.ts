import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Permission } from '@medo-radar/shared';
import { can as canRole } from '@medo-radar/shared';
import { api, ApiError, type MeView } from './api';

export const ME_KEY = ['me'];

/** 成员登录态：/api/admin/me 返回 401 即未登录（整站显示登录页）；其他错误照常抛出，由外壳显示。 */
export function useAuth() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ME_KEY,
    queryFn: async (): Promise<MeView | null> => {
      try { return await api.me(); } catch (e) { if (e instanceof ApiError && e.status === 401) return null; throw e; }
    },
    staleTime: 5 * 60_000,
  });
  const me = q.data ?? null;
  return {
    user: me?.user ?? '',
    role: me?.role,
    loading: q.isLoading,
    error: q.error,
    can: (p: Permission) => canRole(me?.role, p),
    /** 登录、退出后清掉全部缓存重拉：数据随身份变化 */
    refresh: () => qc.resetQueries(),
  };
}
