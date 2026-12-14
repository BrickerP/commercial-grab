import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, Navigate, RouterProvider, useLocation } from 'react-router-dom';
import App from './App';
import { RouteError } from './components/RouteError';
import '@fontsource-variable/inter';
import './index.css';
import { ApiError } from './lib/api';
import { ME_KEY } from './lib/auth';
import { ContactDesk } from './pages/ContactDesk';

// 发版后旧标签页加载不到上一版的分块：自动刷新一次拿新版本（用 sessionStorage 防止死循环）
window.addEventListener('vite:preloadError', (e) => {
  try {
    if (sessionStorage.getItem('radar-reloaded')) return;
    sessionStorage.setItem('radar-reloaded', '1');
  } catch { /* 存储不可用时照样刷新 */ }
  e.preventDefault();
  window.location.reload();
});
window.addEventListener('load', () => { setTimeout(() => { try { sessionStorage.removeItem('radar-reloaded'); } catch { /* 忽略 */ } }, 10_000); });

// 会话过期：任何请求拿到 401 都把登录态清空，外壳随即切回登录页
/** 旧的内容流、产品动态地址：带着筛选参数跳到共享证据库的对应页签 */
function ToEvidence({ tab }: { tab: string }) {
  const { search } = useLocation();
  const sp = new URLSearchParams(search);
  sp.set('tab', tab);
  return <Navigate to={`/evidence?${sp}`} replace />;
}

const qc: QueryClient = new QueryClient({
  queryCache: new QueryCache({ onError: (e) => { if (e instanceof ApiError && e.status === 401) qc.setQueryData(ME_KEY, null); } }),
  defaultOptions: { queries: { staleTime: 60_000, refetchOnWindowFocus: false, retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 1 } },
});
const router = createBrowserRouter([
  { path: '/', element: <App />, errorElement: <RouteError />, children: [
    { index: true, element: <ContactDesk /> },
    { path: 'intel', lazy: () => import('./pages/Intel').then((m) => ({ Component: m.Intel })) },
    { path: 'intel/:tab', lazy: () => import('./pages/Intel').then((m) => ({ Component: m.Intel })) },
    { path: 'leads', element: <Navigate to="/" replace /> },
    { path: 'profiles', lazy: () => import('./pages/Leads').then((m) => ({ Component: m.Leads })) },
    { path: 'evidence', lazy: () => import('./pages/Evidence').then((m) => ({ Component: m.Evidence })) },
    { path: 'config', lazy: () => import('./pages/Config').then((m) => ({ Component: m.Config })) },
    { path: 'config/:tab', lazy: () => import('./pages/Config').then((m) => ({ Component: m.Config })) },
    { path: 'config/:tab/:sub', lazy: () => import('./pages/Config').then((m) => ({ Component: m.Config })) },
    // 旧入口：保留成子页或跳到新页面，不出现在侧栏
    { path: 'brief', lazy: () => import('./pages/DailyBrief').then((m) => ({ Component: m.DailyBrief })) },
    { path: 'weekly', lazy: () => import('./pages/Weekly').then((m) => ({ Component: m.Weekly })) },
    { path: 'weekly/:docId', lazy: () => import('./pages/Weekly').then((m) => ({ Component: m.Weekly })) },
    { path: 'topics', lazy: () => import('./pages/Topics').then((m) => ({ Component: () => <m.Topics /> })) },
    { path: 'blockers', lazy: () => import('./pages/Topics').then((m) => ({ Component: () => <m.Topics blockers /> })) },
    { path: 'topics/:id', lazy: () => import('./pages/TopicDetail').then((m) => ({ Component: m.TopicDetail })) },
    { path: 'timeline', element: <ToEvidence tab="timeline" /> },
    { path: 'stream', element: <ToEvidence tab="all" /> },
    { path: 'strategy', element: <Navigate to="/config/strategy" replace /> },
    { path: 'strategy/:tab', lazy: () => import('./pages/Strategy').then((m) => ({ Component: m.StrategyRedirect })) },
    { path: 'tasks', element: <Navigate to="/config/tasks" replace /> },
    { path: 'api-keys', element: <Navigate to="/config/api-keys" replace /> },
    { path: '*', element: <Navigate to="/" replace /> },
  ] },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode><QueryClientProvider client={qc}><RouterProvider router={router} /></QueryClientProvider></StrictMode>,
);
