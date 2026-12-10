import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { MentionCard } from '../components/MentionCard';
import { Delta, Empty, ErrorBox, Loading, Modal, Page, ProductChip, Section, SignalChip, Sparkline, StatusBadge } from '../components/ui';
import { api, TOPIC_STATUS, type Topic } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, spaced } from '../lib/format';
import { useProductLabel } from '../lib/products';

function EditForm({ t, onDone }: { t: Topic; onDone: () => void }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const [form, setForm] = useState({ title: t.title_override || t.title, status: t.status, status_reason: t.status_reason, description: t.description, merge_into: '' });
  const others = useQuery({ queryKey: ['topics', t.kind, 'merge'], queryFn: () => api.topics({ kind: t.kind, limit: 300, order: 'count' }) });
  const mut = useMutation({
    mutationFn: () => api.updateTopic({ topic_id: t.topic_id, ...form, merge_into: form.merge_into || undefined }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['topics'] }); qc.invalidateQueries({ queryKey: ['topic'] }); onDone(); if (r.topic.topic_id !== t.topic_id) nav(`/topics/${r.topic.topic_id}`); },
  });
  return (
    <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); mut.mutate(); }}>
      <label className="text-sm text-fg-tertiary">标题<input className="input mt-1" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /></label>
      <label className="text-sm text-fg-tertiary">说明<textarea className="textarea mt-1 font-sans" rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm text-fg-tertiary">状态<select className="input mt-1" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>{TOPIC_STATUS.map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
        <label className="text-sm text-fg-tertiary">处理说明<input className="input mt-1" placeholder="为什么做 / 不做" value={form.status_reason} onChange={(e) => setForm({ ...form, status_reason: e.target.value })} /></label>
      </div>
      <label className="text-sm text-fg-tertiary">合并到另一个话题（本话题会隐藏，提及并入目标）
        <select className="input mt-1" value={form.merge_into} onChange={(e) => setForm({ ...form, merge_into: e.target.value })}>
          <option value="">不合并</option>
          {(others.data?.items ?? []).filter((o) => o.topic_id !== t.topic_id).map((o) => <option key={o.topic_id} value={o.topic_id}>{o.title_override || o.title}（{o.mention_count}）</option>)}
        </select>
      </label>
      <div className="flex items-center gap-3"><button className="btn-filled" type="submit" disabled={mut.isPending}>保存</button>{mut.error && <span className="text-sm text-danger">{String((mut.error as Error).message)}</span>}</div>
    </form>
  );
}

export function TopicDetail() {
  const { id = '' } = useParams();
  const { user, can } = useAuth();
  const admin = can('admin') ? user : '';
  const [edit, setEdit] = useState(false);
  const label = useProductLabel();
  const q = useQuery({ queryKey: ['topic', id], queryFn: () => api.topic(id) });
  if (q.error) return <Page title="话题"><ErrorBox error={q.error} /></Page>;
  if (!q.data) return <Page title="话题"><Loading /></Page>;
  const { topic: t, mentions } = q.data;
  const quotes = mentions.filter((m) => m.quote_zh || m.quote).slice(0, 4);
  return (
    <Page title={spaced(t.title_override || t.title)} intro={<span className="flex flex-wrap items-center gap-2"><SignalChip value={t.kind} /><StatusBadge value={t.status} />{t.status_reason && <span className="text-sm">{t.status_reason}</span>}</span>}
      actions={<><Link to={`/intel/topics?kind=${encodeURIComponent(t.kind)}`} className="btn-ghost">← 返回</Link>{admin && <button type="button" className="btn-secondary" onClick={() => setEdit(true)}>编辑 / 合并</button>}</>}>
      <div className="grid gap-5 lg:grid-cols-[2fr_1fr]">
        <div className="space-y-5">
          {t.description && <p className="text-base text-fg-secondary">{t.description}</p>}
          {quotes.length > 0 && (
            <Section title="用户原话" kicker="代表性引用">
              <ul className="space-y-3">{quotes.map((m) => <li key={m.external_id} className="border-l-2 border-border-l3 pl-3"><p className="text-base">{m.quote_zh || m.quote}</p>{m.quote_zh && m.quote && <p className="mt-0.5 text-sm text-fg-quaternary">{m.quote}</p>}<p className="mt-1 text-xs text-fg-tertiary">{label(m.brand)} 用户 · {m.author} · <a href={m.url} target="_blank" rel="noopener noreferrer" className="text-fg-link">原文 ↗</a></p></li>)}</ul>
            </Section>
          )}
          <div>
            <h2 className="mb-3 text-lg font-semibold">全部提及（{t.mention_count}）</h2>
            {mentions.length ? <div className="space-y-3">{mentions.map((m) => <MentionCard key={m.platform + m.external_id} m={m} admin={admin} productLabel={label} />)}</div> : <Empty />}
          </div>
        </div>
        <aside className="space-y-4">
          <div className="card p-5">
            <div className="text-sm text-fg-tertiary">提及</div>
            <div className="text-3xl font-semibold tabular-nums">{t.mention_count}<span className="ml-1 text-sm font-normal text-fg-tertiary">条 · {t.author_count} 人</span></div>
            <div className="mt-2"><Delta now={t.new_7d} before={t.prev_7d} /></div>
            <Sparkline daily={t.daily} className="mt-3 h-12 w-full" />
            <div className="mt-2 text-xs text-fg-quaternary">近 30 天每日 · {fmtDate(t.first_seen)} 首次出现 · {fmtDate(t.last_seen)} 最近</div>
          </div>
          <div className="card p-5">
            <div className="kicker mb-2">来自哪些产品的用户</div>
            <div className="flex flex-wrap gap-2">{t.products.length ? t.products.map((p) => <ProductChip key={p} value={p} label={label(p)} />) : <span className="text-sm text-fg-tertiary">未识别</span>}</div>
            <div className="kicker mb-2 mt-4">来源平台</div>
            <div className="flex flex-wrap gap-2">{t.platforms.map((p) => <span key={p} className="chip">{p}</span>)}</div>
          </div>
        </aside>
      </div>
      {edit && <Modal title="编辑话题" onClose={() => setEdit(false)}><EditForm t={t} onDone={() => setEdit(false)} /></Modal>}
    </Page>
  );
}
