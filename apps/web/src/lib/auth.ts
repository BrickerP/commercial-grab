import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';

/** 管理员登录态：/api/admin/me 返回空 user 即访客（网络出错也按访客处理）。登录 / 退出后刷新全部数据（公开接口按身份裁剪字段）。 */
export function useAuth() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['me'],
    queryFn: async () => { try { return (await api.me()).user; } catch { return ''; } },
    staleTime: 5 * 60_000,
  });
  return { user: q.data ?? '', loading: q.isLoading, refresh: () => qc.invalidateQueries() };
}
