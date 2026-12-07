import { ArrowUpRight } from 'kubai-icons-react/line';
import { Link } from 'react-router-dom';
import type { Highlight } from '../lib/api';
import { SignalDot } from './ui';

/** 简报要点的一行：编号 + 信号点 + 结论，有话题就进话题页，有站内页面（如营销每日精选的某一条）就进那一页，否则开原文。简报页与首页总览共用。 */
export function HighlightRow({ h, i }: { h: Highlight; i: number }) {
  const inner = (
    <>
      <span className="w-6 shrink-0 pt-px text-sm font-medium tabular-nums text-fg-quaternary">{String(i + 1).padStart(2, '0')}</span>
      <SignalDot value={h.signal} className="mt-2" />
      <span className="min-w-0 flex-1 text-[15px] leading-relaxed text-fg-primary sm:text-base">{h.text}</span>
      {(h.topic_id || h.to || h.url) && <ArrowUpRight size={16} className="mt-1 shrink-0 text-fg-quaternary transition-colors group-hover:text-fg-primary" aria-hidden="true" />}
    </>
  );
  const cls = 'group -mx-2 flex items-start gap-3 rounded-lg px-2 py-2.5 transition-colors';
  if (h.topic_id) return <li><Link to={`/topics/${h.topic_id}`} className={`${cls} hover:bg-button-ghost-hover`}>{inner}</Link></li>;
  if (h.to) return <li><Link to={h.to} className={`${cls} hover:bg-button-ghost-hover`}>{inner}</Link></li>;
  if (h.url) return <li><a href={h.url} target="_blank" rel="noopener noreferrer" className={`${cls} hover:bg-button-ghost-hover`}>{inner}</a></li>;
  return <li className={cls}>{inner}</li>;
}
