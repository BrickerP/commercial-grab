import { useQuery } from '@tanstack/react-query';
import { api } from './api';

/** 产品 slug → 展示名（来自策略），未知的原样显示。 */
export function useProducts() {
  const q = useQuery({ queryKey: ['strategy'], queryFn: api.strategy, staleTime: 5 * 60_000 });
  return { products: q.data?.products ?? [], sources: q.data?.sources ?? [], strategy: q.data, loading: q.isLoading };
}
export function useProductLabel(): (slug: string) => string {
  const { products } = useProducts();
  const map = new Map(products.map((p) => [p.name, p.label]));
  return (slug: string) => (slug === 'industry' ? '领域整体' : slug === 'other' ? '其他' : map.get(slug) ?? slug);
}
