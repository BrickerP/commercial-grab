import { useQuery } from '@tanstack/react-query';
import { ledgerFocus, platformLedger, type RawLedgerRow } from '@medo-radar/shared';
import { useState } from 'react';
import { api } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { Empty, Loading, Select } from './ui';

const filters = [
  { value:'open', label:'还有未结原文' }, { value:'failure', label:'发生技术失败' },
  { value:'waiting', label:'等待复查' }, { value:'expired', label:'排队时过期' },
  { value:'all', label:'全部平台（含零条）' },
];
const number = (n: number) => n.toLocaleString('zh-CN');

function PlatformRow({ row, filter }: { row: RawLedgerRow; filter: string }) {
  const focus=ledgerFocus(row,filter);
  const name = row.platform === 'meta_ad' ? 'Meta 广告' : row.label || row.platform || '未标记平台';
  return (
    <li className="py-3">
      <details>
        <summary>
          <span className="font-medium">{name}</span>
          <span className="ml-3 inline-block whitespace-nowrap text-sm">{focus.label} {number(focus.count)} 条</span>
          <span className="ml-3 inline-block whitespace-nowrap text-sm text-fg-secondary">共 {number(row.raw)} 条</span>
        </summary>
        <div className="mt-2 space-y-1 text-sm text-fg-secondary">
          <p>待处理 {number(row.pending)}，等待复查 {number(row.waiting)}，技术失败 {number(row.technicalFailure)}。</p>
          <p>已终结 {number(row.terminal)} 条，含明确排除及仅作佐证的材料。</p>
          <p>入库时已过期 {number(row.expiredAtFetch)}，排队时过期 {number(row.expiredInQueue)}。
            其余未进入调查的原文中，不可用 {number(row.invalidUnavailable)}，链接无效 {number(row.invalidLink)}，初筛排除 {number(row.priorityZero)}。</p>
        </div>
      </details>
    </li>
  );
}

/** 全库核对按需加载。任务列表每 15 秒更新时不能同时扫描全部历史原文。 */
function Balance() {
  const [filter, setFilter] = useState('open');
  const [take, setTake] = useState(6);
  const query = useQuery({
    queryKey:['raw-ledger'],queryFn:api.rawLedger,staleTime:60_000,
    retry:false,refetchOnWindowFocus:false,refetchOnReconnect:false,
  });
  const report = query.data;
  const view = report && platformLedger(report,filter);
  const refresh = <button type="button" className="btn-secondary btn-sm" onClick={() => void query.refetch()}
    disabled={query.isFetching}>{query.isFetching ? '正在核对…' : '重新核对'}</button>;
  if (query.isLoading) return <Loading lines={2} />;
  if (query.error || !view || !report) return (
    <div role="alert" className="manage-line manage-inset">
      <p>{query.error ? '未能读取全库原文。' : '平台明细与合计未能核对，请稍后重试。'}</p>{refresh}
    </div>
  );
  const t = report.totals;
  return (
    <div className="manage-inset space-y-3">
      <div className="manage-row">
        <div className="manage-main">
          <h3 className="font-medium">全库还有 {number(view.outstanding)} 条原文未结</h3>
          <p>待处理 {number(t.pending)}，等待复查 {number(t.waiting)}，技术失败 {number(t.technicalFailure)}。</p>
          <p className="manage-meta">截至 {fmtDateTime(report.asOf)}，共 {number(t.raw)} 条原文，含历史材料。与单次调查有重叠，不能相加。</p>
        </div>
        {refresh}
      </div>
      {t.expiredInQueue > 0 && <p className="text-sm">另有 {number(t.expiredInQueue)} 条在排队时过期，已移出未结数。复核仍在有效期内的历史资料时，可选临近到期优先。</p>}
      <div className="manage-tools">
        <Select label="按原文状态查看平台" value={filter} options={filters}
          onChange={(value) => { setFilter(value); setTake(6); }} />
        <span className="manage-meta">{view.rows.length} 个平台 · 仅筛选本次查看</span>
      </div>
      {view.rows.length ? <ul className="divide-y divide-border-l1">
        {view.rows.slice(0,take).map((row) => <PlatformRow key={row.platform} row={row} filter={filter} />)}
      </ul> : <Empty text="没有符合当前条件的平台" />}
      {view.rows.length > take && <button type="button" className="btn-ghost btn-sm"
        onClick={() => setTake(take+6)}>继续查看平台</button>}
    </div>
  );
}

export function SourceBalance() {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>按平台核对全库未结原文</summary>
      {open && <Balance />}
    </details>
  );
}
