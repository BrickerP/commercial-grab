import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Product, type Source } from '../lib/api';

// 新建或修改只提交一条。版本随编辑框一起固定，后台刷新不能把尚未保存的旧内容升级为新版。
export function useStrategyEdit(key: 'products' | 'sources', version: number, onDone: (version: number) => void) {
  const qc = useQueryClient();
  const [expectedVersion] = useState(version);
  return useMutation({
    mutationFn: ({ original, next, reason }: { original?: Product | Source; next: Product | Source; reason: string }) =>
      api.putStrategy({
        key, value:next, op:original ? 'update' : 'add', expectedVersion,
        reason: reason.trim() || `${original ? '修改' : '新增'}${key === 'products' ? '跟踪产品' : '信息源'}「${'label' in next ? next.label : next.name}」`,
      }),
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) void qc.invalidateQueries({ queryKey: ['strategy'] });
    },
    onSuccess: ({ version }) => {
      for (const key of ['strategy', 'meta', 'competitors', 'proposals']) void qc.invalidateQueries({ queryKey: [key] });
      onDone(version);
    },
  });
}
