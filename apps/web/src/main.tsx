import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import App from './App';
import { RouteError } from './components/RouteError';
import '@fontsource-variable/inter';
import './index.css';
import { Overview } from './pages/Overview';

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

const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: 1, refetchOnWindowFocus: false } } });
const router = createBrowserRouter([
  { path: '/', element: <App />, errorElement: <RouteError />, children: [
    { index: true, element: <Overview /> },
    { path: 'brief', lazy: () => import('./pages/Brief').then((m) => ({ Component: m.Brief })) },
    { path: 'weekly', lazy: () => import('./pages/Weekly').then((m) => ({ Component: m.Weekly })) },
    { path: 'weekly/:docId', lazy: () => import('./pages/Weekly').then((m) => ({ Component: m.Weekly })) },
    { path: 'topics', lazy: () => import('./pages/Topics').then((m) => ({ Component: () => <m.Topics /> })) },
    { path: 'blockers', lazy: () => import('./pages/Topics').then((m) => ({ Component: () => <m.Topics blockers /> })) },
    { path: 'topics/:id', lazy: () => import('./pages/TopicDetail').then((m) => ({ Component: m.TopicDetail })) },
    { path: 'timeline', lazy: () => import('./pages/Timeline').then((m) => ({ Component: m.Timeline })) },
    { path: 'marketing/opportunities', lazy: () => import('./pages/Opportunities').then((m) => ({ Component: m.Opportunities })) },
    { path: 'stream', lazy: () => import('./pages/Stream').then((m) => ({ Component: m.Stream })) },
    { path: 'marketing', lazy: () => import('./pages/Marketing').then((m) => ({ Component: m.MarketingPicks })) },
    { path: 'marketing/hits', lazy: () => import('./pages/Marketing').then((m) => ({ Component: m.MarketingHits })) },
    { path: 'marketing/rising', lazy: () => import('./pages/Marketing').then((m) => ({ Component: m.MarketingRising })) },
    { path: 'marketing/creators', lazy: () => import('./pages/Marketing').then((m) => ({ Component: m.MarketingCreators })) },
    { path: 'marketing/ads', lazy: () => import('./pages/Marketing').then((m) => ({ Component: m.MarketingAds })) },
    { path: 'strategy', lazy: () => import('./pages/Strategy').then((m) => ({ Component: m.Strategy })) },
    { path: 'strategy/:tab', lazy: () => import('./pages/Strategy').then((m) => ({ Component: m.Strategy })) },
    { path: 'api-keys', lazy: () => import('./pages/ApiKeys').then((m) => ({ Component: m.ApiKeys })) },
    { path: 'tasks', lazy: () => import('./pages/Tasks').then((m) => ({ Component: m.Tasks })) },
  ] },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode><QueryClientProvider client={qc}><RouterProvider router={router} /></QueryClientProvider></StrictMode>,
);
