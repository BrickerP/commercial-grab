import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router-dom';
import App from './App';
import { RouteError } from './components/RouteError';
import '@fontsource-variable/inter';
import './index.css';
import { ApiError } from './lib/api';
import { ME_KEY } from './lib/auth';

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
const qc: QueryClient = new QueryClient({
  queryCache: new QueryCache({ onError: (e) => { if (e instanceof ApiError && e.status === 401) qc.setQueryData(ME_KEY, null); } }),
  defaultOptions: { queries: { staleTime: 60_000, refetchOnWindowFocus: false, retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 1 } },
});
const router = createBrowserRouter([
  { path: '/', element: <App />, errorElement: <RouteError />, children: [
    { index: true, lazy: () => import('./radar/CustomerContacts').then((m) => ({ Component: m.CustomerContacts })) },
    { path: 'intel', lazy: () => import('./radar/ProductIntel').then((m) => ({ Component: m.ProductIntel })) },
    { path: 'dossiers', lazy: () => import('./radar/Dossiers').then((m) => ({ Component: m.Dossiers })) },
    { path: 'profiles', element: <Navigate to="/dossiers" replace /> },
    { path: 'evidence', element: <Navigate to="/dossiers?tab=evidence" replace /> },
    { path: 'discovery', lazy: () => import('./pages/Config').then((m) => ({ Component: m.Strategy })) },
    { path: 'standards', lazy: () => import('./pages/Config').then((m) => ({ Component: m.Standards })) },
    { path: 'operations', lazy: () => import('./pages/Config').then((m) => ({ Component: m.Operations })) },
    { path: 'access', lazy: () => import('./pages/Config').then((m) => ({ Component: m.Access })) },
    { path: '*', element: <p role="alert">没有找到这个页面。</p> },
  ] },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode><QueryClientProvider client={qc}><RouterProvider router={router} /></QueryClientProvider></StrictMode>,
);
