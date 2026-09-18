// 与 ddl/*.sql 一一对应，字段名相同。
export type Mention = {
  platform: string; external_id: string; kind: string; brand_hint: string; keyword: string; source_id: string;
  author: string; author_id: string; title: string; text: string; url: string; lang: string; community: string;
  metrics: Record<string, number>; parent_id: string; published_at: Date; raw: string; source_run: string;
};
export type Label = {
  platform: string; external_id: string; relevant: boolean; useful: boolean; why_useful: string; confidence: number; brand: string; products: string[];
  sentiment: string; signal_type: string; direction: string; impact: number; module: string; summary_zh: string; topic: string; pain_point: string;
  quote: string; quote_zh: string; has_comparison: boolean; model: string; prompt_version: string;
};

export function mention(p: Partial<Mention> & { platform: string; external_id: string }): Mention {
  return {
    kind: 'mention', brand_hint: '', keyword: '', source_id: '', author: '', author_id: '', title: '', text: '', url: '', lang: '', community: '',
    metrics: {}, parent_id: '', published_at: new Date(), raw: '{}', source_run: '', ...p,
  };
}
export function label(p: Partial<Label> & { platform: string; external_id: string }): Label {
  return {
    relevant: false, useful: false, why_useful: '', confidence: 0, brand: '', products: [], sentiment: 'neutral', signal_type: '', direction: 'neutral', impact: 2, module: '',
    summary_zh: '', topic: '', pain_point: '', quote: '', quote_zh: '', has_comparison: false, model: '', prompt_version: '', ...p,
  };
}
export const mentionKey = (m: { platform: string; external_id: string }) => `${m.platform}:${m.external_id}`;

export function mentionRow(m: Mention): Record<string, unknown> {
  const metrics: Record<string, number> = {};
  for (const [k, v] of Object.entries(m.metrics)) if (v !== null && v !== undefined) metrics[k] = Math.trunc(Number(v)) || 0;
  return { ...m, metrics };
}
export function labelRow(l: Label): Record<string, unknown> {
  return { ...l, relevant: l.relevant ? 1 : 0, useful: l.useful ? 1 : 0, has_comparison: l.has_comparison ? 1 : 0, impact: Math.max(1, Math.min(10, Math.trunc(l.impact) || 2)), pain_point: l.pain_point || l.topic };
}
