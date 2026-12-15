import { CONTACT_LABEL, STAGE_LABEL, type ContactOpportunity, type ContactProof, type OutreachStage } from '@medo-radar/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, Check, Copy } from 'kubai-icons-react/line';
import { useEffect, useRef, useState } from 'react';
import { Drawer } from './Drawer';
import { ErrorBox, Loading } from './ui';
import { api } from '../lib/api';

export const day = (iso: string) => new Date(iso).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric', timeZone: 'Asia/Shanghai' });
export const actionLabel = (current: OutreachStage, next: OutreachStage) => {
  if (next === 'new') return current === 'skipped' ? '恢复推荐' : '撤销联系';
  if (current === 'won' || current === 'skipped') return '恢复到「' + STAGE_LABEL[next] + '」';
  if (next === 'skipped') return current === 'new' ? '跳过' : '结束跟进';
  if ((next === 'contacted' && current !== 'new') || (current === 'demo' && next === 'replied')) return '退回「' + STAGE_LABEL[next] + '」';
  return STAGE_LABEL[next];
};

export function Evidence({ item, close }: { item: ContactOpportunity; close: () => void }) {
  const query = useQuery({ queryKey: ['outreach-proof', item.id, item.revision], queryFn: () => api.proof(item.id) });
  const data = query.data;
  const groups = new Map<string, ContactProof[]>();
  for (const fact of data?.evidence ?? []) groups.set(fact.url, [...(groups.get(fact.url) ?? []), fact]);
  const sharedRoute = item.route && ['reply', 'project'].includes(item.route.kind) && groups.has(item.route.source);
  return (
    <Drawer title="联系依据" onClose={close}>
      <div className="contact-proof">
        <p className="font-semibold">{item.who}</p>
        {query.isLoading && <Loading />}
        {query.error && <ErrorBox error={query.error} />}
        {[...groups].map(([url, facts]) => {
          const source = facts[0];
          return (
            <section key={url}>
              {facts.map((e, index) => (
                <div className="brief-fact" key={index}>
                  <h3>{e.fact}</h3>
                  <blockquote dir="auto">{e.quote}</blockquote>
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-secondary">
                <span>{source.publishedAt ? day(source.publishedAt) + ' 发布' : day(source.fetchedAt) + ' 收录'}</span>
                {sharedRoute && item.route?.source === url && data && <span>{day(data.verifiedAt)} 核对入口</span>}
                <a href={url} target="_blank" rel="noreferrer" className="brief-link">
                  查看原文 · {new URL(url).hostname.replace(/^www\./, '')} <ArrowUpRight size={14} />
                </a>
              </div>
            </section>
          );
        })}
        {data && item.route && !sharedRoute && <section>
          <h3>联系入口</h3>
          <a className="brief-link break-all" href={item.route.source} target="_blank" rel="noreferrer">
            {item.route.kind === 'email' ? item.route.url.slice(7) : CONTACT_LABEL[item.route.kind]} <ArrowUpRight size={14} />
          </a>
          <p className="mt-1 text-xs text-fg-secondary">{day(data.verifiedAt)} 核对</p>
        </section>}
        {data && !item.direct && (data.experiment || data.exit) && <section>
          <h3>怎样验证合作假设</h3>
          <p>{data.experiment}</p>
          {data.exit && <p className="mt-2 text-fg-secondary">停止条件　{data.exit}</p>}
        </section>}
        {data && data.history.length > 0 && <section>
          <h3>跟进记录</h3>
          {data.history.map((e, i) => <p key={i} className="mt-2 text-sm text-fg-secondary">{day(e.at)}　{STAGE_LABEL[e.stage]}</p>)}
        </section>}
      </div>
    </Drawer>
  );
}

export function Opening({ item }: { item: ContactOpportunity }) {
  const [translated, setTranslated] = useState(false);
  const [copy, setCopy] = useState<'idle' | 'done' | 'failed'>('idle');
  const original = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (copy !== 'done') return;
    const timer = setTimeout(() => setCopy('idle'), 1800);
    return () => clearTimeout(timer);
  }, [copy]);
  async function copyOriginal() {
    try {
      if (Date.parse(item.expiresAt) <= Date.now()) { window.location.reload(); return; }
      await navigator.clipboard.writeText(item.opening);
      setCopy('done');
    } catch {
      setTranslated(false);
      setCopy('failed');
      requestAnimationFrame(() => {
        if (original.current) window.getSelection()?.selectAllChildren(original.current);
      });
    }
  }
  return (
    <div className="brief-opening">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <div className="flex items-center gap-3">
          <span className="text-sm font-medium">{translated ? '中文释义' : '第一句话'}</span>
          {item.opening !== item.openingZh && <button type="button" className="brief-link" onClick={() => setTranslated(!translated)}>{translated ? '看原文' : '看中文'}</button>}
        </div>
        <button type="button" className="brief-copy" onClick={copyOriginal} aria-live="polite">
          {copy === 'done' ? <Check size={15} /> : <Copy size={15} />}
          {copy === 'done' ? '已复制' : translated ? '复制原文' : '复制开场白'}
        </button>
      </div>
      <p dir="auto" ref={original}>{translated ? item.openingZh : item.opening}</p>
      {copy === 'failed' && <span role="alert" className="text-xs text-danger">请手动复制选中的开场白</span>}
    </div>
  );
}
