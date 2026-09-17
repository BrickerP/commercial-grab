import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, DIRECTION_LABEL, SIGNALS, type Mention } from '../lib/api';
import { engagement, platformName, timeAgo } from '../lib/format';
import { BrandChip, SentimentChip, SignalChip } from './ui';

export function MentionCard({ m, admin, compact = false }: { m: Mention; admin?: string; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const mut = useMutation({
    mutationFn: (b: { field: string; value: string }) => api.override({ platform: m.platform, external_id: m.external_id, ...b }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['mentions'] }),
  });
  const body = (m.text || '').trim();
  const eng = engagement(m.metrics || {});
  return (
    <article className="card p-4 transition-colors hover:border-border-l2">
      <div className="flex flex-wrap items-center gap-2 text-xs text-fg-tertiary">
        <BrandChip value={m.brand} />
        <SignalChip value={m.signal_type} />
        <SentimentChip value={m.sentiment} />
        {m.direction && m.direction !== 'neutral' && <span className={m.direction === 'bull' ? 'text-success' : 'text-danger'}>{DIRECTION_LABEL[m.direction]}</span>}
        <span className="ml-auto inline-flex items-center gap-1 tabular-nums" title="影响力 1–10">影响 {m.impact}</span>
      </div>
      <p className="mt-2 text-base font-medium leading-snug text-fg-primary">{m.summary_zh || m.title || body.slice(0, 80)}</p>
      {m.pain_point && <p className="mt-1 text-sm text-fg-secondary">诉求：{m.pain_point}</p>}
      {!compact && body && (
        <div className="mt-2">
          <p className={`whitespace-pre-wrap break-words text-sm text-fg-secondary ${open ? '' : 'line-clamp-3'}`}>{m.title && m.title !== m.summary_zh ? `${m.title}\n` : ''}{body}</p>
          {body.length > 180 && <button type="button" className="mt-1 text-xs text-fg-link" onClick={() => setOpen(!open)}>{open ? '收起原文' : '展开原文'}</button>}
        </div>
      )}
      <footer className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-tertiary">
        <span>{platformName(m.platform)}{m.community ? ` · ${m.community}` : ''}</span>
        {m.author && <span className="truncate max-w-40">{m.author}</span>}
        <time dateTime={m.published_at}>{timeAgo(m.published_at)}</time>
        {eng && <span>{eng}</span>}
        {m.url && <a className="text-fg-link hover:underline" href={m.url} target="_blank" rel="noopener noreferrer">原文 ↗</a>}
        {admin && (
          <span className="ml-auto flex items-center gap-1">
            <select aria-label="修正信号类型" className="input h-7 w-auto text-xs" value={m.signal_type} onChange={(e) => mut.mutate({ field: 'signal_type', value: e.target.value })}>
              <option value="">（无）</option>{SIGNALS.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <select aria-label="修正情绪" className="input h-7 w-auto text-xs" value={m.sentiment} onChange={(e) => mut.mutate({ field: 'sentiment', value: e.target.value })}>
              {['positive', 'negative', 'neutral', 'mixed'].map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <button type="button" className="btn-ghost h-7 px-2 text-xs" onClick={() => mut.mutate({ field: 'relevant', value: m.relevant ? '0' : '1' })}>{m.relevant ? '标为无关' : '标为相关'}</button>
          </span>
        )}
      </footer>
    </article>
  );
}
