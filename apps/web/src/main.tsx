import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import App from './App';
import './index.css';
import { Brief } from './pages/Brief';
import { Strategy } from './pages/Strategy';
import { Stream } from './pages/Stream';
import { Tasks } from './pages/Tasks';
import { Timeline } from './pages/Timeline';
import { TopicDetail } from './pages/TopicDetail';
import { Topics } from './pages/Topics';

const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: 1, refetchOnWindowFocus: false } } });
const router = createBrowserRouter([
  { path: '/', element: <App />, children: [
    { index: true, element: <Brief /> },
    { path: 'topics', element: <Topics /> },
    { path: 'blockers', element: <Topics blockers /> },
    { path: 'topics/:id', element: <TopicDetail /> },
    { path: 'timeline', element: <Timeline /> },
    { path: 'stream', element: <Stream /> },
    { path: 'strategy', element: <Strategy /> },
    { path: 'strategy/:tab', element: <Strategy /> },
    { path: 'tasks', element: <Tasks /> },
  ] },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode><QueryClientProvider client={qc}><RouterProvider router={router} /></QueryClientProvider></StrictMode>,
);
