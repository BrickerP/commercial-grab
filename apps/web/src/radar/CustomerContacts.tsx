import { CONTACT_LABEL, REQUEST_STRENGTH_LABEL, STAGE_LABEL, type ContactExplanation, type ContactOpportunity, type ContactProof, type ContactRoute, type OutreachStage } from '@medo-radar/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, Check, Copy, Search } from 'kubai-icons-react/line';
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Modal } from '../components/ui';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { actionLabel } from '../lib/format';

const BJ = 'Asia/Shanghai';
const pad2 = (value: string) => String(value).padStart(2, '0');

function stamp(iso: string | null | undefined): string {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const parts = new Intl.DateTimeFormat('zh-CN', { timeZone: BJ, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d);
    const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
    return p.month + '月' + p.day + '日 ' + pad2(p.hour) + ':' + p.minute;
}

function dateOnly(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('zh-CN', { timeZone: BJ, year: 'numeric', month: 'long', day: 'numeric' }).format(d);
}

function hostOf(url: string): string {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function platformLabel(url: string): string {
    const h = hostOf(url);
    if (h.includes('linkedin.')) return 'LinkedIn';
    if (h.includes('reddit.')) return 'Reddit';
    if (h === 'x.com' || h.includes('twitter.')) return 'X';
    if (h.includes('facebook.')) return 'Facebook';
    if (h.includes('instagram.')) return 'Instagram';
    if (h.includes('youtube.')) return 'YouTube';
    return h || '公开网页';
}

function routeDetails(route: ContactRoute) {
    const linkHost = hostOf(route.url);
    const sourceHost = hostOf(route.source);
    const email = route.kind === 'email' ? decodeURIComponent(route.url.replace(/^mailto:/i, '').split('?')[0]) : '';
    const platform = platformLabel(route.url.startsWith('mailto:') ? route.source : route.url);
    const channel = route.kind === 'email' ? '商务邮箱'
        : route.kind === 'reply' ? platform + ' 公开原帖'
            : route.kind === 'form' ? '合作表单'
                : route.kind === 'account' ? '企业公开账号' : '项目原帖';
    return { email, platform, channel, host: linkHost || sourceHost || platform };
}

function strengthOf(item: ContactOpportunity) {
    const key = item.direct ? item.requestStrength ?? 'explicit' : null;
    return { key, label: key ? REQUEST_STRENGTH_LABEL[key] : '合作假设' };
}

function routeUsable(item: ContactOpportunity, now: number): boolean {
    const closed = item.stage === 'won' || item.stage === 'skipped';
    return !closed && item.mine && Boolean(item.route) && Date.parse(item.expiresAt) > now;
}

function angleCopy(key: string | null) {
    if (key === 'explicit') return { label: '建议切入点', hint: '先用一个具体问题核实现状，不急着证明产品。' };
    if (key === 'pain') return { label: '先确认的问题', hint: '原文是体验或痛点反馈：先判断是否值得联系，再决定投入。' };
    if (key === 'exploratory') return { label: '先观察，不急着推进', hint: '原文未明确发出请求：先观察需求是否成熟，不把它当作确定商机。' };
    return { label: '合作假设 · 先验证', hint: '这是需要先向对方确认的合作思路，还不是已经确定的需求。' };
}

function ProofDetails({ item }: { item: ContactOpportunity }) {
    const [open, setOpen] = useState(false);
    const query = useQuery({ queryKey: ['radar-proof', item.id, item.revision], queryFn: () => api.proof(item.id), enabled: open, staleTime: 15_000 });
    const data: ContactExplanation | undefined = query.data;
    return (
        <details className="rw-evidence" onToggle={(e) => setOpen(e.currentTarget.open)}>
            <summary>
                <span className="rw-evidence-title"><span className="rw-evidence-caret" aria-hidden="true">›</span>判断依据{data ? ' · ' + data.evidence.length + ' 条公开原文' : ''}</span>
                <small>默认收起 · 点击核对</small>
            </summary>
            {open && <div className="rw-evidence-body">
                {query.isLoading && <div className="rw-loading-lines" aria-label="正在读取判断依据"><i /><i /><i /></div>}
                {query.error && <p className="rw-inline-error" role="alert">判断依据暂时无法读取：{String((query.error as Error).message ?? query.error)}</p>}
                {data && <ol className="rw-evidence-list">
                    {data.evidence.map((proof: ContactProof, i: number) => (
                        <li key={i} className="rw-evidence-item">
                            <p className="rw-evidence-fact">{proof.fact}</p>
                            <blockquote dir="auto">{proof.quote}</blockquote>
                            <div className="rw-evidence-meta">
                                <span>{platformLabel(proof.url)} 公开原文 {pad2(String(i + 1))}</span>
                                <span>{proof.publishedAt ? '发布于 ' + stamp(proof.publishedAt) : '收录于 ' + stamp(proof.fetchedAt)}</span>
                            </div>
                        </li>
                    ))}
                </ol>}
                {data && (data.experiment || data.exit) && <div className="rw-proof-plan">
                    {data.experiment && <p><strong>怎样验证合作假设</strong>{data.experiment}</p>}
                    {data.exit && <p><strong>停止条件</strong>{data.exit}</p>}
                </div>}
            </div>}
        </details>
    );
}

function ContactCard({ item, now }: { item: ContactOpportunity; now: number }) {
    const ended = item.stage === 'won' || item.stage === 'skipped';
    const expired = Date.parse(item.expiresAt) <= now;
    const usable = routeUsable(item, now);
    const route = usable ? item.route : null;
    const info = route ? routeDetails(route) : null;
    const remainingDays = Math.max(0, Math.ceil((Date.parse(item.expiresAt) - now) / 86400_000));
    const stateText = ended ? '已结束 · 只读' : !item.mine ? '同事跟进中 · 只读' : expired ? '入口已过期' : route ? (route.kind === 'reply' ? '公开回复可用' : '入口可用') : '暂无可用入口';
    const emptyText = ended ? '跟进已结束，联系入口与草稿不再提供，可在下方恢复到先前阶段。' : !item.mine ? '已有团队成员跟进该项目，这里仅显示已共享的判断信息。' : expired ? '公开联系入口已过期，请等待下一次核验。' : '当前没有可用的公开联系入口。';
    return (
        <section className="rw-contact-card" aria-label="公开触达渠道">
            <div className="rw-contact-head">
                <p className="rw-eyebrow">公开触达渠道</p>
                <span className={'rw-contact-state' + (route ? ' is-live' : ' is-off')}><i aria-hidden="true" />{stateText}</span>
            </div>
            <h2 className="rw-contact-name">{item.who}</h2>
            {item.region && <p className="rw-contact-region">{item.region}</p>}
            {route && info ? <>
                <div className="rw-channel">
                    <span className="rw-channel-mark" aria-hidden="true">{route.kind === 'email' ? '@' : info.platform === 'LinkedIn' ? 'in' : info.platform === 'Reddit' ? 'r/' : '↗'}</span>
                    <span className="rw-channel-copy"><strong>{info.channel}</strong><small>{route.kind === 'email' ? info.email : info.platform + ' · ' + info.host}</small></span>
                </div>
                <dl className="rw-contact-facts">
                    {route.kind === 'email' && <div><dt>邮箱</dt><dd>{info.email}</dd></div>}
                    <div><dt>联系入口</dt><dd>{CONTACT_LABEL[route.kind]}</dd></div>
                    {route.kind === 'reply' && <div><dt>商务邮箱 / 电话</dt><dd>暂无可用</dd></div>}
                    <div><dt>入口核验</dt><dd>{stamp(route.verifiedAt)}</dd></div>
                    {item.postedAt && <div><dt>原帖发布</dt><dd>{dateOnly(item.postedAt)}</dd></div>}
                    <div><dt>有效期至</dt><dd>{dateOnly(item.expiresAt)}<span className="rw-remain">剩 {remainingDays} 天</span></dd></div>
                </dl>
                <a className="rw-contact-link" href={route.url} target={route.kind === 'email' ? undefined : '_blank'} rel="noreferrer">
                    {CONTACT_LABEL[route.kind]}<ArrowUpRight size={16} strokeWidth={1.9} aria-hidden="true" />
                </a>
            </> : <p className="rw-contact-empty">{emptyText}</p>}
        </section>
    );
}

function DraftCard({ item }: { item: ContactOpportunity }) {
    const [lang, setLang] = useState<'original' | 'zh'>('original');
    const [copy, setCopy] = useState<'idle' | 'done' | 'failed'>('idle');
    const [ripple, setRipple] = useState<{ x: number; y: number; key: number } | null>(null);
    const timer = useRef<number | undefined>(undefined);
    const requestToken = useRef(0);
    const draftRef = useRef<HTMLSpanElement>(null);
    useEffect(() => () => window.clearTimeout(timer.current), []);
    useEffect(() => { requestToken.current += 1; setCopy('idle'); }, [lang]);
    const text = lang === 'zh' ? item.openingZh : item.opening;
    const isZh = lang === 'zh';
    async function handleCopy(e: ReactMouseEvent<HTMLButtonElement>) {
        window.clearTimeout(timer.current);
        const rect = e.currentTarget.getBoundingClientRect();
        const x = e.clientX > 0 && e.clientY > 0 ? e.clientX - rect.left : rect.width / 2;
        const y = e.clientX > 0 && e.clientY > 0 ? e.clientY - rect.top : rect.height * 0.58;
        if (Date.parse(item.expiresAt) <= Date.now()) return;
        setRipple({ x, y, key: Date.now() });
        const token = ++requestToken.current;
        let ok = false;
        try {
            await navigator.clipboard.writeText(text);
            ok = true;
        } catch {
            try {
                const area = document.createElement('textarea');
                area.value = text; area.setAttribute('readonly', ''); area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
                document.body.appendChild(area); area.select(); ok = document.execCommand('copy'); area.remove();
            } catch { ok = false; }
        }
        if (token !== requestToken.current) return;
        window.clearTimeout(timer.current);
        if (ok) {
            setCopy('done');
            timer.current = window.setTimeout(() => setCopy('idle'), 2200);
        } else {
            const el = draftRef.current;
            if (el) {
                const range = document.createRange(); range.selectNodeContents(el);
                const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
            }
            setCopy('failed');
            timer.current = window.setTimeout(() => setCopy('idle'), 5000);
        }
    }
    const cue = copy === 'done' ? (isZh ? '已复制中文释义' : '已复制原文') : copy === 'failed' ? '请手动复制已选中文本' : '点击卡片复制' + (isZh ? '中文' : '原文');
    return (
        <div className="rw-draft">
            <div className="rw-draft-tools">
                <p className="rw-draft-label">回复草稿<span>Radar 生成</span></p>
                {item.opening !== item.openingZh && <div className="rw-lang" role="group" aria-label="草稿语言">
                    <button type="button" aria-pressed={!isZh} onClick={() => setLang('original')}>原文</button>
                    <button type="button" aria-pressed={isZh} onClick={() => setLang('zh')}>中文</button>
                </div>}
            </div>
            <button type="button" className={'rw-paper rw-copy-surface' + (copy === 'done' ? ' is-copied' : copy === 'failed' ? ' is-copy-failed' : '')}
                onClick={handleCopy} aria-label={(isZh ? '复制回复草稿中文释义' : '复制回复草稿原文') + (copy === 'done' ? '，已复制' : '')}>
                <span className="rw-paper-bar"><strong>{isZh ? '中文释义' : 'Radar 回复草稿'}</strong><span className="rw-draft-kind">{item.route ? CONTACT_LABEL[item.route.kind] : '只读'}</span></span>
                <span className="rw-copy-ripple-layer" aria-hidden="true">{ripple && <span key={ripple.key} className="rw-copy-ripple" style={{ left: ripple.x, top: ripple.y }} />}</span>
                <span className="rw-copy-sheen" aria-hidden="true" />
                <span className="rw-paper-body">
                    <span ref={draftRef} className="rw-draft-text" lang={isZh ? 'zh-CN' : 'en'} dir="auto">{text}</span>
                    <span className="rw-copy-cue" aria-hidden="true">
                        <span className="rw-cue-icon rw-cue-idle"><Copy size={15} strokeWidth={1.8} /></span>
                        <span className="rw-cue-icon rw-cue-done"><Check size={15} strokeWidth={2} /></span>
                        <span className="rw-copy-cue-label">{cue}</span>
                    </span>
                </span>
            </button>
            <span className="rw-sr" role="status" aria-live="polite">{copy === 'done' ? '已复制回复草稿' : copy === 'failed' ? '复制失败，已选中文本，请手动复制' : ''}</span>
        </div>
    );
}

type Group = { value: 'new' | 'active' | 'closed'; label: string; items: ContactOpportunity[] };
type Move = { item: ContactOpportunity; next: OutreachStage };
const changeText = (m: Move) => m.item.stage === 'new' && m.next === 'contacted' ? '确认已联系' : actionLabel(m.item.stage, m.next);
const stateOf = (item: ContactOpportunity) => item.stage === 'new' ? 'new' : item.stage === 'won' || item.stage === 'skipped' ? 'closed' : 'active';

export function CustomerContacts() {
    const { can } = useAuth();
    const qc = useQueryClient();
    const [sp, setSp] = useSearchParams();
    const [keyword, setKeyword] = useState('');
    const [pendingMove, setPendingMove] = useState<Move | null>(null);
    const [notice, setNotice] = useState('');
    const [now, setNow] = useState(() => Date.now());
    const query = useQuery({ queryKey: ['brief'], queryFn: api.brief, refetchInterval: 60_000, staleTime: 15_000, refetchOnWindowFocus: true });
    const mutation = useMutation({
        mutationFn: ({ item, next }: Move) => api.progress(item.id, item.revision, next),
        onSuccess: (result, { item }) => { setPendingMove(null); setNotice(item.who + ' · ' + STAGE_LABEL[result.stage]); void qc.invalidateQueries({ queryKey: ['brief'] }); },
        onError: () => setPendingMove(null),
    });
    useEffect(() => { if (!notice) return; const timer = window.setTimeout(() => setNotice(''), 7000); return () => window.clearTimeout(timer); }, [notice]);
    useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 5000); return () => window.clearInterval(timer); }, []);
    const data = query.data;
    if (!data) return <div className="rw-sales-state">{query.error ? <div className="rw-error" role="alert">日报读取失败：{String((query.error as Error).message ?? query.error)}<button type="button" onClick={() => void query.refetch()}>重试</button></div> : <div className="rw-loading-lines" aria-label="正在加载今日推荐"><i /><i /><i /><i /></div>}</div>;
    const fresh = data.items.filter((p) => stateOf(p) === 'new');
    const recent = (a: ContactOpportunity, b: ContactOpportunity) => b.updatedAt.localeCompare(a.updatedAt);
    const active = data.items.filter((p) => stateOf(p) === 'active').sort(recent);
    const closed = data.items.filter((p) => stateOf(p) === 'closed').sort(recent);
    const groups: Group[] = [
        { value: 'new', label: '推荐联系', items: fresh },
        { value: 'active', label: '跟进中', items: active },
        { value: 'closed', label: '已处理', items: closed },
    ];
    const group = groups.find((g) => g.value === sp.get('list')) ?? (fresh.length || !active.length ? groups[0] : groups[1]);
    const term = keyword.trim().toLowerCase();
    const items = group.items.filter((r) => !term || [r.who, r.region, r.headline, r.context].join(' ').toLowerCase().includes(term));
    const current = items.find((p) => p.id === sp.get('project')) ?? items[0];
    const index = items.indexOf(current);
    const firstNonexplicit = items.findIndex((x) => !x.direct || (x.requestStrength && x.requestStrength !== 'explicit'));
    function openGroup(value: string, item?: ContactOpportunity) {
        const next = new URLSearchParams({ list: value });
        if (item) next.set('project', item.id);
        if (group.value !== value) setKeyword('');
        setSp(next, { replace: true });
    }
    function select(item: ContactOpportunity) {
        openGroup(group.value, item);
        if (window.matchMedia('(max-width: 760px)').matches) window.setTimeout(() => document.getElementById('rw-action')?.scrollIntoView({ block: 'start' }), 60);
    }
    const strength = current ? strengthOf(current) : null;
    const angle = current ? angleCopy(strength?.key ?? null) : null;
    const write = Boolean(current && can('lead_write') && current.mine);
    const isNew = current?.stage === 'new';
    const isClosed = current ? stateOf(current) === 'closed' : false;
    const draftUsable = Boolean(current && !isClosed && current.opening && routeUsable(current, now));
    const currentGroupItems = items;
    return <>
        <div className="rw-sales">
            <aside className="rw-queue-pane" aria-label="今日建议">
                <div className="rw-queue-head">
                    <p className="rw-eyebrow">今日建议</p>
                    <h1>今天先看</h1>
                    <p className="rw-queue-sub">{term ? '找到 ' + items.length + ' 条相关推荐' : '共 ' + group.items.length + ' 条 · 按建议顺序排列'}</p>
                    <div className="rw-stage-tabs" role="group" aria-label="联系进度">
                        {groups.map((g) => <button type="button" key={g.value} aria-pressed={group.value === g.value} onClick={() => openGroup(g.value)}>
                            {g.label}<span>{g.items.length}</span>
                        </button>)}
                    </div>
                </div>
                {group.items.length > 1 && <label className="rw-queue-search"><Search size={15} strokeWidth={1.8} aria-hidden="true" /><input type="search" value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="搜索联系人和业务" aria-label="搜索联系人和业务" /></label>}
                <div className="rw-queue" role="listbox" aria-label="今日推荐列表">
                    {items.map((p, i) => {
                        const selected = p.id === current?.id;
                        const tag = strengthOf(p);
                        const sep = i === firstNonexplicit && i > 0 ? <div className="rw-queue-sep" role="presentation">先判断，不急着联系</div> : null;
                        return <div key={p.id} className="rw-queue-entry">{sep}<button type="button" role="option" aria-selected={selected} className="rw-queue-item" onClick={() => select(p)}>
                            <span className="rw-queue-num" aria-hidden="true">{pad2(String(i + 1))}</span>
                            <span className="rw-queue-copy"><span className="rw-queue-name">{p.who}</span><span className="rw-queue-desc">{p.headline}</span><span className={'rw-tag is-' + (tag.key ?? 'hypothesis')}>{tag.label}</span></span>
                        </button></div>;
                    })}
                    {items.length === 0 && <p className="rw-queue-empty">{group.items.length === 0 ? '这一栏暂无记录' : '没有符合条件的项目'}</p>}
                </div>
            </aside>
            {current && strength && angle ? <>
                <article id="rw-brief" className="rw-brief-pane" aria-live="polite">
                    <div className="rw-brief-kicker"><span className="rw-dot" aria-hidden="true" /><span className="rw-priority">{isClosed ? STAGE_LABEL[current.stage] : strength.key === 'explicit' ? '建议优先联系' : strength.key === 'pain' ? '先判断是否值得联系' : strength.key === 'exploratory' ? '先观察，不急着推进' : '合作假设 · 先验证'}</span><span className="rw-category">{strength.label}</span>{current.region && <span className="rw-category">{current.region}</span>}</div>
                    <p className="rw-account">{current.who}</p>
                    <h2 className="rw-statement">{current.headline}</h2>
                    <p className="rw-context">{current.context}</p>
                    {!isClosed && <section className="rw-angle-box" aria-label={angle.label}>
                        <span className="rw-angle-label">{angle.label}</span>
                        <p className="rw-angle-text">{current.angle}</p>
                        <p className="rw-angle-hint">{angle.hint}</p>
                    </section>}
                    <ProofDetails key={current.id + current.revision} item={current} />
                    <p className="rw-brief-foot">Radar 日报生成于 {stamp(data.generatedAt)}{current.route ? ' · 入口核验于 ' + stamp(current.route.verifiedAt) : ''}</p>
                </article>
                <aside id="rw-action" className="rw-action-pane" aria-label="公开触达渠道与回复草稿">
                    {query.error && <p className="rw-inline-warning" role="alert">刷新失败，当前显示上次加载的内容。<button type="button" onClick={() => void query.refetch()}>重试</button></p>}
                    <ContactCard item={current} now={now} />
                    {draftUsable && <DraftCard key={current.id + current.revision} item={current} />}
                    {write && current.next.length > 0 && <div className="rw-progress">
                        {isNew || isClosed ? <div className="rw-progress-actions">{current.next.map((next) => <button type="button" key={next} className={'rw-action-btn' + (next === 'skipped' ? ' is-ghost' : next === 'contacted' ? ' is-primary' : '')} disabled={mutation.isPending} onClick={() => setPendingMove({ item: current, next })}>{changeText({ item: current, next })}</button>)}</div>
                            : <label className="rw-progress-select"><span>跟进进度</span><select value="" disabled={mutation.isPending} onChange={(e) => { const next = current.next.find((v) => v === e.target.value); if (next) setPendingMove({ item: current, next }); }}><option value="" disabled>更新进度</option>{current.next.map((next) => <option key={next} value={next}>{changeText({ item: current, next })}</option>)}</select></label>}
                    </div>}
                    {!current.mine && !isClosed && <p className="rw-inline-warning">已有团队成员跟进，这里只读。</p>}
                    {current.mine && !isClosed && !routeUsable(current, now) && <p className="rw-inline-warning">入口已失效或过期，暂不可联系或复制草稿。</p>}
                    {notice && <p className="rw-notice" role="status">{notice}</p>}
                    {mutation.error && <p className="rw-inline-error" role="alert">更新失败：{String((mutation.error as Error).message ?? mutation.error)}<button type="button" onClick={mutation.reset}>关闭</button></p>}
                </aside>
            </> : <div className="rw-empty"><strong>{group.items.length === 0 ? '这一栏暂无记录' : '没有符合条件的项目'}</strong>{term && <button type="button" onClick={() => setKeyword('')}>清除搜索</button>}</div>}
        </div>
        {items.length > 1 && <div className="rw-sr" aria-live="polite">第 {index + 1} 条，共 {currentGroupItems.length} 条：{current?.who}</div>}
        {pendingMove && <Modal title={changeText(pendingMove)} onClose={() => setPendingMove(null)}>
            <p className="rw-confirm-name">{pendingMove.item.who}</p>
            <p className="rw-confirm-headline">{pendingMove.item.headline}</p>
            <p className="rw-confirm-copy">{pendingMove.next === 'contacted' && pendingMove.item.stage === 'new' ? '请在实际联系对方后再确认。这里只记录进度，不会发送消息。' : '将这项工作的进度更新为「' + STAGE_LABEL[pendingMove.next] + '」？'}</p>
            <div className="rw-confirm-actions"><button type="button" className="rw-action-btn is-ghost" onClick={() => setPendingMove(null)}>取消</button><button type="button" className="rw-action-btn is-primary" disabled={mutation.isPending} onClick={() => mutation.mutate(pendingMove)}>{mutation.isPending ? '记录中…' : '确认记录'}</button></div>
        </Modal>}
    </>;
}
