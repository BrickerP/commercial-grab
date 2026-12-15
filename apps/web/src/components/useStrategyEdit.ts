import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Product, type Source } from '../lib/api';

const id = (row: Product | Source) => 'id' in row ? row.id : row.name;

// 后端用整份名单写版本。提交时重新读一次，只替换当前项，不把其他成员近期的编辑一并覆盖掉。
export function useStrategyEdit(key: 'products' | 'sources', onDone: (version: number) => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ original, next, reason }: { original?: Product | Source; next: Product | Source; reason: string }) => {
      const current = await api.strategy();
      const rows: (Product | Source)[] = [...current[key]];
      const at = rows.findIndex((row) => id(row) === id(next));
      if (original) {
        if (at < 0 || JSON.stringify(rows[at]) !== JSON.stringify(original)) {
          void qc.invalidateQueries({ queryKey: ['strategy'] });
          throw new Error('这条记录已被更新。请关闭编辑框，核对最新内容后再保存。');
        }
        rows[at] = next;
      } else {
        if (at >= 0) throw new Error('已有同名记录，请修改名称或编辑现有记录。');
        rows.push(next);
      }
      return api.putStrategy(key, rows, reason.trim() || `${original ? '修改' : '新增'}${key === 'products' ? '跟踪产品' : '信息源'}「${'label' in next ? next.label : next.name}」`, current.version);
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) void qc.invalidateQueries({ queryKey: ['strategy'] });
    },
    onSuccess: ({ version }) => {
      for (const key of ['strategy', 'meta', 'competitors', 'proposals']) void qc.invalidateQueries({ queryKey: [key] });
      onDone(version);
    },
  });
}
