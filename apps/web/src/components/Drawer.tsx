import { X } from 'kubai-icons-react/line';
import { lazy, Suspense, useEffect, useId, useRef, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Loading } from './ui';

const LeadPanel = lazy(() => import('./LeadPanel').then((m) => ({ default: m.LeadPanel })));
const CardPanel = lazy(() => import('./IntelPanels').then((m) => ({ default: m.CardPanel })));
const SuggestionPanel = lazy(() => import('./IntelPanels').then((m) => ({ default: m.SuggestionPanel })));

export type DrawerKind = 'lead' | 'card' | 'suggestion';
/** 抽屉开着哪个对象记在地址参数 open=类型:id 里：可以分享链接，浏览器后退就关上 */
export function useDrawer() {
  const [sp, setSp] = useSearchParams();
  const raw = sp.get('open') || '';
  const i = raw.indexOf(':');
  const open = i > 0 ? { kind: raw.slice(0, i) as DrawerKind, id: raw.slice(i + 1) } : null;
  const show = (kind: DrawerKind, id: string) => { const n = new URLSearchParams(sp); n.set('open', `${kind}:${id}`); setSp(n); };
  const close = () => { const n = new URLSearchParams(sp); n.delete('open'); setSp(n, { replace: true }); };
  return { open, show, close };
}

/** 原生 dialog 做的右侧抽屉：浏览器负责焦点圈定和 Esc；点遮罩关闭。 */
export function Drawer({ title, onClose, children }: { title: ReactNode; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const hid = useId();
  useEffect(() => { const d = ref.current; if (d && !d.open) d.showModal(); }, []);
  return (
    <dialog ref={ref} className="drawer" aria-labelledby={hid} onClose={onClose} onCancel={(e) => { e.preventDefault(); onClose(); }} onClick={(e) => { if (e.target === ref.current) onClose(); }}>
      <div className="flex h-full flex-col">
        <div className="flex shrink-0 items-start justify-between gap-3 px-5 pb-3 pt-[max(1rem,env(safe-area-inset-top))] sm:px-6">
          <h2 id={hid} className="min-w-0 text-lg font-semibold tracking-tight">{title}</h2>
          <button type="button" className="btn-icon -mr-2 shrink-0" onClick={onClose} aria-label="关闭"><X size={18} /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)]">{children}</div>
      </div>
    </dialog>
  );
}

/** 各页面共用：按地址参数打开线索、卡片或建议的抽屉 */
export function EntityDrawer() {
  const { open, show, close } = useDrawer();
  if (!open) return null;
  const fallback = <Drawer title="加载中" onClose={close}><div className="px-6"><Loading lines={6} /></div></Drawer>;
  return (
    <Suspense fallback={fallback}>
      {open.kind === 'lead' && <LeadPanel key={open.id} id={open.id} onClose={close} onOpen={show} />}
      {open.kind === 'card' && <CardPanel key={open.id} id={open.id} onClose={close} />}
      {open.kind === 'suggestion' && <SuggestionPanel key={open.id} id={open.id} onClose={close} />}
    </Suspense>
  );
}
