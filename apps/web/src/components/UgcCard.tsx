import { Check, Copy, TrendingDown, TrendingUp } from 'kubai-icons-react/line';
import { useState, type ReactNode } from 'react';
import { ugcAnchor, type UgcItemView } from '../lib/api';
import { timeAgo } from '../lib/format';
import { cnNum, copyText, DISCOVERY_LABEL, metricParts, platformLabel, RISK_LABEL, safeHttps, spanText, topicText } from '../lib/marketing';

/** 「复制选题」：复制成功或失败都用文字告诉读屏软件 */
function CopyTopic({ item }: { item: UgcItemView }) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const run = async () => {
    setState((await copyText(topicText(item))) ? 'ok' : 'fail');
    window.setTimeout(() => setState('idle'), 2000);
  };
  return (
    <>
      <button type="button" className="btn-secondary btn-sm" onClick={run}>
        {state === 'ok' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{state === 'ok' ? '已复制' : '复制选题'}
      </button>
      <span className="sr-only" aria-live="polite">{state === 'ok' ? '选题已复制到剪贴板' : state === 'fail' ? '复制失败，请手动选择文字' : ''}</span>
    </>
  );
}

/** 原文全文：长的先收起，可展开；保留换行，长链接也能断行 */
function Original({ item }: { item: UgcItemView }) {
  const [open, setOpen] = useState(false);
  const body = [item.title && item.title !== item.text ? item.title : '', item.text].filter(Boolean).join('\n\n').trim();
  if (!body) return null;
  const long = body.length > 280 || body.split('\n').length > 5;
  return (
    <div className="mt-3 rounded-xl bg-surface-inset px-3.5 py-3">
      <p lang={item.lang || undefined} className={`whitespace-pre-wrap break-words text-sm leading-relaxed text-fg-secondary [overflow-wrap:anywhere] ${long && !open ? 'line-clamp-5' : ''}`}>{body}</p>
      {long && <button type="button" className="mt-1.5 text-sm font-medium text-fg-link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '收起原文' : '展开原文全文'}</button>}
    </div>
  );
}

/** 互动的前后对比：最近两次快照（和每小时增速同一口径）；没涨的不画上升箭头 */
export function TrendLine({ item }: { item: UgcItemView }) {
  const t = item.trend;
  if (!t) return null;
  const up = t.to.engagement > t.from.engagement, down = t.to.engagement < t.from.engagement;
  const Icon = up ? TrendingUp : down ? TrendingDown : null;
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm tabular-nums">
      {Icon && <Icon size={16} className={up ? 'text-success' : 'text-fg-tertiary'} aria-hidden="true" />}
      <span className="text-fg-tertiary">最近两次互动</span>
      <span className="font-medium text-fg-secondary">{cnNum(t.from.engagement)}</span>
      <span aria-hidden="true" className="text-fg-quaternary">→</span><span className="sr-only">{up ? '涨到' : down ? '降到' : '仍是'}</span>
      <span className="font-semibold text-fg-primary">{cnNum(t.to.engagement)}</span>
      <span className="text-fg-tertiary">（相隔 {spanText(t.from.at, t.to.at)}）</span>
    </p>
  );
}

/**
 * 一条营销内容：钩子与做同款的思路在前（选题要的），原文全文在中间，互动与出处在后。
 * rank / reason 只有每日精选带；onTheme 让主题标签可以点来筛选；active 是从首页点进来定位到的那一条（站内跳转不触发 :target，用描边标出来）。
 */
export function UgcCard({ item, rank, reason, onTheme, aside, active = false }: { item: UgcItemView; rank?: number; reason?: string; onTheme?: (theme: string) => void; aside?: ReactNode; active?: boolean }) {
  const l = item.label;
  const headline = l?.hook_zh || l?.summary_zh || item.title || item.text.slice(0, 80);
  const parts = metricParts(item.metrics);
  // 原文很短时钩子就是原文本身，不再重复一遍
  const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
  const showHook = Boolean(l?.hook) && !flat(`${item.title} ${item.text}`).startsWith(flat(l!.hook)) && !flat(item.text).startsWith(flat(l!.hook));
  return (
    <article id={ugcAnchor(item.platform, item.external_id)} className={`card scroll-mt-20 p-5 sm:p-6 ${active ? 'ring-2 ring-accent/50' : ''}`}>
      <div className="flex items-start gap-3 sm:gap-4">
        {/* 名次只是视觉编号：列表本身是有序列表，读屏软件会读出第几项 */}
        {rank !== undefined && <span className="w-7 shrink-0 pt-0.5 text-lg font-semibold tabular-nums text-fg-quaternary" aria-hidden="true">{String(rank).padStart(2, '0')}</span>}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-fg-tertiary">
            <span className="chip chip-sm font-medium text-fg-primary">{platformLabel(item.platform)}</span>
            <span className="min-w-0 break-all font-medium text-fg-secondary">{item.author ? `@${item.author}` : item.author_name}</span>
            {item.author_followers > 0 && <span className="tabular-nums">{cnNum(item.author_followers)} 粉丝</span>}
            <time dateTime={item.published_at} className="tabular-nums">{timeAgo(item.published_at)}</time>
            <span className="min-w-0 break-words text-fg-quaternary [overflow-wrap:anywhere]">{DISCOVERY_LABEL[item.discovery] ?? item.discovery}{item.query && item.discovery !== 'quote_chain' && item.discovery !== 'creator_repost' ? `：${item.query}` : ''}</span>
            {item.reposted_by.length > 0 && <span className="min-w-0 break-words [overflow-wrap:anywhere]">{item.reposted_by.length} 个对标账号转发：{item.reposted_by.map((h) => `@${h}`).join('、')}</span>}
            {l && !l.relevant && <span className="chip chip-sm">判为无关</span>}
          </div>

          {reason && <p className="mt-2 text-sm text-fg-tertiary">{reason}</p>}
          <h2 className="mt-2 break-words text-base font-semibold leading-snug text-fg-primary [overflow-wrap:anywhere] sm:text-[17px]">{headline}</h2>

          {l && (
            <div className="mt-3 space-y-2">
              {l.replicate_how && (
                <p className="text-sm leading-relaxed">
                  <span className={`mr-2 inline-flex h-6 items-center rounded-full px-2 text-xs font-semibold ${l.replicable ? 'bg-success/12 text-success' : 'bg-surface-l2 text-fg-tertiary'}`}>{l.replicable ? '能用 MeDo 做同款' : '不适合做同款'}</span>
                  <span className="text-fg-secondary">{l.replicate_how}</span>
                </p>
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                {l.format && <span className="chip chip-sm">{l.format}</span>}
                {l.theme && (onTheme
                  ? <button type="button" className="chip chip-sm hover:border-border-l3" onClick={() => onTheme(l.theme)} title="只看这个主题">#{l.theme}</button>
                  : <span className="chip chip-sm">#{l.theme}</span>)}
                {l.risk !== 'none' && RISK_LABEL[l.risk] && <span className="chip chip-sm border-warning/40 bg-warning/10 text-warning">注意：{RISK_LABEL[l.risk]}</span>}
                {l.fit_platforms.length > 0 && <span className="text-xs text-fg-tertiary">适合发：{l.fit_platforms.map(platformLabel).join('、')}</span>}
              </div>
              {showHook && <p className="text-sm text-fg-tertiary"><span className="text-fg-quaternary">原帖开头：</span><span lang={item.lang || undefined} className="break-words">{l.hook}</span></p>}
            </div>
          )}

          <Original item={item} />
          {aside}

          <footer className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
            <span className="tabular-nums text-fg-secondary">{parts.length ? parts.join(' · ') : `互动 ${cnNum(item.engagement)}`}</span>
            {item.velocity > 0 && <span className="tabular-nums text-success">每小时 +{cnNum(item.velocity)}</span>}
            <span className="tabular-nums text-fg-tertiary" title="UGC 分：互动量级、互动率、超出作者平时的倍数与增速，越高越值得看">UGC 分 {item.score.toFixed(1)}</span>
            <span className="ml-auto flex items-center gap-2">
              {safeHttps(item.url) && <a href={item.url} target="_blank" rel="noopener noreferrer" className="btn-ghost btn-sm">看原帖<span aria-hidden="true">↗</span><span className="sr-only">（新窗口）</span></a>}
              <CopyTopic item={item} />
            </span>
          </footer>
        </div>
      </div>
    </article>
  );
}
