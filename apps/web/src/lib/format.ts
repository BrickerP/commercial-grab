import { PLATFORM_LABEL, TRACK_LABEL } from '@medo-radar/shared';

export const trackName = (t: string) => (TRACK_LABEL as Record<string, string>)[t] ?? t;
export const errText = (e: unknown) => String((e as Error)?.message ?? e);

export const platformName = (p: string) => PLATFORM_LABEL[p] ?? p;
const toMs = (iso: string) => new Date(iso.endsWith('Z') || iso.includes('+') ? iso : iso.replace(' ', 'T') + 'Z').getTime();
export function timeAgo(iso: string): string {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - toMs(iso)) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`;
  return iso.slice(0, 10);
}
export const fmtDate = (iso: string) => (iso ? iso.slice(0, 10) : '');
export const fmtDateTime = (iso: string) => (iso ? new Date(toMs(iso)).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
export const fmtNum = (n: number) => (n >= 10000 ? `${(n / 1000).toFixed(1)}k` : String(n));
export const fmtUsd = (n: number) => `$${(Number(n) || 0).toFixed(2)}`;
/** 单价：不足 1 美分时保留有效位（$0.005 不能显示成 $0.01） */
export const fmtPrice = (n: number) => { const v = Number(n) || 0; return v > 0 && v < 0.01 ? `$${Number(v.toPrecision(2))}` : fmtUsd(v); };
export const fmtDuration = (ms: number) => (ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(0)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`);
export function engagement(m: Record<string, number>): string {
  const parts: string[] = [];
  if (m.likes) parts.push(`♥ ${fmtNum(m.likes)}`);
  if (m.upvotes) parts.push(`▲ ${fmtNum(m.upvotes)}`);
  if (m.points) parts.push(`▲ ${fmtNum(m.points)}`);
  if (m.reposts) parts.push(`⟲ ${fmtNum(m.reposts)}`);
  if (m.comments) parts.push(`💬 ${fmtNum(m.comments)}`);
  if (m.replies) parts.push(`💬 ${fmtNum(m.replies)}`);
  if (m.views) parts.push(`👁 ${fmtNum(m.views)}`);
  return parts.join(' · ');
}
export const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : '—');
/** 中文与英文 / 数字之间补一个空格（模型写的标题常常挤在一起，如「希望跨编码Agent迁移」）。只加不删，已有空格不动。 */
export const spaced = (s: string) => (s || '').replace(/([\u4e00-\u9fff])([A-Za-z0-9$])/g, '$1 $2').replace(/([A-Za-z0-9%])([\u4e00-\u9fff])/g, '$1 $2');
