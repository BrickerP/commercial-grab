import { useSearchParams } from 'react-router-dom';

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

export function useRecordFilters() {
  const [params, setParams] = useSearchParams();
  const set = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    setParams(next, { replace: true });
  };
  return { params, set, clear: () => setParams({}, { replace: true }) };
}
