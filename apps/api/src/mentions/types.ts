import { isInternalRuleModel } from '@medo-radar/shared';
import { repairLoneSurrogates } from './raw';

// 与 ddl/*.sql 一一对应，字段名相同。
export type Mention = {
  platform: string; external_id: string; kind: string; brand_hint: string; keyword: string; source_id: string;
  author: string; author_id: string; title: string; text: string; url: string; lang: string; community: string;
  metrics: Record<string, number>; parent_id: string; published_at: Date; raw: string; source_run: string;
};
export type Label = {
  platform: string; external_id: string; relevant: boolean; useful: boolean; why_useful: string; brand: string; products: string[];
  sentiment: string; signal_type: string; impact: number; module: string; summary_zh: string; topic: string;
  /** 只给内部规则标签记录为什么被规则处理，供 DB 审计，不返回给读者作为摘要或重点依据。 */
  rule_reason: string;
  quote: string; quote_zh: string; has_comparison: boolean; source_role: string; model: string; prompt_version: string;
  /** 赛道；空 = 无关内容或改版前的旧标签 */
  track: string;
  /** 预筛 1% 漏判抽检标记 */
  sampled_audit?: boolean;
};

export function mention(p: Partial<Mention> & { platform: string; external_id: string }): Mention {
  return {
    kind: 'mention', brand_hint: '', keyword: '', source_id: '', author: '', author_id: '', title: '', text: '', url: '', lang: '', community: '',
    metrics: {}, parent_id: '', published_at: new Date(), raw: '{}', source_run: '', ...p,
  };
}
export function label(p: Partial<Label> & { platform: string; external_id: string }): Label {
  return {
    relevant: false, useful: false, why_useful: '', brand: '', products: [], sentiment: 'neutral', signal_type: '', impact: 2, module: '',
    summary_zh: '', rule_reason: '', topic: '', quote: '', quote_zh: '', has_comparison: false, source_role: '', model: '', prompt_version: '', track: '', sampled_audit: false, ...p,
  };
}
export const mentionKey = (m: { platform: string; external_id: string }) => `${m.platform}:${m.external_id}`;

export function mentionRow(m: Mention): Record<string, unknown> {
  const metrics: Record<string, number> = {};
  // 负数夹到 0：Reddit 被踩的帖子 upvotes 为负，而 metrics 列是无符号整数，一条负值会让整批写入失败，
  // 之后每轮都卡在同一行（2026-09-18 起连续失败 38 次才被发现）
  for (const [k, v] of Object.entries(m.metrics)) if (v !== null && v !== undefined) metrics[k] = Math.max(0, Math.trunc(Number(v)) || 0);
  const row: Record<string, unknown> = { ...m, metrics };
  // X raw 是最外层 JSON 里的字符串值：末尾若留下孤立代理项，ClickHouse 解析整行时会把整源写入一起拒掉。
  // 只在落库副本修复这一列，不改原文、标题等其他字段。
  if (m.platform === 'x' && m.raw) row.raw = repairLoneSurrogates(m.raw);
  return row;
}
export function labelRow(l: Label): Record<string, unknown> {
  const rule = isInternalRuleModel(l.model);
  const internalReason = rule ? (l.rule_reason || l.summary_zh) : '';
  return { ...l, summary_zh: rule ? '' : l.summary_zh, rule_reason: internalReason, relevant: l.relevant ? 1 : 0, useful: l.useful ? 1 : 0, has_comparison: l.has_comparison ? 1 : 0, sampled_audit: l.sampled_audit ? 1 : 0, impact: Math.max(1, Math.min(10, Math.trunc(l.impact) || 2)) };
}
