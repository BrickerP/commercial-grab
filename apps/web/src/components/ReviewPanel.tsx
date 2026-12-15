import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { api, type AnnotationStatsView, type AuditReport, type Feedback, type Proposal, type StrategyView } from '../lib/api';
import { fmtDateTime, pct, trackName } from '../lib/format';
import { Markdown } from './Markdown';
import { promptName, strategyName } from '../lib/format';
import { StrategyDiff } from './StrategyDiff';
import { Empty, ErrorBox, Loading, Select } from './ui';
import { ExtLink } from './wiz';

const fieldName: Record<string, string> = {
  user_type: '用户类型', is_target: '是否目标', fit: '画像吻合', intent: '意向', reachability: '可联系性',
  org_type: '机构类型', track: '赛道', scene: '场景', duplicate: '重复', irrelevant: '相关性',
  capability_match: '能力对照', suggestion_quality: '产品建议', invalid_reason: '无效原因', relevant: '相关性',
  useful: '有用性', signal_type: '信号类型', topic: '标题', source_role: '信息来源',
};
const statusName = { pending: '待审批', approved: '已批准', rejected: '已拒绝' };

function ProposalBody({ item, version }: { item: Proposal; version: number }) {
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const pending = item.status === 'pending';
  const origin = pending ? version : item.applied_version - 1;
  const before = useQuery({
    queryKey: ['strategy-version', origin], queryFn: () => api.strategyVersion(origin), enabled: origin > 0, staleTime: Infinity,
  });
  const preview = useQuery({
    queryKey: ['proposal-preview', item.proposal_id, origin, item.status],
    queryFn: async () => pending ? (await api.previewStrategy(item.changes)).next : api.strategyVersion(item.applied_version),
    enabled: origin > 0, retry: false, staleTime: 0,
  });
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'reject') => api.decide(item.proposal_id, decision, note.trim()),
    onSuccess: () => {
      for (const key of ['proposals', 'strategy', 'usage', 'budget-status', 'meta', 'competitors', 'annotation-stats']) {
        void qc.invalidateQueries({ queryKey: [key] });
      }
    },
  });
  return (
    <div className="manage-stack mt-2">
      {item.evidence && <div className="manage-inset"><h4 className="font-medium">依据</h4><Markdown text={item.evidence} /></div>}
      {origin > 0 && <div>
        <h4 className="font-semibold">{pending ? '按当前配置预览' : '生效时的变动'}</h4>
        {before.error || preview.error ? <p role="alert" className="text-sm text-danger">
          暂时无法比较，请核对提案是否仍然适用。{(before.error || preview.error)?.message}
        </p> : before.data && preview.data ? <StrategyDiff before={before.data} after={preview.data} /> : <Loading lines={2} />}
      </div>}
      {pending ? <div className="manage-actions">
        <input className="input max-w-sm" aria-label="审批意见" placeholder="审批意见，拒绝时请说明原因" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
        <button type="button" className="btn-filled" disabled={decide.isPending || !before.data || !preview.data || preview.isFetching || !!preview.error}
          onClick={() => decide.mutate('approve')}>批准并生成版本</button>
        <button type="button" className="btn-secondary" disabled={decide.isPending || !note.trim()} onClick={() => decide.mutate('reject')}>拒绝</button>
        {decide.error && <p className="text-sm text-danger" role="alert">{decide.error.message}</p>}
        {decide.isSuccess && <p role="status" className="text-success text-sm">已记录审批意见。</p>}
      </div> : <p className="manage-meta">
        {item.decided_by} · {fmtDateTime(item.updated_at)} · {statusName[item.status]}
        {item.applied_version > 0 && `，生效于第 ${item.applied_version} 版`}
        {item.decision_note && ` · ${item.decision_note}`}
      </p>}
    </div>
  );
}

function ProposalRow({ item, version, focus }: { item: Proposal; version: number; focus: boolean }) {
  const [open, setOpen] = useState(focus);
  const scopes = [...new Set(item.changes.map((x) => strategyName[x.key] ?? x.key))];
  const by: Record<string, string> = { 'agent:review': '策略复盘', 'agent:lessons': '判断经验', 'system:source-quality': '信源质量检查' };
  return (
    <li className="manage-main scroll-mt-24" id={`proposal-${item.proposal_id}`}>
      <div className="manage-line">
        <h3>{item.title}</h3>
        <span className={item.status === 'pending' ? 'text-sm text-warning' : 'manage-meta'}>{statusName[item.status]}</span>
      </div>
      {item.reason && <p>{item.reason}</p>}
      <small>{scopes.join('、')} · {by[item.created_by] ?? item.created_by} · {fmtDateTime(item.created_at)}</small>
      <button className="mt-2 text-fg-link text-sm" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? '收起' : item.status === 'pending' ? '查看依据与审批' : '查看审批记录'}
      </button>
      {open && <ProposalBody item={item} version={version} />}
    </li>
  );
}

function Audit({ report }: { report: AuditReport }) {
  const qc = useQueryClient();
  const [applied, setApplied] = useState<string[]>([]);
  const adopt = useMutation({
    mutationFn: (x: AuditReport['suspects'][number]) =>
      api.override({ platform: x.platform, external_id: x.external_id, field: 'topic', value: x.fix }),
    onSuccess: (_result, row) => {
      setApplied((items) => [...items, row.id]);
      for (const key of ['mentions', 'evidence', 'source-preview', 'daily']) void qc.invalidateQueries({ queryKey: [key] });
    },
  });
  return (
    <details>
      <summary>标题核查 · 抽查 {report.checked} 条，疑似误读 {report.suspects.length} 条</summary>
      <p className="manage-meta">抽检于 {fmtDateTime(report.at)}。请先核对原文，再决定是否采用建议的标题。</p>
      {adopt.error && <p className="text-sm text-danger" role="alert">{adopt.error.message}</p>}
      {report.suspects.length > 0 && <ul className="manage-list mt-3">
        {report.suspects.map((x) => <li key={x.id} className="manage-main">
          <h3>{x.problem || '需要核对标题'}</h3>
          <p><del>{x.topic}</del></p>
          <p>{x.fix}</p>
          <div className="manage-actions mt-3 text-sm">
            {x.url && <ExtLink href={x.url}>阅读原文 ↗</ExtLink>}
            {applied.includes(x.id) ? <span role="status" className="text-success">已保存改写</span>
              : <button type="button" className="btn-secondary btn-sm" disabled={!x.url || adopt.isPending} onClick={() => adopt.mutate(x)}>采纳改写</button>}
          </div>
        </li>)}
      </ul>}
    </details>
  );
}

const feedbackState = { pending: '待处理', adopted: '已采纳', dismissed: '不采纳' };

function FeedbackLine({ item }: { item: Feedback }) {
  const [note, setNote] = useState('');
  const qc = useQueryClient();
  const decide = useMutation({
    mutationFn: (v: Feedback['status']) => api.decideFeedback(item.feedback_id, v, note.trim()),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['legacy-feedback'] }); },
  });
  return (
    <li className="manage-main">
      <div className="manage-line">
        <h3>{item.kind}</h3><span className="manage-meta">{fmtDateTime(item.created_at)} · {feedbackState[item.status]}</span>
      </div>
      <p>{item.text}</p>
      {item.url && <p><ExtLink href={item.url}>查看原始链接 ↗</ExtLink></p>}
      {item.handled_by && <small>{item.handled_by} · {item.note || feedbackState[item.status]}</small>}
      <div className="manage-actions mt-3">
        <input className="input max-w-sm" value={note} aria-label="意见处理说明" placeholder="处理说明（选填）" maxLength={500} onChange={(e) => setNote(e.target.value)} />
        {item.status === 'pending' ? <>
          <button className="btn-secondary" type="button" disabled={decide.isPending} onClick={() => decide.mutate('adopted')}>采纳</button>
          <button className="btn-ghost" type="button" disabled={decide.isPending} onClick={() => decide.mutate('dismissed')}>不采纳</button>
        </> : <button className="btn-secondary" type="button" disabled={decide.isPending} onClick={() => decide.mutate('pending')}>重新核对</button>}
        {decide.error && <p role="alert" className="text-sm text-danger">{decide.error.message}</p>}
      </div>
    </li>
  );
}

function FeedbackHistory() {
  const [status, setStatus] = useState('pending');
  const q = useQuery({ queryKey: ['legacy-feedback', status], queryFn: () => api.listFeedback(status) });
  return (
    <details>
      <summary>产品情报历史意见{q.data?.pending ? ` · ${q.data.pending} 条待处理` : ''}</summary>
      <div className="manage-line mb-3">
        <Select label="意见状态" value={status} onChange={setStatus}
          options={Object.entries(feedbackState).map(([value, label]) => ({ value, label }))} />
        <p className="manage-meta">仅记录处理结果，不会直接修改策略。</p>
      </div>
      {q.error ? <ErrorBox error={q.error} /> : !q.data ? <Loading /> : q.data.items.length
        ? <ul className="manage-list">{q.data.items.map((v) => <FeedbackLine key={v.feedback_id} item={v} />)}</ul>
        : <p className="manage-meta">没有对应的历史意见。</p>}
    </details>
  );
}

function Annotations({ s, data }: { s: StrategyView; data: AnnotationStatsView }) {
  const [field, setField] = useState('');
  const [term, setTerm] = useState('');
  const select = (v: string) => v.toLowerCase().includes(term.trim().toLowerCase());
  const rows = data.slices.filter((r) => (!field || field === r.field) && select([trackName(r.track), r.user_type, r.model_tier].join(' ')));
  const lessons = data.lessons.filter((l) => select([l.body, l.triggers.join(' '), promptName[l.prompt]].join(' ')));
  const missing = [...data.prefilter_miss_rates].sort((a, b) => b.relevant - a.relevant);
  return (
    <div className="manage-stack mt-3">
      <p className="manage-meta">共 {data.total} 条人工标注，{data.by_annotator.length} 名成员参与。
        {data.eligible_fields.length ? `达到 ${data.min_field_samples} 条样本的字段包括 ${data.eligible_fields.map((k) => fieldName[k] || k).join('、')}。` : '尚无字段达到改动判断规则的样本量。'}</p>
      <div className="manage-tools">
        <input className="input" type="search" value={term} onChange={(e) => setTerm(e.target.value)}
          aria-label="按赛道、模型或经验内容筛选" placeholder="按赛道、模型或经验内容搜索" />
        <Select label="标注字段" value={field} onChange={setField} options={[
          { value: '', label: '所有标注字段' }, ...Object.keys(data.by_field_total).map((v) => ({ value: v, label: fieldName[v] ?? v })),
        ]} />
      </div>
      <section>
        <h3 className="mb-2 font-medium">改判较多的字段</h3>
        {!rows.length ? <p className="manage-meta">暂无匹配的改判记录。</p> : <ul className="manage-list">
          {rows.map((r, i) => <li key={i} className="manage-main">
            <div className="manage-line">
              <b>{fieldName[r.field] ?? r.field}</b>
              <span className="text-sm">改判 {r.changed} / {r.total} · {pct(r.changed, r.total)}</span>
            </div>
            <small>{r.track === 'unknown' ? '赛道未定' : trackName(r.track)} · {r.user_type === 'b2b' ? '企业' : r.user_type === 'individual' ? '个人' : '身份未定'}
              {r.model_tier && r.model_tier !== 'unknown' && ` · ${r.model_tier}`}</small>
            {r.confusion.length > 0 && <details>
              <summary>查看前后判断</summary>
              {r.confusion.map((cell, index) => <p key={index} className="manage-meta">
                {cell.model_value || '未标注'} → {cell.human_value || '未标注'}　{cell.count} 次
              </p>)}
            </details>}
          </li>)}
        </ul>}
      </section>
      {data.lessons_total > 0 && <section>
        <h3 className="mb-2 font-medium">判断经验 · {data.lessons_active} 条生效中</h3>
        <ul className="manage-list">
          {lessons.map((l) => <li key={l.lesson_id} className="manage-main">
            <h3>{l.body}</h3><small>{promptName[l.prompt] ?? l.prompt} · {l.status === 'active' ? '已生效' : '未使用'} · {l.annotator_count} 人佐证</small>
            {l.triggers.length > 0 && <p>{l.triggers.join('、')}</p>}
          </li>)}
        </ul>
      </section>}
      {missing.length > 0 && <details>
        <summary>预筛漏判抽检</summary>
        {missing.map((r, i) => <p className="py-1 text-sm" key={i}>{s.sources.find((x) => x.id === r.source_id)?.name ?? '历史信源'} · {r.language} · {r.sampled} 条中有 {r.relevant} 条相关</p>)}
      </details>}
      {data.by_annotator.length > 0 && <details>
        <summary>参与标注的成员</summary>
        {data.by_annotator.map((r) => <p key={r.annotator_email} className="text-sm">{r.annotator_email} · {r.total} 条</p>)}
      </details>}
    </div>
  );
}

function AnnotationReview({ s }: { s: StrategyView }) {
  const [days, setDays] = useState('30');
  const [open, setOpen] = useState(false);
  const q = useQuery({ queryKey: ['annotation-stats', days], queryFn: () => api.annotationStats(Number(days)), enabled: open });
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>改判记录与判断经验</summary>
      <Select label="标注时间范围" value={days} onChange={setDays}
        options={['7', '30', '90'].map((value) => ({ value, label: `近 ${value} 天` }))} />
      {q.error ? <ErrorBox error={q.error} /> : !q.data ? <Loading /> : <Annotations s={s} data={q.data} />}
    </details>
  );
}

export function ReviewPanel({ s }: { s: StrategyView }) {
  const loc = useLocation();
  const target = loc.hash.startsWith('#proposal-') ? loc.hash.slice('#proposal-'.length) : '';
  const [status, setStatus] = useState(target ? '' : 'pending');
  const [term, setTerm] = useState('');
  const q = useQuery({ queryKey: ['proposals', status], queryFn: () => api.proposals(status) });
  const items = (q.data?.items ?? []).filter((p) => [p.title, p.reason, p.created_by].join(' ').toLowerCase().includes(term.trim().toLowerCase()));
  useEffect(() => {
    if (target && q.data) document.getElementById('proposal-' + target)?.scrollIntoView({ block: 'start' });
  }, [target, q.data]);

  return (
    <div className="manage-stack">
      <div className="manage-tools">
        <input className="input" type="search" value={term} onChange={(e) => setTerm(e.target.value)}
          aria-label="搜索变更建议" placeholder="按标题、原因或提交者搜索" />
        <Select label="审批状态" value={status} onChange={setStatus} options={[
          { value: '', label: '全部状态' }, ...Object.entries(statusName).map(([value, label]) => ({ value, label })),
        ]} />
      </div>
      {q.error ? <ErrorBox error={q.error} /> : !q.data ? <Loading /> : !items.length
        ? <Empty text={status === 'pending' && !term ? '没有待审批的策略变更' : '没有匹配的变更'} />
        : <ul className="manage-list">{items.map((item) =>
          <ProposalRow key={item.proposal_id} item={item} version={s.versions[0]?.version ?? 0} focus={item.proposal_id === target} />)}</ul>}
      <div className="divide-y divide-border-l1">
        {q.data?.last_review && <details>
          <summary>上次策略复盘 · {fmtDateTime(q.data.last_review.at)}</summary>
          <div className="manage-inset"><Markdown text={q.data.last_review.assessment} /></div>
        </details>}
        {q.data?.last_audit && <Audit report={q.data.last_audit} />}
        <AnnotationReview s={s} />
        <FeedbackHistory />
      </div>
    </div>
  );
}
