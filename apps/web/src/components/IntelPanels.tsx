// 卡片与产品建议的抽屉：全部字段、证据、能力对照，当场处理与标注。
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CARD_KIND_LABEL, CARD_REASON_REQUIRED, CARD_STATUSES, type IntelCard, type Suggestion } from '@medo-radar/shared';
import { useState } from 'react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, fmtDateTime } from '../lib/format';
import { useProductLabel } from '../lib/products';
import { Drawer } from './Drawer';
import { CapabilityRefs, CardCompare, FieldValue, SUGGESTION_QUESTIONS, useCapabilities } from './intel';
import { ErrorBox, Loading } from './ui';
import { AnnotateField, Block, ExtLink, KV, NO_PERM, ReasonDialog, errText, latestByField, trackName } from './wiz';

const INITIAL = ['待评估', '观察中'];
const needReason = (s: string) => (CARD_REASON_REQUIRED as readonly string[]).includes(s);

function EvidenceRefs({ ids }: { ids: string[] }) {
  if (!ids.length) return <p className="text-sm text-fg-tertiary">没有引用证据</p>;
  return <ul className="space-y-1 text-sm">{ids.map((id) => <li key={id} className="break-all">{/^https?:/.test(id) ? <ExtLink href={id} /> : <span className="font-mono text-xs text-fg-tertiary">{id}</span>}</li>)}</ul>;
}
function useAnnotations(type: string, id: string) {
  const q = useQuery({ queryKey: ['annotations', type, id], queryFn: () => api.annotations(type, id) });
  return latestByField(q.data?.items ?? []);
}

export function CardPanel({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ['cards', 'all'], queryFn: () => api.cards({ limit: 200 }) });
  const c = q.data?.items.find((x) => x.card_id === id);
  if (!c) return <Drawer title="卡片" onClose={onClose}><div className="px-5 sm:px-6">{q.error ? <ErrorBox error={q.error} /> : q.isLoading ? <Loading lines={6} /> : <p className="text-sm text-fg-tertiary">找不到这张卡片，可能已经过期</p>}</div></Drawer>;
  return <CardBody c={c} onClose={onClose} />;
}

function CardBody({ c, onClose }: { c: IntelCard; onClose: () => void }) {
  const { can } = useAuth();
  const qc = useQueryClient();
  const caps = useCapabilities();
  const label = useProductLabel();
  const last = useAnnotations('card', c.card_id);
  const allowed = can(c.kind === 'narrative' ? 'narrative_card' : 'product_review');
  const [asking, setAsking] = useState('');
  const mut = useMutation({
    mutationFn: (b: { status: string; reason: string }) => api.cardStatus(c.card_id, b.status, b.reason),
    onSuccess: () => { setAsking(''); qc.invalidateQueries({ queryKey: ['cards'] }); qc.invalidateQueries({ queryKey: ['brief'] }); },
  });
  const choices = (CARD_STATUSES[c.kind] ?? []).filter((s) => !INITIAL.includes(s));
  const shownKeys = Object.keys(c.fields ?? {});
  return (
    <Drawer title={c.title} onClose={onClose}>
      <div className="px-5 pb-4 sm:px-6">
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-tertiary">
          <span className="chip chip-sm">{CARD_KIND_LABEL[c.kind] ?? c.kind}</span>
          {c.product && <span className="chip chip-sm">{label(c.product)}</span>}
          {c.track && <span>{trackName(c.track)}</span>}
          <span>{fmtDate(c.created_at)}</span>
          <span>{[c.judged_by && `模型档 ${c.judged_by}`, c.prompt_version && `提示词 ${c.prompt_version}`].filter(Boolean).join(' · ')}</span>
        </div>
        {(c.kind === 'gap' || c.kind === 'learnable') && <div className="mt-3"><CardCompare c={c} caps={caps} /></div>}
      </div>
      <Block title="处理">
        <p className="mb-2 text-sm">当前：<span className="font-medium">{c.status}</span>{c.status_reason && <span className="text-fg-tertiary">（{c.decided_by}：{c.status_reason}{c.decided_at ? ` · ${fmtDateTime(c.decided_at)}` : ''}）</span>}</p>
        <div className="flex flex-wrap gap-1.5">
          {choices.map((s) => (
            <button key={s} type="button" disabled={!allowed || mut.isPending || c.status === s} title={allowed ? undefined : NO_PERM}
              onClick={() => (needReason(s) ? setAsking(s) : mut.mutate({ status: s, reason: '' }))}
              className={`h-8 rounded-lg border px-2.5 text-xs font-medium ${c.status === s ? 'border-fg-primary bg-button-filled text-fg-invert' : 'border-border-l2 text-fg-secondary hover:border-border-l3 disabled:opacity-50'}`}>{s}</button>
          ))}
        </div>
        {mut.error && !asking && <p className="mt-2 text-sm text-danger">{errText(mut.error)}</p>}
        {asking && <ReasonDialog title={`${asking}：写原因`} requireNote={() => true} pending={mut.isPending} error={mut.error} onSubmit={(_, note) => mut.mutate({ status: asking, reason: note })} onClose={() => setAsking('')} />}
      </Block>
      {(c.kind === 'gap' || c.kind === 'learnable') && (
        <Block title="能力对照">
          <CapabilityRefs ids={c.capability_ids} caps={caps} />
          <dl className="mt-1">
            <AnnotateField label="对照是否正确" target={{ type: 'card', id: c.card_id }} field="capability_match" value={last.capability_match?.human_value ?? ''}
              options={[{ value: '正确', label: '正确' }, { value: '部分正确', label: '部分正确' }, { value: '错误', label: '错误' }]} human={Boolean(last.capability_match)} last={last.capability_match} disabled={!can('product_review')} />
          </dl>
          <p className="text-xs text-fg-quaternary">对照不对时选「错误」，在理由里写正确的能力和结论。</p>
        </Block>
      )}
      <Block title="卡片内容">
        <dl>{shownKeys.length ? shownKeys.map((k) => <KV key={k} k={k}><FieldValue v={c.fields[k]} /></KV>) : <p className="text-sm text-fg-tertiary">没有专有字段</p>}</dl>
      </Block>
      <Block title={`证据（${c.evidence_ids.length}）`}><EvidenceRefs ids={c.evidence_ids} /></Block>
    </Drawer>
  );
}

export function SuggestionPanel({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ['suggestions', 'all'], queryFn: () => api.suggestions({ limit: 200 }) });
  const s = q.data?.items.find((x) => x.suggestion_id === id);
  if (!s) return <Drawer title="产品建议" onClose={onClose}><div className="px-5 sm:px-6">{q.error ? <ErrorBox error={q.error} /> : q.isLoading ? <Loading lines={6} /> : <p className="text-sm text-fg-tertiary">找不到这条建议</p>}</div></Drawer>;
  return <SuggestionBody s={s} onClose={onClose} />;
}

function SuggestionBody({ s, onClose }: { s: Suggestion; onClose: () => void }) {
  const { can } = useAuth();
  const qc = useQueryClient();
  const caps = useCapabilities();
  const last = useAnnotations('suggestion', s.suggestion_id);
  const allowed = can('product_review');
  const [asking, setAsking] = useState<Suggestion['status'] | ''>('');
  const mut = useMutation({
    mutationFn: (b: { status: Suggestion['status']; reason: string }) => api.reviewSuggestion(s.suggestion_id, b.status, b.reason),
    onSuccess: () => { setAsking(''); qc.invalidateQueries({ queryKey: ['suggestions'] }); qc.invalidateQueries({ queryKey: ['brief'] }); },
  });
  return (
    <Drawer title={s.title} onClose={onClose}>
      <div className="px-5 pb-4 sm:px-6">
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-tertiary">
          {s.track && <span className="chip chip-sm">{trackName(s.track)}</span>}
          <span className="chip chip-sm">对照结论：{s.verdict}</span>
          {s.single_case ? <span className="chip chip-sm border-warning/30 text-warning">单案例</span> : <span>{s.independent_users} 名独立用户</span>}
          <span>{fmtDate(s.created_at)}</span>
          <span>{[s.judged_by && `模型档 ${s.judged_by}`, s.prompt_version && `提示词 ${s.prompt_version}`].filter(Boolean).join(' · ')}</span>
        </div>
      </div>
      <Block title="评审">
        <p className="mb-2 text-sm">当前：<span className="font-medium">{s.status}</span>{s.status_reason && <span className="text-fg-tertiary">（{s.reviewed_by}：{s.status_reason}）</span>}</p>
        <div className="flex gap-2">
          <button type="button" className="btn-filled btn-sm" disabled={!allowed || mut.isPending || s.status === '采纳'} title={allowed ? undefined : NO_PERM} onClick={() => setAsking('采纳')}>采纳</button>
          <button type="button" className="btn-secondary btn-sm" disabled={!allowed || mut.isPending || s.status === '不采纳'} title={allowed ? undefined : NO_PERM} onClick={() => setAsking('不采纳')}>不采纳</button>
        </div>
        {asking && <ReasonDialog title={asking === '采纳' ? '采纳这条建议' : '不采纳：写原因'} requireNote={() => asking === '不采纳'} pending={mut.isPending} error={mut.error}
          onSubmit={(_, note) => mut.mutate({ status: asking, reason: note })} onClose={() => setAsking('')} />}
        <dl className="mt-2">
          <AnnotateField label="建议质量" target={{ type: 'suggestion', id: s.suggestion_id }} field="suggestion_quality" value={last.suggestion_quality?.human_value ?? ''}
            options={[{ value: '具体且值得采纳', label: '具体且值得采纳' }, { value: '不够具体', label: '不够具体' }, { value: '不值得采纳', label: '不值得采纳' }]} human={Boolean(last.suggestion_quality)} last={last.suggestion_quality} disabled={!allowed} />
        </dl>
      </Block>
      <Block title="七问">
        <ol className="space-y-3">
          {SUGGESTION_QUESTIONS.map(([k, q], i) => (
            <li key={k} className="text-sm">
              <div className="font-medium text-fg-secondary">{i + 1}. {q}</div>
              <div className="mt-0.5"><FieldValue v={s[k]} /></div>
              {k === 'q_evidence' && s.evidence_ids.length > 0 && <div className="mt-1"><EvidenceRefs ids={s.evidence_ids} /></div>}
              {k === 'q_current' && <CapabilityRefs ids={s.capability_ids} caps={caps} />}
            </li>
          ))}
        </ol>
      </Block>
    </Drawer>
  );
}
