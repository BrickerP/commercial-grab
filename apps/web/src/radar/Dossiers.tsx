import { decodeEntities, type EvidenceItem, type Profile as Dossier } from '@medo-radar/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ArrowUpRight, ChevronRight, Search } from 'kubai-icons-react/line';
import { useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Empty, ErrorBox, Loading, Page, Section, Tabs } from '../components/ui';
import { api } from '../lib/api';
import { platformName, timeAgo, trackName } from '../lib/format';
import { hostOf, safeHttpUrl, stamp } from './shared';

const SIZE = 30;

/** 主体类型是档案库的筛选维度，不再占一层子页面。 */
const SUBJECT_FILTERS = [
    { value: '', label: '全部档案' },
    { value: 'b2b', label: '企业与团队' },
    { value: 'individual', label: '个人用户' },
    { value: 'undetermined', label: '待归类' },
] as const;

/** 只保留对读者有意义的资料范围；人工补充、日报引用与内部核查标签不再进入工作台。 */
const EVIDENCE_FILTERS = [
    { value: 'featured', label: '重点依据' },
    { value: 'profile', label: '档案证据' },
    { value: 'useful', label: '有用原文' },
    { value: 'relevant', label: '相关原文' },
    { value: 'all', label: '全部抓取' },
] as const;

/** 模型写理由时会带上原文的引用编号，展示时去掉。 */
const plainReason = (text: string) => text.replace(/\s*\[[a-f0-9]{16}\]/gi, '').trim();

function Chips<T extends string>({ label, options, value, onChange }: { label: string; options: readonly { value: T; label: string }[]; value: string; onChange: (v: T) => void }) {
    return (
        <div role="group" aria-label={label} className="flex flex-wrap gap-2">
            {options.map((o) => (
                <button key={o.value} type="button" aria-pressed={value === o.value} onClick={() => onChange(o.value)}
                    className={`chip transition-colors ${value === o.value ? 'border-accent bg-accent/10 text-accent' : 'hover:border-border-l3'}`}>{o.label}</button>
            ))}
        </div>
    );
}

function SearchForm({ label, placeholder, value, onChange, onSubmit }: { label: string; placeholder: string; value: string; onChange: (v: string) => void; onSubmit: (e: FormEvent) => void }) {
    return (
        <form role="search" onSubmit={onSubmit} className="flex w-full items-center gap-2 sm:w-auto">
            <label className="relative flex min-w-0 flex-1 items-center sm:w-64 sm:flex-none">
                <Search size={15} strokeWidth={1.8} aria-hidden="true" className="pointer-events-none absolute left-2.5 text-fg-quaternary" />
                <input type="search" className="input h-9 pl-8" aria-label={label} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} maxLength={240} />
            </label>
            <button type="submit" className="btn-secondary h-9 shrink-0">搜索</button>
        </form>
    );
}

function RetryError({ what, error, onRetry }: { what: string; error: unknown; onRetry: () => void }) {
    return (
        <p role="alert" className="mb-4 flex flex-wrap items-center gap-x-2 rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-danger">
            {what}读取失败：{String((error as Error)?.message ?? error)}
            <button type="button" className="text-fg-link hover:underline" onClick={onRetry}>重试</button>
        </p>
    );
}

function DossierDetail({ id }: { id: string }) {
    const query = useQuery({ queryKey: ['radar-dossier', id], queryFn: () => api.lead(id), staleTime: 60_000 });
    const data = query.data;
    if (query.isLoading) return <div className="mb-4 rounded-xl bg-surface-inset/60 p-4 sm:p-5"><Loading lines={3} /></div>;
    if (query.error) return <div className="mb-4"><ErrorBox error={query.error} /></div>;
    if (!data) return null;
    const lead = data.lead;
    const evidence = data.evidence.filter((e) => !e.irrelevant);
    const links = [...new Set([
        ...(lead.domain ? ['https://' + lead.domain] : []),
        ...lead.profile_urls,
    ].map(safeHttpUrl).filter((url) => url !== '#'))];
    const facts = [
        { label: '业务场景', value: lead.scene },
        { label: '目标角色', value: lead.target_role },
        { label: '当前工具', value: (lead.current_tools ?? []).join('、') },
        { label: '关注问题', value: (lead.pain_points ?? []).join('；') },
        { label: '主要平台', value: (lead.platforms ?? []).join('、') },
    ].filter((item) => item.value);
    const shown = evidence.slice(0, 8);
    return (
        <div className="mb-4 rounded-xl bg-surface-inset/60 p-4 sm:p-5">
            {lead.reason && <p className="max-w-3xl text-[15px] leading-relaxed">{plainReason(lead.reason)}</p>}
            {facts.length > 0 && <dl className="mt-4 grid gap-x-8 gap-y-3 sm:grid-cols-2">
                {facts.map((item) => <div key={item.label} className="min-w-0"><dt className="kicker">{item.label}</dt><dd className="mt-0.5 text-sm">{item.value}</dd></div>)}
            </dl>}
            {links.length > 0 && <p className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                <span className="text-fg-tertiary">公开页面</span>
                {links.map((url, i) => <a key={url} href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-fg-link hover:underline">{hostOf(url) || '公开主页'}{i === 0 ? '' : ' ' + (i + 1)}<ArrowUpRight size={13} aria-hidden="true" /></a>)}
            </p>}
            <div className="mt-5 flex items-center gap-3">
                <h4 className="shrink-0 text-sm font-semibold text-fg-secondary">公开证据</h4>
                <span className="h-px flex-1 bg-border-l1" aria-hidden="true" />
                <span className="shrink-0 text-xs tabular-nums text-fg-tertiary">{evidence.length > shown.length ? '共 ' + evidence.length + ' 条，显示前 ' + shown.length + ' 条' : evidence.length + ' 条'}</span>
            </div>
            {shown.length > 0 ? <ul className="mt-3 grid gap-x-8 gap-y-4 lg:grid-cols-2">
                {shown.map((e) => <li key={e.url_hash + ':' + e.url} className="min-w-0">
                    <p className="flex flex-wrap gap-x-2 text-xs text-fg-tertiary"><span>{[e.kind, e.signal, e.source_label].filter(Boolean).join(' · ') || platformName(hostOf(e.url))}</span>{e.observed_at && <span className="tabular-nums">{stamp(e.observed_at)}</span>}</p>
                    <a href={safeHttpUrl(e.url)} target="_blank" rel="noopener noreferrer" className="mt-0.5 inline-flex items-start gap-1 font-medium leading-snug hover:underline">{decodeEntities(e.title).trim() || hostOf(e.url) || '查看原文'}<ArrowUpRight size={13} className="mt-1 shrink-0" aria-hidden="true" /></a>
                    {e.excerpt && <p dir="auto" className="mt-1 whitespace-pre-line text-sm leading-relaxed text-fg-secondary">{decodeEntities(e.excerpt).trim()}</p>}
                </li>)}
            </ul> : <p className="mt-3 text-sm text-fg-tertiary">暂无公开证据摘要。</p>}
        </div>
    );
}

function DossierRow({ item, expanded, onToggle }: { item: Dossier; expanded: boolean; onToggle: () => void }) {
    const name = item.name || item.domain || (item.kind === 'person' ? '未署名用户' : '主体待确认');
    const reason = plainReason(item.reason);
    const summary = item.citations?.[0]?.headline || reason || item.scene || item.pain_points?.[0] || item.target_role || '暂无公开摘要';
    const tags = [item.org_type, item.country, item.track && trackName(item.track), ...(item.platforms ?? []).slice(0, 2)].filter(Boolean) as string[];
    return (
        <li>
            <button type="button" onClick={onToggle} aria-expanded={expanded}
                className="group -mx-2 flex w-[calc(100%+1rem)] items-start gap-3 rounded-lg px-2 py-3.5 text-left transition-colors hover:bg-button-ghost-hover">
                <span className="min-w-0 flex-1 sm:grid sm:grid-cols-[13rem_minmax(0,1fr)] sm:gap-6">
                    <span className="block min-w-0">
                        <span className="block truncate font-medium">{name}</span>
                        {item.domain && item.domain !== name && <span className="block truncate text-xs text-fg-tertiary">{item.domain}</span>}
                    </span>
                    <span className="mt-1 block min-w-0 sm:mt-0">
                        <span className="block text-sm leading-relaxed text-fg-secondary">{summary}</span>
                        <span className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-fg-tertiary">
                            {tags.map((tag) => <span key={tag} className="rounded bg-surface-l2 px-1.5 py-0.5 text-[11px]">{tag}</span>)}
                            <span className="tabular-nums text-fg-quaternary">最近信号 {timeAgo(item.last_signal_at)}</span>
                        </span>
                    </span>
                </span>
                <ChevronRight size={17} strokeWidth={1.8} aria-hidden="true" className={`mt-0.5 shrink-0 text-fg-quaternary transition-transform group-hover:text-fg-primary ${expanded ? 'rotate-90' : ''}`} />
            </button>
            {expanded && <DossierDetail id={item.lead_id} />}
        </li>
    );
}

function EvidenceRow({ item }: { item: EvidenceItem }) {
    const source = platformName(item.platform) || hostOf(item.url) || '公开来源';
    const title = decodeEntities(item.title).trim() === item.platform ? '' : decodeEntities(item.title).trim();
    const text = decodeEntities(item.excerpt).trim();
    const heading = item.summary.trim() || title || text.slice(0, 100) || source;
    const profiles = item.profiles.filter((p) => !p.irrelevant);
    const url = safeHttpUrl(item.url);
    return (
        <li className="grid gap-x-6 gap-y-2 py-5 first:pt-0 last:pb-0 sm:grid-cols-[9.5rem_minmax(0,1fr)]">
            <p className="text-xs leading-relaxed text-fg-tertiary">
                <span className="font-medium text-fg-secondary">{source}</span>
                {[item.source_label, item.signal].filter(Boolean).map((t) => <span key={t}> · {t}</span>)}
                <span className="block tabular-nums">{stamp(item.observed_at || item.captured_at)}</span>
            </p>
            <div className="min-w-0">
                <h3 className="font-medium leading-snug">{heading}</h3>
                {title && title !== heading && <p className="mt-1 text-sm text-fg-secondary">{title}</p>}
                {text && text !== heading && <blockquote dir="auto" className="mt-2 max-w-3xl whitespace-pre-line border-l-2 border-border-l3 pl-3 text-[15px] leading-relaxed text-fg-secondary">{text}</blockquote>}
                <p className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-tertiary">
                    {url !== '#' && <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-fg-link hover:underline">{item.origin === 'lead_evidence' ? '查看来源页' : '查看原文'}<ArrowUpRight size={13} aria-hidden="true" /></a>}
                    {profiles.length > 0 && <span>关联档案：{profiles.slice(0, 3).map((p) => p.name || '未署名档案').join(' · ')}{profiles.length > 3 ? ' 等 ' + profiles.length + ' 份' : ''}</span>}
                </p>
            </div>
        </li>
    );
}

function DossierList() {
    const [subject, setSubject] = useState('');
    const [term, setTerm] = useState('');
    const [draft, setDraft] = useState('');
    const [expanded, setExpanded] = useState('');
    const leads = useInfiniteQuery({
        queryKey: ['radar-dossiers', subject, term], initialPageParam: 0,
        queryFn: ({ pageParam }) => api.leads({ ...(subject ? { user_type: subject } : {}), ...(term ? { q: term } : {}), limit: SIZE, offset: pageParam }),
        getNextPageParam: (last, pages) => pages.length * SIZE < last.total ? pages.length * SIZE : undefined,
    });
    const rows = [...new Map((leads.data?.pages.flatMap((page) => page.items) ?? []).map((item) => [item.lead_id, item])).values()];
    const total = leads.data?.pages[0]?.total ?? 0;
    function submit(e: FormEvent) { e.preventDefault(); setTerm(draft.trim()); setExpanded(''); }
    function reset() { setTerm(''); setDraft(''); setSubject(''); setExpanded(''); }
    return (
        <Section title="档案" kicker={total ? total.toLocaleString('zh-CN') + ' 份公开主体 · 最近信号在前' : '公开主体目录'}>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <Chips label="按主体类型筛选" options={SUBJECT_FILTERS} value={subject} onChange={(v) => { setSubject(v); setExpanded(''); }} />
                <SearchForm label="搜索档案" placeholder="搜索名称、域名或业务场景" value={draft} onChange={setDraft} onSubmit={submit} />
            </div>
            {leads.error && <RetryError what="档案" error={leads.error} onRetry={() => void leads.refetch()} />}
            {leads.isLoading ? <Loading lines={6} /> : rows.length > 0 ? <>
                <ul className="divide-y divide-border-l1">{rows.map((item) => <DossierRow key={item.lead_id} item={item} expanded={expanded === item.lead_id} onToggle={() => setExpanded(expanded === item.lead_id ? '' : item.lead_id)} />)}</ul>
                {leads.hasNextPage && <div className="mt-5 flex justify-center"><button type="button" className="btn-secondary" disabled={leads.isFetchingNextPage} onClick={() => void leads.fetchNextPage()}>{leads.isFetchingNextPage ? '读取中…' : '加载更多档案'}</button></div>}
            </> : !leads.error && <Empty text="没有符合条件的档案" hint={<button type="button" className="text-fg-link hover:underline" onClick={reset}>查看全部档案</button>} />}
        </Section>
    );
}

function EvidenceList() {
    const [scope, setScope] = useState('featured');
    const [term, setTerm] = useState('');
    const [draft, setDraft] = useState('');
    const evidence = useInfiniteQuery({
        queryKey: ['radar-evidence', scope, term], initialPageParam: 0,
        queryFn: ({ pageParam }) => api.evidence({ mode: scope, days: '30', limit: SIZE + 1, offset: pageParam, ...(term ? { q: term } : {}) }),
        getNextPageParam: (last, pages) => last.items.length > SIZE ? pages.length * SIZE : undefined,
    });
    const rows = [...new Map((evidence.data?.pages.flatMap((page) => page.items.slice(0, SIZE)) ?? []).filter((item) => !item.irrelevant).map((item) => [item.origin + ':' + item.id, item])).values()];
    function submit(e: FormEvent) { e.preventDefault(); setTerm(draft.trim()); }
    function reset() { setScope('all'); setTerm(''); setDraft(''); }
    return (
        <Section title="证据" kicker={'近 30 天 · 最近在前' + (scope === 'featured' ? ' · 先看最值得核对的依据' : '')}>
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                <Chips label="按资料范围筛选" options={EVIDENCE_FILTERS} value={scope} onChange={setScope} />
                <SearchForm label="搜索证据" placeholder="搜索标题、产品、原话或网址" value={draft} onChange={setDraft} onSubmit={submit} />
            </div>
            {evidence.error && <RetryError what="证据" error={evidence.error} onRetry={() => void evidence.refetch()} />}
            {evidence.isLoading ? <Loading lines={6} /> : rows.length > 0 ? <>
                <ol className="divide-y divide-border-l1">{rows.map((item) => <EvidenceRow key={item.origin + ':' + item.id} item={item} />)}</ol>
                {evidence.hasNextPage && <div className="mt-5 flex justify-center"><button type="button" className="btn-secondary" disabled={evidence.isFetchingNextPage} onClick={() => void evidence.fetchNextPage()}>{evidence.isFetchingNextPage ? '读取中…' : '查看更多来源'}</button></div>}
            </> : !evidence.error && <Empty text="当前范围没有匹配的证据" hint={<button type="button" className="text-fg-link hover:underline" onClick={reset}>在全部抓取中查看</button>} />}
        </Section>
    );
}

/** 第三个主视图：档案与原文证据各占一页，用页头的切换在两者之间走；两边的筛选与已加载的内容在切换时保留。 */
export function Dossiers() {
    const [sp, setSp] = useSearchParams();
    const tab = sp.get('tab') === 'evidence' ? 'evidence' : 'dossiers';
    return (
        <Page eyebrow="档案与证据" title="档案库" intro="查阅公开主体资料与原始证据，了解谁在做什么、正在解决什么问题。"
            actions={<Tabs label="档案库视图" value={tab} onChange={(v) => setSp(v === 'evidence' ? { tab: 'evidence' } : {}, { replace: true })}
                items={[{ value: 'dossiers', label: '档案' }, { value: 'evidence', label: '证据' }]} />}>
            <div hidden={tab !== 'dossiers'}><DossierList /></div>
            <div hidden={tab !== 'evidence'}><EvidenceList /></div>
        </Page>
    );
}
