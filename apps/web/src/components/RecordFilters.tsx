import { useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Sliders, X } from 'kubai-icons-react/line';
import '../styles/records.css';

export function useRecordFilters() {
  const [params, setParams] = useSearchParams();
  const set = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    setParams(next, { replace: true });
  };
  return { params, set, clear: () => setParams({}, { replace: true }) };
}

type Option = { value: string; label: string };
export function RecordFilters({ label, scope, choices, changeScope, query, search, placeholder, children, filters, clear }: {
  label: string; scope: string; choices: readonly Option[]; changeScope: (value: string) => void;
  query: string; search: (value: string) => void; placeholder: string; children: ReactNode;
  filters: { label: string; clear: () => void }[]; clear: () => void;
}) {
  const [showFilters, toggle] = useState(false);
  return (
    <div className="records-filters">
      <div role="group" aria-label={label} className="records-views">
        {choices.map((v) => <button type="button" key={v.value} aria-pressed={scope === v.value}
          onClick={() => changeScope(v.value)}>{v.label}</button>)}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <form role="search" className="flex min-w-0 flex-[1_1_14rem] gap-2" onSubmit={(e) => {
          e.preventDefault();
          search(String(new FormData(e.currentTarget).get('term') ?? '').trim());
        }}>
          <input name="term" type="search" aria-label={placeholder} placeholder={placeholder} key={query}
            defaultValue={query} maxLength={240} className="input min-w-0 flex-1" />
          <button className="btn-secondary" type="submit">搜索</button>
        </form>
        <button type="button" className="btn-ghost" onClick={() => toggle(!showFilters)} aria-expanded={showFilters}>
          <Sliders size={16} strokeWidth={1.8} aria-hidden="true" />
          {showFilters ? '收起筛选' : '筛选'}
        </button>
      </div>
      {showFilters && <div className="records-options">{children}</div>}
      {(query || filters.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {[...(query ? [{ label: query, clear: () => search('') }] : []), ...filters].map((v, i) =>
            <button type="button" key={i} className="chip max-w-full" aria-label={'移除筛选 ' + v.label} onClick={v.clear}>
              <span className="truncate">{v.label}</span><X className="shrink-0" size={12} aria-hidden="true" />
            </button>)}
          <button type="button" className="btn-ghost btn-sm" onClick={clear}>全部清除</button>
        </div>
      )}
    </div>
  );
}
