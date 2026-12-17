import { CONTACT_LABEL, REQUEST_STRENGTH_LABEL, STAGE_LABEL, type ContactOpportunity, type ContactProof, type ContactRoute, type DailyEdition, type OutreachStage } from '@medo-radar/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowUpRight, Check, ChevronRight, Copy, Search, Sparkles } from 'kubai-icons-react/line';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Empty, ErrorBox, Loading, Modal, NewBadge, Page, Pager, Section, Tabs } from '../components/ui';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { actionLabel } from '../lib/format';
import { bjDay, dayOf, fullDay, hostOf, monthDay, pad2, parseTime, platformOf, queryString, safeHttpUrl, stamp, weekday } from './shared';

/** 联系机会的性质：直接渠道按原文请求语气分三档，间接机会是待验证的合作假设。 */
type Kind = 'explicit' | 'pain' | 'exploratory' | 'hypothesis';
const KINDS: Kind[] = ['explicit', 'pain', 'exploratory', 'hypothesis'];
const KIND_LABEL: Record<Kind, string> = { ...REQUEST_STRENGTH_LABEL, hypothesis: '合作假设' };
/** 沿用简报信号点的颜色语义：需求蓝、卡点红、观望琥珀、假设紫。 */
const KIND_DOT: Record<Kind, string> = { explicit: 'bg-signal-demand', pain: 'bg-signal-blocker', exploratory: 'bg-signal-voice', hypothesis: 'bg-signal-move' };
const KIND_PRIORITY: Record<Kind, string> = { explicit: '建议优先联系', pain: '先判断是否值得联系', exploratory: '先观察，不急着推进', hypothesis: '合作假设 · 先验证' };
const KIND_ANGLE: Record<Kind, { label: string; hint: string }> = {
    explicit: { label: '建议切入点', hint: '先用一个具体问题核实现状，不急着证明产品。' },
    pain: { label: '先确认的问题', hint: '原文是体验或痛点反馈：先判断是否值得联系，再决定投入。' },
    exploratory: { label: '先观察，不急着推进', hint: '原文未明确发出请求：先观察需求是否成熟，不把它当作确定商机。' },
    hypothesis: { label: '合作假设 · 先验证', hint: '这是需要先向对方确认的合作思路，还不是已经确定的需求。' },
};
const kindOf = (item: ContactOpportunity): Kind => item.direct ? item.requestStrength ?? 'explicit' : 'hypothesis';

/** 推荐联系、跟进中、已处理是同一份联系的进度筛选，状态由服务端记录，刷新和换设备都一致。 */
type GroupKey = 'new' | 'active' | 'closed';
const GROUPS: GroupKey[] = ['new', 'active', 'closed'];
const GROUP_LABEL: Record<GroupKey, string> = { new: '推荐联系', active: '跟进中', closed: '已处理' };
const GROUP_EMPTY: Record<GroupKey, string> = { new: '暂无符合联系条件的项目', active: '暂无跟进中的项目', closed: '暂无处理记录' };
const GROUP_STAGES: Record<GroupKey, OutreachStage[]> = { new: ['new'], active: ['contacted', 'replied', 'demo'], closed: ['won', 'skipped'] };
const groupOf = (item: ContactOpportunity): GroupKey => item.stage === 'new' ? 'new' : item.stage === 'won' || item.stage === 'skipped' ? 'closed' : 'active';
const HERO_SIZE = 5;

type Move = { item: ContactOpportunity; next: OutreachStage };
const changeText = (m: Move) => m.item.stage === 'new' && m.next === 'contacted' ? '确认已联系' : actionLabel(m.item.stage, m.next);
/** 从列表点进详情时随地址带上当时的浏览顺序：详情里的上一条 / 下一条按它走，记了进度也不跳；带着它时返回只需退一步。 */
type NavState = { order: string[] } | null;
/** 历史记录里的 state 会跨刷新和发版保留，读的时候核对形状，认不出就当作直接打开。 */
function readNavState(raw: unknown): NavState {
    const order = (raw as { order?: unknown } | null)?.order;
    return Array.isArray(order) && order.every((id) => typeof id === 'string') ? { order } : null;
}

function routeUsable(item: ContactOpportunity, now: number): boolean {
    return groupOf(item) !== 'closed' && item.mine && Boolean(item.route) && Date.parse(item.expiresAt) > now;
}

function emailOf(route: ContactRoute): string {
    const raw = route.url.replace(/^mailto:/i, '').split('?')[0];
    try { return decodeURIComponent(raw); } catch { return raw; }
}

function routeInfo(route: ContactRoute) {
    const target = route.kind === 'email' ? route.source : route.url;
    const platform = platformOf(target);
    const channel = route.kind === 'email' ? '商务邮箱'
        : route.kind === 'reply' ? platform + ' 公开原帖'
            : route.kind === 'form' ? '合作表单'
                : route.kind === 'account' ? '企业公开账号' : '项目原帖';
    return { platform, channel, email: route.kind === 'email' ? emailOf(route) : '', host: hostOf(target) || platform };
}

/** 渠道标：用平台自己的品牌色认出入口；邮箱和认不出的平台用中性底。 */
const MARKS: Record<string, { text: string; cls: string }> = {
    LinkedIn: { text: 'in', cls: 'bg-[#0a66c2] text-white' },
    Reddit: { text: 'r/', cls: 'bg-[#ff4500] text-white' },
    X: { text: 'X', cls: 'bg-neutral-1000 text-white' },
    Facebook: { text: 'f', cls: 'bg-[#1877f2] text-white' },
    Instagram: { text: 'IG', cls: 'bg-[#c13584] text-white' },
    YouTube: { text: 'YT', cls: 'bg-[#ff0000] text-white' },
};

function ChannelMark({ route, platform }: { route: ContactRoute; platform: string }) {
    const mark = route.kind === 'email' ? { text: '@', cls: 'bg-surface-l3 text-fg-primary' } : MARKS[platform] ?? { text: '↗', cls: 'bg-surface-l3 text-fg-secondary' };
    return <span aria-hidden="true" className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl text-[15px] font-bold tracking-tight ${mark.cls}`}>{mark.text}</span>;
}

function KindDot({ kind, className = '' }: { kind: Kind; className?: string }) {
    return <span aria-hidden="true" className={`inline-block h-2 w-2 shrink-0 rounded-full ${KIND_DOT[kind]} ${className}`} />;
}

export function CustomerContacts() {
    const [sp, setSp] = useSearchParams();
    const navigate = useNavigate();
    const navState = readNavState(useLocation().state);
    const [keyword, setKeyword] = useState('');
    const [now, setNow] = useState(() => Date.now());
    const lastViewed = useRef<string | null>(null);
    const query = useQuery({ queryKey: ['brief'], queryFn: api.brief, refetchInterval: 60_000, staleTime: 15_000, refetchOnWindowFocus: true });
    const projectId = sp.get('project');
    useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(timer); }, []);
    // 记下最后看的那条；回到列表时把它滚到视野中间，不让人从头再找一遍
    useEffect(() => { if (projectId) lastViewed.current = projectId; }, [projectId]);
    useLayoutEffect(() => {
        if (!projectId && lastViewed.current) document.getElementById('contact-' + lastViewed.current)?.scrollIntoView({ block: 'center' });
    }, [projectId]);
    const data = query.data;
    if (!data) {
        return (
            <Page eyebrow="客户联系" title="今日推荐">
                {query.error ? <div className="grid justify-items-start gap-3"><ErrorBox error={query.error} /><button type="button" className="btn-secondary" onClick={() => void query.refetch()}>重试</button></div>
                    : <div className="card p-7"><Loading lines={5} /></div>}
            </Page>
        );
    }
    const recent = (a: ContactOpportunity, b: ContactOpportunity) => b.updatedAt.localeCompare(a.updatedAt);
    const byGroup: Record<GroupKey, ContactOpportunity[]> = {
        new: data.items.filter((p) => groupOf(p) === 'new'),
        active: data.items.filter((p) => groupOf(p) === 'active').sort(recent),
        closed: data.items.filter((p) => groupOf(p) === 'closed').sort(recent),
    };
    const listParam = sp.get('list');
    const groupKey: GroupKey = GROUPS.find((g) => g === listParam) ?? (byGroup.new.length || !byGroup.active.length ? 'new' : 'active');
    const kindParam = sp.get('kind');
    const kind = groupKey === 'new' ? KINDS.find((k) => k === kindParam) ?? null : null;
    const term = keyword.trim().toLowerCase();
    const visible = byGroup[groupKey].filter((p) => (!kind || kindOf(p) === kind) && (!term || [p.who, p.region, p.headline, p.context].join(' ').toLowerCase().includes(term)));
    const sections = groupKey === 'new'
        ? KINDS.map((k) => ({ key: k as string, title: KIND_LABEL[k], kind: k as Kind | null, items: visible.filter((p) => kindOf(p) === k) }))
        : GROUP_STAGES[groupKey].map((s) => ({ key: s as string, title: STAGE_LABEL[s], kind: null, items: visible.filter((p) => p.stage === s) }));
    const shown = sections.filter((s) => s.items.length > 0);
    const order = shown.flatMap((s) => s.items.map((p) => p.id));
    const listQuery = { list: groupKey, kind };

    if (projectId) {
        const current = data.items.find((p) => p.id === projectId);
        const back = () => { if (navState) navigate(-1); else setSp(queryString(listQuery), { replace: true }); };
        if (!current) {
            return (
                <Page eyebrow="客户联系" title="这条推荐已不在当前名单里" actions={<button type="button" className="btn-ghost" onClick={back}><ArrowLeft size={16} aria-hidden="true" />返回列表</button>}>
                    <Empty text="它可能已过期、被撤回或由同事接手。" />
                </Page>
            );
        }
        const ids = navState && navState.order.includes(current.id) ? navState.order : order.includes(current.id) ? order : [current.id];
        return <ContactDetail key={current.id} item={current} ids={ids} navState={navState} listQuery={listQuery} now={now} onBack={back}
            stale={Boolean(query.error)} onRetry={() => void query.refetch()} />;
    }

    const href = (id: string) => queryString({ ...listQuery, project: id });
    return (
        <ContactBrief edition={data} now={now} groupKey={groupKey} byGroup={byGroup} kind={kind} sections={shown} visibleCount={visible.length}
            keyword={keyword} setKeyword={setKeyword} href={href} heroState={{ order: byGroup.new.map((p) => p.id) }} rowState={{ order }}
            onGroup={(g) => { setKeyword(''); setSp(queryString({ list: g }), { replace: true }); }}
            onKind={(k) => setSp(queryString({ list: groupKey, kind: k }), { replace: true })}
            stale={Boolean(query.error)} onRetry={() => void query.refetch()} />
    );
}

type BriefSection = { key: string; title: string; kind: Kind | null; items: ContactOpportunity[] };

function ContactBrief({ edition, now, groupKey, byGroup, kind, sections, visibleCount, keyword, setKeyword, href, heroState, rowState, onGroup, onKind, stale, onRetry }: {
    edition: DailyEdition; now: number; groupKey: GroupKey; byGroup: Record<GroupKey, ContactOpportunity[]>; kind: Kind | null; sections: BriefSection[]; visibleCount: number;
    keyword: string; setKeyword: (v: string) => void; href: (id: string) => string; heroState: NavState; rowState: NavState;
    onGroup: (g: GroupKey) => void; onKind: (k: Kind | null) => void; stale: boolean; onRetry: () => void;
}) {
    const items = byGroup[groupKey];
    const numberOf = new Map(items.map((p, i) => [p.id, i + 1]));
    const today = bjDay(now);
    const isToday = (p: ContactOpportunity) => { const d = parseTime(p.collectedAt); return d ? bjDay(d) === today : false; };
    const latest = edition.items.reduce<string>((max, p) => p.collectedAt > max ? p.collectedAt : max, '');
    const kinds = KINDS.map((k) => ({ k, n: items.filter((p) => kindOf(p) === k).length })).filter((x) => x.n > 0);
    const listSection = (groupKey !== 'new' || items.length > HERO_SIZE) && (
        <Section className={groupKey === 'new' ? 'mt-5' : ''} title={groupKey === 'new' ? '全部推荐' : GROUP_LABEL[groupKey]}
            kicker={groupKey === 'new' ? '按建议顺序 · 直接需求在前' : '最近更新在前'}
            aside={items.length > 1 && <label className="relative flex items-center">
                <Search size={15} strokeWidth={1.8} aria-hidden="true" className="pointer-events-none absolute left-2.5 text-fg-quaternary" />
                <input type="search" className="input h-9 w-56 pl-8" value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="搜索联系人和业务" aria-label="搜索联系人和业务" />
            </label>}>
            {items.length === 0 ? <Empty text={GROUP_EMPTY[groupKey]} />
                : visibleCount === 0 ? <Empty text="没有符合条件的项目" hint={<button type="button" className="text-fg-link hover:underline" onClick={() => { setKeyword(''); onKind(null); }}>清除筛选</button>} />
                    : sections.length === 1 || kind ? <ul className="grid gap-x-10 gap-y-2 lg:grid-cols-2">{sections.flatMap((s) => s.items).map((p) => <EntryRow key={p.id} item={p} n={numberOf.get(p.id) ?? 0} href={href(p.id)} fresh={isToday(p)} state={rowState} active={groupKey !== 'new'} />)}</ul>
                        : <div className="grid gap-x-10 gap-y-6 lg:grid-cols-2">
                            {sections.map((s) => (
                                <div key={s.key} className="min-w-0">
                                    <h3 className="mb-1.5 flex items-center gap-2 text-sm font-semibold text-fg-secondary">{s.kind && <KindDot kind={s.kind} />}<span>{s.title}</span><span className="tabular-nums font-normal text-fg-tertiary">{s.items.length}</span><span className="h-px flex-1 bg-border-l1" aria-hidden="true" /></h3>
                                    <ul className="space-y-1">{s.items.map((p) => <EntryRow key={p.id} item={p} n={numberOf.get(p.id) ?? 0} href={href(p.id)} fresh={isToday(p)} state={rowState} active={groupKey !== 'new'} />)}</ul>
                                </div>
                            ))}
                        </div>}
        </Section>
    );
    return (
        <Page eyebrow={'客户联系 · ' + (groupKey === 'new' ? '今日推荐' : GROUP_LABEL[groupKey])}
            title={<>{monthDay(edition.date)}<span className="ml-2 text-fg-tertiary">{weekday(edition.date)}</span></>}
            intro={'从公开讨论里筛出的联系机会' + (latest ? ' · 最新收录于 ' + stamp(latest) : '')}
            actions={<Tabs label="联系进度" value={groupKey} onChange={(v) => onGroup(v as GroupKey)} items={GROUPS.map((g) => ({ value: g, label: GROUP_LABEL[g], count: byGroup[g].length }))} />}>
            {stale && <p className="mb-4 text-sm text-warning" role="alert">刷新失败，当前显示上次加载的内容。<button type="button" className="ml-1 text-fg-link hover:underline" onClick={onRetry}>重试</button></p>}
            {groupKey === 'new' && <section aria-labelledby="contact-hero" className="card rise relative overflow-hidden">
                <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-accent/60 to-transparent" aria-hidden="true" />
                <div className="p-5 sm:p-7">
                    <div className="flex flex-wrap items-center gap-2">
                        <h2 id="contact-hero" className="kicker flex items-center gap-1.5 text-fg-secondary"><Sparkles size={14} className="text-accent" aria-hidden="true" />建议先联系</h2>
                        <span className="text-xs text-fg-quaternary">按建议顺序</span>
                    </div>
                    {items.length ? <ol className="mt-4 space-y-0.5">
                        {items.slice(0, HERO_SIZE).map((p, i) => <HeroRow key={p.id} item={p} n={i + 1} href={href(p.id)} fresh={isToday(p)} state={heroState} />)}
                    </ol> : <p className="mt-4 text-fg-secondary">{GROUP_EMPTY.new}。新的联系机会核验后会出现在这里。</p>}
                </div>
                {items.length > 0 && <div className="flex flex-wrap items-center gap-x-5 gap-y-3 border-t border-border-l1 bg-surface-inset/50 px-5 py-3.5 sm:px-7">
                    <p className="text-sm text-fg-secondary tabular-nums">今天共 <b className="font-semibold text-fg-primary">{items.length}</b> 条推荐{items.some(isToday) && <>，<b className="font-semibold text-fg-primary">{items.filter(isToday).length}</b> 条为今天新收录</>}</p>
                    <ul className="flex flex-wrap gap-1.5" aria-label="按性质筛选">
                        {kinds.map(({ k, n }) => <li key={k}><button type="button" className="chip chip-sm hover:border-border-l3" onClick={() => onKind(k)}><KindDot kind={k} />{KIND_LABEL[k]}<span className="tabular-nums text-fg-tertiary">{n}</span></button></li>)}
                    </ul>
                    <RouteSummary items={items} />
                </div>}
            </section>}
            {groupKey === 'new' && items.length > HERO_SIZE && <div role="group" aria-label="按性质筛选" className="mt-5 flex flex-wrap gap-2">
                {[{ value: null as Kind | null, label: '全部', n: items.length }, ...kinds.map(({ k, n }) => ({ value: k as Kind | null, label: KIND_LABEL[k], n }))].map((it) => (
                    <button key={it.value ?? 'all'} type="button" aria-pressed={kind === it.value} onClick={() => onKind(it.value)}
                        className={`chip transition-colors ${kind === it.value ? 'border-accent bg-accent/10 text-accent' : 'hover:border-border-l3'}`}>
                        {it.label}<span className={`tabular-nums ${kind === it.value ? '' : 'text-fg-tertiary'}`}>{it.n}</span>
                    </button>
                ))}
            </div>}
            {listSection}
        </Page>
    );
}

/** 联系入口的真实构成：没有已核验邮箱时直说，不让人以为漏看了。 */
function RouteSummary({ items }: { items: ContactOpportunity[] }) {
    const reply = items.filter((p) => p.route?.kind === 'reply').length;
    const email = items.filter((p) => p.route?.kind === 'email').length;
    const other = items.filter((p) => p.route && p.route.kind !== 'reply' && p.route.kind !== 'email').length;
    const text = reply === items.length ? '联系入口均为公开原帖回复 · 暂无已核验的商务邮箱'
        : ['商务邮箱 ' + email, '公开回复 ' + reply, other ? '其他入口 ' + other : ''].filter(Boolean).join(' · ');
    return <p className="text-xs text-fg-tertiary sm:ml-auto">{text}</p>;
}

function HeroRow({ item, n, href, fresh, state }: { item: ContactOpportunity; n: number; href: string; fresh: boolean; state: NavState }) {
    const kind = kindOf(item);
    return (
        <li>
            <Link to={href} state={state} className="group -mx-2 flex items-start gap-3 rounded-lg px-2 py-2.5 transition-colors hover:bg-button-ghost-hover">
                <span className="w-6 shrink-0 pt-px text-sm font-medium tabular-nums text-fg-quaternary">{pad2(n)}</span>
                <KindDot kind={kind} className="mt-2" />
                <span className="min-w-0 flex-1">
                    <span className="block text-[15px] leading-relaxed text-fg-primary sm:text-base">{item.headline}{fresh && <span className="ml-2 inline-flex align-middle"><NewBadge /></span>}</span>
                    <span className="mt-0.5 block text-sm text-fg-tertiary">{[item.who, item.region, KIND_LABEL[kind]].filter(Boolean).join(' · ')}</span>
                </span>
                <ChevronRight size={16} aria-hidden="true" className="mt-1 shrink-0 text-fg-quaternary transition-colors group-hover:text-fg-primary" />
            </Link>
        </li>
    );
}

function EntryRow({ item, n, href, fresh, state, active }: { item: ContactOpportunity; n: number; href: string; fresh: boolean; state: NavState; active: boolean }) {
    const platform = item.route ? routeInfo(item.route).platform : '';
    return (
        <li id={'contact-' + item.id} className="min-w-0 scroll-mt-24">
            <Link to={href} state={state} className="group -mx-2 flex gap-3 rounded-lg px-2 py-2.5 transition-colors hover:bg-button-ghost-hover">
                <span className="w-6 shrink-0 pt-px text-sm tabular-nums text-fg-quaternary">{pad2(n)}</span>
                <span className="min-w-0 flex-1">
                    <span className="block font-medium leading-snug text-fg-primary group-hover:underline">{item.headline}</span>
                    <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-tertiary">
                        {platform && <span className="rounded bg-surface-l2 px-1.5 py-0.5 text-[11px]">{platform}</span>}
                        <span className="min-w-0">{item.who}</span>
                        <span className="tabular-nums text-fg-quaternary">{active ? dayOf(item.updatedAt) + ' 更新' : dayOf(item.postedAt ?? item.collectedAt) + (item.postedAt ? ' 发布' : ' 收录')}</span>
                        {fresh && !active && <NewBadge />}
                    </span>
                    <span className="mt-1 block text-sm text-fg-tertiary line-clamp-2">{item.context}</span>
                </span>
            </Link>
        </li>
    );
}

function ContactDetail({ item, ids, navState, listQuery, now, onBack, stale, onRetry }: {
    item: ContactOpportunity; ids: string[]; navState: NavState; listQuery: Record<string, string | null>; now: number; onBack: () => void; stale: boolean; onRetry: () => void;
}) {
    const { can } = useAuth();
    const qc = useQueryClient();
    const [pending, setPending] = useState<Move | null>(null);
    const [notice, setNotice] = useState<{ text: string; undo?: Move } | null>(null);
    const mutation = useMutation({
        mutationFn: ({ item: target, next }: Move) => api.progress(target.id, target.revision, next),
        onSuccess: (result, { item: target }) => {
            const updated = { ...target, ...result, updatedAt: new Date().toISOString() };
            qc.setQueryData<DailyEdition>(['brief'], (old) => old && { ...old, items: old.items.map((r) => r.id === target.id ? updated : r) });
            setNotice({ text: '已记录：' + STAGE_LABEL[result.stage], undo: result.next.includes(target.stage) ? { item: updated, next: target.stage } : undefined });
            setPending(null);
        },
        onError: () => setPending(null),
        onSettled: () => qc.invalidateQueries({ queryKey: ['brief'] }),
    });
    useLayoutEffect(() => { window.scrollTo({ top: 0 }); }, [item.id]);
    useEffect(() => {
        if (!notice) return;
        const timer = window.setTimeout(() => setNotice(null), 8000);
        return () => window.clearTimeout(timer);
    }, [notice]);
    const kind = kindOf(item);
    const closed = groupOf(item) === 'closed';
    const index = ids.indexOf(item.id);
    const step = (id: string | undefined) => id ? queryString({ ...listQuery, project: id }) : '';
    const prev = step(ids[index - 1]);
    const next = step(ids[index + 1]);
    return (
        <Page
            eyebrow={<span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1"><KindDot kind={kind} />{closed ? STAGE_LABEL[item.stage] : KIND_PRIORITY[kind]}<span aria-hidden="true" className="text-fg-quaternary">·</span>{KIND_LABEL[kind]}{item.region && <><span aria-hidden="true" className="text-fg-quaternary">·</span>{item.region}</>}</span>}
            title={item.headline}
            intro={item.who}
            actions={<>
                <button type="button" className="btn-ghost" onClick={onBack}><ArrowLeft size={16} aria-hidden="true" />返回列表</button>
                {ids.length > 1 && <Pager prev={prev} next={next} index={index} total={ids.length} label="切换联系人" state={navState} />}
            </>}>
            {stale && <p className="mb-4 text-sm text-warning" role="alert">刷新失败，当前显示上次加载的内容。<button type="button" className="ml-1 text-fg-link hover:underline" onClick={onRetry}>重试</button></p>}
            <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22.5rem]">
                <WhyCard item={item} kind={kind} closed={closed} />
                <aside className="min-w-0 self-start lg:col-start-2 lg:row-span-2 lg:row-start-1" aria-label="下一步行动">
                    <ActionCard item={item} now={now} write={can('lead_write') && item.mine} pending={mutation.isPending} onMove={setPending}
                        notice={notice} onUndo={(m) => { setNotice(null); mutation.mutate(m); }} error={mutation.error} onDismissError={mutation.reset} />
                </aside>
                <div className="min-w-0 space-y-5 lg:col-start-1">
                    <Proof item={item} admin={can('admin')} />
                </div>
            </div>
            {pending && <Modal title={changeText(pending)} onClose={() => setPending(null)}>
                <p className="font-semibold">{pending.item.who}</p>
                <p className="mt-1 text-sm text-fg-secondary">{pending.item.headline}</p>
                <p className="mt-3 text-sm">{pending.next === 'contacted' && pending.item.stage === 'new' ? '请在实际联系对方后再确认。这里只记录进度，不会发送消息。' : '将这项工作的进度更新为「' + STAGE_LABEL[pending.next] + '」？'}</p>
                <div className="mt-6 flex justify-end gap-2">
                    <button type="button" className="btn-ghost" onClick={() => setPending(null)}>取消</button>
                    <button type="button" className="btn-filled" disabled={mutation.isPending} onClick={() => mutation.mutate(pending)}>{mutation.isPending ? '记录中…' : '确认记录'}</button>
                </div>
            </Modal>}
        </Page>
    );
}

function WhyCard({ item, kind, closed }: { item: ContactOpportunity; kind: Kind; closed: boolean }) {
    const angle = KIND_ANGLE[kind];
    return (
        <section aria-labelledby="contact-why" className="card rise relative min-w-0 overflow-hidden lg:col-start-1">
            <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-accent/60 to-transparent" aria-hidden="true" />
            <div className="p-5 sm:p-7">
                <h2 id="contact-why" className="kicker flex items-center gap-1.5 text-fg-secondary"><Sparkles size={14} className="text-accent" aria-hidden="true" />为什么值得联系</h2>
                <p className="mt-3 text-[15px] leading-relaxed text-fg-primary sm:text-base">{item.context}</p>
                {!item.direct && item.hypothesis && <div className="mt-4">
                    <p className="kicker">合作思路</p>
                    <p className="mt-1 text-[15px] leading-relaxed text-fg-secondary">{item.hypothesis}</p>
                </div>}
                {!closed && item.angle && <div className="mt-5 rounded-xl border border-border-l1 bg-surface-inset/60 px-4 py-3.5">
                    <p className="kicker text-fg-secondary">{angle.label}</p>
                    <p className="mt-1.5 text-base font-medium leading-relaxed">{item.angle}</p>
                    <p className="mt-1 text-sm text-fg-tertiary">{angle.hint}</p>
                </div>}
            </div>
            <p className="flex flex-wrap gap-x-4 gap-y-1 border-t border-border-l1 bg-surface-inset/50 px-5 py-3 text-xs text-fg-tertiary tabular-nums sm:px-7">
                {item.postedAt && <span>原帖发布于 {stamp(item.postedAt)}</span>}
                <span>Radar 收录于 {stamp(item.collectedAt)}</span>
                {item.stage !== 'new' && <span>{STAGE_LABEL[item.stage]} · {stamp(item.updatedAt)} 更新</span>}
            </p>
        </section>
    );
}

function Proof({ item, admin }: { item: ContactOpportunity; admin: boolean }) {
    const query = useQuery({ queryKey: ['radar-proof', item.id, item.revision], queryFn: () => api.proof(item.id), staleTime: 60_000 });
    const data = query.data;
    // 同一条原文的几句话放在一起，出处只写一次
    const sources = new Map<string, ContactProof[]>();
    for (const proof of data?.evidence ?? []) sources.set(proof.url, [...(sources.get(proof.url) ?? []), proof]);
    let n = 0;
    return <>
        <Section title="判断依据" kicker={data ? '公开原文 · ' + data.evidence.length + ' 条' : '公开原文'}
            aside={data?.verifiedAt && <span className="text-xs text-fg-tertiary tabular-nums">入口核验于 {stamp(data.verifiedAt)}</span>}>
            {query.isLoading && <Loading lines={4} />}
            {query.error && <ErrorBox error={query.error} />}
            {data && (sources.size ? <div className="space-y-6">
                {[...sources].map(([url, facts]) => (
                    <div key={url}>
                        <ol className="space-y-4">
                            {facts.map((proof, i) => {
                                n += 1;
                                return <li key={i} className="flex gap-3">
                                    <span className="w-6 shrink-0 pt-px text-sm font-medium tabular-nums text-fg-quaternary">{pad2(n)}</span>
                                    <div className="min-w-0 flex-1">
                                        <p className="font-medium leading-snug">{proof.fact}</p>
                                        <blockquote dir="auto" className="mt-2 border-l-2 border-border-l3 pl-3 text-[15px] leading-relaxed text-fg-secondary">{proof.quote}</blockquote>
                                    </div>
                                </li>;
                            })}
                        </ol>
                        <p className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 pl-9 text-xs text-fg-tertiary tabular-nums">
                            <span>{platformOf(url)} 原文</span>
                            <span>{facts[0].publishedAt ? '发布于 ' + stamp(facts[0].publishedAt) : '收录于 ' + stamp(facts[0].fetchedAt)}</span>
                            {safeHttpUrl(url) !== '#' && <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-fg-link hover:underline">查看原文<ArrowUpRight size={13} aria-hidden="true" /></a>}
                        </p>
                    </div>
                ))}
            </div> : <p className="text-sm text-fg-tertiary">暂无可展示的公开原文。</p>)}
            {data && (data.experiment || data.exit) && <div className="mt-6 grid gap-4 border-t border-border-l1 pt-5 sm:grid-cols-2">
                {data.experiment && <div><p className="kicker">怎样验证合作假设</p><p className="mt-1.5 text-[15px] leading-relaxed">{data.experiment}</p></div>}
                {data.exit && <div><p className="kicker">停止条件</p><p className="mt-1.5 text-[15px] leading-relaxed">{data.exit}</p></div>}
            </div>}
            {admin && data && <p className="mt-6 text-xs text-fg-tertiary">管理员 · <a className="text-fg-link hover:underline" download={'radar-' + item.id + '.json'} href={'/api/brief/contacts/' + encodeURIComponent(item.id) + '/trace'}>下载完整核查记录</a></p>}
        </Section>
        {data && data.history.length > 0 && <Section title="跟进记录" kicker="成员手动记录的进度">
            <ol className="space-y-2">
                {data.history.map((h, i) => <li key={i} className="flex gap-3 text-sm"><span className="w-28 shrink-0 tabular-nums text-fg-tertiary">{stamp(h.at)}</span><span>{STAGE_LABEL[h.stage]}</span></li>)}
            </ol>
        </Section>}
    </>;
}

function Step({ n, title, aside, children }: { n: number; title: string; aside?: ReactNode; children: ReactNode }) {
    return (
        <li className="py-5 first:pt-4 last:pb-0">
            <div className="flex min-h-7 items-center justify-between gap-3">
                <h3 className="flex items-center gap-2 text-sm font-semibold"><span className="tabular-nums text-fg-quaternary">{pad2(n)}</span>{title}</h3>
                {aside}
            </div>
            {children}
        </li>
    );
}

function ActionCard({ item, now, write, pending, onMove, notice, onUndo, error, onDismissError }: {
    item: ContactOpportunity; now: number; write: boolean; pending: boolean; onMove: (m: Move) => void;
    notice: { text: string; undo?: Move } | null; onUndo: (m: Move) => void; error: Error | null; onDismissError: () => void;
}) {
    const hid = useId();
    const closed = groupOf(item) === 'closed';
    const expired = Date.parse(item.expiresAt) <= now;
    const usable = routeUsable(item, now);
    const route = usable ? item.route : null;
    const info = route ? routeInfo(route) : null;
    const days = Math.max(0, Math.ceil((Date.parse(item.expiresAt) - now) / 86400_000));
    const state = closed ? '已结束 · 只读' : !item.mine ? '同事跟进中 · 只读' : expired ? '入口已过期' : route ? (route.kind === 'reply' ? '公开回复可用' : '入口可用') : '暂无可用入口';
    const empty = closed ? '跟进已结束，联系入口与草稿不再提供。' : !item.mine ? '已有团队成员跟进该项目，这里只显示共享的判断信息。' : expired ? '公开联系入口已过期，等待下一次核验。' : '当前没有可用的公开联系入口。';
    const showDraft = Boolean(route && item.opening);
    const steps: ReactNode[] = [];
    steps.push(<Step key="route" n={steps.length + 1} title="公开触达渠道">
        {route && info ? <>
            <div className="mt-3 flex items-center gap-3">
                <ChannelMark route={route} platform={info.platform} />
                <div className="min-w-0">
                    <p className="truncate font-medium">{info.channel}</p>
                    <p className="truncate text-sm text-fg-tertiary">{route.kind === 'email' ? info.email : info.host}</p>
                </div>
            </div>
            <dl className="mt-4 grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
                <dt className="text-fg-tertiary">联系对象</dt><dd>{item.who}</dd>
                <dt className="text-fg-tertiary">联系方式</dt><dd>{CONTACT_LABEL[route.kind]}</dd>
                {route.kind === 'email' && <><dt className="text-fg-tertiary">邮箱</dt><dd className="break-all">{info.email}</dd></>}
                {route.kind === 'reply' && <><dt className="text-fg-tertiary">商务邮箱 / 电话</dt><dd className="text-fg-secondary">暂无可用</dd></>}
                <dt className="text-fg-tertiary">入口核验</dt><dd className="tabular-nums">{stamp(route.verifiedAt)}</dd>
                <dt className="text-fg-tertiary">有效期至</dt><dd className="tabular-nums">{fullDay(item.expiresAt)}<span className={`ml-1.5 ${days <= 3 ? 'text-warning' : 'text-fg-tertiary'}`}>剩 {days} 天</span></dd>
            </dl>
            <a className="btn-filled mt-4 w-full" href={route.url} target={route.kind === 'email' ? undefined : '_blank'} rel="noopener noreferrer">
                {CONTACT_LABEL[route.kind]}<ArrowUpRight size={16} aria-hidden="true" />
            </a>
        </> : <p className="mt-2 text-sm text-fg-secondary">{empty}</p>}
    </Step>);
    if (showDraft) steps.push(<DraftStep key="draft" n={steps.length + 1} item={item} />);
    if (write && item.next.length > 0) {
        const buttons = item.stage === 'new' || closed;
        steps.push(<Step key="progress" n={steps.length + 1} title="记录跟进">
            {buttons ? <div className="mt-3 flex flex-wrap gap-2">
                {item.next.map((next) => <button type="button" key={next} className={next === 'skipped' ? 'btn-ghost' : 'btn-secondary'} disabled={pending} onClick={() => onMove({ item, next })}>{changeText({ item, next })}</button>)}
            </div> : <label className="mt-3 flex items-center gap-3 text-sm text-fg-tertiary">
                <span className="shrink-0">当前：{STAGE_LABEL[item.stage]}</span>
                <select className="input h-9" aria-label="更新跟进进度" value="" disabled={pending} onChange={(e) => { const next = item.next.find((v) => v === e.target.value); if (next) onMove({ item, next }); }}>
                    <option value="" disabled>更新进度</option>
                    {item.next.map((next) => <option key={next} value={next}>{changeText({ item, next })}</option>)}
                </select>
            </label>}
        </Step>);
    }
    return (
        <section aria-labelledby={hid} className="card rise p-5 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 id={hid} className="text-lg font-semibold tracking-tight">下一步行动</h2>
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-fg-secondary"><span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${route ? 'bg-success' : 'bg-neutral-300'}`} />{state}</span>
            </div>
            <ol className="divide-y divide-border-l1">{steps}</ol>
            {notice && <p role="status" className="mt-5 flex flex-wrap items-center gap-x-2 rounded-xl bg-surface-inset px-3.5 py-2.5 text-sm">{notice.text}
                {notice.undo && <button type="button" className="text-fg-link hover:underline" disabled={pending} onClick={() => onUndo(notice.undo!)}>撤销</button>}
            </p>}
            {error && <p role="alert" className="mt-5 text-sm text-danger">更新失败：{error.message}<button type="button" className="ml-2 text-fg-link hover:underline" onClick={onDismissError}>关闭</button></p>}
        </section>
    );
}

function DraftStep({ n, item }: { n: number; item: ContactOpportunity }) {
    const [lang, setLang] = useState<'original' | 'zh'>('original');
    const [copy, setCopy] = useState<'idle' | 'done' | 'failed'>('idle');
    const textRef = useRef<HTMLSpanElement>(null);
    const timer = useRef<number | undefined>(undefined);
    const token = useRef(0);
    useEffect(() => () => window.clearTimeout(timer.current), []);
    const zh = lang === 'zh';
    const text = zh ? item.openingZh : item.opening;
    function switchLang(value: 'original' | 'zh') {
        token.current += 1;
        window.clearTimeout(timer.current);
        setCopy('idle');
        setLang(value);
    }
    async function handleCopy() {
        if (Date.parse(item.expiresAt) <= Date.now()) return;
        window.clearTimeout(timer.current);
        const mine = ++token.current;
        let ok = false;
        try {
            await navigator.clipboard.writeText(text);
            ok = true;
        } catch {
            ok = fallbackCopy(text);
        }
        if (mine !== token.current) return;
        if (ok) {
            setCopy('done');
            timer.current = window.setTimeout(() => setCopy('idle'), 2000);
        } else {
            selectText(textRef);
            setCopy('failed');
            timer.current = window.setTimeout(() => setCopy('idle'), 5000);
        }
    }
    const cue = copy === 'done' ? (zh ? '已复制中文释义' : '已复制原文') : copy === 'failed' ? '复制失败，已选中文本，请手动复制' : '点击卡片复制' + (zh ? '中文释义' : '原文');
    return (
        <Step n={n} title="回复草稿" aside={item.opening !== item.openingZh && <div role="group" aria-label="草稿语言" className="inline-flex rounded-lg bg-button-secondary p-0.5">
            {(['original', 'zh'] as const).map((value) => <button key={value} type="button" aria-pressed={lang === value} onClick={() => switchLang(value)}
                className={`h-7 rounded-md px-2.5 text-xs font-medium transition-colors ${lang === value ? 'bg-surface-elevated text-fg-primary shadow-sm' : 'text-fg-secondary hover:text-fg-primary'}`}>{value === 'zh' ? '中文' : '原文'}</button>)}
        </div>}>
            <button type="button" onClick={handleCopy} aria-label={(zh ? '复制回复草稿中文释义' : '复制回复草稿原文') + (copy === 'done' ? '，已复制' : '')}
                className={`group mt-3 block w-full rounded-xl border p-4 text-left transition-[border-color,background-color,transform] duration-200 active:scale-[0.99] ${copy === 'done' ? 'border-border-l3 bg-surface-l2' : 'border-border-l2 bg-surface-inset/50 hover:border-border-l3 hover:bg-surface-inset'}`}>
                <span ref={textRef} dir="auto" lang={zh ? 'zh-CN' : undefined} className="block whitespace-pre-wrap text-[15px] leading-relaxed text-fg-primary">{text}</span>
                <span className={`mt-3 flex items-center gap-1.5 text-xs font-medium ${copy === 'failed' ? 'text-danger' : copy === 'done' ? 'text-fg-primary' : 'text-fg-tertiary group-hover:text-fg-secondary'}`}>
                    {copy === 'done' ? <Check size={14} strokeWidth={2} className="text-success" aria-hidden="true" /> : <Copy size={14} strokeWidth={1.8} aria-hidden="true" />}{cue}
                </span>
            </button>
            <span className="sr-only" role="status" aria-live="polite">{copy === 'done' ? '已复制回复草稿' : copy === 'failed' ? '复制失败，已选中文本，请手动复制' : ''}</span>
        </Step>
    );
}

function fallbackCopy(text: string): boolean {
    try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        return ok;
    } catch {
        return false;
    }
}

function selectText(ref: RefObject<HTMLSpanElement | null>) {
    const el = ref.current;
    if (!el) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
}
