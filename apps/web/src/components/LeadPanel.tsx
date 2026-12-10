// 线索抽屉（一屏闭环）：档案、联系方式、证据、判断依据、建联草稿、状态流转、领取、合并、补充来源、改判、流水。
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { INVALID_REASONS, LEAD_INVALID, LEAD_KINDS, LEAD_LOCKABLE_FIELDS, LEVELS, ORG_TYPES, TRACKS, USER_TYPE_LABEL, USER_TYPES, statusesFor, type Lead, type LeadEvidence } from '@medo-radar/shared';
import { useState } from 'react';
import { api, evidenceKey } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, fmtDateTime, timeAgo } from '../lib/format';
import type { DrawerKind } from './Drawer';
import { Drawer } from './Drawer';
import { ErrorBox, Loading } from './ui';
import { AddEvidenceForm, AnnotateField, Block, CopyButton, ExtLink, KV, NO_PERM, QueueBadge, ReasonDialog, Scores, SourceLabel, StatusPill, SupportBadges, errText, latestByField, trackName, useAnnotate } from './wiz';

const KIND_LABEL: Record<(typeof LEAD_KINDS)[number], string> = { company: '公司', person: '个人', undetermined: '待判定' };
const ACTION_LABEL: Record<string, string> = { created: '建档', evidence: '挂上新证据', judge: '快模初判', enrich: '补资料', review: '重活复核', queue: '队列变化', draft: '生成草稿', claim: '领取', status: '改状态', merge: '合并', suppress: '屏蔽' };
const levelOpts = LEVELS.map((v) => ({ value: v, label: v }));
const yesNo = [{ value: '是', label: '是' }, { value: '否', label: '否' }];

function useLeadAction<T>(fn: (v: T) => Promise<unknown>, onDone?: () => void) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: () => { ['lead', 'leads', 'brief'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })); onDone?.(); } });
}

function StatusActions({ l }: { l: Lead }) {
  const { user, can } = useAuth();
  const write = can('lead_write');
  const [invalid, setInvalid] = useState(false);
  const [suppress, setSuppress] = useState(false);
  const claim = useLeadAction(() => api.claimLead(l.lead_id));
  const status = useLeadAction((b: { status: string; invalid_reason?: string; invalid_note?: string }) => api.leadStatus(l.lead_id, b), () => setInvalid(false));
  const sup = useLeadAction((note: string) => api.suppressLead(l.lead_id, { suppressed: !l.suppressed, note }), () => setSuppress(false));
  const mine = l.owner_email && l.owner_email === user;
  return (
    <Block title="处理">
      <div className="flex flex-wrap items-center gap-2">
        {mine ? <span className="text-sm text-success">已由你领取 · {timeAgo(l.claimed_at ?? '')}</span> : (
          <button type="button" className="btn-filled btn-sm" disabled={!write || claim.isPending} title={write ? undefined : NO_PERM} onClick={() => claim.mutate(undefined)}>{l.owner_email ? `改为我领取（现在是 ${l.owner_email}）` : '领取'}</button>
        )}
        {can('admin') && <button type="button" className="btn-ghost btn-sm ml-auto text-danger" onClick={() => setSuppress(true)}>{l.suppressed ? '取消屏蔽' : '屏蔽'}</button>}
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="状态">
        {statusesFor(l.user_type).map((s) => (
          <button key={s} type="button" aria-pressed={l.status === s} disabled={!write || status.isPending || l.status === s} title={write ? undefined : NO_PERM}
            onClick={() => (s === LEAD_INVALID ? setInvalid(true) : status.mutate({ status: s }))}
            className={`h-8 rounded-lg border px-2.5 text-xs font-medium transition-colors ${l.status === s ? 'border-fg-primary bg-button-filled text-fg-invert' : 'border-border-l2 text-fg-secondary hover:border-border-l3 disabled:opacity-50'}`}>{s}</button>
        ))}
      </div>
      {l.status === LEAD_INVALID && l.invalid_reason && <p className="mt-2 text-sm text-fg-tertiary">无效原因：{l.invalid_reason}{l.invalid_note ? `（${l.invalid_note}）` : ''}</p>}
      {[claim.error, status.error, sup.error].filter(Boolean).map((e, i) => <p key={i} role="alert" className="mt-2 text-sm text-danger">{errText(e)}</p>)}
      {invalid && <ReasonDialog title="改为无效" reasons={INVALID_REASONS} requireNote={(r) => r === '其他'} pending={status.isPending} error={status.error}
        onSubmit={(r, note) => status.mutate({ status: LEAD_INVALID, invalid_reason: r, invalid_note: note })} onClose={() => setInvalid(false)} />}
      {suppress && <ReasonDialog title={l.suppressed ? '取消屏蔽' : '屏蔽这条线索'} requireNote={() => false} pending={sup.isPending} error={sup.error}
        onSubmit={(_, note) => sup.mutate(note)} onClose={() => setSuppress(false)} />}
    </Block>
  );
}

function Draft({ l }: { l: Lead }) {
  const [text, setText] = useState(l.draft);
  return (
    <Block title="建联草稿" aside={<CopyButton text={text} />}>
      <div className="mb-2 flex flex-wrap gap-x-3 text-xs text-fg-tertiary"><span>渠道：{l.draft_channel || '—'}</span>{l.draft_at && <span>生成于 {fmtDateTime(l.draft_at)}</span>}<span>改动只在本页，不回写；系统不发送</span></div>
      <textarea className="textarea min-h-32 font-sans" aria-label="建联草稿原文" value={text} onChange={(e) => setText(e.target.value)} />
      {l.draft_zh && <p className="mt-2 whitespace-pre-wrap rounded-lg bg-surface-l1 p-3 text-sm text-fg-secondary"><span className="kicker mb-1 block">中文释义</span>{l.draft_zh}</p>}
    </Block>
  );
}

function EvidenceRow({ e, write }: { e: LeadEvidence; write: boolean }) {
  const [open, setOpen] = useState(false);
  const mut = useAnnotate();
  return (
    <li className={`rounded-xl border border-border-l1 p-3 ${e.irrelevant ? 'opacity-55' : ''}`}>
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-tertiary">
        {e.kind && <span className="chip chip-sm">{e.kind}</span>}
        {e.signal && <span className="chip chip-sm">{e.signal}</span>}
        <SourceLabel value={e.source_label} />
        {e.language && <span>{e.language}</span>}
        {e.observed_at && <span>{fmtDate(e.observed_at)}</span>}
        {e.added_by && <span>补充：{e.added_by}</span>}
        {e.irrelevant && <span className="font-medium">已标无关</span>}
      </div>
      {e.excerpt && <p className={`mt-1.5 whitespace-pre-wrap break-words text-sm ${open ? '' : 'line-clamp-4'}`}>{e.excerpt}</p>}
      <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs">
        {e.excerpt.length > 240 && <button type="button" className="text-fg-link" onClick={() => setOpen(!open)}>{open ? '收起' : '展开'}</button>}
        {e.url && <ExtLink href={e.url}>原文 ↗</ExtLink>}
        {!e.irrelevant && <button type="button" className="ml-auto text-fg-tertiary hover:text-danger disabled:opacity-50" disabled={!write || mut.isPending} title={write ? undefined : NO_PERM}
          onClick={() => mut.mutate({ target_type: 'evidence', target_id: evidenceKey(e), field: 'irrelevant', human_value: '1' })}>与该档案无关</button>}
      </div>
      {mut.error && <p className="mt-1 text-xs text-danger">{errText(mut.error)}</p>}
    </li>
  );
}

function Duplicates({ l, items, onOpen }: { l: Lead; items: Lead[]; onOpen: (k: DrawerKind, id: string) => void }) {
  const { can } = useAuth();
  const write = can('lead_write');
  const [dismissed, setDismissed] = useState<string[]>([]);
  const merge = useLeadAction((dup: string) => api.mergeLeads(l.lead_id, [dup]));
  const no = useAnnotate();
  const shown = items.filter((d) => !dismissed.includes(d.lead_id));
  if (!shown.length) return null;
  return (
    <Block title={`疑似重复（${shown.length}）`}>
      <ul className="space-y-2">
        {shown.map((d) => (
          <li key={d.lead_id} className="rounded-xl border border-warning/30 bg-warning/5 p-3">
            <button type="button" className="text-left text-sm font-medium hover:underline" onClick={() => onOpen('lead', d.lead_id)}>{d.name}</button>
            <p className="mt-0.5 text-xs text-fg-tertiary">{[d.country, d.org_type, d.domain, d.platforms.join('、')].filter(Boolean).join(' · ')}</p>
            <div className="mt-2 flex gap-2">
              <button type="button" className="btn-filled btn-sm" disabled={!write || merge.isPending} title={write ? undefined : NO_PERM} onClick={() => merge.mutate(d.lead_id)}>是同一家，合并</button>
              <button type="button" className="btn-secondary btn-sm" disabled={!write || no.isPending} title={write ? undefined : NO_PERM}
                onClick={() => no.mutate({ target_type: 'lead', target_id: l.lead_id, field: 'duplicate', human_value: `不是:${d.lead_id}`, note: `与 ${d.lead_id} 不是同一家` }, { onSuccess: () => setDismissed([...dismissed, d.lead_id]) })}>不是</button>
            </div>
          </li>
        ))}
      </ul>
      {(merge.error || no.error) && <p className="mt-2 text-sm text-danger">{errText(merge.error ?? no.error)}</p>}
    </Block>
  );
}

export function LeadPanel({ id, onClose, onOpen }: { id: string; onClose: () => void; onOpen: (k: DrawerKind, id: string) => void }) {
  const { can } = useAuth();
  const q = useQuery({ queryKey: ['lead', id], queryFn: () => api.lead(id) });
  if (!q.data) return <Drawer title="线索" onClose={onClose}><div className="px-5 sm:px-6">{q.error ? <ErrorBox error={q.error} /> : <Loading lines={6} />}</div></Drawer>;
  const { lead: l, evidence, events, annotations, people, duplicates, timeline } = q.data;
  const write = can('lead_write');
  const last = latestByField(annotations.filter((a) => a.target_type === 'lead'));
  const locked = (f: string) => l.locked_fields.includes(f) || (!LEAD_LOCKABLE_FIELDS.includes(f as never) && Boolean(last[f]));
  const target = { type: 'lead' as const, id: l.lead_id };
  const field = (label: string, f: string, value: string, options?: { value: string; label: string }[]) =>
    <AnnotateField key={f} label={label} target={target} field={f} value={value} options={options} human={locked(f)} last={last[f]} disabled={!write} />;
  const showDraft = Boolean(l.draft) && l.contact_permission !== '仅观察';
  const ev = [...evidence].sort((a, b) => Number(a.irrelevant) - Number(b.irrelevant) || (b.observed_at ?? '').localeCompare(a.observed_at ?? ''));
  return (
    <Drawer title={l.name || l.domain || l.lead_id} onClose={onClose}>
      <div className="px-5 pb-4 sm:px-6">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="chip chip-sm">{USER_TYPE_LABEL[l.user_type] ?? l.user_type}</span>
          <span className="chip chip-sm">{KIND_LABEL[l.kind] ?? l.kind}</span>
          {l.org_type && <span className="chip chip-sm">{l.org_type}</span>}
          <QueueBadge q={l.queue} />
          <StatusPill value={l.status} />
        </div>
        <div className="mt-2"><SupportBadges l={l} detail /></div>
        {l.merged_into && <p className="mt-2 rounded-lg bg-warning/10 p-2 text-sm text-warning">已合并到 <button type="button" className="underline" onClick={() => onOpen('lead', l.merged_into)}>另一条档案</button></p>}
        {l.suppressed && <p className="mt-2 rounded-lg bg-danger/10 p-2 text-sm text-danger">已屏蔽：所有页面隐藏，之后同域名、同主页的证据直接丢弃</p>}
        <dl className="mt-3">
          <KV k="国家 / 语言">{[l.country, l.language].filter(Boolean).join(' · ') || '—'}</KV>
          <KV k="赛道">{[l.track, ...l.tracks.filter((t) => t !== l.track)].filter(Boolean).map(trackName).join('、') || '—'}</KV>
          <KV k="平台 / 市场">{[l.platforms.join('、'), l.markets.join('、')].filter(Boolean).join(' · ') || '—'}</KV>
          {l.domain && <KV k="官网"><ExtLink href={/^https?:/.test(l.domain) ? l.domain : `https://${l.domain}`}>{l.domain}</ExtLink></KV>}
          {l.profile_urls.length > 0 && <KV k="公开主页"><span className="grid gap-0.5">{l.profile_urls.map((u) => <ExtLink key={u} href={u} />)}</span></KV>}
          <KV k="领取人">{l.owner_email ? `${l.owner_email} · ${fmtDateTime(l.claimed_at ?? '')}` : '未领取'}</KV>
          <KV k="时间">首次发现 {fmtDate(l.first_seen)} · 最近信号 {timeAgo(l.last_signal_at)}</KV>
        </dl>
        {l.policy_risk.length > 0 && (
          <ul className="mt-2 space-y-1">{l.policy_risk.map((r) => <li key={`${r.policy_id}-${r.platform}-${r.market}`} className="rounded-lg bg-surface-l1 px-3 py-2 text-xs text-fg-secondary"><span className="font-medium">{r.platform} {r.market} · {r.risk}</span>{r.statement ? `：${r.statement}` : ''}</li>)}</ul>
        )}
      </div>

      <StatusActions l={l} />

      <Block title="判断依据">
        {l.reason && <p className="mb-2 text-sm leading-relaxed">{l.reason}</p>}
        <div className="mb-2"><Scores l={l} /></div>
        <dl>
          {field('画像匹配度', 'fit', l.fit, levelOpts)}
          {field('建联意向度', 'intent', l.intent, levelOpts)}
          {field('可建联性', 'reachability', l.reachability, levelOpts)}
          <KV k="建联许可">{l.contact_permission || '—'}</KV>
          <KV k="判定">{[l.judged_by && `模型档 ${l.judged_by}`, l.prompt_version && `提示词 ${l.prompt_version}`, l.judged_at && fmtDateTime(l.judged_at)].filter(Boolean).join(' · ') || '—'}</KV>
        </dl>
      </Block>

      <Block title="档案与归类">
        <dl>
          {field('用户类型', 'user_type', l.user_type, USER_TYPES.map((v) => ({ value: v, label: USER_TYPE_LABEL[v] })))}
          {field('目标公司与角色', 'is_target', last.is_target?.human_value ?? '', yesNo)}
          {field('组织类型', 'org_type', l.org_type, ORG_TYPES.map((v) => ({ value: v, label: v })))}
          {field('主赛道', 'track', l.track, TRACKS.map((v) => ({ value: v, label: trackName(v) })))}
          {field('场景', 'scene', l.scene)}
          {field('是否重复', 'duplicate', last.duplicate?.human_value ?? '', yesNo)}
          <KV k="目标角色">{l.target_role || '—'}</KV>
          <KV k="在用工具">{l.current_tools.join('、') || '—'}</KV>
          <KV k="痛点">{l.pain_points.length ? <ul className="list-disc space-y-0.5 pl-4">{l.pain_points.map((p) => <li key={p}>{p}</li>)}</ul> : '—'}</KV>
        </dl>
      </Block>

      <Block title="公开商务联系方式">
        {l.business_contacts.length ? (
          <ul className="space-y-1 text-sm">{l.business_contacts.map((c) => <li key={`${c.kind}-${c.value}`}><span className="text-fg-tertiary">{c.kind}：</span>{c.value}{c.url && <> · <ExtLink href={c.url}>出处 ↗</ExtLink></>}</li>)}</ul>
        ) : <p className="text-sm text-fg-tertiary">没有找到公开的商务联系方式</p>}
      </Block>

      {showDraft && <Draft key={l.draft_at ?? ''} l={l} />}

      <Duplicates l={l} items={duplicates} onOpen={onOpen} />

      {people.length > 0 && (
        <Block title={`公司下的目标角色（${people.length}）`}>
          <ul className="space-y-1">{people.map((p) => <li key={p.lead_id}><button type="button" className="link-row flex w-full items-center gap-2 px-2 py-1.5 text-left text-sm" onClick={() => onOpen('lead', p.lead_id)}><span className="font-medium">{p.name}</span><span className="text-xs text-fg-tertiary">{p.target_role}</span><span className="ml-auto"><StatusPill value={p.status} /></span></button></li>)}</ul>
        </Block>
      )}

      <Block title={`证据（${evidence.length}）`}>
        {ev.length ? <ul className="space-y-2">{ev.map((e) => <EvidenceRow key={e.url_hash} e={e} write={write} />)}</ul> : <p className="text-sm text-fg-tertiary">还没有证据</p>}
        <div className="mt-3"><AddEvidenceForm leadId={l.lead_id} disabled={!can('evidence_add')} /></div>
      </Block>

      {timeline && timeline.length > 0 && (
        <Block title="时间线（发布 → 抓到 → 处理）">
          <ol className="space-y-1.5 text-sm">
            {timeline.map((t, i) => (
              <li key={i} className="flex flex-wrap gap-x-2 text-fg-secondary">
                <span className="tabular-nums text-fg-tertiary">{fmtDateTime(t.at)}</span>
                <span className="font-medium text-fg-primary">{t.label}</span>
                {t.detail && <span>{t.detail}</span>}
                {t.source === 'event' && t.actor && <span className="text-fg-tertiary">{t.actor === 'system' ? '系统' : t.actor}</span>}
              </li>
            ))}
          </ol>
        </Block>
      )}

      <Block title="状态流水">
        {events.length ? (
          <ol className="space-y-1.5 text-sm">
            {[...events].sort((a, b) => b.at.localeCompare(a.at)).map((e, i) => (
              <li key={i} className="flex flex-wrap gap-x-2 text-fg-secondary">
                <span className="tabular-nums text-fg-tertiary">{fmtDateTime(e.at)}</span>
                <span className="font-medium text-fg-primary">{ACTION_LABEL[e.action] ?? e.action}</span>
                {(e.from_status || e.to_status) && <span>{e.from_status || '—'} → {e.to_status || '—'}</span>}
                {e.invalid_reason && <span>原因：{e.invalid_reason}</span>}
                {e.note && <span>{e.note}</span>}
                <span className="text-fg-tertiary">{e.actor || '系统'}</span>
              </li>
            ))}
          </ol>
        ) : <p className="text-sm text-fg-tertiary">还没有流水</p>}
      </Block>
    </Drawer>
  );
}
