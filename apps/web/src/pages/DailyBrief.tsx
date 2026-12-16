import { CONTACT_LABEL, REQUEST_STRENGTH_LABEL, STAGE_LABEL, type ContactOpportunity, type DailyEdition, type OutreachStage } from '@medo-radar/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, BookOpen, ChevronLeft, ChevronRight, Clock, Newspaper, Search } from 'kubai-icons-react/line';
import { lazy, Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { actionLabel, day } from '../lib/format';
import { Evidence, Opening } from '../components/ContactAction';
import { EntityDrawer } from '../components/Drawer';
import { useDrawer } from '../lib/views';
import { Empty, ErrorBox, Loading, Modal, Page, Tabs } from '../components/ui';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';

const WeeklyContent = lazy(() => import('./Weekly').then((m) => ({ default: m.WeeklyContent })));
const briefKey = ['brief'];
const bj = { timeZone:'Asia/Shanghai' };
const dateLabel = (date: string) => new Date(date + 'T12:00:00+08:00')
  .toLocaleDateString('zh-CN', { ...bj, month:'long', day:'numeric', weekday:'long' });
const stateOf = (p: ContactOpportunity) => p.stage === 'new' ? 'new' :
  p.stage === 'won' || p.stage === 'skipped' ? 'closed' : 'active';
type Move = { item: ContactOpportunity; next: OutreachStage };
const changeText = (m: Move) => m.item.stage === 'new' && m.next === 'contacted' ? '确认已联系' : actionLabel(m.item.stage, m.next);

function News({ edition }: { edition: DailyEdition }) {
  const { show } = useDrawer();
  const [full, setFull] = useState(false);
  const { news, generatedAt, newsUnavailable } = edition;
  return (
    <section className="daily-news" aria-labelledby="news-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="news-heading">产品与行业要点</h2>
        {generatedAt && <time dateTime={generatedAt} className="text-xs text-fg-tertiary">
          {new Date(generatedAt).toLocaleTimeString('zh-CN', { ...bj, hour:'2-digit', minute:'2-digit',hour12:false })} 更新</time>}
      </div>
      {!news.length && <p className="mt-2 text-sm text-fg-tertiary">{newsUnavailable ? '今日要点暂时无法读取。' :
        generatedAt ? '今天没有需要处理的新动态。' : '今天的产品要点尚未生成。'}</p>}
      <ul>
        {(full ? news : news.slice(0,3)).map((item) => {
          const content = <><span className="min-w-0"><strong>{item.title}</strong>
            {item.body && item.body !== item.title && <span className="mt-1 block text-sm text-fg-secondary">{item.body}</span>}</span>
            {item.ref_type === 'mention' ? <ArrowUpRight size={16} /> : <ChevronRight size={16} />}</>;
          const type = item.ref_type;
          return <li key={type + item.ref_id}>
            {type === 'mention' ? <a className="news-line" target="_blank" rel="noreferrer" href={item.urls[0]}>{content}</a> :
              (type === 'card' || type === 'suggestion') && <button type="button" className="news-line" onClick={() => show(type,item.ref_id)}>{content}</button>}
          </li>;
        })}
      </ul>
      {news.length > 3 && <button type="button" className="brief-link mt-3" onClick={() => setFull(!full)}>{full ? '收起' : '展开其余 ' + (news.length - 3) + ' 条'}</button>}
    </section>
  );
}

function Project({ item, choose, pending, now }: { item: ContactOpportunity; choose: (m: Move) => void; pending: boolean; now: number }) {
  const { can } = useAuth();
  const [proof, setProof] = useState(false);
  const [expanded,setExpanded] = useState(false);
  const isNew = item.stage === 'new';
  const closed = stateOf(item) === 'closed';
  const [expired, setExpired] = useState(() => Date.parse(item.expiresAt) <= Date.now());
  useEffect(() => {
    let timer: number;
    const check = () => {
      const ms = Date.parse(item.expiresAt) - Date.now();
      if (ms > 0) timer = window.setTimeout(check, Math.min(ms, 2_147_000_000));
      else setExpired(true);
    };
    check();
    return () => clearTimeout(timer);
  },[item.expiresAt]);
  const valid = item.route && !expired;
  const link = valid && item.mine && !closed ? item.route : null;
  const write = can('lead_write') && item.mine;
  const strength = item.direct ? item.requestStrength ?? 'explicit' : null;
  const strengthLabel = strength ? REQUEST_STRENGTH_LABEL[strength] : '合作假设';
  const remainingDays = Math.max(0, Math.ceil((Date.parse(item.expiresAt) - now) / 86400_000));
  const routeVerified = item.route?.verifiedAt
    ? new Date(item.route.verifiedAt).toLocaleString('zh-CN', { ...bj, month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false })
    : '';
  return (
    <article className="daily-project" aria-label={item.who}>
      <div className="project-meta">
        <span className={`project-kind${strength === 'pain' ? ' is-pain' : strength === 'exploratory' ? ' is-exploratory' : ''}`}>{strengthLabel}</span>
        {item.region && <span>{item.region}</span>}
        <time dateTime={item.postedAt ?? item.collectedAt}>{day(item.postedAt ?? item.collectedAt)}{item.postedAt ? ' 发布' : ' 收录'}</time>
        <button className="brief-link ml-auto" type="button" onClick={() => setProof(true)}>
          <BookOpen size={16} /> 查看依据</button>
      </div>
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-secondary" aria-label="入口核验与有效期">
        {routeVerified && <span>入口核验于 {routeVerified}</span>}
        <span className={remainingDays <= 3 ? 'text-warning' : undefined}>{expired ? '入口已过期' : remainingDays <= 3 ? `入口仅剩 ${remainingDays} 天有效` : `入口还有 ${remainingDays} 天有效`}</span>
        {strength === 'pain' && <span>原文为体验／痛点反馈，建议先判断是否值得联系</span>}
        {strength === 'exploratory' && <span>原文未明确发出请求，建议先判断需求是否成熟</span>}
      </div>
      <h2>{item.who}</h2>
      <h3>{item.headline}</h3>
      <p className="project-context">{item.context}</p>
      {item.hypothesis && <div className="hypothesis">
        <button type="button" className="brief-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起合作思路' : '为什么考虑合作'}<ChevronRight size={14} className={expanded ? 'rotate-90' : ''} />
        </button>
        {expanded && <p>{item.hypothesis}</p>}
      </div>}
      {!closed && item.angle && <p className="project-angle"><span>先确认</span>{item.angle}</p>}
      {!isNew && <p className="flex items-center gap-2 text-sm text-fg-secondary"><Clock size={15} />
        {STAGE_LABEL[item.stage]} · {day(item.updatedAt)} 更新</p>}
      {isNew && link && item.opening && <Opening item={item} />}
      {!isNew && link && item.opening && <details className="mt-4"><summary className="brief-link">回看开场白</summary><Opening item={item} /></details>}
      <div className="project-actions">
        {link && <a className="btn-filled" href={link.url} target={link.kind === 'email' ? undefined : '_blank'} rel="noreferrer"
          onClick={(ev) => { if (Date.parse(item.expiresAt) <= Date.now()) { ev.preventDefault(); window.location.reload(); } }}>
          {CONTACT_LABEL[link.kind]}<ArrowUpRight size={16} /></a>}
        {write && (isNew || closed ? item.next.map((next) => <button type="button" key={next}
          className={next === 'skipped' ? 'btn-ghost' : 'btn-secondary'} disabled={pending}
          onClick={() => choose({item,next})}>{changeText({item,next})}</button>) :
          <select className="input w-auto" aria-label="更新跟进进度" value="" disabled={pending}
            onChange={(ev) => { const next = item.next.find((v) => v === ev.target.value); if (next) choose({item,next}); }}>
            <option value="" disabled>更新进度</option>
            {item.next.map((next) => <option key={next} value={next}>{changeText({item,next})}</option>)}
          </select>)}
        {!item.mine && <span className="text-sm text-fg-secondary">已有团队成员跟进</span>}
        {item.mine && !valid && !closed && <span className="text-sm text-fg-secondary">联系入口已失效</span>}
      </div>
      {proof && <Evidence item={item} close={() => setProof(false)} />}
    </article>
  );
}

function Today({ now }: { now: number }) {
  const [sp, setSp] = useSearchParams();
  const { open: detail } = useDrawer();
  const [keyword,setKeyword] = useState('');
  const [confirm,setConfirm] = useState<Move | null>(null);
  const [notice,setNotice] = useState<{ text: string; undo?: Move } | null>(null);
  const qc = useQueryClient();
  const query = useQuery({ queryKey:briefKey, queryFn: api.brief, refetchInterval:60_000, staleTime:15_000, refetchOnWindowFocus:true });
  const mutation = useMutation({
    mutationFn: ({ item, next }: Move) => api.progress(item.id,item.revision,next),
    onSuccess: (result,{item}) => {
      const updated = { ...item,...result, updatedAt:new Date().toISOString() };
      qc.setQueryData<DailyEdition>(briefKey,(old) => old && { ...old, items:old.items.map((r) => r.id === item.id ? updated : r) });
      setNotice({ text:item.who + ' · ' + STAGE_LABEL[result.stage],
        undo:result.next.includes(item.stage) ? { item:updated, next:item.stage } : undefined });
      setConfirm(null);
    },
    onError: () => setConfirm(null),
    onSettled: () => qc.invalidateQueries({ queryKey:briefKey }),
  });
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null),7000);
    return () => clearTimeout(timer);
  },[notice]);
  const data = query.data;
  if (!data) return query.error ? <ErrorBox error={query.error} /> : <Loading lines={7} />;
  const fresh = data.items.filter((p) => stateOf(p) === 'new');
  const recent = (a: ContactOpportunity,b: ContactOpportunity) => b.updatedAt.localeCompare(a.updatedAt);
  const active = data.items.filter((p) => stateOf(p) === 'active').sort(recent);
  const closed = data.items.filter((p) => stateOf(p) === 'closed').sort(recent);
  const groups = [
    { value:'new', label:'推荐联系', items:fresh },
    { value:'active', label:'跟进中', items:active },
    { value:'closed', label:'已处理', items:closed },
  ];
  const group = groups.find((g) => g.value === sp.get('list')) ?? (fresh.length || !active.length ? groups[0] : groups[1]);
  const term = keyword.trim().toLowerCase();
  const items = group.items.filter((r) => !term || [r.who,r.region,r.headline,r.context].join(' ').toLowerCase().includes(term));
  const current = items.find((p) => p.id === sp.get('project')) ?? items[0];
  const index = items.indexOf(current);
  const open = (v: string, item?: ContactOpportunity) => {
    const params = new URLSearchParams({ list:v });
    if (item) params.set('project',item.id);
    if (group.value !== v) setKeyword('');
    setSp(params,{replace:true});
  };
  const select = (item: ContactOpportunity) => {
    open(group.value,item);
    if (window.matchMedia('(max-width: 799px)').matches) document.getElementById('today-action')?.scrollIntoView({block:'start'});
  };
  return (
    <>
      <div className="brief-switch">
        <Tabs label="联系进度" value={group.value} onChange={(v) => open(v)}
          items={groups.map((g) => ({value:g.value,label:g.label,count:g.items.length}))} />
        {items.length > 1 && <div className="step-through">
          <button type="button" className="btn-icon" aria-label="上一条" disabled={index <= 0} onClick={() => select(items[index-1])}><ChevronLeft size={16} /></button>
          <span>{index + 1} / {items.length}</span>
          <button type="button" className="btn-icon" aria-label="下一条" disabled={index === items.length-1} onClick={() => select(items[index+1])}><ChevronRight size={16} /></button>
        </div>}
      </div>
      {query.error && <p className="mb-3 text-sm text-warning" role="alert">刷新失败，当前显示上次加载的内容。<button type="button" className="brief-link" onClick={() => query.refetch()}>重试</button></p>}
      {mutation.error && <div role="alert" className="mb-3 text-danger">{mutation.error.message} <button type="button" className="brief-link" onClick={mutation.reset}>关闭</button></div>}
      {notice && <div className="brief-notice" role="status">{notice.text}
        {notice.undo && <button type="button" className="brief-link" disabled={mutation.isPending} onClick={() => { setNotice(null); mutation.mutate(notice.undo!); }}>撤销</button>}
      </div>}
      <div className="brief-layout">
        <div id="today-action" className="min-w-0">
          {current ? <Project key={current.id + current.revision} item={current} choose={setConfirm} pending={mutation.isPending} now={now} /> :
            <Empty icon={<Newspaper size={20} />} text={term ? '没有符合条件的项目' :
              group.value === 'new' ? '暂无符合联系条件的项目' : group.value === 'active' ? '暂无跟进中的项目' : '暂无处理记录'}
              hint={term ? <button type="button" className="brief-link" onClick={() => setKeyword('')}>清除搜索</button> : undefined} />}
        </div>
        {group.items.length > 1 && <aside className="reading-list" aria-label="联系清单">
          <label className="brief-search">
            <Search size={16} /><input aria-label="搜索联系人和业务" type="search" placeholder="搜索联系人和业务" value={keyword} onChange={(e) => setKeyword(e.target.value)} />
          </label>
          <ol>
            {items.map((p,i) => <li key={p.id}>
              <button type="button" aria-current={p.id === current?.id ? 'true':undefined} onClick={() => select(p)}>
                <span className="item-index">{String(i+1).padStart(2,'0')}</span>
                <span className="min-w-0"><strong>{p.who}</strong><span className="line-clamp-2">{p.headline}</span>
                  {p.stage !== 'new' && <span className="mt-1 block text-xs">{STAGE_LABEL[p.stage]}</span>}</span>
              </button>
            </li>)}
          </ol>
        </aside>}
        <News edition={data} />
      </div>
      {confirm && <Modal title={changeText(confirm)} onClose={() => setConfirm(null)}>
        <p className="mb-2 font-semibold">{confirm.item.who}</p>
        <p className="text-sm text-fg-secondary">{confirm.item.headline}</p>
        <p className="mt-3 text-sm">{confirm.next === 'contacted' && confirm.item.stage === 'new' ?
          '请在实际联系对方后再确认。这里只记录进度，不会发送消息。' : '将这项工作的进度更新为「' + STAGE_LABEL[confirm.next] + '」？'}</p>
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={() => setConfirm(null)}>取消</button>
          <button type="button" className="btn-filled" disabled={mutation.isPending} onClick={() => mutation.mutate(confirm)}>确认记录</button>
        </div>
      </Modal>}
      {detail && (detail.kind === 'card' || detail.kind === 'suggestion') &&
        data.news.some((it) => it.ref_type === detail.kind && it.ref_id === detail.id) && <EntityDrawer />}
    </>
  );
}

export function DailyBrief() {
  const [sp,setSp] = useSearchParams();
  const weekly = sp.get('period') === 'week';
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()),60_000);
    return () => clearInterval(timer);
  },[]);
  const date = new Date(clock).toLocaleDateString('sv-SE',bj);
  return (
    <Page title={weekly ? '周报' : <span className="daily-title">日报 <span>{dateLabel(date)}</span></span>} wide
      actions={<button className="btn-secondary" type="button" onClick={() => setSp(weekly ? {} : { period:'week' })}>
        <Newspaper size={16} />{weekly ? '回到日报' : '查看周报'}</button>}>
      {weekly ? <Suspense fallback={<Loading lines={5} />}><WeeklyContent docId={sp.get('doc') ?? undefined}
        hrefOf={(id) => '/?period=week&doc=' + encodeURIComponent(id)} /></Suspense> : <Today now={clock} />}
    </Page>
  );
}
