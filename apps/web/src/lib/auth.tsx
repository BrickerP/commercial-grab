import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from './api';

/** 管理员登录态：/api/admin/me 200 即已登录；401 视为未登录，不报错。 */
export function useAuth() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['me'],
    queryFn: async () => { try { return (await api.me()).user; } catch { return ''; } },
    staleTime: 5 * 60_000,
  });
  return { user: q.data ?? '', loading: q.isLoading, refresh: () => qc.invalidateQueries({ queryKey: ['me'] }) };
}

export function LoginForm({ onDone }: { onDone?: () => void }) {
  const { refresh } = useAuth();
  const [u, setU] = useState('');
  const [p, setP] = useState('');
  const mut = useMutation({ mutationFn: () => api.login(u, p), onSuccess: () => { refresh(); onDone?.(); } });
  return (
    <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); mut.mutate(); }}>
      <p className="text-sm text-fg-secondary">看数据不用登录。改策略、批提案、改标签、跑任务需要管理员口令。</p>
      <input className="input" placeholder="你的名字（记录是谁改的）" aria-label="用户名" value={u} onChange={(e) => setU(e.target.value)} autoComplete="username" required />
      <input className="input" placeholder="管理员口令" aria-label="口令" type="password" value={p} onChange={(e) => setP(e.target.value)} autoComplete="current-password" required />
      <button className="btn-filled" type="submit" disabled={mut.isPending}>登录</button>
      {mut.error && <p className="text-sm text-danger">登录失败：口令不对</p>}
    </form>
  );
}
