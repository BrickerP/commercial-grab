import { CONTACT_LABEL, STAGE_LABEL, type ContactInbox, type ContactOpportunity, type ContactProof, type OutreachStage } from '@medo-radar/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, Check, Copy } from 'kubai-icons-react/line';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Drawer } from '../components/Drawer';
import { ErrorBox, Loading } from '../components/ui';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';

const inboxKey = ['outreach'];
const day = (iso: string) => new Date(iso).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric', timeZone: 'Asia/Shanghai' });
const actionLabel = (current: OutreachStage, next: OutreachStage) => {
  if (next === 'new') return current === 'skipped' ? '恢复推荐' : '撤销联系';
  if (current === 'won' || current === 'skipped') return '恢复到「' + STAGE_LABEL[next] + '」';
  if (next === 'skipped') return current === 'new' ? '跳过' : '结束跟进';
  if ((next === 'contacted' && current !== 'new') || (current === 'demo' && next === 'replied')) return '退回「' + STAGE_LABEL[next] + '」';
  return STAGE_LABEL[next];
};

function Evidence({ item, close }: { item: ContactOpportunity; close: () => void }) {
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
                <div className="desk-fact" key={index}>
                  <h3>{e.fact}</h3>
                  <blockquote dir="auto">{e.quote}</blockquote>
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-secondary">
                <span>{source.publishedAt ? day(source.publishedAt) + ' 发布' : day(source.fetchedAt) + ' 收录'}</span>
                {sharedRoute && item.route?.source === url && data && <span>{day(data.verifiedAt)} 核对入口</span>}
                <a href={url} target="_blank" rel="noreferrer" className="desk-link">
                  查看原文 · {new URL(url).hostname.replace(/^www\./, '')} <ArrowUpRight size={14} />
                </a>
              </div>
            </section>
          );
        })}
        {data && item.route && !sharedRoute && <section>
          <h3>联系入口</h3>
          <a className="desk-link break-all" href={item.route.source} target="_blank" rel="noreferrer">
            {item.route.kind === 'email' ? item.route.url.slice(7) : CONTACT_LABEL[item.route.kind]} <ArrowUpRight size={14} />
          </a>
          <p className="mt-1 text-xs text-fg-secondary">{day(data.verifiedAt)} 核对</p>
        </section>}
        {data && data.history.length > 0 && <section>
          <h3>跟进记录</h3>
          {data.history.map((e, i) => <p key={i} className="mt-2 text-sm text-fg-secondary">{day(e.at)}　{STAGE_LABEL[e.stage]}</p>)}
        </section>}
      </div>
    </Drawer>
  );
}

function Opening({ item }: { item: ContactOpportunity }) {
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
    <div className="desk-opening">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <div className="flex items-center gap-3">
          <span className="text-sm font-medium">{translated ? '中文释义' : '开场白'}</span>
          {item.opening !== item.openingZh && <button type="button" className="desk-link" onClick={() => setTranslated(!translated)}>{translated ? '看原文' : '看中文'}</button>}
        </div>
        <button type="button" className="desk-copy" onClick={copyOriginal} aria-live="polite">
          {copy === 'done' ? <Check size={15} /> : <Copy size={15} />}
          {copy === 'done' ? '已复制' : translated ? '复制原文' : '复制开场白'}
        </button>
      </div>
      <p dir="auto" ref={original}>{translated ? item.openingZh : item.opening}</p>
      {copy === 'failed' && <span role="alert" className="text-xs text-danger">请手动复制选中的开场白</span>}
    </div>
  );
}

type Move = (item: ContactOpportunity, next: OutreachStage) => void;
function Opportunity({ item, move, pending, proof }: {
  item: ContactOpportunity; move: Move; pending: boolean; proof: () => void;
}) {
  const { can } = useAuth();
  const isNew = item.stage === 'new';
  const finished = item.stage === 'won' || item.stage === 'skipped';
  const write = can('lead_write') && item.mine;
  const link = item.route;
  return (
    <article className={finished ? 'contact-row archived' : 'contact-row'}>
      <header className="desk-person">
        <div className="min-w-0">
          <h2>{item.who}</h2>
          <div className="desk-meta">
            {item.region && <span>{item.region}</span>}
            <time dateTime={item.postedAt ?? item.collectedAt}>
              {item.postedAt ? day(item.postedAt) : day(item.collectedAt) + ' 收录'}
            </time>
            {!isNew && <span>{STAGE_LABEL[item.stage]}</span>}
          </div>
        </div>
        <button className="desk-proof-link" type="button" onClick={proof}>查看依据</button>
      </header>
      <div className="desk-story">
        <h3>{item.headline}</h3>
        {!finished && <>
          <p>{item.context}</p>
          <p className="desk-angle">{item.angle}</p>
          {link && item.mine && <Opening item={item} />}
        </>}
      </div>
      <footer className="desk-actions">
        {write && (isNew || finished ? item.next.map((next) =>
          <button key={next} className={next === 'skipped' ? 'desk-skip' : 'desk-status'} type="button"
            disabled={pending} onClick={() => move(item, next)}>{actionLabel(item.stage, next)}</button>) :
          <select className="desk-status" aria-label="更新进度" disabled={pending} value=""
            onChange={(event) => {
              const next = item.next.find((stage) => stage === event.target.value);
              if (next) move(item, next);
            }}>
            <option value="" disabled>更新进度</option>
            {item.next.map((next) => <option key={next} value={next}>{actionLabel(item.stage, next)}</option>)}
          </select>)}
        {!item.mine && <span className="text-sm text-fg-secondary">团队成员正在跟进</span>}
        {!link && <span className="ml-auto text-sm text-fg-secondary">联系入口已失效</span>}
        {!finished && item.mine && link && <a className="desk-contact" href={link.url} target={link.kind === 'email' ? undefined : '_blank'}
          rel="noreferrer" onClick={(event) => {
            if (Date.parse(item.expiresAt) <= Date.now()) { event.preventDefault(); window.location.reload(); }
          }}>
          {CONTACT_LABEL[link.kind]}<ArrowUpRight size={17} aria-hidden="true" />
        </a>}
      </footer>
    </article>
  );
}

export function ContactDesk() {
  const [params, setParams] = useSearchParams();
  const following = params.get('view') === 'following';
  const qc = useQueryClient();
  const [notice, setNotice] = useState<{ text: string; undo?: () => void } | null>(null);
  const query = useQuery({
    queryKey: inboxKey, queryFn: api.inbox, refetchInterval: 60_000, staleTime: 15_000, refetchOnWindowFocus: true,
  });
  const mutation = useMutation({
    mutationFn: ({ item, next }: { item: ContactOpportunity; next: OutreachStage }) => api.progress(item.id, item.revision, next),
    onSuccess: (result, { item }) => {
      const changed = { ...item, ...result };
      qc.setQueryData<ContactInbox>(inboxKey, (old) => old && { items: old.items.map((i) => i.id === item.id ? changed : i) });
      const reversible = result.next.includes(item.stage);
      setNotice({ text: '已更新为「' + STAGE_LABEL[result.stage] + '」',
        undo: reversible ? () => mutation.mutate({ item: changed, next: item.stage }) : undefined });
    },
    onError: (e) => setNotice({ text: (e as Error).message }),
    onSettled: () => qc.invalidateQueries({ queryKey: inboxKey }),
  });
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  const items = query.data?.items ?? [];
  const fresh = items.filter((i) => i.stage === 'new');
  const active = items.filter((i) => ['contacted', 'replied', 'demo'].includes(i.stage)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const archive = items.filter((i) => ['won', 'skipped'].includes(i.stage)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const selected = items.find((i) => i.id === params.get('proof'));
  const list = following ? active : fresh;
  const render = (item: ContactOpportunity) => <Opportunity key={item.id} item={item} pending={mutation.isPending}
    move={(current, next) => mutation.mutate({ item: current, next })}
    proof={() => { const p = new URLSearchParams(params); p.set('proof', item.id); setParams(p, { preventScrollReset: true }); }} />;
  return (
    <div className="desk-feed">
      <h1 className="sr-only">联系人工作台</h1>
      <nav className="desk-tabs" aria-label="联系人">
        <button type="button" aria-current={!following ? 'page' : undefined} onClick={() => setParams({})}>值得联系 <span>{fresh.length}</span></button>
        <button type="button" aria-current={following ? 'page' : undefined} onClick={() => setParams({ view: 'following' })}>跟进中 <span>{active.length}</span></button>
      </nav>
      {query.isLoading ? <Loading /> : query.error && !query.data ? <ErrorBox error={query.error} /> : (
        <>
          {query.error && <ErrorBox error={query.error} />}
          {list.length ? list.map(render) : <div className="desk-empty">
            <h2>{following ? '暂时没有跟进中的联系' : '暂时没有新的联系机会'}</h2>
            <p>{following ? '标记「已联系」后，可以在这里继续跟进。' : '有值得联系的新需求时，会自动出现在这里。'}</p>
          </div>}
          {archive.length > 0 && <details className="desk-history">
            <summary>已处理 <span>{archive.length}</span></summary>
            {archive.map(render)}
          </details>}
        </>
      )}
      {selected && <Evidence item={selected} close={() => {
        const p = new URLSearchParams(params);
        p.delete('proof');
        setParams(p, { replace: true, preventScrollReset: true });
      }} />}
      {notice && <div className="desk-notice" role="status">{notice.text}
        {notice.undo && <button type="button" onClick={notice.undo} disabled={mutation.isPending}>撤销</button>}
      </div>}
    </div>
  );
}
