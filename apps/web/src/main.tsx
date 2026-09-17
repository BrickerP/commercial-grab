import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import App from './App';
import './index.css';
import { Brands } from './pages/Brands';
import { Demands } from './pages/Demands';
import { Overview } from './pages/Overview';
import { Reports } from './pages/Reports';
import { Settings } from './pages/Settings';
import { Stream } from './pages/Stream';

const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: 1, refetchOnWindowFocus: false } } });
const router = createBrowserRouter([
  { path: '/', element: <App />, children: [
    { index: true, element: <Overview /> },
    { path: 'stream', element: <Stream /> },
    { path: 'demands', element: <Demands /> },
    { path: 'brands', element: <Brands /> },
    { path: 'brands/:name', element: <Brands /> },
    { path: 'reports', element: <Reports /> },
    { path: 'settings', element: <Settings /> },
  ] },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode><QueryClientProvider client={qc}><RouterProvider router={router} /></QueryClientProvider></StrictMode>,
);
