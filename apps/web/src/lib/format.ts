import { PLATFORM_LABEL } from '@medo-radar/shared';

export const platformName = (p: string) => PLATFORM_LABEL[p] ?? p;
export function timeAgo(iso: string): string {
  const t = new Date(iso.endsWith('Z') || iso.includes('+') ? iso : iso + 'Z').getTime();
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`;
  return iso.slice(0, 10);
}
export const fmtDate = (iso: string) => iso.slice(0, 10);
export const fmtNum = (n: number) => (n >= 10000 ? `${(n / 1000).toFixed(1)}k` : String(n));
export const fmtUsd = (n: number) => `$${n.toFixed(2)}`;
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
