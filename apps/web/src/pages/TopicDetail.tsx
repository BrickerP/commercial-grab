import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Drawer } from '../components/Drawer';
import { MentionText } from '../components/intel';
import { Empty, ErrorBox, Loading, Modal, Sparkline, StatusBadge } from '../components/ui';
import { api, TOPIC_STATUS, type Mention, type Topic } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, spaced } from '../lib/format';
import { useProductLabel } from '../lib/products';

function EditTopic({ topic, merging, onClose, onSaved }: {
  topic: Topic; merging: boolean; onClose: () => void; onSaved: (next: Topic) => void;
}) {
  const [form, setForm] = useState({
    title: topic.title_override || topic.title, status: topic.status, status_reason: topic.status_reason, description: topic.description,
  });
  const [query, setQuery] = useState('');
  const [target, setTarget] = useState('');
  const others = useQuery({
    queryKey: ['topics', 'targets', topic.kind, query], enabled: merging,
    queryFn: () => api.topics({ kind: topic.kind, limit: 30, order: 'count', q: query }),
  });
  const choices = (others.data?.items ?? []).filter((x) => x.topic_id !== topic.topic_id);
  const selected = choices.find((x) => x.topic_id === target);
  const save = useMutation({
    mutationFn: () => api.updateTopic({ topic_id: topic.topic_id, ...(merging ? { merge_into: target } : form) }),
    onSuccess: ({ topic: next }) => onSaved(next),
  });
  return (
    <Modal title={merging ? '合并重复话题' : '更新话题'} onClose={onClose}>
      {merging ? <div className="intel-stack">
        <p className="text-sm text-fg-secondary">将「{topic.title_override || topic.title}」的提及归入同类话题。合并后保留原文，原话题不再单独列出。</p>
        <form className="intel-controls" onSubmit={(e) => {
          e.preventDefault();
          setTarget(''); setQuery(String(new FormData(e.currentTarget).get('query') ?? '').trim());
        }}>
          <input type="search" className="input" name="query" aria-label="搜索合并目标" placeholder="输入目标话题关键词" />
          <button className="btn-secondary" type="submit">搜索</button>
        </form>
        {others.error ? <ErrorBox error={others.error} /> : !others.data ? <Loading /> : !choices.length
          ? <p className="intel-note">没有匹配的同类话题，换个关键词试试。</p>
          : <fieldset className="max-h-64 overflow-y-auto">
            <legend className="sr-only">选择合并目标</legend>
            {choices.map((x) => <label key={x.topic_id} className="flex items-start gap-2 py-2 text-sm">
              <input type="radio" name="target" className="mt-1 shrink-0" checked={x.topic_id === target} onChange={() => setTarget(x.topic_id)} />
              <span>{x.title_override || x.title} · {x.mention_count} 条</span>
            </label>)}
          </fieldset>}
        {selected && <p className="text-sm">确认合并到「{selected.title_override || selected.title}」？</p>}
        <div className="intel-actions">
          <button type="button" className="btn-filled" disabled={!selected || save.isPending} onClick={() => save.mutate()}>确认合并</button>
          <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
        </div>
      </div> : <form className="intel-stack" onSubmit={(e) => { e.preventDefault(); if (!save.isPending) save.mutate(); }}>
        <label className="text-sm">标题<input className="input mt-1" required maxLength={200} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /></label>
        <label className="text-sm">问题说明<textarea className="textarea mt-1 font-sans" rows={3} maxLength={1000} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
        <label className="text-sm">进度<select className="input mt-1" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
          {TOPIC_STATUS.map((s) => <option key={s} value={s}>{s}</option>)}
        </select></label>
        <label className="text-sm">处理说明<input className="input mt-1" maxLength={500} value={form.status_reason} onChange={(e) => setForm({ ...form, status_reason: e.target.value })} /></label>
        <div className="intel-actions">
          <button type="submit" className="btn-filled" disabled={save.isPending || !form.title.trim()}>保存</button>
          <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
        </div>
      </form>}
      {save.error && <p className="mt-3 text-sm text-danger" role="alert">{save.error.message}</p>}
    </Modal>
  );
}

const keyOf = (m: Mention) => m.platform + ':' + m.external_id;

function MoreMentions({ topic, first }: { topic: Topic; first: Mention[] }) {
  const q = useInfiniteQuery({
    queryKey: ['topic', topic.topic_id, 'additional', first.length],
    queryFn: ({ pageParam }) => api.mentions({ topic_id: topic.topic_id, order: 'impact', relevant_only: 0, days: 3650, limit: 30, offset: pageParam }),
    initialPageParam: first.length,
    getNextPageParam: (last, _all, offset) => last.items.length < 30 || offset + 30 >= topic.mention_count ? undefined : offset + 30,
  });
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return <Loading />;
  const seen = new Set(first.map(keyOf));
  const rows = q.data.pages.flatMap((p) => p.items).filter((m) => {
    if (seen.has(keyOf(m))) return false;
    seen.add(keyOf(m)); return true;
  });
  return (
    <>
      <ul className="divide-y divide-border-l1">
        {rows.map((m) => <li key={keyOf(m)} className="py-3"><MentionText item={m} /></li>)}
      </ul>
      {q.hasNextPage ? <button type="button" className="btn-secondary" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>更多原文</button>
        : first.length + rows.length < topic.mention_count && <p className="intel-note">暂未查到其余记录的原文。</p>}
    </>
  );
}

export function TopicDetail({ id, onClose, onSelect }: { id: string; onClose: () => void; onSelect: (id: string) => void }) {
  const qc = useQueryClient();
  const { can } = useAuth();
  const [mode, setMode] = useState<'edit' | 'merge' | ''>('');
  const [take, setTake] = useState(5);
  const label = useProductLabel();
  const q = useQuery({ queryKey: ['topic', id], queryFn: () => api.topic(id), staleTime: 0 });
  const t = q.data?.topic;
  const mentions = q.data?.mentions ?? [];
  return (
    <Drawer title={t ? spaced(t.title_override || t.title) : '话题详情'} onClose={onClose}>
      <div className="intel-body">
        {q.error ? <ErrorBox error={q.error} /> : !t ? <Loading /> : t.merged_into
          ? <Empty text="这个话题已合并" hint={<button type="button" className="btn-secondary" onClick={() => onSelect(t.merged_into)}>查看合并后的话题</button>} />
          : <>
            <div className="intel-meta">
              <StatusBadge value={t.status} />
              <span>{t.kind}</span><span>近 7 天新增 {t.new_7d} 条</span>
              <time>最近提及 {fmtDate(t.last_seen)}</time>
            </div>
            {t.description && <p>{t.description}</p>}
            {t.products.length > 0 && <p className="intel-note">相关产品　{t.products.map(label).join('、')}</p>}
            <section className="intel-decision">
              <h3>处理进度　{t.status}</h3>
              {t.status_reason && <p className="text-sm mt-1">{t.status_reason}</p>}
              {can('admin') && <div className="intel-actions mt-2">
                <button type="button" className="btn-filled" onClick={() => setMode('edit')}>编辑与更新进度</button>
                <button type="button" className="btn-secondary" onClick={() => setMode('merge')}>合并重复话题</button>
              </div>}
            </section>
            {t.daily.length > 1 && <details>
              <summary>查看 30 天变化</summary>
              <Sparkline daily={t.daily} className="mt-2 h-14 w-full max-w-sm" />
              <p className="intel-note">近 7 天新增 {t.new_7d} 条，此前 7 天新增 {t.prev_7d} 条。</p>
            </details>}
            <section>
              <h3 className="intel-section">提及原文 · 共 {t.mention_count} 条</h3>
              <ul className="divide-y divide-border-l1">
                {mentions.slice(0, take).map((m) => <li key={keyOf(m)} className="py-4"><MentionText item={m} /></li>)}
              </ul>
              {take < mentions.length ? <button className="btn-secondary" type="button" onClick={() => setTake(take + 10)}>查看更多原文</button>
                : mentions.length < t.mention_count && <MoreMentions topic={t} first={mentions} />}
            </section>
            {mode && <EditTopic topic={t} merging={mode === 'merge'} onClose={() => setMode('')} onSaved={(next) => {
              setMode('');
              for (const key of ['topics', 'topic', 'mentions', 'brief']) void qc.invalidateQueries({ queryKey: [key] });
              if (next.topic_id !== t.topic_id) onSelect(next.topic_id);
            }} />}
          </>}
      </div>
    </Drawer>
  );
}
