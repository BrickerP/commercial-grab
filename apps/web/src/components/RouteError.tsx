import { useRouteError } from 'react-router-dom';
import { LogoMark } from './Logo';

/** 路由级兜底：加载分块失败（多半是刚发了新版）或页面渲染出错时，给一个能自救的页面，而不是框架默认的报错。 */
export function RouteError() {
  const err = useRouteError() as Error | undefined;
  const chunk = /dynamically imported module|Importing a module script failed|Failed to fetch/i.test(String(err?.message ?? ''));
  return (
    <main className="grid min-h-dvh place-items-center bg-surface-base px-6 text-center">
      <div className="max-w-sm">
        <div className="flex justify-center"><LogoMark size={44} /></div>
        <h1 className="mt-5 text-xl font-semibold tracking-tight">{chunk ? '雷达刚更新了版本' : '这个页面出了点问题'}</h1>
        <p className="mt-2 text-sm text-fg-secondary">{chunk ? '刷新一下就能用上新版本。' : '刷新试试；如果还不行，回到每日简报。'}</p>
        <div className="mt-6 flex justify-center gap-2">
          <a href="/" className="btn-secondary">回到每日简报</a>
          <button type="button" className="btn-filled" onClick={() => window.location.reload()}>刷新</button>
        </div>
      </div>
    </main>
  );
}
