import { useState } from 'react';
import { useAnnotate } from '../lib/annotations';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { decodeEntities, SOURCE_ROLES, SOURCE_ROLE_LABEL, type EvidenceItem } from '@medo-radar/shared';
import { api, SIGNAL_TYPES } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDateTime, spaced } from '../lib/format';
import { ErrorBox } from './ui';
import { ExtLink } from './wiz';
import { ProjectFacts } from './ProjectFacts';

/** 内容改判与档案归属是两种操作，改判原文不会擅自移走关联证据。 */
function MentionMarks({ item }: { item:EvidenceItem }) {
  const { can } = useAuth();
  const qc = useQueryClient();
  const mut = useMutation({
    mutationFn: async ({field,value}: {field:string; value:string}) => {
      if (field === 'source_role') {
        const split = item.mention_id.indexOf(':');
        await api.override({ platform:item.platform, external_id:item.mention_id.slice(split+1), field, value });
      } else {
        await api.annotate({ target_type:'mention', target_id:item.mention_id, field, human_value:value });
      }
    },
    onSuccess: () => Promise.all(['evidence','mentions','topic','annotations'].map((key) => qc.invalidateQueries({queryKey:[key]}))),
  });
  return (
    <section className="mt-3 rounded-xl bg-surface-l1 p-3" aria-label="纠正原文判断">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn-secondary btn-sm" disabled={mut.isPending}
          onClick={() => mut.mutate({ field:'relevant',value:item.relevant ? '0' : '1' })}>
          {item.relevant ? '标为无关' : '标为相关'}
        </button>
        {!item.judged && <button type="button" className="btn-secondary btn-sm" disabled={mut.isPending}
          onClick={() => mut.mutate({field:'relevant',value:'0'})}>标为无关</button>}
        {item.relevant && <button type="button" className="btn-secondary btn-sm" disabled={mut.isPending}
          onClick={() => mut.mutate({field:'useful',value:item.useful ? '0' : '1'})}>
          {item.useful ? '取消有用标记' : '标为有用'}
        </button>}
        <label className="flex min-w-0 max-w-full items-center gap-2 text-sm">
          <span className="shrink-0">信号</span>
          <select aria-label="改判信号类型" className="input input-sm min-w-0" value={item.signal}
            disabled={mut.isPending} onChange={(e) => mut.mutate({field:'signal_type',value:e.target.value})}>
            <option value="" disabled>选择类型</option>
            {SIGNAL_TYPES.map((v) => <option key={v}>{v}</option>)}
          </select>
        </label>
        {can('admin') && <label className="flex min-w-0 max-w-full items-center gap-2 text-sm">
          <span className="shrink-0">出处</span>
          <select aria-label="修正出处" className="input input-sm min-w-0" value={SOURCE_ROLES.find((v) => SOURCE_ROLE_LABEL[v] === item.source_label) || ''}
            disabled={mut.isPending} onChange={(e) => mut.mutate({field:'source_role',value:e.target.value})}>
            <option value="" disabled>选择出处</option>
            {SOURCE_ROLES.map((v) => <option value={v} key={v}>{SOURCE_ROLE_LABEL[v]}</option>)}
          </select>
        </label>}
      </div>
      {mut.isSuccess && <p role="status" className="mt-2 text-sm text-success">已保存修正。</p>}
      {mut.error && <ErrorBox error={mut.error} />}
    </section>
  );
}

type Association = EvidenceItem['profiles'][number];
function ProfileLink({ profile, filter }: { profile:Association; filter?:() => void }) {
  const { can } = useAuth();
  const mark = useAnnotate();
  const [expanded,toggle] = useState(false);
  const query = useQuery({queryKey:['lead',profile.id],queryFn:() => api.lead(profile.id),enabled:expanded});
  const lead = query.data?.lead;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <button type="button" className="min-w-0 text-left font-medium text-fg-link" onClick={() => toggle(!expanded)} aria-expanded={expanded}>
        {profile.name || '未署名档案'}
      </button>
      {profile.irrelevant && <span className="text-fg-secondary">已解除关联</span>}
      {filter && <button type="button" className="text-fg-secondary hover:text-fg-link" onClick={filter}>只看该档案</button>}
      {can('lead_write') && <button type="button" className="text-fg-secondary hover:text-fg-link" disabled={mark.isPending}
        onClick={() => mark.mutate({target_type:'evidence',target_id:profile.evidence_id,field:'irrelevant',human_value:profile.irrelevant ? '0' : '1'})}>
        {profile.irrelevant ? '恢复关联' : '与该档案无关'}
      </button>}
      {mark.error && <ErrorBox error={mark.error} />}
      {expanded && <div className="w-full rounded-lg bg-surface-l1 p-3 text-sm leading-relaxed">
        {query.error ? <ErrorBox error={query.error} /> : !lead ? '正在读取档案…' :
          lead.suppressed || lead.merged_into || lead.status === '无效' ? '这份档案已不再关联。' : <>
          <p className="font-medium">{[lead.domain,lead.org_type,lead.country,lead.target_role].filter(Boolean).join(' · ')}</p>
          <p className="text-fg-secondary">{lead.citations?.[0]?.headline || lead.scene || lead.reason.replace(/\s*\[[a-f0-9]{16}\]/gi,'').trim()}</p>
        </>}
      </div>}
    </div>
  );
}

export function MentionCard({ item, source, filter }: { item:EvidenceItem; source:string; filter?:(id:string) => void }) {
  const [expanded, toggle] = useState(false);
  const [editing, edit] = useState(false);
  const isRaw = item.origin === 'mention';
  const cited = item.citations.length > 0;
  const index = item.kind === '搜索摘要';
  const text = decodeEntities(item.excerpt).trim();
  const title = item.title.trim() === item.platform ? '' : decodeEntities(item.title).trim();
  const heading = (!index && spaced(item.summary)) || title || text.slice(0,100) || source;
  const time = !isRaw ? '记录于 ' : !index && item.observed_at ? '发布于 ' : '收录于 ';
  const verdict = !item.judged ? '产品相关性未标注' : !item.relevant ? '与产品无关' : item.useful ? '产品信息有用' : '产品相关';
  const canExpand = text && text !== heading && (text.length > 75 || text.includes('\n')) || (title && title !== heading);
  return (
    <article className="record-copy grid gap-2 px-4 py-5 sm:px-6">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-secondary">
        {cited && <span className="font-medium text-fg-link">日报引用</span>}
        <span className="font-medium text-fg-primary">{source}</span>
        {index && <span>· {cited ? '已回读原文' : '检索摘要，仅供查找'}</span>}
        {item.source_label && <span>· {item.source_label}</span>}
        {item.signal && <span>· {item.signal}</span>}
        {item.profiles.some((p) => p.manual) && <span className="font-medium text-fg-link">人工补充</span>}
        <span className="tabular-nums sm:ml-auto">{time}{fmtDateTime(index ? item.captured_at : item.observed_at || item.captured_at)}</span>
      </header>
      {cited ? <ProjectFacts citations={item.citations} showName /> : <div>
        <h2 className="text-base font-semibold leading-relaxed">{heading}</h2>
        {expanded && title && title !== heading && <p className="mt-2 text-sm font-medium">{title}</p>}
        {text && text !== heading && <p dir="auto" className={'mt-1 whitespace-pre-wrap text-sm leading-relaxed text-fg-secondary ' + (canExpand && !expanded ? 'line-clamp-3' : '')}>{text}</p>}
      </div>}
      {cited && (title || text) && expanded && <div className="rounded-lg bg-surface-l1 p-3 text-sm leading-relaxed">
        <p className="text-xs text-fg-secondary">{index ? '采集时的检索摘要，仅供查找' : '采集时的原文'}</p>
        {title && <p className="mt-1 font-medium">{title}</p>}
        {text && <p className="mt-1 whitespace-pre-wrap" dir="auto">{text}</p>}
      </div>}
      <footer className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        {item.url && <ExtLink href={item.url}>{index ? '前往来源页 ↗' : '原始来源 ↗'}</ExtLink>}
        {(cited ? Boolean(title || text) : canExpand) && <button type="button" aria-expanded={expanded} className="text-fg-link" onClick={() => toggle(!expanded)}>
          {expanded ? '收起' : index ? '查看检索摘要' : '展开原文'}
        </button>}
        {isRaw && <button type="button" className="text-fg-link" aria-expanded={editing} onClick={() => edit(!editing)}>
          {editing ? '收起改判' : '纠正判断'}
        </button>}
        {isRaw && (!cited || editing) && <span className="text-xs text-fg-secondary sm:ml-auto">{item.corrected ? '人工修正 · ' : ''}{verdict}</span>}
      </footer>
      {editing && <MentionMarks item={item} />}
      {item.profiles.length > 0 && <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1.5 border-t border-border-l1 pt-2">
        <span className="text-xs text-fg-secondary">关联档案</span>
        {item.profiles.map((v) => <ProfileLink key={v.evidence_id} profile={v} filter={filter && (() => filter(v.id))} />)}
      </div>}
    </article>
  );
}
