import { BRIEF_SECTION_LABEL, CARD_KIND_LABEL, decodeEntities, FEEDBACK_ACCOUNTS_LABEL, FEEDBACK_ACCOUNTS_SCOPE_NOTE, TRACKS, type IntelCard, type Suggestion, type Track, type WizBriefItem } from '@medo-radar/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ArrowUpRight, ChevronRight, Sparkles } from 'kubai-icons-react/line';
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Empty, ErrorBox, Loading, NewBadge, Page, Pager, Section } from '../components/ui';
import { api, type IntelEvidence } from '../lib/api';
import { platformName, trackName } from '../lib/format';
import { bjDay, hostOf, LEGACY_INTEL_VIEWS, monthDay, pad2, parseTime, platformOf, queryString, safeHttpUrl, sourceGroups, stamp, weekday } from './shared';

// 旧版情报工作区只在显式选择 signals/topics/market/ads 时加载，简报页不携带它的代码。
const IntelLibrary = lazy(() => import('../pages/Intel').then((m) => ({ default: m.Intel })));

type ChangeType = Suggestion['change_type'];
/** 建议性质沿用简报信号点的颜色：新增功能是需求（蓝），体验问题是卡点（红），认知问题是说法（琥珀）。 */
const CHANGE_DOT: Record<ChangeType, string> = { 新增功能: 'bg-signal-demand', 体验问题: 'bg-signal-blocker', 认知问题: 'bg-signal-voice' };
const CARD_SECTION = BRIEF_SECTION_LABEL.narratives + '与' + BRIEF_SECTION_LABEL.newcomers;
const FACTS = [['用户证据', 'q_evidence'], ['能力缺口', 'q_gap'], ['现状核查', 'q_current'], ['尚待核实', 'q_unknown']] as const;

/** 反馈账号多的在前（不足 2 个的单一案例自然落在后面），同数时最近更新的在前。 */
const byPriority = (a: Suggestion, b: Suggestion) => b.feedback_accounts - a.feedback_accounts || b.updated_at.localeCompare(a.updated_at);
const sortPending = (data: { items: Suggestion[] }) => [...data.items].sort(byPriority);

/** 待评审建议：简报页与详情页共用一份，详情里的上一条 / 下一条按简报页同样的分组和顺序走。 */
function usePending() {
    return useQuery({ queryKey: ['radar-intel-suggestions'], queryFn: () => api.suggestions({ status: '待评审', limit: 200 }), staleTime: 60_000, select: sortPending });
}

/** 新增功能一列，体验与认知问题一列；选了赛道只看这个赛道。 */
function arrange(items: Suggestion[], track: Track | null) {
    const scoped = track ? items.filter((s) => s.track === track) : items;
    const features = scoped.filter((s) => s.change_type === '新增功能');
    const problems = scoped.filter((s) => s.change_type !== '新增功能');
    return { features, problems, order: [...features, ...problems].map((s) => s.suggestion_id) };
}

/** 从简报页点进详情时随地址带上来处：带着它时返回只需退一步，回到原来的位置。 */
const FROM_LIST = { fromList: true };

export function ProductIntel() {
    const [sp] = useSearchParams();
    const lastViewed = useRef<string | null>(null);
    const view = sp.get('view');
    const id = sp.get('suggestion');
    // 记下最后看的那条；回到简报页时把它滚到视野中间，不让人从头再找一遍
    useEffect(() => { if (id) lastViewed.current = id; }, [id]);
    useLayoutEffect(() => {
        if (!id && lastViewed.current) document.getElementById('suggestion-' + lastViewed.current)?.scrollIntoView({ block: 'center' });
    }, [id]);
    if (view && LEGACY_INTEL_VIEWS.includes(view)) {
        return <Suspense fallback={<Page title="产品情报"><div className="card p-7"><Loading lines={5} /></div></Page>}><IntelLibrary /></Suspense>;
    }
    const track = TRACKS.find((t) => t === sp.get('track')) ?? null;
    return id ? <SuggestionDetail key={id} id={id} track={track} /> : <IntelBrief track={track} />;
}

function Dot({ className }: { className: string }) {
    return <span aria-hidden="true" className={`inline-block h-2 w-2 shrink-0 rounded-full ${className}`} />;
}

function Tag({ children }: { children: ReactNode }) {
    return <span className="ml-2 inline-block shrink-0 rounded border border-border-l1 px-1.5 py-0.5 align-middle text-[11px] font-normal text-fg-tertiary">{children}</span>;
}

function scrollToSection(id: string) {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document.getElementById(id)?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
}

function IntelBrief({ track }: { track: Track | null }) {
    const [, setSp] = useSearchParams();
    const [now] = useState(() => Date.now());
    const pending = usePending();
    const brief = useQuery({ queryKey: ['brief'], queryFn: api.brief, staleTime: 60_000 });
    const fresh = useQuery({ queryKey: ['freshness'], queryFn: api.freshness, staleTime: 60_000 });
    const items = pending.data ?? [];
    const data = brief.data;
    const news = data?.news ?? [];
    const picks = news.filter((n) => n.ref_type === 'suggestion');
    const cards = news.filter((n) => n.ref_type === 'card');
    const mentions = news.filter((n) => n.ref_type === 'mention');
    // 当天简报生成了才有竞品与外部提及两块；没生成或读不到时只在要点卡里说明，不摆两个空块
    const ready = Boolean(data && !data.newsUnavailable && data.generatedAt);
    const date = data?.date ?? bjDay(now);
    const byId = new Map(items.map((s) => [s.suggestion_id, s]));
    const today = bjDay(now);
    const isNew = (s: Suggestion) => { const d = parseTime(s.created_at); return d ? bjDay(d) === today : false; };
    const { features, problems } = arrange(items, track);
    const tracks = TRACKS.map((t) => ({ t, n: items.filter((s) => s.track === t).length })).filter((x) => x.n > 0);
    const href = (id: string) => queryString({ track, suggestion: id });
    const setTrack = (t: Track | null) => setSp(queryString({ track: t }), { replace: true });
    const briefNote = brief.error ? '今日简报读取失败' : !data ? '' : data.newsUnavailable ? '今日简报暂时无法读取' : !data.generatedAt ? '今天的简报尚未生成' : '今日简报没有挑出产品建议';
    const next = fresh.data?.digest?.next_label;
    const hero = picks.length
        ? picks.map((n) => ({ id: n.ref_id, title: n.title, item: byId.get(n.ref_id) }))
        : items.slice(0, 5).map((s) => ({ id: s.suggestion_id, title: s.title, item: s as Suggestion | undefined }));
    const heroLoading = brief.isLoading || (!picks.length && pending.isLoading);
    return (
        <Page eyebrow="产品情报 · 每日简报" title={<>{monthDay(date)}<span className="ml-2 text-fg-tertiary">{weekday(date)}</span></>}
            intro={'从公开讨论、竞品动向和外部提及里整理的产品线索' + (data?.generatedAt ? ' · 简报生成于 ' + stamp(data.generatedAt) : '')}>
            <section aria-labelledby="intel-hero" className="card rise relative overflow-hidden">
                <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-accent/60 to-transparent" aria-hidden="true" />
                <div className="p-5 sm:p-7">
                    <div className="flex flex-wrap items-center gap-2">
                        <h2 id="intel-hero" className="kicker flex items-center gap-1.5 text-fg-secondary"><Sparkles size={14} className="text-accent" aria-hidden="true" />{picks.length || heroLoading ? '今日要点' : '反馈最多的待评审建议'}</h2>
                        {!heroLoading && <span className="text-xs text-fg-quaternary">{picks.length ? '每日简报挑出的产品建议' : briefNote}</span>}
                    </div>
                    {heroLoading ? <div className="mt-4"><Loading lines={4} /></div>
                        : hero.length ? <ol className="mt-4 space-y-0.5">{hero.map((h, i) => <HeroRow key={h.id} n={i + 1} title={h.title} item={h.item} href={href(h.id)} />)}</ol>
                            : <p className="mt-4 text-fg-secondary">暂无待评审的产品建议。</p>}
                </div>
                {ready ? <div className="flex flex-wrap items-center gap-x-5 gap-y-3 border-t border-border-l1 bg-surface-inset/50 px-5 py-3.5 sm:px-7">
                    <p className="text-sm text-fg-secondary tabular-nums">今日简报挑出 <b className="font-semibold text-fg-primary">{picks.length}</b> 条产品建议、<b className="font-semibold text-fg-primary">{cards.length}</b> 条竞品动向、<b className="font-semibold text-fg-primary">{mentions.length}</b> 条外部提及</p>
                    <ul className="flex flex-wrap gap-1.5" aria-label="跳到">
                        {[{ id: 'intel-pending', label: '待评审建议', n: items.length }, { id: 'intel-cards', label: CARD_SECTION, n: cards.length }, { id: 'intel-mentions', label: BRIEF_SECTION_LABEL.wizstar_mentions, n: mentions.length }].map((c) => (
                            <li key={c.id}><button type="button" className="chip chip-sm hover:border-border-l3" onClick={() => scrollToSection(c.id)}>{c.label}<span className="tabular-nums text-fg-tertiary">{c.n}</span></button></li>
                        ))}
                    </ul>
                    {next && <p className="text-xs text-fg-tertiary sm:ml-auto">下次更新：{next}</p>}
                </div> : !brief.isLoading && <p className="border-t border-dashed border-border-l1 px-5 py-2.5 text-xs text-fg-tertiary sm:px-7">{briefNote}{next ? '，下次更新：' + next : ''}</p>}
            </section>

            <Section id="intel-pending" className="mt-5" title={track ? trackName(track) + ' · 待评审建议' : '待评审建议'}
                kicker={pending.data ? '按反馈账号数排序 · ' + (features.length + problems.length) + ' 条' : '按反馈账号数排序'}>
                {pending.error ? <div className="grid justify-items-start gap-3"><ErrorBox error={pending.error} /><button type="button" className="btn-secondary" onClick={() => void pending.refetch()}>重试</button></div>
                    : pending.isLoading ? <Loading lines={6} />
                        : !items.length ? <Empty text="暂无待评审的产品建议" />
                            : <>
                                <div role="group" aria-label="按赛道筛选" className="flex flex-wrap gap-2">
                                    {[{ value: null as Track | null, label: '全部赛道', n: items.length }, ...tracks.map(({ t, n }) => ({ value: t as Track | null, label: trackName(t), n }))].map((it) => (
                                        <button key={it.value ?? 'all'} type="button" aria-pressed={track === it.value} onClick={() => setTrack(it.value)}
                                            className={`chip transition-colors ${track === it.value ? 'border-accent bg-accent/10 text-accent' : 'hover:border-border-l3'}`}>
                                            {it.label}<span className={`tabular-nums ${track === it.value ? '' : 'text-fg-tertiary'}`}>{it.n}</span>
                                        </button>
                                    ))}
                                </div>
                                <p className="mb-5 mt-3 text-xs text-fg-tertiary">{FEEDBACK_ACCOUNTS_LABEL}{FEEDBACK_ACCOUNTS_SCOPE_NOTE}；不足 2 个账号的标为单一案例。</p>
                                <div className="grid gap-x-10 gap-y-6 lg:grid-cols-2">
                                    <SuggestionGroup title="要新增的功能" items={features} empty="这个赛道暂无新增功能建议" showTrack={!track} showType={false} href={href} isNew={isNew} />
                                    <SuggestionGroup title="体验与认知问题" items={problems} empty="这个赛道暂无体验或认知问题" showTrack={!track} showType href={href} isNew={isNew} />
                                </div>
                            </>}
            </Section>

            {ready && <Section id="intel-cards" className="mt-5" title={CARD_SECTION} kicker={'今日简报 · ' + cards.length + ' 条'}>
                {cards.length ? <ul className="grid gap-x-10 gap-y-5 lg:grid-cols-2">{cards.map((c) => <NewsRow key={c.ref_id} item={c} />)}</ul>
                    : <Empty text="今日简报没有竞品动向" />}
            </Section>}

            {ready && <section id="intel-mentions" aria-labelledby="intel-mentions-title" className="rise mt-5 scroll-mt-20 rounded-2xl border border-accent/25 bg-accent/5 p-5 sm:p-6 md:scroll-mt-6">
                <h2 id="intel-mentions-title" className="flex items-center gap-2 font-semibold"><span className="h-2 w-2 rounded-full bg-accent" aria-hidden="true" />{BRIEF_SECTION_LABEL.wizstar_mentions}<span className="text-sm font-normal tabular-nums text-fg-tertiary">{mentions.length}</span></h2>
                {mentions.length ? <ul className="mt-3 grid gap-x-10 gap-y-2.5 lg:grid-cols-2">
                    {mentions.map((m) => {
                        const url = m.urls.find((u) => safeHttpUrl(u) !== '#');
                        const text = m.body || m.title;
                        return <li key={m.ref_id} className="flex items-start gap-2 text-sm">
                            <Dot className="mt-1.5 bg-neutral-300" />
                            <span className="min-w-0">{url ? <a href={url} target="_blank" rel="noopener noreferrer" className="hover:underline">{text}</a> : text}{url && <span className="ml-1.5 whitespace-nowrap text-xs text-fg-quaternary">{platformOf(url)}</span>}</span>
                        </li>;
                    })}
                </ul> : <p className="mt-2 text-sm text-fg-secondary">今日简报没有外部提及。</p>}
            </section>}
        </Page>
    );
}

function HeroRow({ n, title, item, href }: { n: number; title: string; item: Suggestion | undefined; href: string }) {
    return (
        <li>
            <Link to={href} state={FROM_LIST} className="group -mx-2 flex items-start gap-3 rounded-lg px-2 py-2.5 transition-colors hover:bg-button-ghost-hover">
                <span className="w-6 shrink-0 pt-px text-sm font-medium tabular-nums text-fg-quaternary">{pad2(n)}</span>
                <Dot className={'mt-2 ' + (item ? CHANGE_DOT[item.change_type] : 'bg-neutral-300')} />
                <span className="min-w-0 flex-1">
                    <span className="block text-[15px] leading-relaxed text-fg-primary sm:text-base">{title}</span>
                    {item && <span className="mt-0.5 block text-sm text-fg-tertiary tabular-nums">{[trackName(item.track), item.change_type, FEEDBACK_ACCOUNTS_LABEL + ' ' + item.feedback_accounts, item.single_case ? '单一案例' : ''].filter(Boolean).join(' · ')}</span>}
                </span>
                <ChevronRight size={16} aria-hidden="true" className="mt-1 shrink-0 text-fg-quaternary transition-colors group-hover:text-fg-primary" />
            </Link>
        </li>
    );
}

function SuggestionGroup({ title, items, empty, showTrack, showType, href, isNew }: {
    title: string; items: Suggestion[]; empty: string; showTrack: boolean; showType: boolean; href: (id: string) => string; isNew: (s: Suggestion) => boolean;
}) {
    return (
        <div className="min-w-0">
            <div className="mb-1 flex items-center gap-3">
                <h3 className="flex shrink-0 items-center gap-2 text-sm font-semibold text-fg-secondary">{title}<span className="font-normal tabular-nums text-fg-tertiary">{items.length}</span></h3>
                <span className="h-px flex-1 bg-border-l1" aria-hidden="true" />
                <span className="shrink-0 text-xs text-fg-quaternary" title={FEEDBACK_ACCOUNTS_SCOPE_NOTE}>{FEEDBACK_ACCOUNTS_LABEL}</span>
            </div>
            {items.length ? <ol className="-mx-2">
                {items.map((s, i) => (
                    <li key={s.suggestion_id} id={'suggestion-' + s.suggestion_id} className="scroll-mt-24">
                        <Link to={href(s.suggestion_id)} state={FROM_LIST} className="group flex items-start gap-3 rounded-lg px-2 py-2.5 transition-colors hover:bg-button-ghost-hover">
                            <span className="w-5 shrink-0 pt-0.5 text-sm tabular-nums text-fg-quaternary">{i + 1}</span>
                            <span className="min-w-0 flex-1">
                                <span className="block font-medium leading-snug">{s.title}{showType && <Tag>{s.change_type}</Tag>}{showTrack && <Tag>{trackName(s.track)}</Tag>}</span>
                                <span className="mt-0.5 text-sm text-fg-tertiary line-clamp-1">{s.q_user_problem}</span>
                            </span>
                            <span className="flex shrink-0 flex-col items-end gap-1 pt-0.5">
                                <span className="text-sm font-semibold tabular-nums">{s.feedback_accounts}</span>
                                {isNew(s) ? <NewBadge /> : s.single_case ? <span className="text-[11px] text-fg-quaternary">单一案例</span> : null}
                            </span>
                        </Link>
                    </li>
                ))}
            </ol> : <p className="py-3 text-sm text-fg-tertiary">{empty}</p>}
        </div>
    );
}

function NewsRow({ item }: { item: WizBriefItem }) {
    const groups = sourceGroups(item.urls);
    const first = groups[0]?.urls[0];
    const link = 'inline-flex items-center gap-0.5 hover:text-fg-primary';
    return (
        <li className="min-w-0">
            <p className="flex items-start gap-2 font-medium leading-snug">
                <Dot className="mt-1.5 bg-signal-move" />
                {first ? <a href={first} target="_blank" rel="noopener noreferrer" className="hover:underline">{item.title}</a> : <span>{item.title}</span>}
            </p>
            {item.body && <p className="mt-1 pl-4 text-sm leading-relaxed text-fg-secondary">{item.body}</p>}
            {groups.length > 0 && <p className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 pl-4 text-xs text-fg-tertiary">
                {groups.map((g) => g.urls.length === 1
                    ? <a key={g.host} href={g.urls[0]} target="_blank" rel="noopener noreferrer" className={link}>{g.host}<ArrowUpRight size={12} aria-hidden="true" /></a>
                    : <span key={g.host} className="inline-flex flex-wrap items-center gap-x-2">{g.host}
                        {g.urls.map((url, i) => <a key={url} href={url} target="_blank" rel="noopener noreferrer" aria-label={g.host + ' 第 ' + (i + 1) + ' 条原文'} className={link + ' tabular-nums'}>{i + 1}<ArrowUpRight size={12} aria-hidden="true" /></a>)}
                    </span>)}
            </p>}
        </li>
    );
}

function SuggestionDetail({ id, track }: { id: string; track: Track | null }) {
    const navigate = useNavigate();
    const [, setSp] = useSearchParams();
    const fromList = (useLocation().state as { fromList?: unknown } | null)?.fromList === true;
    const pending = usePending();
    const detail = useQuery({ queryKey: ['radar-suggestion', id], queryFn: () => api.suggestion(id), staleTime: 5 * 60_000 });
    useLayoutEffect(() => { window.scrollTo({ top: 0 }); }, []);
    const back = () => { if (fromList) navigate(-1); else setSp(queryString({ track }), { replace: true }); };
    const { order } = arrange(pending.data ?? [], track);
    const index = order.indexOf(id);
    const s = detail.data?.suggestion ?? pending.data?.find((x) => x.suggestion_id === id);
    const backButton = <button type="button" className="btn-ghost" onClick={back}><ArrowLeft size={16} aria-hidden="true" />返回产品情报</button>;
    if (!s) {
        return (
            <Page eyebrow="产品情报" title={detail.error ? '这条建议暂时无法读取' : '正在读取建议'} actions={backButton}>
                {detail.error ? <ErrorBox error={detail.error} /> : <div className="card p-7"><Loading lines={5} /></div>}
            </Page>
        );
    }
    const step = (i: number) => order[i] ? queryString({ track, suggestion: order[i] }) : '';
    const evidence = detail.data?.evidence ?? [];
    const sep = <span aria-hidden="true" className="text-fg-quaternary">·</span>;
    return (
        <Page
            eyebrow={<span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1"><Dot className={CHANGE_DOT[s.change_type]} />{s.change_type}{sep}{trackName(s.track)}{sep}能力对照：{s.verdict}</span>}
            title={s.title}
            intro={s.q_user_problem}
            actions={<>{backButton}{index >= 0 && order.length > 1 && <Pager prev={step(index - 1)} next={step(index + 1)} index={index} total={order.length} label="切换建议" state={fromList ? FROM_LIST : null} />}</>}>
            <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22.5rem]">
                <section aria-labelledby="suggestion-change" className="card rise relative min-w-0 overflow-hidden lg:col-start-1">
                    <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-accent/60 to-transparent" aria-hidden="true" />
                    <div className="p-5 sm:p-7">
                        <h2 id="suggestion-change" className="kicker flex items-center gap-1.5 text-fg-secondary"><Sparkles size={14} className="text-accent" aria-hidden="true" />建议怎么改</h2>
                        <p className="mt-3 text-[15px] leading-relaxed text-fg-primary sm:text-base">{s.q_change}</p>
                        <div className="mt-5 rounded-xl border border-border-l1 bg-surface-inset/60 px-4 py-3.5">
                            <p className="kicker text-fg-secondary">怎样算有效</p>
                            <p className="mt-1.5 text-[15px] leading-relaxed">{s.q_acceptance}</p>
                        </div>
                    </div>
                </section>
                <aside className="min-w-0 self-start lg:col-start-2 lg:row-span-3 lg:row-start-1" aria-label="评审参考">
                    <ReviewFacts s={s} card={detail.data?.card ?? null} loading={detail.isLoading} />
                </aside>
                <Section className="min-w-0 lg:col-start-1" title="依据与核查" kicker="雷达对照用户反馈与现有能力的过程">
                    <dl className="grid gap-x-10 gap-y-5 md:grid-cols-2">
                        {FACTS.map(([label, key]) => <div key={key} className="min-w-0"><dt className="kicker">{label}</dt><dd className="mt-1.5 text-[15px] leading-relaxed">{s[key]}</dd></div>)}
                    </dl>
                </Section>
                <Section className="min-w-0 lg:col-start-1" title="公开原文" kicker={'证据引用 ' + s.evidence_ids.length + ' 条'}>
                    {detail.isLoading ? <Loading lines={4} />
                        : detail.error ? <ErrorBox error={detail.error} />
                            : evidence.length ? <ol className="space-y-6">{evidence.map((e, i) => <EvidenceRow key={e.id || i} e={e} n={i + 1} />)}</ol>
                                : <p className="text-sm text-fg-tertiary">当前没有可展示的公开原文链接。</p>}
                    {detail.data && detail.data.unresolved > 0 && <p className="mt-5 text-xs text-fg-tertiary">另有 {detail.data.unresolved} 条引用暂时回查不到原文。</p>}
                </Section>
            </div>
        </Page>
    );
}

function EvidenceRow({ e, n }: { e: IntelEvidence; n: number }) {
    const url = safeHttpUrl(e.url);
    const title = decodeEntities(e.title).trim() || hostOf(e.url) || '查看原文';
    const excerpt = decodeEntities(e.excerpt).trim();
    const source = [e.source_label, platformName(e.platform) || platformOf(e.url)].filter(Boolean).join(' · ');
    return (
        <li className="flex gap-3">
            <span className="w-6 shrink-0 pt-px text-sm font-medium tabular-nums text-fg-quaternary">{pad2(n)}</span>
            <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-tertiary">{source}{e.observed_at && <span className="tabular-nums">发布于 {stamp(e.observed_at)}</span>}</p>
                {url !== '#' ? <a href={url} target="_blank" rel="noopener noreferrer" className="mt-1 inline-flex items-start gap-1 font-medium leading-snug hover:underline">{title}<ArrowUpRight size={14} className="mt-0.5 shrink-0" aria-hidden="true" /></a>
                    : <p className="mt-1 font-medium leading-snug">{title}</p>}
                {excerpt && excerpt !== title && <blockquote dir="auto" className="mt-2 whitespace-pre-line border-l-2 border-border-l3 pl-3 text-[15px] leading-relaxed text-fg-secondary">{excerpt}</blockquote>}
            </div>
        </li>
    );
}

function ReviewFacts({ s, card, loading }: { s: Suggestion; card: IntelCard | null; loading: boolean }) {
    const hid = useId();
    const caps = useQuery({ queryKey: ['capabilities'], queryFn: api.capabilities, enabled: s.capability_ids.length > 0, staleTime: 5 * 60_000 });
    const row = 'text-fg-tertiary';
    const wait = <span className="text-fg-quaternary">读取中…</span>;
    // 关联能力按能力基线显示名称和核验状态；基线读不到时退回显示编号
    const capabilities = s.capability_ids.map((id) => {
        const rows = caps.data?.items.filter((c) => c.capability_id === id) ?? [];
        return { id, name: rows[0]?.name ?? id, status: [...new Set(rows.map((c) => c.status))].join(' / ') };
    });
    return (
        <section aria-labelledby={hid} className="card rise p-5 sm:p-6">
            <h2 id={hid} className="text-lg font-semibold tracking-tight">评审参考</h2>
            <p className="mt-4 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="text-4xl font-semibold tabular-nums tracking-tight">{s.feedback_accounts}</span>
                <span className="text-sm font-medium text-fg-secondary">{FEEDBACK_ACCOUNTS_LABEL}</span>
                {s.single_case && <span className="chip chip-sm self-center">单一案例</span>}
            </p>
            <p className="mt-1.5 text-xs leading-relaxed text-fg-tertiary">{FEEDBACK_ACCOUNTS_SCOPE_NOTE}；只统计本条引用证据中平台可识别的用户自述账号{s.single_case ? '，不足 2 个即为单一案例' : ''}。</p>
            <dl className="mt-5 grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-2.5 border-t border-border-l1 pt-4 text-sm">
                <dt className={row}>赛道</dt><dd>{trackName(s.track)}</dd>
                <dt className={row}>建议性质</dt><dd>{s.change_type}</dd>
                <dt className={row}>能力对照</dt><dd>{s.verdict}</dd>
                <dt className={row}>关联能力</dt>
                <dd className="min-w-0">{!capabilities.length ? '无' : caps.isLoading ? wait
                    : <ul className="space-y-1">{capabilities.map((c) => <li key={c.id} className="break-words">{c.name}{c.status && <span className="ml-1.5 text-xs text-fg-tertiary">{c.status}</span>}</li>)}</ul>}</dd>
                <dt className={row}>来源卡</dt>
                <dd className="min-w-0">{card ? <>{CARD_KIND_LABEL[card.kind]} · {card.title}</> : !s.card_id ? '无' : loading ? wait : <span className="break-all text-fg-tertiary">{s.card_id}</span>}</dd>
                <dt className={row}>证据引用</dt><dd className="tabular-nums">{s.evidence_ids.length} 条</dd>
                <dt className={row}>生成于</dt><dd className="tabular-nums">{stamp(s.created_at)}</dd>
                <dt className={row}>状态</dt><dd>{s.status}</dd>
            </dl>
        </section>
    );
}
