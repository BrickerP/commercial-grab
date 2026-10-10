import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, ChevronDown, Sparkles } from 'lucide-react';
import { useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { Markdown } from '../components/Markdown';
import { Distribution, Empty, ErrorBox, Loading, MoreLink, NewBadge, Page, Section, SignalDot, Tabs } from '../components/ui';
import { api, HOME_TOPICS, HOME_TOPIC_MIN_PEOPLE, LANDSCAPE_SIGNALS, SIGNAL_VAR, TRACKS, TRACK_HINT, TRACK_LABEL, type Brief as BriefT, type BriefView, type Highlight, type Track } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDateTime, fmtUsd, spaced } from '../lib/format';
import { useProductLabel, useProductTrack } from '../lib/products';

type Period = BriefView['period'];
const RANGE_KEY = 'radar-brief-range';
const SHORT: Record<string, string> = { 产品动作: '动作', 可学做法: '做法' };
const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const md = (day: string) => `${Number(day.slice(5, 7))} 月 ${Number(day.slice(8, 10))} 日`;
const weekday = (day: string) => WEEKDAY[new Date(day + 'T00:00:00Z').getUTCDay()];
/** 带上本期日期范围跳到内容流：首页数字点进去看到的就是这些条目 */
const streamHref = (p: Period, extra: Record<string, string>) => `/stream?${new URLSearchParams({ start: p.start, end: p.end, ...extra }).toString()}`;

function parseBrief(raw: string | undefined): BriefT | null {
  try {
    const v = JSON.parse(raw || '{}') as Partial<BriefT>;
    return Array.isArray(v.topics) && v.counts && typeof v.counts === 'object' ? { headline: '', events: [], learnables: [], medo: [], ...v } as BriefT : null;
  } catch { return null; }
}

/** 报告里没有 AI 要点（旧报告 / 还没生成）时，从结构化数据里摘最重要的几条，保证头部永远有一眼能看的结论。和 AI 要点同一个次序：动态在前，新产品与做法其次，不放用户反馈。 */
function autoHighlights(b: BriefT): Highlight[] {
  const out: Highlight[] = b.events.slice(0, 3).map((e) => ({ text: e.title, signal: e.signal || '产品动作', url: e.url }));
  const n = b.newcomers?.[0];
  if (n && !out.some((h) => h.url === n.url)) out.push({ text: `新产品 ${n.name}：${n.title}`, signal: '产品动作', url: n.url });   // 新产品最好的那条可能已经在前三条动态里
  if (b.learnables[0]) out.push({ text: `值得学：${b.learnables[0].title}`, signal: '可学做法', url: b.learnables[0].url });
  return out.slice(0, 5);
}

/** 首页的用户反馈：只放多人在说的话题，每类前几条。单人单条的在话题页里看。 */
const homeTopics = (topics: BriefT['topics'], kind: '需求' | '卡点', track: Track | '') =>
  topics.filter((t) => t.kind === kind && (t.people ?? 0) >= HOME_TOPIC_MIN_PEOPLE && (!track || t.track === track)).slice(0, HOME_TOPICS);

function HighlightRow({ h, i }: { h: Highlight; i: number }) {
  const inner = (
    <>
      <span className="w-6 shrink-0 pt-px text-sm font-medium tabular-nums text-fg-quaternary">{String(i + 1).padStart(2, '0')}</span>
      <SignalDot value={h.signal} className="mt-2" />
      <span className="min-w-0 flex-1 text-[15px] leading-relaxed text-fg-primary sm:text-base">{h.text}</span>
      {(h.topic_id || h.url) && <ArrowUpRight size={16} className="mt-1 shrink-0 text-fg-quaternary transition-colors group-hover:text-fg-primary" aria-hidden="true" />}
    </>
  );
  const cls = 'group -mx-2 flex items-start gap-3 rounded-lg px-2 py-2.5 transition-colors';
  if (h.topic_id) return <li><Link to={`/topics/${h.topic_id}`} className={`${cls} hover:bg-button-ghost-hover`}>{inner}</Link></li>;
  if (h.url) return <li><a href={h.url} target="_blank" rel="noopener noreferrer" className={`${cls} hover:bg-button-ghost-hover`}>{inner}</a></li>;
  return <li className={cls}>{inner}</li>;
}

function Hero({ b, d, fromReport, type }: { b: BriefT; d: BriefView; fromReport: boolean; type: 'daily' | 'weekly' }) {
  const [open, setOpen] = useState(false);
  const { user } = useAuth();
  const ai = Boolean(b.highlights?.length);
  const items = ai ? b.highlights! : autoHighlights(b);
  const signals = b.counts.signals ?? {};
  const md_ = fromReport ? d.report?.summary_md : '';
  return (
    <section aria-labelledby="hl-title" className="card rise relative overflow-hidden">
      <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-accent/60 to-transparent" aria-hidden="true" />
      <div className="p-5 sm:p-7">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="hl-title" className="kicker flex items-center gap-1.5 text-fg-secondary"><Sparkles size={14} className="text-accent" aria-hidden="true" />{type === 'daily' ? '今日要点' : '近 7 天要点'}</h2>
          <span className="text-xs text-fg-quaternary">{ai ? 'AI 编辑' : '自动摘取'}</span>
        </div>
        {b.headline && <p className="mt-3 text-xl font-semibold leading-snug tracking-tight text-balance sm:text-2xl">{b.headline}</p>}
        {items.length ? <ol className="mt-4 space-y-0.5">{items.map((h, i) => <HighlightRow key={i} h={h} i={i} />)}</ol> : <p className="mt-4 text-fg-secondary">这段时间还没有新的有用情报。</p>}
      </div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3 border-t border-border-l1 bg-surface-inset/50 px-5 py-3.5 sm:px-7">
        <p className="text-sm text-fg-secondary tabular-nums">从 <b className="font-semibold text-fg-primary">{b.counts.total}</b> 条内容里挑出 <b className="font-semibold text-fg-primary">{b.counts.useful}</b> 条有用情报</p>
        {Object.keys(signals).length > 0 && (
          <ul className="flex flex-wrap gap-1.5" aria-label="按信号类型">
            {Object.entries(signals).filter(([k]) => k !== '其他').map(([k, v]) => (
              <li key={k}><Link to={streamHref(d.period, { signal: k })} className="chip chip-sm hover:border-border-l3"><SignalDot value={k} />{k}<span className="tabular-nums text-fg-tertiary">{v}</span></Link></li>
            ))}
          </ul>
        )}
        {md_ && (
          <button type="button" className="ml-auto inline-flex items-center gap-1 text-sm font-medium text-fg-secondary hover:text-fg-primary" aria-expanded={open} aria-controls="full-brief" onClick={() => setOpen(!open)}>
            {open ? '收起完整简报' : '阅读完整简报'}<ChevronDown size={16} className={`transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
          </button>
        )}
      </div>
      {md_ && open && (
        <div id="full-brief" className="border-t border-border-l1 px-5 py-5 sm:px-7">
          <Markdown text={md_} className="max-w-3xl" />
          <p className="mt-4 text-xs text-fg-quaternary">AI 生成于 {fmtDateTime(d.report!.built_at)}，数字来自当期统计</p>
        </div>
      )}
      {/* 只有管理员关心：花费、打标积压、简报有没有生成 */}
      {user && (
        <p className="border-t border-dashed border-border-l1 px-5 py-2.5 text-xs text-fg-tertiary tabular-nums sm:px-7">
          管理员 · 相关 {b.counts.relevant} 条 · 本期花费 {fmtUsd(b.counts.cost_usd)}
          {d.unlabeled > 0 && <> · <Link to="/tasks" className="text-fg-link">{d.unlabeled} 条待打标</Link></>}
          {!fromReport && <> · AI 简报还没生成（<Link to="/tasks" className="text-fg-link">去生成</Link>）</>}
        </p>
      )}
    </section>
  );
}

/** 产品 × 信号热力表：一眼看出谁在被讨论、讨论的是什么。格子可点，直达对应内容。 */
function Landscape({ b, period, track }: { b: BriefT; period: Period; track: Track | '' }) {
  const label = useProductLabel();
  const trackOf = useProductTrack();
  const rows = (b.landscape ?? []).filter((r) => !track || trackOf(r.product) === track).slice(0, track ? 16 : 10);
  const modules = b.modules ?? {};
  if (!rows.length) return null;
  const max = Math.max(1, ...rows.flatMap((r) => Object.values(r.cells)));
  const cellStyle = (signal: string, v: number): CSSProperties => ({
    background: v ? `color-mix(in oklab, var(${SIGNAL_VAR[signal]}) ${Math.round(10 + (60 * v) / max)}%, transparent)` : undefined,
  });
  // 默认只占一行：版面留给动态、新产品、做法这些能直接拿来用的内容，想看全景再展开
  return (
    <details className="card rise group mt-5">
      <summary className="flex cursor-pointer list-none flex-wrap items-baseline gap-x-4 gap-y-1 p-5 text-sm sm:px-6 [&::-webkit-details-marker]:hidden">
        <span className="text-base font-semibold text-fg-primary">谁在被讨论</span>
        {rows.slice(0, 6).map((r) => <span key={r.product} className="text-fg-secondary">{label(r.product)} <span className="tabular-nums text-fg-tertiary">{r.total}</span></span>)}
        <span className="ml-auto text-xs text-fg-tertiary group-open:hidden">展开全景表</span>
        <span className="ml-auto hidden text-xs text-fg-tertiary group-open:inline">收起</span>
      </summary>
      <div className="grid gap-6 px-5 pb-5 sm:px-6 sm:pb-6 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="-mx-1 overflow-x-auto px-1">
          <table className="w-full min-w-[20rem] table-fixed border-separate border-spacing-1 text-sm">
            <caption className="sr-only">各产品本期有用内容数，按信号类型分列</caption>
            <thead>
              <tr>
                <th scope="col" className="w-[30%] pb-1 text-left text-xs font-medium text-fg-tertiary">产品</th>
                {LANDSCAPE_SIGNALS.map((s) => <th key={s} scope="col" className="pb-1 text-center text-xs font-medium text-fg-tertiary"><span className="inline-flex items-center gap-1 whitespace-nowrap"><SignalDot value={s} className="hidden sm:inline-block" /><span className="sm:hidden">{SHORT[s] ?? s}</span><span className="hidden sm:inline">{s}</span></span></th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.product}>
                  <th scope="row" className="pr-2 text-left font-medium">
                    <Link to={streamHref(period, { product: r.product })} className="flex items-baseline gap-2 truncate hover:underline"><span className={`truncate ${r.product === 'medo' ? 'text-accent' : ''}`}>{label(r.product)}</span><span className="hidden text-xs font-normal tabular-nums text-fg-quaternary sm:inline">{r.total}</span></Link>
                  </th>
                  {LANDSCAPE_SIGNALS.map((s) => {
                    const v = r.cells[s] ?? 0;
                    return (
                      <td key={s} className="p-0">
                        {v ? (
                          <Link to={streamHref(period, { product: r.product, signal: s })} style={cellStyle(s, v)} aria-label={`${label(r.product)} ${s} ${v} 条`}
                            className="grid h-9 place-items-center rounded-md font-medium tabular-nums text-fg-primary outline-offset-1 transition-transform hover:scale-[1.04]">{v}</Link>
                        ) : <span className="grid h-9 place-items-center rounded-md bg-surface-l1 text-fg-quaternary" aria-label={`${label(r.product)} ${s} 0 条`}>·</span>}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div>
          <h3 className="mb-2 text-sm font-medium text-fg-secondary">卡点集中在哪</h3>
          {Object.keys(modules).length ? <Distribution data={modules} colorOf={() => 'bg-signal-blocker'} hrefOf={(k) => streamHref(period, { signal: '卡点', module: k })} /> : <p className="text-sm text-fg-tertiary">这段时间卡点不多，看不出集中在哪。</p>}
        </div>
      </div>
    </details>
  );
}

/** 这句话是谁说的。官方与用户说法要让读者一眼分得开，否则一个人的做法会被读成产品的官方能力。 */
function RoleTag({ role }: { role?: string }) {
  const text = role === 'official' ? '官方' : role === 'media' ? '报道' : role === 'user' ? '用户说法' : '';
  if (!text) return null;
  return <span className={`ml-2 inline-block shrink-0 rounded px-1.5 py-0.5 align-middle text-[11px] font-normal ${role === 'official' ? 'bg-accent/10 text-accent' : 'bg-surface-l1 text-fg-tertiary'}`}>{text}</span>;
}

/** 赛道标签：只在「全部赛道」视图里出现，筛到单条赛道后就不用重复标了。 */
function TrackTag({ track }: { track?: Track }) {
  if (!track) return null;
  return <span className="ml-2 inline-block shrink-0 rounded border border-border-l1 px-1.5 py-0.5 align-middle text-[11px] font-normal text-fg-tertiary">{TRACK_LABEL[track]}</span>;
}

/** 赛道筛选条：数字是本期这条赛道在首页露出的条数。选中后下面所有板块只看这条赛道。 */
function TrackBar({ b, value, onChange }: { b: BriefT; value: Track | ''; onChange: (t: Track | '') => void }) {
  const count = (t: Track) => [...b.events, ...b.learnables, ...(b.newcomers ?? [])].filter((x) => x.track === t).length + homeTopics(b.topics, '需求', t).length + homeTopics(b.topics, '卡点', t).length;
  const items: { value: Track | ''; label: string; n?: number; hint?: string }[] = [{ value: '', label: '全部赛道' }, ...TRACKS.map((t) => ({ value: t, label: TRACK_LABEL[t], n: count(t), hint: TRACK_HINT[t] }))];
  return (
    <div role="group" aria-label="按赛道筛选" className="mt-5 flex flex-wrap gap-2">
      {items.map((it) => (
        <button key={it.value || 'all'} type="button" title={it.hint} aria-pressed={value === it.value} onClick={() => onChange(it.value)}
          className={`chip transition-colors ${value === it.value ? 'border-accent bg-accent/10 text-accent' : 'hover:border-border-l3'}`}>
          {it.label}{it.n !== undefined && <span className={`tabular-nums ${value === it.value ? '' : 'text-fg-tertiary'}`}>{it.n}</span>}
        </button>
      ))}
    </div>
  );
}

/** 产品名也是一个标签，和 RoleTag 同样的尺寸与圆角；点进去是这个产品的内容流。 */
function ProductTag({ value, label }: { value: string; label?: string }) {
  if (!value || value === 'other') return null;
  const own = value === 'medo';
  return (
    <Link to={`/stream?product=${encodeURIComponent(value)}`} onClick={(e) => e.stopPropagation()}
      className={`ml-2 inline-block shrink-0 rounded px-1.5 py-0.5 align-middle text-[11px] font-normal transition-colors ${own ? 'bg-accent/10 text-accent' : 'bg-surface-l1 text-fg-tertiary hover:text-fg-secondary'}`}>
      {label ?? (value === 'industry' ? '领域整体' : value)}
    </Link>
  );
}

function TopicList({ items, kind, showTrack }: { items: BriefT['topics']; kind: '需求' | '卡点'; showTrack: boolean }) {
  const label = useProductLabel();
  if (!items.length) return <Empty text={kind === '需求' ? '这段时间没有多人在提的需求' : '这段时间没有多人反映的卡点'} />;
  return (
    <ol className="-mx-2">
      {items.map((t, i) => (
        <li key={t.topic_id}>
          <Link to={`/topics/${t.topic_id}`} className="group flex items-start gap-3 rounded-lg px-2 py-2.5 transition-colors hover:bg-button-ghost-hover">
            <span className="w-5 shrink-0 pt-0.5 text-sm tabular-nums text-fg-quaternary">{i + 1}</span>
            <span className="min-w-0 flex-1">
              <span className="block font-medium leading-snug">{spaced(t.title)}{showTrack && <TrackTag track={t.track} />}</span>
              {t.why && <span className="mt-0.5 block text-sm text-fg-tertiary line-clamp-1">{spaced(t.why)}</span>}
              {t.products.length > 0 && <span className="mt-0.5 block truncate text-xs text-fg-quaternary">{t.products.slice(0, 3).map(label).join(' · ')}{t.products.length > 3 ? ` 等 ${t.products.length} 个产品` : ''}</span>}
            </span>
            <span className="flex shrink-0 flex-col items-end gap-1 pt-0.5">
              <span className="text-sm font-semibold tabular-nums">{t.count}<span className="ml-0.5 text-xs font-normal text-fg-tertiary">条{t.people ? ` · ${t.people} 人` : ''}</span></span>
              {t.is_new ?? t.delta === t.count ? <NewBadge /> : t.delta > 0 ? <span className="text-xs text-success tabular-nums">+{t.delta}</span> : null}
            </span>
          </Link>
        </li>
      ))}
    </ol>
  );
}

/** 一条动态：标题是原文链接；产品、来源类型、日期单独一行（不塞进链接里：产品标签自己也是链接，链接不能套链接；也不会被长标题挤得日期单独折行）。 */
function EventRow({ e }: { e: BriefT['events'][number] }) {
  const label = useProductLabel();
  return (
    <li className="min-w-0">
      <a href={e.url} target="_blank" rel="noopener noreferrer" className="font-medium leading-snug hover:underline">{spaced(e.title)}</a>
      <div className="-ml-2 mt-1 flex flex-wrap items-center gap-y-1 leading-4">
        <ProductTag value={e.product} label={label(e.product)} />
        <RoleTag role={e.source_role} />
        <span className="ml-2 whitespace-nowrap text-xs tabular-nums text-fg-quaternary">{md(e.dt)}</span>
      </div>
      {e.summary && e.summary !== e.title && <p className="mt-1 text-sm text-fg-tertiary line-clamp-2">{spaced(e.summary)}</p>}
    </li>
  );
}

/**
 * 各赛道在发生什么：首页第一块，通栏。看全部赛道时按赛道分小段（每段几条，哪条赛道都占不满版面），宽屏排两列；筛到单条赛道后平铺。
 * 每条的写法见 EventRow。旧报告的条目没有赛道，归在最后一段。
 */
function Events({ items, grouped }: { items: BriefT['events']; grouped: boolean }) {
  if (!items.length) return <Empty text="这段时间没有产品动作或领域事件" />;
  if (!grouped) return <ul className="grid gap-x-10 gap-y-4 lg:grid-cols-2">{items.map((e, i) => <EventRow key={i} e={e} />)}</ul>;
  const groups = [...TRACKS.map((t) => ({ key: t as string, title: TRACK_LABEL[t], rows: items.filter((e) => e.track === t) })), { key: 'none', title: '其他', rows: items.filter((e) => !e.track) }].filter((g) => g.rows.length);
  return (
    <div className="grid gap-x-10 gap-y-6 lg:grid-cols-2">
      {groups.map((g) => (
        <div key={g.key} className="min-w-0">
          <h3 className="mb-2.5 flex items-center gap-2 text-sm font-semibold text-fg-secondary"><span>{g.title}</span><span className="h-px flex-1 bg-border-l1" aria-hidden="true" /></h3>
          <ul className="space-y-4">{g.rows.map((e, i) => <EventRow key={i} e={e} />)}</ul>
        </div>
      ))}
    </div>
  );
}

/** 新产品：主角不在产品名单里的发布与上新，首页第二块。被几个不同来源提到写在后面，来源越多越值得去看一眼。 */
function Newcomers({ items, showTrack }: { items: NonNullable<BriefT['newcomers']>; showTrack: boolean }) {
  if (!items.length) return null;
  return (
    <Section className="mt-5" title="新产品" kicker="名单外新冒出来的 · 按提到它的来源数排">
      <ul className="grid gap-3 sm:grid-cols-2">
        {items.map((n) => (
          <li key={n.name}>
            <a href={n.url} target="_blank" rel="noopener noreferrer" className="group block h-full rounded-xl border border-border-l1 p-3.5 transition-colors hover:border-border-l3">
              <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="font-semibold">{n.name}</span>
                {showTrack && <TrackTag track={n.track} />}
                <span className="ml-auto text-xs tabular-nums text-fg-quaternary">{n.sources > 1 ? `${n.sources} 个来源提到 · ` : ''}{md(n.dt)}</span>
              </span>
              <span className="mt-1 block text-sm leading-snug text-fg-secondary group-hover:underline">{spaced(n.title)}</span>
              {n.summary && n.summary !== n.title && <span className="mt-0.5 block text-sm text-fg-tertiary line-clamp-2">{spaced(n.summary)}</span>}
            </a>
          </li>
        ))}
      </ul>
    </Section>
  );
}

export function Brief() {
  // 默认看近 7 天：单日的内容可能很少，第一次来的人先看到一周的全貌；切换过就记住上次的选择
  const [type, setTypeState] = useState<'daily' | 'weekly'>(() => { try { return localStorage.getItem(RANGE_KEY) === 'daily' ? 'daily' : 'weekly'; } catch { return 'weekly'; } });
  const setType = (v: 'daily' | 'weekly') => { setTypeState(v); try { localStorage.setItem(RANGE_KEY, v); } catch { /* 私密窗口等情况忽略 */ } };
  const [track, setTrack] = useState<Track | ''>('');
  const q = useQuery({ queryKey: ['brief', type], queryFn: () => api.brief(type) });
  const label = useProductLabel();
  const d = q.data;
  // 报告的 stats 只有是 Brief 形状（有 topics 与 counts）且属于当期才用；否则退回实时统计
  const stats = d?.report && d.report.period_start === d.period.start ? parseBrief(d.report.stats) : null;
  const fromReport = Boolean(stats);
  // 报告只存了生成那一刻的结构；全景表等新字段报告里没有时用实时统计补上。
  // 事件与做法由代码排序、不经过模型，一律用实时的：质检采纳的标题改写、人工改的来源要立刻反映到首页，不等下一份报告
  // 话题也用实时的：赛道是后加的字段，旧报告里的话题没有，用实时统计才能按赛道筛
  const b: BriefT | undefined = d ? (stats ? { ...d.live, ...stats, topics: d.live.topics, events: d.live.events, learnables: d.live.learnables, newcomers: d.live.newcomers, landscape: d.live.landscape ?? stats.landscape, modules: stats.modules ?? d.live.modules, counts: { ...d.live.counts, ...stats.counts, signals: stats.counts.signals ?? d.live.counts.signals } } : d.live) : undefined;
  const inTrack = <T extends { track?: Track }>(xs: T[]) => (track ? xs.filter((x) => x.track === track) : xs);
  const demands = homeTopics(b?.topics ?? [], '需求', track), blockers = homeTopics(b?.topics ?? [], '卡点', track);
  const events = inTrack(b?.events ?? []), learnables = inTrack(b?.learnables ?? []), newcomers = inTrack(b?.newcomers ?? []);
  const title = d ? (type === 'daily' ? <>{md(d.period.start)}<span className="ml-2 text-fg-tertiary">{weekday(d.period.start)}</span></> : <>{md(d.period.start)} – {md(d.period.end)}</>) : type === 'daily' ? '今日简报' : '近 7 天简报';
  return (
    <Page eyebrow={type === 'daily' ? '今日简报' : '近 7 天简报'} title={title} intro={d?.updated_at ? `Agent 产品领域发生了什么 · 数据更新于 ${fmtDateTime(d.updated_at)}` : 'Agent 产品领域发生了什么'}
      actions={<Tabs label="简报范围" value={type} onChange={(v) => setType(v as 'daily' | 'weekly')} items={[{ value: 'weekly', label: '近 7 天' }, { value: 'daily', label: '今日' }]} />}>
      {q.error && <ErrorBox error={q.error} />}
      {!d || !b ? <div className="card p-7"><Loading lines={5} /></div> : (
        <>
          <Hero b={b} d={d} fromReport={fromReport} type={type} />
          <TrackBar b={b} value={track} onChange={setTrack} />
          {/* 从上到下按确定性排：官方与报道里的动态 → 新产品 → 值得学的做法 → 用户反馈（多人在说的才放）。每块通栏，块内宽屏两列 */}
          <Section className="mt-5" title={track ? `${TRACK_LABEL[track]}在发生什么` : '各赛道在发生什么'} kicker="产品动作 · 领域事件 · 官方与报道在前" aside={<MoreLink to="/timeline">时间线</MoreLink>}><Events items={events} grouped={!track} /></Section>
          <Newcomers items={newcomers} showTrack={!track} />
          <Section className="mt-5" title="值得学的做法" kicker="别人是怎么做的" aside={<MoreLink to={streamHref(d.period, { signal: '可学做法' })}>更多</MoreLink>}>
            {learnables.length ? (
              <ul className="grid gap-3 lg:grid-cols-2">
                {learnables.map((l, i) => (
                  <li key={i}>
                    <a href={l.url} target="_blank" rel="noopener noreferrer" className="group block h-full rounded-xl border border-border-l1 p-3.5 transition-colors hover:border-border-l3">
                      <span className="flex items-start gap-2 font-medium leading-snug"><SignalDot value="可学做法" className="mt-1.5" /><span><span className="group-hover:underline">{spaced(l.title)}</span><RoleTag role={l.source_role} />{!track && <TrackTag track={l.track} />}</span></span>
                      {l.why && <span className="mt-1 block pl-4 text-sm text-fg-tertiary line-clamp-2">{l.why}</span>}
                    </a>
                  </li>
                ))}
              </ul>
            ) : <Empty text="这段时间没有值得学的做法" />}
          </Section>
          <Section className="mt-5" title="用户在说什么" kicker={`需求与卡点 · 只放 ${HOME_TOPIC_MIN_PEOPLE} 人以上在说的`}>
            <div className="grid gap-x-10 gap-y-6 lg:grid-cols-2">
              <div className="min-w-0">
                <div className="mb-1 flex items-center justify-between gap-3"><h3 className="text-sm font-semibold text-fg-secondary">想要什么</h3><MoreLink to="/topics">全部需求</MoreLink></div>
                <TopicList items={demands} kind="需求" showTrack={!track} />
              </div>
              <div className="min-w-0">
                <div className="mb-1 flex items-center justify-between gap-3"><h3 className="text-sm font-semibold text-fg-secondary">在哪里卡住</h3><MoreLink to="/blockers">全部卡点</MoreLink></div>
                <TopicList items={blockers} kind="卡点" showTrack={!track} />
              </div>
            </div>
          </Section>
          <section aria-labelledby="medo-title" className="rise mt-5 rounded-2xl border border-accent/25 bg-accent/5 p-5 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="medo-title" className="flex items-center gap-2 font-semibold"><span className="h-2 w-2 rounded-full bg-accent" aria-hidden="true" />有人提到 MeDo 吗</h2>
              <MoreLink to="/stream?product=medo&mode=relevant&days=30">近 30 天全部提及</MoreLink>
            </div>
            {b.medo.length ? (
              <ul className="mt-3 space-y-2">
                {b.medo.map((m, i) => (
                  <li key={i} className="flex items-start gap-2 text-sm">
                    <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${m.sentiment === 'negative' ? 'bg-danger' : m.sentiment === 'positive' ? 'bg-success' : 'bg-neutral-300'}`} aria-hidden="true" />
                    <span className="sr-only">{m.sentiment === 'negative' ? '负面' : m.sentiment === 'positive' ? '正面' : '中性'}</span>
                    <a href={m.url} target="_blank" rel="noopener noreferrer" className="hover:underline">{m.summary}</a>
                  </li>
                ))}
              </ul>
            ) : <p className="mt-2 text-sm text-fg-secondary">这段时间没人提到 {label('medo')}。</p>}
          </section>
          <Landscape b={b} period={d.period} track={track} />
        </>
      )}
    </Page>
  );
}
