import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight } from 'kubai-icons-react/line';
import { Link } from 'react-router-dom';
import { HighlightRow } from '../components/Highlights';
import { ErrorBox, Loading, MoreLink, Page } from '../components/ui';
import { api, SOURCE_HEALTH_LABEL, type DatasetCard, type OpenDatasetId, type SourceHealth } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtUsd, timeAgo } from '../lib/format';

/** 每个已开放的数据集从总览点进去先看哪一页、还能去哪几页。按 OpenDatasetId 做键：开放新数据集却没写入口，编译就过不了。 */
/** to 以 /v1 开头的是服务端页面（接口文档、JSON），用普通链接整页打开，不走前端路由 */
type EntryLink = { to: string; label: string };
/** empty：这一期还没有要点时的说明和该去哪看（不写就是「去看完整内容」指向主入口） */
const ENTRY: Record<OpenDatasetId, { main: EntryLink; more: EntryLink[]; empty?: { text: string; link: EntryLink } }> = {
  product_intel: { main: { to: '/brief', label: '看简报' }, more: [{ to: '/topics', label: '需求与话题' }, { to: '/blockers', label: '用户卡点' }, { to: '/timeline', label: '产品动态' }, { to: '/weekly', label: '周报' }] },
  marketing_ugc: { main: { to: '/marketing', label: '看每日精选' }, more: [{ to: '/marketing/hits', label: '爆款榜' }, { to: '/marketing/rising', label: '上升最快' }, { to: '/marketing/creators', label: '对标账号' }, { to: '/marketing/ads', label: '竞品广告' }], empty: { text: '每日精选每天北京时间 07:50 生成，首份在采集满一天后出现', link: { to: '/marketing/hits', label: '先看爆款榜' } } },
  opportunities: { main: { to: '/marketing/opportunities', label: '看机会帖' }, more: [{ to: '/v1/docs#tag-机会帖', label: '机会帖接口' }] },
};
const isServer = (to: string) => to.startsWith('/v1');
function EntryButton({ e }: { e: EntryLink }) {
  const inner = <>{e.label}<ArrowUpRight size={16} aria-hidden="true" /></>;
  return isServer(e.to) ? <a href={e.to} className="btn-secondary shrink-0">{inner}</a> : <Link to={e.to} className="btn-secondary shrink-0">{inner}</Link>;
}
function EntryMore({ e }: { e: EntryLink }) {
  if (!isServer(e.to)) return <MoreLink to={e.to}>{e.label}</MoreLink>;
  return <a href={e.to} className="inline-flex h-8 items-center rounded-lg px-2 text-sm text-fg-tertiary transition-colors hover:bg-button-ghost-hover hover:text-fg-primary">{e.label}<span aria-hidden="true" className="ml-1">→</span></a>;
}
/** stale：有过内容但这一期没有（标题已说明是哪天的），这时只给入口，不再说「还没生成」 */
function EmptyHighlights({ entry, stale }: { entry: (typeof ENTRY)[OpenDatasetId]; stale: boolean }) {
  const link = stale ? { to: entry.main.to, label: '去看最近一份' } : entry.empty?.link ?? { to: entry.main.to, label: '去看完整内容' };
  return (
    <p className="mt-2 text-sm text-fg-tertiary">{stale ? '这一期没有新的要点' : entry.empty?.text ?? '这一期还没有要点'}，
      {isServer(link.to) ? <a href={link.to} className="text-fg-link">{link.label}</a> : <Link to={link.to} className="text-fg-link">{link.label}</Link>}。</p>
  );
}
const md = (d: string) => `${Number(d.slice(5, 7))} 月 ${Number(d.slice(8, 10))} 日`;
const span = (p: DatasetCard['day']) => (p.start === p.end ? md(p.start) : `${md(p.start)} – ${md(p.end)}`);
/** 健康状态的颜色只是辅助，文字里总带着状态名 */
const HEALTH_DOT: Record<SourceHealth, string> = { healthy: 'bg-success', degraded: 'bg-warning', failed: 'bg-danger', unknown: 'bg-neutral-300' };

function Figure({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-sm text-fg-tertiary">{label}</dt>
      <dd className="mt-0.5 text-xl font-semibold tabular-nums tracking-tight">{value}{sub && <span className="ml-1.5 text-sm font-normal text-fg-tertiary">{sub}</span>}</dd>
    </div>
  );
}

function SourceHealthLine({ s }: { s: DatasetCard['sources'] }) {
  const shown = (['healthy', 'degraded', 'failed', 'unknown'] as SourceHealth[]).filter((h) => s[h] > 0);
  return (
    <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-fg-secondary">
      <Link to="/strategy" className="font-medium text-fg-primary hover:underline">{s.total} 个信息源</Link>
      {shown.map((h) => <span key={h} className="inline-flex items-center gap-1.5 tabular-nums"><span className={`h-2 w-2 rounded-full ${HEALTH_DOT[h]}`} aria-hidden="true" />{SOURCE_HEALTH_LABEL[h]} {s[h]}</span>)}
    </p>
  );
}

function DatasetSection({ d, admin }: { d: DatasetCard; admin: boolean }) {
  const entry = ENTRY[d.id as OpenDatasetId];
  const hid = `ds-${d.id}`;
  return (
    <section aria-labelledby={hid} className="card rise overflow-hidden">
      <div className="p-5 sm:p-7">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 max-w-2xl">
            <h2 id={hid} className="text-lg font-semibold tracking-tight">{d.name}</h2>
            <p className="mt-1 text-sm leading-relaxed text-fg-secondary">{d.description}</p>
          </div>
          <EntryButton e={entry.main} />
        </div>
        {/* 「今日」「近 7 天」和简报页是同一期、同一个数 */}
        <dl className={`mt-5 grid grid-cols-2 gap-x-6 gap-y-4 ${admin ? 'sm:grid-cols-4' : 'sm:grid-cols-3'}`}>
          {[d.day, d.week].map((p) => <Figure key={p.label} label={`${p.label} · ${span(p)}`} value={String(p.total)} sub={`${d.useful_label} ${p.useful}`} />)}
          <Figure label="最近一次采集" value={d.last_collect_at ? timeAgo(d.last_collect_at) : '还没有'} />
          {admin && d.month_spend_usd !== null && <Figure label="本月花费" value={fmtUsd(d.month_spend_usd)} sub={d.unlabeled ? `${d.unlabeled} 条待打标` : undefined} />}
        </dl>
        <div className="mt-4"><SourceHealthLine s={d.sources} /></div>
      </div>
      <div className="border-t border-border-l1 bg-surface-inset/50 px-5 py-4 sm:px-7">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-fg-secondary">{d.week.label}最值得先看的</h3>
          <span className="flex flex-wrap">{entry.more.map((m) => <EntryMore key={m.to} e={m} />)}</span>
        </div>
        {d.headline && <p className="mt-2 text-base font-medium leading-snug text-balance">{d.headline}</p>}
        {d.highlights.length
          ? <ol className="mt-2 space-y-0.5">{d.highlights.map((h, i) => <HighlightRow key={i} h={h} i={i} />)}</ol>
          : <EmptyHighlights entry={entry} stale={Boolean(d.headline)} />}
      </div>
    </section>
  );
}

/** 首页：雷达作为数据底座，有哪些数据集、各自的规模与健康，以及其他业务怎么接入。 */
export function Overview() {
  const { user } = useAuth();
  // 登录、退出后 useAuth 会让全部查询失效重拉，所以 key 不带身份
  const q = useQuery({ queryKey: ['datasets'], queryFn: api.datasets });
  return (
    <Page eyebrow="MeDo 雷达" title="数据底座总览" intro="雷达统一采集公开渠道的内容，判断、归并后按数据集提供给团队和其他业务。">
      {q.error && <ErrorBox error={q.error} />}
      {!q.data ? <div className="card p-7"><Loading lines={5} /></div> : (
        <div className="space-y-5">
          {q.data.items.map((d) => <DatasetSection key={d.id} d={d} admin={Boolean(user)} />)}
          <section aria-labelledby="access-title" className="rise rounded-2xl border border-border-l1 p-5 sm:p-6">
            <h2 id="access-title" className="font-semibold">接入数据</h2>
            <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-fg-secondary">
              其他业务通过只读接口拿这些数据，参数和返回字段见<a href="/v1/docs" className="ml-1 font-medium text-fg-link hover:underline">接口文档</a>。
              服务端调用要带一把 API Key，向雷达管理员申请，Key 只放在服务端；在公司网络内手工查询可以不带 Key。
            </p>
          </section>
        </div>
      )}
    </Page>
  );
}
