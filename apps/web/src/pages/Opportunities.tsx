import { useQuery } from '@tanstack/react-query';
import { Copy, MessagesSquare } from 'kubai-icons-react';
import { Check, X } from 'kubai-icons-react/line';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Empty, ErrorBox, Loading, Select, Tabs } from '../components/ui';
import { api, OPP_REQUESTER_LABEL, OPP_SCENARIO_LABEL, OPP_SCENARIOS, REPLY_POLICY_LABEL, type OppItemView, type OppScenario, type ReplyPolicy } from '../lib/api';
import { timeAgo } from '../lib/format';
import { copyText, safeHttps } from '../lib/marketing';
import { MarketingPage } from './Marketing';

/** 视图：默认只看还能回复的合格帖（没锁、没归档、7 天内）；「全部合格」含已经不能回的；「不合格」给运营复核模型判得对不对。 */
const VIEWS = [{ value: 'open', label: '可回复' }, { value: 'qualified', label: '全部合格' }, { value: 'rejected', label: '不合格' }] as const;
type View = (typeof VIEWS)[number]['value'];
const DAYS = [{ value: '3', label: '近 3 天' }, { value: '7', label: '近 7 天' }, { value: '14', label: '近 14 天' }, { value: '30', label: '近 30 天' }];
const LIMIT = 100;

/** 版规口径：颜色只是辅助，文字里总带着口径 */
const POLICY_STYLE: Record<ReplyPolicy, string> = {
  can_mention_tool: 'bg-success/12 text-success',
  advice_only: 'bg-warning/12 text-warning',
  no_reply: 'bg-surface-l2 text-fg-tertiary',
};
function PolicyBadge({ p }: { p: ReplyPolicy }) {
  return <span className={`inline-flex h-6 items-center rounded-full px-2 text-xs font-semibold ${POLICY_STYLE[p] ?? POLICY_STYLE.no_reply}`}>{REPLY_POLICY_LABEL[p] ?? p}</span>;
}

/** 复制回复切入点：成功或失败都用文字告诉读屏软件 */
function CopyAngle({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const run = async () => {
    setState((await copyText(text)) ? 'ok' : 'fail');
    window.setTimeout(() => setState('idle'), 2000);
  };
  return (
    <>
      <button type="button" className="btn-secondary btn-sm" onClick={run}>
        {state === 'ok' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{state === 'ok' ? '已复制' : '复制切入点'}
      </button>
      <span className="sr-only" aria-live="polite">{state === 'ok' ? '回复切入点已复制到剪贴板' : state === 'fail' ? '复制失败，请手动选择文字' : ''}</span>
    </>
  );
}

/** 帖子原文：长的先收起，可展开；保留换行，长链接也能断行 */
function Original({ it }: { it: OppItemView }) {
  const [open, setOpen] = useState(false);
  const body = it.text.trim();
  if (!body) return null;
  const long = body.length > 280 || body.split('\n').length > 5;
  return (
    <div className="mt-3 rounded-xl bg-surface-inset px-3.5 py-3">
      <p lang="en" className={`whitespace-pre-wrap break-words text-sm leading-relaxed text-fg-secondary [overflow-wrap:anywhere] ${long && !open ? 'line-clamp-5' : ''}`}>{body}</p>
      {long && <button type="button" className="mt-1.5 text-sm font-medium text-fg-link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '收起原文' : '展开原文全文'}</button>}
    </div>
  );
}

/** 一条机会帖：中文概括与回复切入点在前（运营要的），原文在中间，出处与状态在后。 */
function OppCard({ it }: { it: OppItemView }) {
  const j = it.judgment!;
  const who = [j.requester_type !== 'unknown' ? OPP_REQUESTER_LABEL[j.requester_type] : '', j.industry !== 'unknown' ? j.industry : '', j.region_hint !== 'unknown' ? j.region_hint : ''].filter(Boolean);
  const url = safeHttps(it.url);
  return (
    <article className="card p-5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-fg-tertiary">
        <span className="chip chip-sm font-medium text-fg-primary">r/{it.community}</span>
        <time dateTime={it.published_at} className="tabular-nums">{timeAgo(it.published_at)}</time>
        <span className="tabular-nums">{it.comments} 条评论</span>
        {it.locked && <span className="chip chip-sm">已锁帖</span>}
        {it.archived && <span className="chip chip-sm">已归档</span>}
        {!it.locked && !it.archived && !it.open && <span className="chip chip-sm">超过 7 天</span>}
      </div>
      <h3 className="mt-2 break-words text-base font-semibold leading-snug text-fg-primary [overflow-wrap:anywhere]">{j.summary_zh || it.title}</h3>
      {j.summary_zh && it.title && <p lang="en" className="mt-1 break-words text-sm text-fg-tertiary [overflow-wrap:anywhere]">{it.title}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        <PolicyBadge p={it.reply_policy} />
        {j.suspected_planted && <span className="chip chip-sm border-danger/40 bg-danger/10 font-semibold text-danger">疑似托帖，回复前核实</span>}
        {j.asks_for_tool && <span className="chip chip-sm">在问用什么工具</span>}
        {who.map((m) => <span key={m} className="chip chip-sm max-w-full break-words">{m}</span>)}
      </div>
      {j.reply_angle_zh && (
        <p className="mt-3 text-sm leading-relaxed"><span className="mr-1.5 text-fg-tertiary">回复切入点：</span><span className="text-fg-secondary">{j.reply_angle_zh}</span></p>
      )}
      <Original it={it} />
      <footer className="mt-3 flex flex-wrap items-center justify-end gap-2 text-sm">
        {url && <a href={url} target="_blank" rel="noopener noreferrer" className="btn-ghost btn-sm">看原帖<span aria-hidden="true">↗</span><span className="sr-only">（新窗口）</span></a>}
        {j.reply_angle_zh && <CopyAngle text={j.reply_angle_zh} />}
      </footer>
    </article>
  );
}

/** 营销 › 机会帖：按场景分三栏，默认只看还能回复的合格帖。只读线索，回复由运营人工发。 */
export function Opportunities() {
  const [sp, setSp] = useSearchParams();
  const view = (VIEWS.some((v) => v.value === sp.get('view')) ? sp.get('view') : 'open') as View;
  const days = DAYS.some((d) => d.value === sp.get('days')) ? sp.get('days')! : '7';
  const community = sp.get('community') || '';
  /** 网页默认带上疑似托帖（醒目标出，交给运营核实），一键隐藏；对外接口默认不返回 */
  const hidePlanted = sp.get('planted') === '0';
  /** 筛选条件都在地址里，复制链接给别人看到的是同一份；默认值不写进地址 */
  const set = (k: string, v: string, def = '') => { const n = new URLSearchParams(sp); if (v && v !== def) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  // qs() 会丢掉值为 false 的参数，接口里 qualified 默认 true，所以写成字符串
  const params = { days, community, qualified: view === 'rejected' ? 'false' : 'true', open: view === 'open', include_planted: !hidePlanted, limit: LIMIT };
  const q = useQuery({ queryKey: ['opportunities', params], queryFn: () => api.opportunities(params) });
  const comms = useQuery({ queryKey: ['opportunities', 'communities'], queryFn: api.oppCommunities, staleTime: 300_000 });
  const items = q.data?.data ?? [];
  const by = (s: OppScenario) => items.filter((it) => it.judgment?.scenario === s);
  const filtered = view !== 'open' || days !== '7' || Boolean(community) || hidePlanted;
  const what = view === 'open' ? '还能回复的合格帖' : view === 'qualified' ? '合格帖' : '判成不合格的帖子';
  return (
    <MarketingPage title="社区机会帖" intro="Reddit 小商家与无代码版块里，店主在找预约页、客户门户或建站做法的求助帖。雷达只采集和判定，回复由运营用真实账号人工发出：按每条的版规口径写，提到 MeDo 要披露关系，切入点只是要点，不要直接贴。">
      <form className="card rise mb-4 p-3" onSubmit={(e) => e.preventDefault()} aria-label="筛选机会帖">
        <div className="flex flex-wrap items-center gap-2">
          <Tabs label="看哪些帖子" value={view} onChange={(v) => set('view', v, 'open')} items={VIEWS.map((v) => ({ value: v.value, label: v.label }))} />
          <Select label="版块" value={community} onChange={(v) => set('community', v)} options={[{ value: '', label: '全部版块' }, ...(comms.data?.data ?? []).map((c) => ({ value: c.community, label: `r/${c.community}` }))]} />
          <Select label="时间范围" value={days} onChange={(v) => set('days', v, '7')} options={DAYS} />
          <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg px-2 text-sm text-fg-secondary hover:bg-button-ghost-hover">
            <input type="checkbox" className="h-4 w-4 accent-[var(--color-accent)]" checked={hidePlanted} onChange={(e) => set('planted', e.target.checked ? '0' : '')} />隐藏疑似托帖
          </label>
        </div>
        {community && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border-l1 pt-2">
            <span className="chip">版块：r/{community}<button type="button" className="-mr-1 grid h-5 w-5 place-items-center rounded-full hover:bg-button-ghost-hover" aria-label={`清除「版块：r/${community}」`} onClick={() => set('community', '')}><X size={12} /></button></span>
          </div>
        )}
      </form>
      {q.error ? <ErrorBox error={q.error} /> : q.isLoading ? <div className="card p-6"><Loading lines={6} /></div> : !items.length ? (
        <Empty icon={<MessagesSquare size={18} />} text={`${DAYS.find((d) => d.value === days)?.label}${community ? `在 r/${community} ` : ''}没有${what}`}
          hint={filtered ? '放宽时间范围、换一个视图或去掉版块筛选试试。' : '每天北京时间 15:20 与 22:20 各采一轮（Reddit 版块内搜索）并判定，合格帖一天约 1～2 条；上线第一轮会回看近 30 天，可以先切到「全部合格」看存量。'} />
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-3">
            {OPP_SCENARIOS.map((s) => {
              const list = by(s);
              return (
                <section key={s} aria-labelledby={`opp-${s}`} className="min-w-0">
                  <h2 id={`opp-${s}`} className="mb-2 flex items-baseline gap-2 px-1 text-base font-semibold">
                    {OPP_SCENARIO_LABEL[s]}<span className="text-sm font-normal tabular-nums text-fg-tertiary">{list.length} 条</span>
                  </h2>
                  {list.length ? <ul className="space-y-3">{list.map((it) => <li key={it.id}><OppCard it={it} /></li>)}</ul>
                    : <p className="rounded-xl border border-dashed border-border-l2 px-4 py-6 text-center text-sm text-fg-tertiary">这个场景暂时没有{what}</p>}
                </section>
              );
            })}
          </div>
          {q.data?.next_cursor && <p className="mt-4 text-sm text-fg-tertiary">只显示最新的 {LIMIT} 条：缩短时间范围或选一个版块看其余的。</p>}
        </>
      )}
    </MarketingPage>
  );
}
