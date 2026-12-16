import { decodeEntities, type EvidenceItem, type Profile as Dossier } from '@medo-radar/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ArrowUpRight, ChevronRight, Database, Search, Users } from 'kubai-icons-react/line';
import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { fmtDateTime, platformName, timeAgo, trackName } from '../lib/format';
import { hostOf, safeHttpUrl } from './shared';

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

function DossierDetail({ id }: { id: string }) {
    const query = useQuery({ queryKey: ['radar-dossier', id], queryFn: () => api.lead(id), staleTime: 60_000 });
    if (query.isLoading) return <div className="rw-dossier-detail"><div className="rw-loading-lines" aria-label="正在读取档案"><i /><i /><i /></div></div>;
    if (query.error) return <div className="rw-dossier-detail"><p className="rw-inline-error" role="alert">档案暂时无法读取：{String((query.error as Error).message ?? query.error)}</p></div>;
    const data = query.data;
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
    return (
        <div className="rw-dossier-detail">
            {lead.reason && <p className="rw-dossier-reason">{lead.reason.replace(/\s*\[[a-f0-9]{16}\]/gi, '').trim()}</p>}
            {facts.length > 0 && <dl className="rw-dossier-facts">{facts.map((item) => <div key={item.label}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}</dl>}
            {links.length > 0 && <div className="rw-dossier-links"><span>公开页面</span>{links.map((url, i) => <a key={url} href={url} target="_blank" rel="noreferrer">{hostOf(url) || '公开主页'}{i === 0 ? '' : ' ' + (i + 1)}<ArrowUpRight size={13} aria-hidden="true" /></a>)}</div>}
            <div className="rw-dossier-evidence-head"><h4>公开证据</h4><span>{evidence.length} 条</span></div>
            {evidence.length > 0 ? <ul className="rw-dossier-evidence">
                {evidence.slice(0, 8).map((e) => <li key={e.url_hash + ':' + e.url}>
                    <div className="rw-dossier-evidence-meta"><span>{[e.kind, e.signal, e.source_label].filter(Boolean).join(' · ') || platformName(hostOf(e.url))}</span>{e.observed_at && <time>{fmtDateTime(e.observed_at)}</time>}</div>
                    <a href={safeHttpUrl(e.url)} target="_blank" rel="noreferrer">{decodeEntities(e.title).trim() || hostOf(e.url) || '查看原文'}<ArrowUpRight size={13} aria-hidden="true" /></a>
                    {e.excerpt && <p dir="auto">{decodeEntities(e.excerpt).trim()}</p>}
                </li>)}
            </ul> : <p className="rw-panel-empty">暂无公开证据摘要。</p>}
        </div>
    );
}

function DossierRow({ item, expanded, onToggle }: { item: Dossier; expanded: boolean; onToggle: () => void }) {
    const name = item.name || item.domain || (item.kind === 'person' ? '未署名用户' : '主体待确认');
    const reason = item.reason.replace(/\s*\[[a-f0-9]{16}\]/gi, '').trim();
    const summary = item.citations?.[0]?.headline || reason || item.scene || item.pain_points?.[0] || item.target_role || '暂无公开摘要';
    const tags = [item.org_type, item.country, item.track && trackName(item.track), ...(item.platforms ?? []).slice(0, 2)].filter(Boolean) as string[];
    return (
        <li className={'rw-dossier-item' + (expanded ? ' is-open' : '')}>
            <button type="button" className="rw-dossier-row" onClick={onToggle} aria-expanded={expanded}>
                <span className="rw-dossier-main"><span className="rw-dossier-name">{name}</span>{item.domain && item.domain !== name && <span className="rw-dossier-domain">{item.domain}</span>}</span>
                <span className="rw-dossier-summary"><span className="rw-dossier-summary-text">{summary}</span><span className="rw-dossier-tags">{tags.map((tag) => <span key={tag}>{tag}</span>)}<span>最近信号 {timeAgo(item.last_signal_at)}</span></span></span>
                <ChevronRight className="rw-dossier-chevron" size={17} strokeWidth={1.8} aria-hidden="true" />
            </button>
            {expanded && <DossierDetail id={item.lead_id} />}
        </li>
    );
}

function EvidenceRow({ item }: { item: EvidenceItem }) {
    const [expanded, setExpanded] = useState(false);
    const source = platformName(item.platform) || hostOf(item.url) || '公开来源';
    const title = decodeEntities(item.title).trim() === item.platform ? '' : decodeEntities(item.title).trim();
    const text = decodeEntities(item.excerpt).trim();
    const summary = item.summary.trim();
    const heading = summary || title || text.slice(0, 100) || source;
    const profiles = item.profiles.filter((p) => !p.irrelevant);
    const canExpand = Boolean(text && text !== heading);
    return (
        <article className="rw-evidence-row">
            <header className="rw-evidence-row-head">
                <strong>{source}</strong>
                {item.source_label && <span>{item.source_label}</span>}
                {item.signal && <span>{item.signal}</span>}
                <time>{fmtDateTime(item.observed_at || item.captured_at)}</time>
            </header>
            <h3>{heading}</h3>
            {expanded && title && title !== heading && <p className="rw-evidence-title">{title}</p>}
            {text && text !== heading && <p className={'rw-evidence-excerpt' + (expanded ? '' : ' is-clamped')} dir="auto">{text}</p>}
            <footer className="rw-evidence-row-foot">
                {item.url && safeHttpUrl(item.url) !== '#' && <a href={safeHttpUrl(item.url)} target="_blank" rel="noreferrer">{item.origin === 'lead_evidence' ? '查看来源页' : '原始来源'}<ArrowUpRight size={14} aria-hidden="true" /></a>}
                {canExpand && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起原文' : '展开原文'}</button>}
                {profiles.length > 0 && <span className="rw-evidence-profiles">关联档案　{profiles.slice(0, 3).map((p) => p.name || '未署名档案').join(' · ')}{profiles.length > 3 ? ' 等 ' + profiles.length + ' 份' : ''}</span>}
            </footer>
        </article>
    );
}

/** 第三个主视图：档案目录按主体类型筛选，旁边并列原文证据范围筛选。 */
export function Dossiers() {
    const [subject, setSubject] = useState('');
    const [leadTerm, setLeadTerm] = useState('');
    const [leadDraft, setLeadDraft] = useState('');
    const [expanded, setExpanded] = useState('');
    const [scope, setScope] = useState('featured');
    const [evidenceTerm, setEvidenceTerm] = useState('');
    const [evidenceDraft, setEvidenceDraft] = useState('');
    const leads = useInfiniteQuery({
        queryKey: ['radar-dossiers', subject, leadTerm], initialPageParam: 0,
        queryFn: ({ pageParam }) => api.leads({ ...(subject ? { user_type: subject } : {}), ...(leadTerm ? { q: leadTerm } : {}), limit: SIZE, offset: pageParam }),
        getNextPageParam: (last, pages) => pages.length * SIZE < last.total ? pages.length * SIZE : undefined,
    });
    const evidence = useInfiniteQuery({
        queryKey: ['radar-evidence', scope, evidenceTerm], initialPageParam: 0,
        queryFn: ({ pageParam }) => api.evidence({ mode: scope, days: '30', limit: SIZE + 1, offset: pageParam, ...(evidenceTerm ? { q: evidenceTerm } : {}) }),
        getNextPageParam: (last, pages) => last.items.length > SIZE ? pages.length * SIZE : undefined,
    });
    const dossierRows = [...new Map((leads.data?.pages.flatMap((page) => page.items) ?? []).map((item) => [item.lead_id, item])).values()];
    const total = leads.data?.pages[0]?.total ?? 0;
    const evidenceRows = [...new Map((evidence.data?.pages.flatMap((page) => page.items.slice(0, SIZE)) ?? []).filter((item) => !item.irrelevant).map((item) => [item.origin + ':' + item.id, item])).values()];
    function searchLeads(e: FormEvent) { e.preventDefault(); setLeadTerm(leadDraft.trim()); setExpanded(''); }
    function searchEvidence(e: FormEvent) { e.preventDefault(); setEvidenceTerm(evidenceDraft.trim()); }
    return (
        <div className="rw-library">
            <header className="rw-library-head">
                <p className="rw-eyebrow">档案与证据</p>
                <h1>档案库</h1>
                <p>查阅公开主体资料与原始证据，了解谁在做什么、正在解决什么问题。</p>
            </header>
            <div className="rw-library-grid">
                <section className="rw-library-panel" aria-labelledby="rw-dossiers-title">
                    <div className="rw-panel-head"><div><h2 id="rw-dossiers-title"><Users size={19} strokeWidth={1.8} aria-hidden="true" />档案</h2><p>{total ? total.toLocaleString('zh-CN') + ' 份公开主体 · 最近信号在前' : '公开主体目录'}</p></div></div>
                    <div className="rw-filter-block"><span className="rw-filter-label">主体类型</span><div className="rw-filter-chips" role="group" aria-label="按主体类型筛选">{SUBJECT_FILTERS.map((option) => <button key={option.value} type="button" aria-pressed={subject === option.value} onClick={() => { setSubject(option.value); setExpanded(''); }}>{option.label}</button>)}</div></div>
                    <form className="rw-search" role="search" onSubmit={searchLeads}><Search size={16} strokeWidth={1.8} aria-hidden="true" /><input type="search" aria-label="搜索档案" placeholder="搜索名称、域名或业务场景" value={leadDraft} onChange={(e) => setLeadDraft(e.target.value)} maxLength={240} /><button type="submit">搜索</button></form>
                    {leads.error && <p className="rw-inline-error" role="alert">档案读取失败：{String((leads.error as Error).message ?? leads.error)}<button type="button" onClick={() => void leads.refetch()}>重试</button></p>}
                    {leads.isLoading ? <div className="rw-loading-lines" aria-label="正在读取档案"><i /><i /><i /><i /><i /></div> : dossierRows.length > 0 ? <>
                        <ul className="rw-dossier-list">{dossierRows.map((item) => <DossierRow key={item.lead_id} item={item} expanded={expanded === item.lead_id} onToggle={() => setExpanded(expanded === item.lead_id ? '' : item.lead_id)} />)}</ul>
                        {leads.hasNextPage && <div className="rw-panel-more"><button type="button" className="rw-action-btn is-ghost" disabled={leads.isFetchingNextPage} onClick={() => void leads.fetchNextPage()}>{leads.isFetchingNextPage ? '读取中…' : '加载更多档案'}</button></div>}
                    </> : !leads.error && <div className="rw-panel-empty"><strong>没有符合条件的档案</strong><button type="button" onClick={() => { setLeadTerm(''); setLeadDraft(''); setSubject(''); setExpanded(''); }}>查看全部档案</button></div>}
                </section>
                <section className="rw-library-panel" aria-labelledby="rw-evidence-title">
                    <div className="rw-panel-head"><div><h2 id="rw-evidence-title"><Database size={19} strokeWidth={1.8} aria-hidden="true" />证据</h2><p>来自公开渠道的原文与摘要，点击可核对原始出处。</p></div></div>
                    <div className="rw-filter-block"><span className="rw-filter-label">资料范围</span><div className="rw-filter-chips" role="group" aria-label="按资料范围筛选">{EVIDENCE_FILTERS.map((option) => <button key={option.value} type="button" aria-pressed={scope === option.value} onClick={() => setScope(option.value)}>{option.label}</button>)}</div></div>
                    <form className="rw-search" role="search" onSubmit={searchEvidence}><Search size={16} strokeWidth={1.8} aria-hidden="true" /><input type="search" aria-label="搜索证据" placeholder="搜索标题、产品、原话或网址" value={evidenceDraft} onChange={(e) => setEvidenceDraft(e.target.value)} maxLength={240} /><button type="submit">搜索</button></form>
                    <p className="rw-evidence-note">近 30 天 · 最近在前{scope === 'featured' ? '，先看最值得核对的依据' : ''}</p>
                    {evidence.error && <p className="rw-inline-error" role="alert">证据读取失败：{String((evidence.error as Error).message ?? evidence.error)}<button type="button" onClick={() => void evidence.refetch()}>重试</button></p>}
                    {evidence.isLoading ? <div className="rw-loading-lines" aria-label="正在读取证据"><i /><i /><i /><i /><i /></div> : evidenceRows.length > 0 ? <>
                        <div className="rw-evidence-list2">{evidenceRows.map((item) => <EvidenceRow key={item.origin + ':' + item.id} item={item} />)}</div>
                        {evidence.hasNextPage && <div className="rw-panel-more"><button type="button" className="rw-action-btn is-ghost" disabled={evidence.isFetchingNextPage} onClick={() => void evidence.fetchNextPage()}>{evidence.isFetchingNextPage ? '读取中…' : '查看更多来源'}</button></div>}
                    </> : !evidence.error && <div className="rw-panel-empty"><strong>当前范围没有匹配的证据</strong><button type="button" onClick={() => { setScope('all'); setEvidenceTerm(''); setEvidenceDraft(''); }}>在全部抓取中查看</button></div>}
                </section>
            </div>
        </div>
    );
}
