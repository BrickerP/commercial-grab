import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { latestByField } from '../lib/annotations';
import { CARD_KIND_LABEL, CARD_REASON_REQUIRED, CARD_STATUSES, FEEDBACK_ACCOUNTS_LABEL, FEEDBACK_ACCOUNTS_SCOPE_NOTE, type IntelCard, type Suggestion } from '@medo-radar/shared';
import { useState } from 'react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDateTime, trackName } from '../lib/format';
import { useProductLabel } from '../lib/products';
import { Drawer } from './Drawer';
import { CapabilityRefs, Originals } from './intel';
import { ErrorBox, Loading } from './ui';
import { AnnotateField, ExtLink, ReasonDialog } from './wiz';

type CardData = Awaited<ReturnType<typeof api.card>>;
type SuggestionData = Awaited<ReturnType<typeof api.suggestion>>;
const reasons = (choice: string) => CARD_REASON_REQUIRED.some((v) => v === choice);
const cardLabels: Record<string, string> = {
  已采用: '采用', 已收藏: '收藏', 已采纳: '采纳', 转入固定竞品: '标记为固定竞品', 转入扩展监控: '标记为扩展观察',
};

function Judgment({ type, id }: { type: 'card' | 'suggestion'; id: string }) {
  const q = useQuery({ queryKey: ['annotations', type, id], queryFn: () => api.annotations(type, id) });
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return <Loading lines={1} />;
  const isCard = type === 'card';
  const field = isCard ? 'capability_match' : 'suggestion_quality';
  const last = latestByField(q.data.items)[field];
  const choices = isCard ? ['正确', '部分正确', '错误'] : ['具体且值得采纳', '不够具体', '不值得采纳'];
  return (
    <div>
      <p className="intel-note">仅保存人工反馈记录，用于标注统计；不会改写建议、卡片结论、能力基线或自动调整后续生成。</p>
      <dl>
        <AnnotateField label={isCard ? '能力对照人工反馈' : '建议质量人工反馈'} target={{ type, id }} field={field}
          value={last?.human_value ?? ''} options={choices.map((value) => ({ value, label: value }))}
          human={Boolean(last)} last={last} disabled={false} actionLabel="保存反馈" showOrigin={false} />
      </dl>
    </div>
  );
}

function Value({ value }: { value: unknown }) {
  if (Array.isArray(value)) return <ul>{value.map((v, i) => <li key={i}><Value value={v} /></li>)}</ul>;
  if (value && typeof value === 'object') return <dl>
    {Object.entries(value).map(([k, v]) => <div key={k}><dt>{k}</dt><dd><Value value={v} /></dd></div>)}
  </dl>;
  if (typeof value === 'boolean') return <>{value ? '是' : '否'}</>;
  if (typeof value === 'string' && /^https?:\/\/\S+$/i.test(value)) return <ExtLink href={value}>查看来源 ↗</ExtLink>;
  return <span className="whitespace-pre-wrap">{String(value ?? '')}</span>;
}

const signals: Record<IntelCard['kind'], string[]> = {
  gap: ['问题', '具体差距', '改法', '目标用户', '使用场景', '替代做法', 'Wizstar 当前能力', '验收标准', '下一步'],
  learnable: ['竞品功能', '可学点', '改法', '目标用户', '官方证据', '用户正反馈', '适用场景', '用法', 'Wizstar 当前进度', '具体差距', '验收标准'],
  narrative: ['推广重点', '目标受众', '宣传风险', '效果承诺', '投放渠道', '声量趋势', '用户的反面吐槽', '服务哪类线索或个人用户运营', '选题', '卖点', '内容形式', '渠道建议'],
  newcomer: ['为什么值得看', '与 Wizstar 重合的业务', '具体早期信号', '目前还不知道什么', '上线日期', '官方来源', '入选日期'],
};

function SignalFacts({ card }: { card: IntelCard }) {
  const fields = new Map(Object.entries(card.fields).map(([k, v]) => [k.replace(/\s/g, ''), v]));
  const rows = signals[card.kind].flatMap((label) => {
    const v = fields.get(label.replace(/\s/g, ''));
    if (v == null || v === '' || v === card.title) return [];
    return [{ label, value: v }];
  });
  const fieldsFor = (entries: typeof rows) => <dl className="intel-facts">
    {entries.map(({ label, value }) => <div key={label}>
      <dt>{label === '效果承诺' ? '对方的宣传说法' : label}</dt>
      <dd><Value value={value} /></dd>
    </div>)}
  </dl>;
  return (
    <section>
      {fieldsFor(rows.slice(0, 3))}
      {rows.length > 3 && <details className="mt-2">
        <summary>{card.kind === 'gap' || card.kind === 'learnable' ? '查看场景、能力比较与验收标准' : '展开更多判断依据'}</summary>
        {fieldsFor(rows.slice(3))}
      </details>}
    </section>
  );
}

function Actions({ card }: { card: IntelCard }) {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [request, setRequest] = useState('');
  const allowed = can(card.kind === 'narrative' ? 'narrative_card' : 'product_review');
  const save = useMutation({
    mutationFn: (v: { status: string; reason: string }) => api.cardStatus(card.card_id, v.status, v.reason),
    onSuccess: (r) => {
      qc.setQueryData<CardData>(['cards', 'detail', card.card_id], (d) => d && { ...d, card: r.card });
      for (const key of ['cards', 'suggestions', 'competitors', 'brief', 'annotations', 'annotation-stats']) {
        void qc.invalidateQueries({ queryKey: [key] });
      }
      setRequest('');
    },
  });
  const choices = CARD_STATUSES[card.kind].filter((v) => v !== '待评估' && v !== '观察中' && v !== card.status);
  return (
    <section className="intel-decision">
      <h3>处理结果　{card.kind === 'newcomer' ? cardLabels[card.status] ?? card.status : card.status}</h3>
      {card.decided_by && <p className="intel-note">{card.decided_by} · {fmtDateTime(card.decided_at ?? '')}　{card.status_reason}</p>}
      {allowed && <div className="intel-actions mt-3">
        {choices.map((status, i) => <button key={status} className={!i && !reasons(status) ? 'btn-filled' : 'btn-secondary'} type="button"
          disabled={save.isPending} onClick={() => setRequest(status)}>{cardLabels[status] ?? status}</button>)}
      </div>}
      {card.kind === 'newcomer' && <p className="intel-note">仅记录竞品评审结论，采集名单不会自动改变。</p>}
      {save.isSuccess && <p className="text-sm text-success mt-2" role="status">已保存处理结果。</p>}
      {request && <ReasonDialog title={cardLabels[request] ?? request} requireNote={() => reasons(request)}
        pending={save.isPending} error={save.error} onSubmit={(_, reason) => save.mutate({ status: request, reason })}
        onClose={() => { if (!save.isPending) { save.reset(); setRequest(''); } }} />}
    </section>
  );
}

function CardDetail({ data }: { data: CardData }) {
  const { can } = useAuth();
  const label = useProductLabel();
  const c = data.card;
  const needsComparison = c.kind === 'gap' || c.kind === 'learnable';
  return (
    <div className="intel-body">
      <div className="intel-meta">
        <span>{CARD_KIND_LABEL[c.kind]}</span>
        {c.product && <span>{label(c.product)}</span>}
        {c.track && <span>{trackName(c.track)}</span>}
        <time>{fmtDateTime(c.created_at)}</time>
        {c.fields['单案例标记'] === true ? <strong className="text-warning">单案例</strong>
          : typeof c.fields['去重独立用户数'] === 'number' && <span>{c.fields['去重独立用户数']} 名独立用户</span>}
      </div>
      {c.kind === 'narrative' && <p className="intel-note">下列承诺属于竞品宣传，实际效果尚需独立证据。</p>}
      <SignalFacts card={c} />
      <Actions card={c} />
      <Originals evidence={data.evidence} unresolved={data.unresolved} />
      {needsComparison && <details>
        <summary>核对 Wizstar 现有能力</summary>
        <CapabilityRefs ids={c.capability_ids} />
        {can('product_review') && <Judgment type="card" id={c.card_id} />}
      </details>}
    </div>
  );
}

export function CardPanel({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ['cards', 'detail', id], queryFn: () => api.card(id), staleTime: 0 });
  return (
    <Drawer title={q.data?.card.title || '产品信号'} onClose={onClose}>
      {q.error ? <div className="px-5"><ErrorBox error={q.error} /></div>
        : q.data ? <CardDetail data={q.data} /> : <div className="px-5"><Loading /></div>}
    </Drawer>
  );
}

function Review({ item }: { item: Suggestion }) {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [ask, setAsk] = useState<Suggestion['status'] | ''>('');
  const save = useMutation({
    mutationFn: ({ status, reason }: { status: Suggestion['status']; reason: string }) => api.reviewSuggestion(item.suggestion_id, status, reason),
    onSuccess: (r) => {
      qc.setQueryData<SuggestionData>(['suggestions', 'detail', item.suggestion_id], (d) => d && { ...d, suggestion: r.item });
      for (const key of ['suggestions', 'brief', 'annotations', 'annotation-stats']) void qc.invalidateQueries({ queryKey: [key] });
      setAsk('');
    },
  });
  return (
    <section className="intel-decision">
      <h3>评审结果　{item.status}</h3>
      {item.reviewed_by && <p className="intel-note">{item.reviewed_by} · {fmtDateTime(item.reviewed_at ?? '')}　{item.status_reason}</p>}
      {can('product_review') && <div className="intel-actions mt-3">
        {item.status !== '采纳' && <button className="btn-filled" type="button" disabled={save.isPending} onClick={() => setAsk('采纳')}>采纳</button>}
        {item.status !== '不采纳' && <button className="btn-secondary" type="button" disabled={save.isPending} onClick={() => setAsk('不采纳')}>不采纳</button>}
      </div>}
      {save.isSuccess && <p className="mt-2 text-sm text-success" role="status">已保存评审结果。</p>}
      {ask && <ReasonDialog title={ask === '采纳' ? '采纳建议' : '不采纳建议'} requireNote={() => ask === '不采纳'}
        pending={save.isPending} error={save.error} onSubmit={(_, reason) => save.mutate({ status: ask, reason })}
        onClose={() => { if (!save.isPending) { save.reset(); setAsk(''); } }} />}
    </section>
  );
}

function SuggestionDetail({ data }: { data: SuggestionData }) {
  const { can } = useAuth();
  const s = data.suggestion;
  const questions = [
    ['用户遇到了什么问题', s.q_user_problem], ['具体差距', s.q_gap], ['建议改动', s.q_change], ['验收标准', s.q_acceptance],
    ['现有能力', s.q_current], ['仍需确认', s.q_unknown],
  ];
  return (
    <div className="intel-body">
      <div className="intel-meta">
        <span>{trackName(s.track)}</span>
        <span>{s.change_type}</span>
        <span>Wizstar {s.verdict === '未观察到' ? '公开资料未观察到' : s.verdict}</span>
        <span title={FEEDBACK_ACCOUNTS_SCOPE_NOTE}>{FEEDBACK_ACCOUNTS_LABEL} {s.feedback_accounts}</span>
        {s.single_case && <strong className="text-warning">单案例</strong>}
        <time>{fmtDateTime(s.created_at)}</time>
      </div>
      <p className="intel-note">{FEEDBACK_ACCOUNTS_SCOPE_NOTE}；只统计本条引用证据中平台可识别的用户自述账号。</p>
      <dl className="intel-facts">
        {questions.slice(0, 3).filter(([, v]) => v).map(([label, v]) => <div key={label}><dt>{label}</dt><dd>{v}</dd></div>)}
      </dl>
      <details>
        <summary>查看验收标准、现有能力与待确认项</summary>
        <dl className="intel-facts">
          {questions.slice(3).filter(([, v]) => v).map(([label, v]) => <div key={label}><dt>{label}</dt><dd>{v}</dd></div>)}
        </dl>
        <CapabilityRefs ids={s.capability_ids} />
      </details>
      <Review item={s} />
      {s.q_evidence && <section><h3 className="intel-section">用户证据摘要</h3><p className="mt-2 text-sm leading-relaxed">{s.q_evidence}</p></section>}
      <Originals evidence={data.evidence} unresolved={data.unresolved} />
      {data.card && <details>
        <summary>关联信号 · {data.card.title}</summary>
        <SignalFacts card={data.card} />
      </details>}
      {can('product_review') && <details><summary>人工反馈记录（仅保存）</summary>
        <Judgment type="suggestion" id={s.suggestion_id} />
      </details>}
    </div>
  );
}

export function SuggestionPanel({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ['suggestions', 'detail', id], queryFn: () => api.suggestion(id), staleTime: 0 });
  return (
    <Drawer title={q.data?.suggestion.title || '产品建议'} onClose={onClose}>
      {q.error ? <div className="px-5"><ErrorBox error={q.error} /></div>
        : q.data ? <SuggestionDetail data={q.data} /> : <div className="px-5"><Loading /></div>}
    </Drawer>
  );
}
