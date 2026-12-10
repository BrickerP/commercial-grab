// 预算横幅：只给管理员看（花费只对管理员开放）。某个数据集本月花到月上限的 80% 显示黄色；日预算、月上限或竞品停采线到了、付费采集已停显示红色。
// 和开发机上的如流预算提醒读同一份状态（/api/admin/budget-status 与 /v1/budget 同口径）。
import { useQuery } from '@tanstack/react-query';
import { TriangleAlert } from 'kubai-icons-react/line';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';

export function BudgetBanner() {
  const { can } = useAuth();
  const admin = can('admin');
  const q = useQuery({ queryKey: ['budget-status'], queryFn: api.budgetStatus, enabled: admin, staleTime: 60_000, refetchInterval: 5 * 60_000 });
  const items = (q.data?.items ?? []).filter((x) => x.level !== 'ok').sort((a, b) => (a.level === b.level ? 0 : a.level === 'stopped' ? -1 : 1));
  if (!admin || !items.length) return null;
  return (
    <div className="mx-auto flex w-full max-w-[1180px] flex-col gap-2 px-4 pt-4 sm:px-6 lg:px-10">
      {items.map((x) => {
        const red = x.level === 'stopped';
        return (
          <div key={x.dataset} role={red ? 'alert' : 'status'} className={`flex items-start gap-2.5 rounded-xl border p-3 text-sm ${red ? 'border-danger/30 bg-danger/5 text-danger' : 'border-warning/30 bg-warning/5 text-warning'}`}>
            <TriangleAlert size={18} strokeWidth={1.8} aria-hidden="true" className="mt-0.5 shrink-0" />
            <p className="min-w-0 flex-1 leading-relaxed">
              <span className="font-semibold">{red ? '预算已停' : '预算快到上限'}</span>
              <span className="mx-1.5" aria-hidden="true">·</span>
              <span className="break-words">{x.message}</span>
            </p>
            <Link to="/config/strategy/budget" className="shrink-0 font-medium underline underline-offset-2">调预算</Link>
          </div>
        );
      })}
    </div>
  );
}
