import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';

export function LoginForm() {
  const { refresh } = useAuth();
  const [u, setU] = useState('');
  const [p, setP] = useState('');
  const mut = useMutation({ mutationFn: () => api.login(u.trim(), p), onSuccess: () => refresh() });
  const err = mut.error as ApiError | null;
  return (
    <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); mut.mutate(); }}>
      <label className="grid gap-1.5 text-sm text-fg-tertiary">邮箱<input className="input" type="email" inputMode="email" autoCapitalize="none" spellCheck={false} placeholder="name@company.com" value={u} onChange={(e) => setU(e.target.value)} autoComplete="username" required autoFocus /></label>
      <label className="grid gap-1.5 text-sm text-fg-tertiary">密码<input className="input" type="password" value={p} onChange={(e) => setP(e.target.value)} autoComplete="current-password" required /></label>
      {err && <p role="alert" className="text-sm text-danger">{err.status === 429 ? err.message : err.status === 401 || err.status === 403 ? '邮箱或密码不对' : err.message}</p>}
      <button className="btn-filled mt-1" type="submit" disabled={mut.isPending}>{mut.isPending ? '登录中…' : '登录'}</button>
    </form>
  );
}
