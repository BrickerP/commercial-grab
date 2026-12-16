import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Annotation } from '@medo-radar/shared';
import { api, type AnnotationInput } from './api';

/** 写标注后刷新相关缓存：线索详情、列表、标注本身 */
export function useAnnotate(onDone?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: AnnotationInput) => api.annotate(b),
    onSuccess: () => { ['lead', 'leads', 'annotations', 'evidence', 'mentions', 'topic', 'cards', 'suggestions', 'brief'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })); onDone?.(); },
  });
}

/** 某对象各字段最新一条标注 */
export function latestByField(items: Annotation[]): Record<string, Annotation> {
  const out: Record<string, Annotation> = {};
  for (const a of [...items].sort((x, y) => x.created_at.localeCompare(y.created_at))) out[a.field] = a;
  return out;
}
