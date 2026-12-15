import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { latestByField, useAnnotate } from '../lib/annotations';
import { INVALID_REASONS, LEAD_INVALID, LEVELS, ORG_TYPES, TRACKS, USER_TYPES, type Profile as Lead, type LeadEvidence } from '@medo-radar/shared';
import { useState } from 'react';
import { api, evidenceKey } from '../lib/api';
import { useAuth } from '../lib/auth';
import { errText, fmtDate, fmtDateTime, timeAgo, trackName } from '../lib/format';
import { Drawer } from './Drawer';
import type { DrawerKind } from '../lib/views';
import { ErrorBox, Loading, Modal } from './ui';
import { ProjectFacts } from './ProjectFacts';
import { AddEvidenceForm, AnnotateField, Block, ExtLink, KV, ReasonDialog, SourceLabel, SupportBadges } from './wiz';
import '../styles/records.css';

const USER_LABEL = { b2b: '企业与团队', individual: '个人用户', undetermined: '类型待确认' };
const ACTIONS: Record<string, string> = { created:'建档', evidence:'补充证据', judge:'初次判断', enrich:'更新资料',
  review:'重新核查', queue:'历史分级变动', draft:'保存历史草稿', claim:'领取记录', status:'状态变更', merge:'归并档案', suppress:'屏蔽变更' };
const FIELDS: Record<string, string> = { fit:'匹配度', intent:'意向', reachability:'可触达性', user_type:'主体类型', org_type:'组织类型',
  track:'主赛道', scene:'业务场景', is_target:'目标角色', duplicate:'重复判定', irrelevant:'证据归属', invalid_reason:'有效性' };
const options = (values: readonly string[]) => values.map((value) => ({ value, label:value }));
type Open = (k: DrawerKind, id: string) => void;
const nameOf = (v: Lead) => v.name || v.domain || '未署名主体';

function useProfileAction<T>(fn: (v: T) => Promise<unknown>, done: () => void) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: () => {
    for (const key of ['lead','leads','evidence','annotations','brief']) qc.invalidateQueries({ queryKey: [key] });
    done();
  } });
}

/** 仅纠正档案有效性与屏蔽。实际商机的跟进状态只由日报推进。 */
function Validity({ l, close }: { l: Lead; close: () => void }) {
  const { can } = useAuth();
  const [confirm, setConfirm] = useState<'validity'|'suppress'|null>(null);
  const invalid = l.status === LEAD_INVALID;
  const mark = useProfileAction((b: { invalid:boolean; invalid_reason?:string; invalid_note?:string }) =>
    api.leadValidity(l.lead_id,b), () => setConfirm(null));
  const [note, setNote] = useState('');
  const hide = useProfileAction((why: string) => api.suppressLead(l.lead_id, why), close);
  function cancelHide() {
    if (hide.isPending) return;
    setConfirm(null);
    setNote('');
    hide.reset();
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {can('lead_write') && !l.suppressed && <button type="button" className="btn-secondary btn-sm" onClick={() => setConfirm('validity')}>
          {invalid ? '撤销无效标记' : '标为无效'}
        </button>}
        {can('admin') && <button type="button" className="btn-ghost btn-sm text-danger" onClick={() => setConfirm('suppress')}>
          永久屏蔽主体
        </button>}
      </div>
      {confirm === 'validity' && (invalid
        ? <Modal title="撤销无效标记" description="档案将恢复到标记无效之前的状态，原有记录继续保留。" onClose={() => setConfirm(null)}>
            {mark.error && <ErrorBox error={mark.error} />}
            <button type="button" className="btn-filled" disabled={mark.isPending} onClick={() => mark.mutate({invalid:false})}>确认恢复</button>
          </Modal>
        : <ReasonDialog title="这份档案为什么无效？" reasons={INVALID_REASONS} requireNote={(v) => v === '其他'}
            pending={mark.isPending} error={mark.error} onClose={() => setConfirm(null)}
            onSubmit={(reason,note) => mark.mutate({invalid:true,invalid_reason:reason,invalid_note:note})} />)}
      {confirm === 'suppress' && <Modal title="永久屏蔽这个主体？" onClose={cancelHide}>
        <div className="record-copy grid gap-4">
          <p className="font-semibold">{nameOf(l)}{l.domain && l.domain !== nameOf(l) && ' · ' + l.domain}</p>
          <p className="text-sm leading-relaxed">屏蔽后，档案会隐藏，该主体及关联官网、主页不再进入推荐。历史和操作记录保留，不能撤销屏蔽。</p>
          {!invalid && <p className="text-sm text-fg-secondary">如果只是暂时不合适，请取消并使用可撤销的「标为无效」。</p>}
          <label className="grid gap-2 text-sm">屏蔽原因（必填）
            <textarea className="textarea min-h-24 font-sans" maxLength={500} value={note} required
              onChange={(e) => setNote(e.target.value)} disabled={hide.isPending} />
          </label>
          {hide.error && <p role="alert" className="text-sm text-danger">{errText(hide.error)}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className="btn-ghost" disabled={hide.isPending} onClick={cancelHide}>取消</button>
            <button type="button" className="btn-filled bg-danger" disabled={!note.trim() || hide.isPending}
              onClick={() => hide.mutate(note.trim())}>确认永久屏蔽</button>
          </div>
        </div>
      </Modal>}
    </>
  );
}

function EvidenceRow({ e, write, cited }: { e: LeadEvidence; write:boolean; cited:boolean }) {
  const mut = useAnnotate();
  const [open, setOpen] = useState(false);
  const canExpand = e.excerpt.length > 65 || e.excerpt.includes('\n');
  return (
    <li className="py-3 first:pt-0 last:pb-0">
      <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-secondary">
        {e.kind === '搜索摘要' && <span>检索摘要 · 仅供查找</span>}
        {cited && <span className="font-medium text-fg-link">判断所引</span>}
        <SourceLabel value={e.source_label} />
        {e.signal && <span>{e.signal}</span>}
        {e.observed_at && <span>{fmtDate(e.observed_at)}</span>}
        {e.added_by && !e.added_by.startsWith('system') && <span>人工补充</span>}
      </div>
      {e.title && <p className="text-sm font-medium leading-relaxed">{e.title}</p>}
      {e.excerpt && e.excerpt !== e.title && <p className={'mt-1 whitespace-pre-wrap text-sm leading-relaxed text-fg-secondary ' + (canExpand && !open ? 'line-clamp-4' : '')}>{e.excerpt}</p>}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        {e.url && <ExtLink href={e.url}>查看原始来源 ↗</ExtLink>}
        {canExpand && e.excerpt !== e.title && <button type="button" className="text-fg-link" aria-expanded={open}
          onClick={() => setOpen(!open)}>{open ? '收起' : e.kind === '搜索摘要' ? '展开摘要' : '展开正文'}</button>}
        {write && <button type="button" className="ml-auto text-xs text-fg-secondary hover:text-fg-primary" disabled={mut.isPending}
          onClick={() => mut.mutate({target_type:'evidence',target_id:evidenceKey(e),field:'irrelevant',human_value:e.irrelevant?'0':'1'})}>
          {e.irrelevant ? '恢复关联' : '与该档案无关'}
        </button>}
      </div>
      {mut.error && <p role="alert" className="text-sm text-danger">{errText(mut.error)}</p>}
    </li>
  );
}

function Duplicates({ l, items, onOpen, write }: { l: Lead; items:Lead[]; onOpen: Open; write:boolean }) {
  const [candidate, setCandidate] = useState<Lead | null>(null);
  const merge = useProfileAction((other:string) => api.mergeLeads(l.lead_id,[other]), () => setCandidate(null));
  const separate = useAnnotate();
  return (
    <Block title={'疑似同一主体 · ' + items.length}>
      <ul className="space-y-2">
        {items.map((d) => <li key={d.lead_id} className="rounded-lg bg-surface-l1 p-3">
          <button type="button" className="text-left text-sm font-medium text-fg-link" onClick={() => onOpen('lead',d.lead_id)}>
            核对 {nameOf(d)}
          </button>
          <p className="mt-1 text-sm text-fg-secondary">{[d.domain,d.country,d.org_type,d.scene].filter(Boolean).join(' · ')}</p>
          {write && <div className="mt-2 flex flex-wrap gap-1.5">
            <button type="button" className="btn-secondary btn-sm" disabled={merge.isPending || separate.isPending} onClick={() => setCandidate(d)}>合并到当前档案</button>
            <button type="button" className="btn-ghost btn-sm" disabled={merge.isPending || separate.isPending}
              onClick={() => separate.mutate({target_type:'lead',target_id:l.lead_id,field:'duplicate',human_value:'不是:' + d.lead_id})}>
              不是同一主体
            </button>
          </div>}
        </li>)}
      </ul>
      {separate.error && <ErrorBox error={separate.error} />}
      {candidate && <Modal title="确认档案归属" description="请核对名称、官网和相关证据。合并会将对方的证据并入当前档案，历史记录仍然保留。" onClose={() => setCandidate(null)}>
        <dl className="record-copy mb-4">
          <KV k="保留的档案">{nameOf(l)} {l.domain}</KV>
          <KV k="并入的档案">{nameOf(candidate)} {candidate.domain}</KV>
        </dl>
        {merge.error && <ErrorBox error={merge.error} />}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={() => setCandidate(null)}>取消</button>
          <button type="button" className="btn-filled" disabled={merge.isPending} onClick={() => merge.mutate(candidate.lead_id)}>确认合并</button>
        </div>
      </Modal>}
    </Block>
  );
}

export function LeadPanel({ id, onClose, onOpen }: { id:string; onClose:() => void; onOpen:Open }) {
  const { can } = useAuth();
  const q = useQuery({ queryKey:['lead',id], queryFn:() => api.lead(id) });
  if (q.error || !q.data) return <Drawer title="核查档案" onClose={onClose}><div className="px-5 sm:px-6">{q.error ? <ErrorBox error={q.error} /> : <Loading lines={6} />}</div></Drawer>;
  const { lead:l, evidence, events, annotations, people, duplicates } = q.data;
  const active = !l.suppressed && !l.merged_into && l.status !== LEAD_INVALID;
  const write = can('lead_write') && active;
  const last = latestByField(annotations.filter((a) => a.target_type === 'lead'));
  const field = (key:string,value:string,values?: { value:string; label:string }[]) => {
    const human = l.locked_fields.includes(key) || Boolean(last[key]);
    const label = FIELDS[key];
    if (!write) return <KV k={label}>{values?.find((v) => v.value === value)?.label || value || '待核实'}{human && ' · 人工修正'}</KV>;
    return <AnnotateField label={label} target={{type:'lead',id:l.lead_id}} field={key} value={value}
      options={values} human={human} last={last[key]} disabled={false} />;
  };
  const cited = (e:LeadEvidence) => l.reason.includes('[' + e.url_hash + ']');
  const visible = evidence.filter((e) => !e.irrelevant).sort((a,b) => Number(cited(b))-Number(cited(a)) ||
    (b.observed_at || b.updated_at).localeCompare(a.observed_at || a.updated_at));
  const excluded = evidence.filter((e) => e.irrelevant);
  const reason = l.reason.replace(/\s*\[[a-f0-9]{16}\]/gi,'').trim();
  const heading = [USER_LABEL[l.user_type], l.org_type, l.country, l.track && trackName(l.track)].filter(Boolean).join(' · ');
  const levels = options(LEVELS);
  const summary = l.citations?.length ? '' : reason || l.scene;
  const history = [
    ...events.map((e) => ({
      at:e.at, actor:e.actor, label:ACTIONS[e.action] || '档案更新',
      detail:[e.action === 'status' && e.to_status, e.invalid_reason, e.note].filter(Boolean).join(' · '),
    })),
    ...annotations.filter((a) => a.field !== 'invalid_reason').map((a) => ({
      at:a.created_at,actor:a.annotator_email,label:'修正' + (FIELDS[a.field] || '判断'),
      detail:[a.field === 'duplicate' ? a.human_value.startsWith('不是') ? '不同主体' : '同一主体' :
        a.field === 'irrelevant' ? ['1','true'].includes(a.human_value) ? '取消证据关联' : '恢复证据关联' :
          [a.model_value,a.human_value].filter(Boolean).join(' → '),a.note].filter(Boolean).join(' · '),
    })),
  ].sort((a,b) => b.at.localeCompare(a.at));
  return (
    <Drawer title={<span className="record-copy">{nameOf(l)}</span>} onClose={onClose}>
      <div className="record-panel">
        <div className="grid gap-3 px-5 pb-5 sm:px-6">
          <p className="text-sm text-fg-secondary">{heading}</p>
          {active && !!l.citations?.length && <div>
            <p className="mb-1 text-xs font-medium text-fg-link">日报引用</p>
            <ProjectFacts citations={l.citations} />
          </div>}
          {summary && <p className="text-base leading-relaxed">{summary}</p>}
          {l.pain_points.length > 0 && <p className="text-sm leading-relaxed text-fg-secondary">{l.pain_points.join(' · ')}</p>}
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-fg-secondary">
            {l.domain && <ExtLink href={/^https?:/.test(l.domain) ? l.domain : 'https://' + l.domain}>{l.domain} ↗</ExtLink>}
            {l.last_signal_at && <span>最近信号 {timeAgo(l.last_signal_at)}</span>}
          </div>
          {l.merged_into && <button type="button" className="text-left text-fg-link" onClick={() => onOpen('lead',l.merged_into)}>已归并，查看保留的档案</button>}
          {l.status === LEAD_INVALID && <p className="text-sm text-danger">已标无效 · {[l.invalid_reason,l.invalid_note].filter(Boolean).join(' · ')}</p>}
          {!l.merged_into && <Validity l={l} close={onClose} />}
        </div>
        {active && duplicates.length > 0 && <Duplicates l={l} items={duplicates} onOpen={onOpen} write={write} />}
        <details className="record-fold border-t border-border-l1 px-5 py-3 sm:px-6">
          <summary>{write ? '核实与修正档案' : '档案判断'}</summary>
          <dl>
            {!!l.citations?.length && reason && <KV k="档案说明">{reason}</KV>}
            {field('user_type',l.user_type,USER_TYPES.map((value) => ({value,label:USER_LABEL[value]})))}
            {field('org_type',l.org_type,options(ORG_TYPES))}
            {field('track',l.track,TRACKS.map((value) => ({value,label:trackName(value)})))}
            {field('scene',l.scene)}
            {field('is_target',last.is_target?.human_value ?? '',options(['是','否']))}
            {field('fit',l.fit,levels)}{field('intent',l.intent,levels)}{field('reachability',l.reachability,levels)}
            {l.target_role && <KV k="实际角色">{l.target_role}</KV>}
            {l.current_tools.length > 0 && <KV k="当前工具">{l.current_tools.join('、')}</KV>}
            {l.platforms.length > 0 && <KV k="业务平台">{l.platforms.join('、')}</KV>}
            {l.profile_urls.length > 0 && <KV k="公开主页"><div className="grid gap-1">{l.profile_urls.map((u,i) => <ExtLink key={u} href={u}>主页 {i+1} ↗</ExtLink>)}</div></KV>}
          </dl>
          {(l.policy_risk.length > 0 || l.wizstar_support.length > 0) && <div className="mt-3"><SupportBadges l={l} detail /></div>}
          {people.length > 0 && <div className="mt-2 flex flex-wrap gap-1">
            {people.map((v) => <button key={v.lead_id} type="button" className="btn-secondary btn-sm"
              onClick={() => onOpen('lead',v.lead_id)}>{nameOf(v)} {v.target_role}</button>)}
          </div>}
        </details>
        <Block title={'公开证据 · ' + visible.length}>
          {visible.length ? <ul className="divide-y divide-border-l1">
            {visible.map((e) => <EvidenceRow key={e.url_hash} e={e} write={write} cited={cited(e)} />)}
          </ul> : <p className="text-sm text-fg-secondary">还没有能确认归属的公开证据。</p>}
          {excluded.length > 0 && <details className="record-fold mt-3 text-fg-secondary">
            <summary>已排除的证据 · {excluded.length}</summary>
            <ul>{excluded.map((e) => <EvidenceRow key={e.url_hash} e={e} write={write} cited={false} />)}</ul>
          </details>}
          {active && can('evidence_add') && <details className="record-fold mt-3 text-fg-link">
            <summary>补充公开来源</summary>
            <AddEvidenceForm leadId={id} disabled={false} />
          </details>}
        </Block>
        {history.length > 0 && <details className="record-fold border-t border-border-l1 px-5 py-3 sm:px-6">
          <summary>历史记录 · {history.length}</summary>
          <ol className="divide-y divide-border-l1">{history.map((v,i) => (
            <li key={i} className="py-2 text-sm leading-relaxed">
              <p className="font-medium">{v.label}</p>
              {v.detail && <p className="text-fg-secondary">{v.detail}</p>}
              <p className="mt-1 text-xs text-fg-tertiary">{fmtDateTime(v.at)} · {v.actor.includes('@') ? v.actor : '系统'}</p>
            </li>
          ))}</ol>
        </details>}
      </div>
    </Drawer>
  );
}
