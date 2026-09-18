import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';

export function LoginForm({ onDone }: { onDone?: () => void }) {
  const { refresh } = useAuth();
  const [u, setU] = useState('');
  const [p, setP] = useState('');
  const mut = useMutation({ mutationFn: () => api.login(u.trim(), p), onSuccess: () => { refresh(); onDone?.(); } });
  const err = mut.error as ApiError | null;
  return (
    <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); mut.mutate(); }}>
      <label className="grid gap-1.5 text-sm text-fg-tertiary">账号<input className="input" type="text" inputMode="email" autoCapitalize="none" spellCheck={false} placeholder="管理员邮箱" value={u} onChange={(e) => setU(e.target.value)} autoComplete="username" required autoFocus /></label>
      <label className="grid gap-1.5 text-sm text-fg-tertiary">密码<input className="input" type="password" value={p} onChange={(e) => setP(e.target.value)} autoComplete="current-password" required /></label>
      {err && <p role="alert" className="text-sm text-danger">{err.status === 429 ? err.message : '账号或密码不对'}</p>}
      <button className="btn-filled mt-1" type="submit" disabled={mut.isPending}>{mut.isPending ? '登录中…' : '登录'}</button>
    </form>
  );
}
