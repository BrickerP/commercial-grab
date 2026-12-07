import { useQuery } from '@tanstack/react-query';
import { api, type Track } from './api';

/** 产品名单（展示名）：走轻量的 /api/meta，首屏不用拉整份策略。 */
export function useProducts() {
  const q = useQuery({ queryKey: ['meta'], queryFn: api.meta, staleTime: 10 * 60_000 });
  return { products: q.data?.products ?? [], loading: q.isLoading };
}
/** 已开放的数据集（内容流的「数据集」筛选用），和产品名单同一次请求。 */
export function useOpenDatasets() {
  const q = useQuery({ queryKey: ['meta'], queryFn: api.meta, staleTime: 10 * 60_000 });
  return q.data?.datasets ?? [];
}
/** 内容流能筛的数据集：营销爆款不进内容流，不出现在筛选器里 */
export function useStreamDatasets() {
  return useOpenDatasets().filter((d) => d.stream);
}
/** 信息源列表只有内容流的「按源筛选」和策略中心要用，按需拉。 */
export function useSources(enabled = true) {
  const q = useQuery({ queryKey: ['strategy'], queryFn: api.strategy, staleTime: 5 * 60_000, enabled });
  return { sources: q.data?.sources ?? [] };
}
/** 产品 slug → 赛道；名单外的产品没有。 */
export function useProductTrack(): (slug: string) => Track | undefined {
  const { products } = useProducts();
  const map = new Map(products.map((p) => [p.name, p.track]));
  return (slug: string) => map.get(slug);
}
/** 产品 slug → 展示名，未知的原样显示。 */
export function useProductLabel(): (slug: string) => string {
  const { products } = useProducts();
  const map = new Map(products.map((p) => [p.name, p.label]));
  return (slug: string) => (slug === 'industry' ? '领域整体' : slug === 'other' ? '其他' : map.get(slug) ?? slug);
}
