import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Flame, Megaphone, MessageCircleQuestion, Sparkles, TrendingUp, Users, X } from 'kubai-icons-react/line';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, NavLink, useLocation, useSearchParams } from 'react-router-dom';
import { TrendLine, UgcCard } from '../components/UgcCard';
import { Empty, ErrorBox, Loading, Page, Select, Tabs } from '../components/ui';
import { api, CREATOR_STATUS, CREATOR_STATUS_LABEL, UGC_DISCOVERY, UGC_PLATFORMS, ugcAnchor, type CreatorWebView, type UgcAdView } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, timeAgo } from '../lib/format';
import { categoryLabel, cnNum, DISCOVERY_LABEL, platformLabel, profileUrl, safeDecode, safeHttps } from '../lib/marketing';

/** 营销各页顶部的切换：侧栏之外再给一排，手机上不用进「更多」也能在几页之间跳 */
const PAGES = [
  { to: '/marketing', label: '每日精选', icon: Sparkles },
  { to: '/marketing/hits', label: '爆款榜', icon: Flame },
  { to: '/marketing/rising', label: '上升最快', icon: TrendingUp },
  { to: '/marketing/creators', label: '对标账号', icon: Users },
  { to: '/marketing/ads', label: '竞品广告', icon: Megaphone },
  { to: '/marketing/opportunities', label: '机会帖', icon: MessageCircleQuestion },
];
function MarketingTabs() {
  return (
    <nav aria-label="营销页面" className="-mx-1 mb-5 overflow-x-auto px-1 pb-1">
      <ul className="inline-flex gap-1 rounded-xl bg-button-secondary p-1">
        {PAGES.map((p) => (
          <li key={p.to}>
            <NavLink to={p.to} end className={({ isActive }) => `inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-sm font-medium transition-colors ${isActive ? 'bg-surface-elevated text-fg-primary shadow-sm' : 'text-fg-secondary hover:text-fg-primary'}`}>
              <p.icon size={15} aria-hidden="true" />{p.label}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** 营销各页的外框（机会帖页也用）：同一个页眉和顶部切换 */
export function MarketingPage({ title, intro, actions, children }: { title: string; intro: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <Page eyebrow="营销" title={title} intro={intro} actions={actions}>
      <MarketingTabs />
      {children}
    </Page>
  );
}

const md = (d: string) => `${Number(d.slice(5, 7))} 月 ${Number(d.slice(8, 10))} 日`;
const setParam = (sp: URLSearchParams, k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); return n; };

// ---------- 每日精选 ----------

/** 每日精选：默认最新一天，可以前后翻；带 #锚点 进来时滚到那一条 */
export function MarketingPicks() {
  const [sp, setSp] = useSearchParams();
  const loc = useLocation();
  const day = sp.get('day') || '';
  const q = useQuery({ queryKey: ['ugc', 'picks', day], queryFn: () => api.ugcPicks(day) });
  const days = q.data?.days ?? [];
  const cur = q.data?.day ?? null;
  const i = cur ? days.indexOf(cur) : -1;
  const older = i >= 0 ? days[i + 1] : undefined, newer = i > 0 ? days[i - 1] : undefined;
  const go = (d?: string) => { if (d) setSp(setParam(sp, 'day', d === days[0] ? '' : d)); };
  const target = safeDecode(loc.hash.slice(1));
  useEffect(() => {
    if (!q.data || !loc.hash) return;
    document.getElementById(target)?.scrollIntoView({ block: 'start' });
  }, [q.data, loc.hash, target]);
  const switcher = days.length > 0 && cur && (
    <div className="flex items-center gap-1">
      <button type="button" className="btn-icon" onClick={() => go(older)} disabled={!older} aria-label="前一天"><ChevronLeft size={18} /></button>
      <Select label="选择日期" value={cur} onChange={(v) => go(v)} options={days.map((d) => ({ value: d, label: `${md(d)}${d === days[0] ? '（最新）' : ''}` }))} />
      <button type="button" className="btn-icon" onClick={() => go(newer)} disabled={!newer} aria-label="后一天"><ChevronRight size={18} /></button>
    </div>
  );
  return (
    <MarketingPage title="每日精选" intro="每天北京时间 07:50，从近 48 小时的爆款里按 UGC 分选 20 条，同平台最多 6 条、同作者最多 2 条。看钩子和「做同款」的思路挑选题，复制后贴进选题卡。" actions={switcher}>
      {q.error ? <ErrorBox error={q.error} />
        : q.isLoading ? <div className="card p-6"><Loading lines={6} /></div>
        : q.data?.data.length ? (
          <>
            <p className="mb-3 text-sm text-fg-tertiary">{md(cur!)}（北京时间）· {q.data.data.length} 条</p>
            <ol className="space-y-3">{q.data.data.map((p) => <li key={p.item.id}><UgcCard item={p.item} rank={p.rank} reason={p.reason} active={target === ugcAnchor(p.item.platform, p.item.external_id)} /></li>)}</ol>
          </>
        ) : <Empty icon={<Sparkles size={18} />} text={day ? '这一天没有精选' : '还没有每日精选'} hint={day ? <Link to="/marketing" className="text-fg-link">回到最新一天</Link> : '每日精选每天北京时间 07:50 生成，首份将在采集满一天后出现；在这之前可以先看爆款榜。'} />}
    </MarketingPage>
  );
}

// ---------- 爆款榜 ----------

const PAGE_SIZE = 30;
const DAY_TABS = [{ value: '1', label: '今日' }, { value: '7', label: '近 7 天' }, { value: '30', label: '近 30 天' }];

/** 筛选条件都在地址里，复制链接给别人看到的是同一份榜单 */
function useItemFilters(defaults: { days: string }) {
  const [sp, setSp] = useSearchParams();
  const f = { days: sp.get('days') || defaults.days, platform: sp.get('platform') || '', discovery: sp.get('discovery') || '', theme: sp.get('theme') || '', author: sp.get('author') || '', replicable: sp.get('replicable') === '1',
    offtopic: sp.get('offtopic') === 'only' };
  const set = (k: string, v: string) => setSp(setParam(sp, k, v), { replace: true });
  return { f, set };
}

function ActiveChips({ items, onClear }: { items: { key: string; text: string }[]; onClear: (k: string) => void }) {
  if (!items.length) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border-l1 pt-2">
      {items.map((a) => <span key={a.key} className="chip">{a.text}<button type="button" className="-mr-1 grid h-5 w-5 place-items-center rounded-full hover:bg-button-ghost-hover" aria-label={`清除「${a.text}」`} onClick={() => onClear(a.key)}><X size={12} /></button></span>)}
    </div>
  );
}

export function MarketingHits() {
  const { f, set } = useItemFilters({ days: '7' });
  const params = { days: f.days, platform: f.platform, discovery: f.discovery, theme: f.theme, author: f.author, replicable: f.replicable ? 'true' : '', offtopic: f.offtopic ? 'only' : '', sort: 'score', limit: PAGE_SIZE };
  const q = useInfiniteQuery({
    queryKey: ['ugc', 'items', params],
    queryFn: ({ pageParam }) => api.ugcItems({ ...params, cursor: pageParam }),
    initialPageParam: '',
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const items = q.data?.pages.flatMap((p) => p.data) ?? [];
  const hidden = q.data?.pages[0]?.offtopic ?? 0;
  const active = [
    ...(f.theme ? [{ key: 'theme', text: `主题：${f.theme}` }] : []),
    ...(f.author ? [{ key: 'author', text: `作者：@${f.author.replace(/^@/, '')}` }] : []),
  ];
  return (
    <MarketingPage title="爆款榜" intro="各平台正在起量的内容，按 UGC 分排序：互动量级、互动率、超出作者平时的倍数和增速一起算。点主题标签只看同主题。">
      <form className="card rise mb-4 p-3" onSubmit={(e) => e.preventDefault()} aria-label="筛选爆款">
        <div className="flex flex-wrap items-center gap-2">
          <Tabs label="时间范围" value={f.days} onChange={(v) => set('days', v === '7' ? '' : v)} items={DAY_TABS} />
          <Select label="平台" value={f.platform} onChange={(v) => set('platform', v)} options={[{ value: '', label: '全部平台' }, ...UGC_PLATFORMS.map((p) => ({ value: p, label: platformLabel(p) }))]} />
          <Select label="发现方式" value={f.discovery} onChange={(v) => set('discovery', v)} options={[{ value: '', label: '全部发现方式' }, ...UGC_DISCOVERY.map((d) => ({ value: d, label: DISCOVERY_LABEL[d] }))]} />
          <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg px-2 text-sm text-fg-secondary hover:bg-button-ghost-hover">
            <input type="checkbox" className="h-4 w-4 accent-[var(--color-accent)]" checked={f.replicable} onChange={(e) => set('replicable', e.target.checked ? '1' : '')} />只看能用 MeDo 做同款
          </label>
        </div>
        <ActiveChips items={active} onClear={(k) => set(k, '')} />
      </form>
      {f.offtopic ? (
        <p className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-secondary">
          <span>下面是模型判为和 MeDo 营销无关、默认不显示的爆款（政治新闻、个人生活、炒股炒币之类），用来抽查有没有误判。</span>
          <button type="button" className="font-medium text-fg-link" onClick={() => set('offtopic', '')}>回到爆款榜</button>
        </p>
      ) : hidden > 0 && (
        <p className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-tertiary">
          <span>已隐藏 {hidden} 条和 MeDo 营销无关的爆款（政治新闻、个人生活、炒股炒币之类）。</span>
          <button type="button" className="font-medium text-fg-link" onClick={() => set('offtopic', 'only')}>看看隐藏了哪些</button>
        </p>
      )}
      {q.error && !items.length ? <ErrorBox error={q.error} /> : q.isLoading ? <div className="card p-6"><Loading lines={6} /></div> : items.length ? (
        <ol className="space-y-3">{items.map((it, i) => <li key={it.id}><UgcCard item={it} rank={i + 1} onTheme={(t) => set('theme', t)} /></li>)}</ol>
      ) : f.offtopic ? <Empty icon={<Flame size={18} />} text="这个筛选条件下没有判为无关的爆款" hint="放宽时间范围或去掉一些条件试试" />
      : <Empty icon={<Flame size={18} />} text={active.length || f.platform || f.discovery || f.replicable ? '这个筛选条件下没有爆款' : '还没有爆款'} hint={active.length || f.platform || f.discovery || f.replicable ? '放宽时间范围或去掉一些条件试试' : '营销采集每天北京时间 12:40 全平台跑一轮、03:40 再跑一轮 X；采回来的内容在同平台排进前 30% 或超过作者平时 3 倍才算爆款。'} />}
      {q.error && items.length > 0 && <div className="mt-4"><ErrorBox error={q.error} /></div>}
      {q.hasNextPage && <div className="mt-5 text-center"><button type="button" className="btn-secondary" onClick={() => q.fetchNextPage()} disabled={q.isFetchingNextPage}>{q.isFetchingNextPage ? '加载中…' : '加载更多'}</button></div>}
    </MarketingPage>
  );
}

// ---------- 上升最快 ----------

export function MarketingRising() {
  const { f, set } = useItemFilters({ days: '7' });
  const params = { days: f.days, platform: f.platform, sort: 'velocity', limit: 50 };
  const q = useQuery({ queryKey: ['ugc', 'rising', params], queryFn: () => api.ugcItems(params) });
  // 增速是最近两次快照之间每小时新增的互动：不足两次快照、或两次之间没涨（含下降）都是 0，不放进这一页
  const items = (q.data?.data ?? []).filter((it) => it.velocity > 0);
  return (
    <MarketingPage title="上升最快" intro="按最近两次互动快照之间每小时新增的互动排序，每条下面的前后对比也是这两次快照，在内容涨到顶之前看到它。X 在发布后 6、24 小时回抓，视频平台在 24、72 小时回抓；同一条被搜索再次搜到时也会多一次快照。">
      <div className="card rise mb-4 flex flex-wrap items-center gap-2 p-3">
        <Tabs label="时间范围" value={f.days} onChange={(v) => set('days', v === '7' ? '' : v)} items={DAY_TABS.slice(0, 2)} />
        <Select label="平台" value={f.platform} onChange={(v) => set('platform', v)} options={[{ value: '', label: '全部平台' }, ...UGC_PLATFORMS.map((p) => ({ value: p, label: platformLabel(p) }))]} />
      </div>
      {q.error ? <ErrorBox error={q.error} /> : q.isLoading ? <div className="card p-6"><Loading lines={6} /></div> : items.length ? (
        <ol className="space-y-3">{items.map((it, i) => <li key={it.id}><UgcCard item={it} rank={i + 1} aside={<div className="mt-3"><TrendLine item={it} /></div>} /></li>)}</ol>
      ) : <Empty icon={<TrendingUp size={18} />} text="还没有正在上升的内容" hint="增速要同一条内容至少两次互动快照，且后一次比前一次高。爆款入库后按发布后的固定时点回抓，第一批大约在采集后 6 到 24 小时出现。" />}
    </MarketingPage>
  );
}

// ---------- 对标账号 ----------

/** 先看正在跟踪的，再看等批准的候选，最后是降频与移除 */
const STATUS_ORDER = ['tracked', 'candidate', 'slowed', 'removed'] as const satisfies readonly (typeof CREATOR_STATUS)[number][];
type Status = (typeof STATUS_ORDER)[number];
const isStatus = (v: string | null): v is Status => (STATUS_ORDER as readonly string[]).includes(v ?? '');
const CREATOR_LIMIT = 500;
const STATUS_HINT: Record<Status, string> = {
  tracked: '每天抓一次主页，有新爆款就进榜。30 天没出爆款会自动降频。',
  candidate: '近 30 天两次进爆款、或单条超过平时 3 倍的作者。跟踪要花钱：系统每天挑几位提「开始跟踪」的提案，管理员在策略中心批准后才开始跟踪。',
  slowed: '30 天没出爆款，改为每 3 天抓一次；再出爆款自动恢复跟踪，再 30 天没有就移除。',
  removed: '已停抓。管理员在策略中心重新启用对应信息源就会恢复跟踪。',
};

function CreatorRow({ c, admin, showCategory }: { c: CreatorWebView; admin: boolean; showCategory: boolean }) {
  const url = profileUrl(c.platform, c.handle);
  return (
    <li className="grid gap-x-4 gap-y-1.5 px-4 py-3.5 sm:px-5 lg:grid-cols-[minmax(0,1.6fr)_repeat(3,minmax(0,0.7fr))_8rem] lg:items-center">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="chip chip-sm">{platformLabel(c.platform)}</span>
          {url ? <a href={url} target="_blank" rel="noopener noreferrer" className="break-all font-medium text-fg-primary hover:underline">@{c.handle}<span className="sr-only">（新窗口打开主页）</span></a> : <span className="break-all font-medium">@{c.handle}</span>}
          {showCategory && <span className="text-xs text-fg-tertiary">{categoryLabel(c.category)}</span>}
        </div>
        {c.display_name && c.display_name !== c.handle && <div className="mt-0.5 break-words text-sm text-fg-tertiary">{c.display_name}</div>}
      </div>
      <dl className="flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums lg:contents">
        <div className="flex gap-1.5 lg:block"><dt className="text-fg-tertiary lg:text-xs">粉丝</dt><dd className="text-fg-secondary">{c.followers ? cnNum(c.followers) : '—'}</dd></div>
        <div className="flex gap-1.5 lg:block"><dt className="text-fg-tertiary lg:text-xs">平时互动</dt><dd className="text-fg-secondary">{c.baseline ? cnNum(c.baseline) : '还没算'}</dd></div>
        <div className="flex gap-1.5 lg:block"><dt className="text-fg-tertiary lg:text-xs">30 天爆款</dt><dd className="text-fg-secondary">{c.hits_30d} 条{c.last_hit_at && !c.last_hit_at.startsWith('1970') ? <span className="text-fg-tertiary">，最近 {timeAgo(c.last_hit_at)}</span> : null}</dd></div>
      </dl>
      <div className="flex flex-wrap items-center gap-2 lg:justify-end">
        {c.hits_30d > 0 && <Link to={`/marketing/hits?days=30&platform=${c.platform}&author=${encodeURIComponent(c.handle)}`} className="btn-ghost btn-sm">看 TA 的爆款</Link>}
        {c.status === 'candidate' && (c.pending_proposal_id
          ? (admin ? <Link to={`/strategy/proposals#proposal-${c.pending_proposal_id}`} className="btn-secondary btn-sm">去批准跟踪</Link> : <span className="text-xs text-fg-tertiary">已提案，等管理员批准</span>)
          : <span className="text-xs text-fg-tertiary">等系统评估后提案</span>)}
      </div>
    </li>
  );
}

export function MarketingCreators() {
  const { user } = useAuth();
  const [sp, setSp] = useSearchParams();
  const raw = sp.get('status');
  // 各页签人数单独取（limit 1 只为拿 counts）；地址里没写或写了不认识的状态时，用它挑第一个有人的页签
  const cq = useQuery({ queryKey: ['ugc', 'creators', 'counts'], queryFn: () => api.ugcCreators({ limit: 1 }) });
  const fallback: Status | null = cq.data ? STATUS_ORDER.find((s) => (cq.data.counts[s] ?? 0) > 0) ?? 'tracked' : cq.error ? 'tracked' : null;
  const status: Status | null = isStatus(raw) ? raw : fallback;
  // 分组：地址里的 cat 是分类原文，none 是自动发现的（没有分类）；空是全部
  const cat = sp.get('cat') ?? '';
  const q = useQuery({ queryKey: ['ugc', 'creators', status, cat], queryFn: () => api.ugcCreators({ status, category: cat, limit: CREATOR_LIMIT }), enabled: status !== null, placeholderData: keepPreviousData });
  const counts = q.data?.counts ?? cq.data?.counts ?? {};
  const list = useMemo(() => (q.isPlaceholderData ? [] : q.data?.data ?? []), [q.data, q.isPlaceholderData]);
  // 分组页签：人多的在前，自动发现的放最后；人数来自接口，不受列表截断影响
  const cats = useMemo(() => Object.entries(q.data?.categories ?? {}).sort((a, b) => (a[0] === 'none' ? 1 : b[0] === 'none' ? -1 : b[1] - a[1] || a[0].localeCompare(b[0]))), [q.data]);
  const statusTotal = status ? counts[status] ?? 0 : 0;
  const total = cat ? q.data?.categories?.[cat] ?? 0 : statusTotal;
  const anyone = Object.values(counts).some((n) => n > 0);
  return (
    <MarketingPage title="对标账号" intro="值得长期盯的创作者。跟踪中的账号每天抓一次主页；候选从爆款作者里自动产生，批准后才开始跟踪；长期没有爆款的自动降频、移除。">
      <div className="mb-4">
        <Tabs label="账号状态" value={status ?? ''} onChange={(v) => setSp(setParam(setParam(sp, 'cat', ''), 'status', v), { replace: true })} items={STATUS_ORDER.map((s) => ({ value: s, label: `${CREATOR_STATUS_LABEL[s]} ${counts[s] ?? 0}` }))} />
        {status && <p className="mt-2 max-w-3xl text-sm text-fg-tertiary">{STATUS_HINT[status]}{status === 'candidate' && !user ? ' 管理员登录后，有提案的候选会出现批准入口。' : ''}</p>}
        {(cats.length > 1 || cat) && (
          <div className="mt-3">
            <Tabs label="账号分组" value={cat} onChange={(v) => setSp(setParam(sp, 'cat', v), { replace: true })}
              items={[{ value: '', label: `全部 ${statusTotal}` }, ...cats.map(([k, n]) => ({ value: k, label: `${categoryLabel(k === 'none' ? '' : k)} ${n}` }))]} />
          </div>
        )}
      </div>
      {q.error || (cq.error && !status) ? <ErrorBox error={q.error ?? cq.error} /> : !status || q.isLoading || q.isPlaceholderData ? <div className="card p-6"><Loading lines={6} /></div> : list.length ? (
        <div className="space-y-3">
          <p className="text-sm text-fg-tertiary">{total > list.length ? `共 ${total} 个，按 30 天爆款数与粉丝数显示前 ${list.length} 个。` : `共 ${list.length} 个，按 30 天爆款数与粉丝数排序。`}</p>
          <section aria-label={cat ? categoryLabel(cat === 'none' ? '' : cat) : '全部账号'} className="card overflow-hidden">
            <ul className="divide-y divide-border-l1">{list.map((c) => <CreatorRow key={`${c.platform}:${c.handle}`} c={c} admin={Boolean(user)} showCategory={!cat} />)}</ul>
          </section>
        </div>
      ) : <Empty icon={<Users size={18} />} text={cat ? `「${categoryLabel(cat === 'none' ? '' : cat)}」分组里没有${CREATOR_STATUS_LABEL[status]}的账号，点「全部」看这个状态下的所有账号` : anyone ? `没有${CREATOR_STATUS_LABEL[status]}的账号` : '还没有对标账号'} hint={anyone ? undefined : '起步名单由负责人审定后写入；之后爆款作者里反复出圈的会自动进候选，管理员批准后开始跟踪。'} />}
    </MarketingPage>
  );
}

// ---------- 竞品广告 ----------

/** 每家竞品最多显示几条（按首次投放从新到旧），一家投得多不会把别家挤出页面 */
const ADS_PER_ADVERTISER = 12;

function AdCard({ ad }: { ad: UgcAdView }) {
  const [broken, setBroken] = useState(false);
  const media = safeHttps(ad.media_url), landing = safeHttps(ad.landing_url);
  let host = '';
  try { host = landing ? new URL(landing).hostname.replace(/^www\./, '') : ''; } catch { host = ''; }
  const body = [ad.title, ad.text].filter(Boolean).join('\n\n');
  return (
    <article className="card flex flex-col overflow-hidden">
      {media && !broken && (
        <img src={media} alt={`${ad.advertiser} 的广告素材`} loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} className="aspect-[4/3] w-full bg-surface-l2 object-cover" />
      )}
      <div className="flex flex-1 flex-col p-4">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="chip chip-sm">{ad.network === 'meta' ? 'Meta' : 'Google'}</span>
          <span className={`inline-flex h-5 items-center rounded-full px-1.5 font-semibold ${ad.active ? 'bg-success/12 text-success' : 'bg-surface-l2 text-fg-tertiary'}`}>{ad.active ? '在投' : '已停投'}</span>
        </div>
        {body ? <p className="mt-2 line-clamp-6 whitespace-pre-wrap break-words text-sm leading-relaxed text-fg-secondary [overflow-wrap:anywhere]">{body}</p>
          : <p className="mt-2 text-sm text-fg-tertiary">这个平台不提供广告文案，只有素材图。</p>}
        {ad.cta && <p className="mt-2 text-sm"><span className="text-fg-tertiary">按钮：</span>{ad.cta}</p>}
        <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 pt-3 text-xs tabular-nums text-fg-tertiary">
          {ad.started_at && !ad.started_at.startsWith('1970') && <span>首次投放 {fmtDate(ad.started_at)}</span>}
          <span>最近看到 {fmtDate(ad.fetched_at)}</span>
          {host && <a href={landing} target="_blank" rel="noopener noreferrer" className="break-all text-fg-link hover:underline">落地页 {host}<span className="sr-only">（新窗口）</span></a>}
        </div>
      </div>
    </article>
  );
}

export function MarketingAds() {
  const [sp, setSp] = useSearchParams();
  const network = sp.get('network') || '';
  const active = sp.get('active') === '1';
  const q = useQuery({ queryKey: ['ugc', 'ads', network, active], queryFn: () => api.ugcAds({ network, active: active ? 'true' : '', days: 30, per_advertiser: ADS_PER_ADVERTISER, limit: 500 }) });
  // 分组顺序与总条数以接口的 advertisers 为准（条数是这个筛选条件下的全部，不是页面上显示的条数）
  const groups = useMemo(() => {
    const m = new Map<string, UgcAdView[]>();
    for (const a of q.data?.data ?? []) m.set(a.advertiser, [...(m.get(a.advertiser) ?? []), a]);
    return (q.data?.advertisers ?? []).filter((g) => m.has(g.advertiser)).map((g) => ({ name: g.advertiser || '未知', total: g.total, ads: m.get(g.advertiser)! }));
  }, [q.data]);
  return (
    <MarketingPage title="竞品广告" intro={`竞品在 Meta 和 Google 上投的广告，近 30 天看到过的都算，每周查一次；每家显示首次投放最新的 ${ADS_PER_ADVERTISER} 条。Meta 按竞品主页查，Google 按域名查；TikTok 广告库只覆盖欧盟和英国，没有接。`}>
      <div className="card rise mb-4 flex flex-wrap items-center gap-2 p-3">
        <Tabs label="广告平台" value={network} onChange={(v) => setSp(setParam(sp, 'network', v), { replace: true })} items={[{ value: '', label: '全部' }, { value: 'meta', label: 'Meta' }, { value: 'google', label: 'Google' }]} />
        <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg px-2 text-sm text-fg-secondary hover:bg-button-ghost-hover">
          <input type="checkbox" className="h-4 w-4 accent-[var(--color-accent)]" checked={active} onChange={(e) => setSp(setParam(sp, 'active', e.target.checked ? '1' : ''), { replace: true })} />只看在投
        </label>
      </div>
      {q.error ? <ErrorBox error={q.error} /> : q.isLoading ? <div className="card p-6"><Loading lines={6} /></div> : groups.length ? (
        <div className="space-y-8">
          {groups.map((g, gi) => (
            <section key={g.name} aria-labelledby={`ad-group-${gi}`}>
              <h2 id={`ad-group-${gi}`} className="mb-3 flex flex-wrap items-baseline gap-x-2 text-lg font-semibold tracking-tight">
                <span className="break-words">{g.name}</span>
                <span className="text-sm font-normal tabular-nums text-fg-tertiary">{g.total > g.ads.length ? `共 ${g.total} 条，显示最近 ${g.ads.length} 条` : `${g.total} 条`}</span>
              </h2>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{g.ads.map((a) => <AdCard key={`${a.network}:${a.ad_id}`} ad={a} />)}</div>
            </section>
          ))}
        </div>
      ) : <Empty icon={<Megaphone size={18} />} text={network || active ? '这个筛选条件下没有广告' : '还没有竞品广告'} hint={network || active ? undefined : '竞品广告每 7 天查一次，第一次查完后这里就有数据。'} />}
    </MarketingPage>
  );
}
