import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { decodeEntities } from '@medo-radar/shared';
import { api, SIGNAL_TYPES, type Mention } from '../lib/api';
import { engagement, platformName, spaced, timeAgo } from '../lib/format';
import { ProductChip, SentimentChip, SignalChip } from './ui';

export function MentionCard({ m, admin, compact = false, productLabel }: { m: Mention; admin?: string; compact?: boolean; productLabel?: (k: string) => string }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const mut = useMutation({
    mutationFn: (b: { field: string; value: string }) => api.override({ platform: m.platform, external_id: m.external_id, ...b }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['mentions'] }); qc.invalidateQueries({ queryKey: ['topic'] }); },
  });
  const body = decodeEntities(m.text || '').trim(); // 旧数据入库时没解实体
  const eng = engagement(m.metrics || {});
  const headline = m.summary_zh ? spaced(m.summary_zh) : m.title || body.slice(0, 80);
  return (
    <article className={`card card-hover ${compact ? 'p-4' : 'p-5'}`}>
      <div className="flex flex-wrap items-center gap-2">
        <ProductChip value={m.brand} label={productLabel?.(m.brand)} />
        <SignalChip value={m.signal_type} />
        <SentimentChip value={m.sentiment} />
        {m.useful ? <span className="text-xs font-medium text-success">有用</span> : m.relevant ? <span className="text-xs text-fg-quaternary">相关</span> : m.signal_type || m.summary_zh ? <span className="text-xs text-fg-quaternary">无关</span> : <span className="text-xs text-fg-quaternary">未打标</span>}
        <span className="ml-auto text-xs tabular-nums text-fg-tertiary" title="影响力 1–10">影响 {m.impact}</span>
      </div>
      <p className="mt-2 text-base font-medium leading-snug text-fg-primary">{headline}</p>
      {m.why_useful && <p className="mt-1 text-sm text-fg-secondary">有用在：{spaced(m.why_useful)}</p>}
      {(m.quote_zh || m.quote) && !compact && (
        <blockquote className="mt-2 border-l-2 border-border-l3 pl-3 text-sm text-fg-secondary">
          <span>{m.quote_zh || m.quote}</span>
          {m.quote_zh && m.quote && <span className="mt-0.5 block text-xs text-fg-quaternary">{m.quote}</span>}
        </blockquote>
      )}
      {m.topic_id && <Link to={`/topics/${m.topic_id}`} className="mt-2 inline-block text-sm text-fg-link hover:underline">话题：{spaced(m.topic)} →</Link>}
      {!compact && body && (
        <div className="mt-2">
          <p className={`whitespace-pre-wrap break-words text-sm text-fg-secondary ${open ? '' : 'line-clamp-3'}`}>{m.title && m.title !== headline ? `${m.title}\n` : ''}{body}</p>
          {body.length > 180 && <button type="button" className="mt-1 text-sm text-fg-link" onClick={() => setOpen(!open)}>{open ? '收起原文' : '展开原文'}</button>}
        </div>
      )}
      <footer className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-tertiary">
        <span className="min-w-0 max-w-full break-all">{platformName(m.platform)}{m.community ? ` · ${m.community}` : ''}</span>
        {m.author && <span className="max-w-40 truncate">{m.author}</span>}
        <time dateTime={m.published_at}>{timeAgo(m.published_at)}</time>
        {eng && <span>{eng}</span>}
        {m.url && <a className="text-fg-link hover:underline" href={m.url} target="_blank" rel="noopener noreferrer">原文 ↗</a>}
        {admin && (
          <span className="ml-auto flex flex-wrap items-center gap-1">
            <select aria-label="修正信号类型" className="input input-sm w-auto" value={m.signal_type} onChange={(e) => mut.mutate({ field: 'signal_type', value: e.target.value })}>
              <option value="">（无）</option>{SIGNAL_TYPES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <select aria-label="修正来源角色" className="input input-sm w-auto" value={m.source_role ?? ''} onChange={(e) => mut.mutate({ field: 'source_role', value: e.target.value })}>
              <option value="">来源未判</option><option value="official">官方</option><option value="media">媒体</option><option value="user">用户说法</option><option value="promo">推广</option>
            </select>
            <button type="button" className="btn-ghost btn-sm" onClick={() => mut.mutate({ field: 'useful', value: m.useful ? '0' : '1' })}>{m.useful ? '标为没用' : '标为有用'}</button>
            <button type="button" className="btn-ghost btn-sm" onClick={() => mut.mutate({ field: 'relevant', value: m.relevant ? '0' : '1' })}>{m.relevant ? '标为无关' : '标为相关'}</button>
          </span>
        )}
      </footer>
    </article>
  );
}
