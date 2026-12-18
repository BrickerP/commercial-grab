import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileDown, FileText, Image, RotateCw } from 'kubai-icons-react/line';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { WEEKLY_CSS, isTaskPending, weeklyArticle, weeklyReceipt } from '@medo-radar/shared';
import { Empty, ErrorBox, Loading, Select } from '../components/ui';
import { api, type WeeklyMeta } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDateTime } from '../lib/format';
import { downloadWeeklyPng } from '../lib/weekly-export';

const md = (day: string) => `${day.slice(5, 7)}-${day.slice(8, 10)}`;
const range = (m: Pick<WeeklyMeta, 'period_start' | 'period_end'>) =>
  m.period_start + ' ～ ' + (m.period_start.slice(0,4) === m.period_end.slice(0,4) ? md(m.period_end) : m.period_end);
/** 页面的基础样式会清掉列表符号；周报样式是为单文件下载写的，这里在页面里补回来，长图也用它 */
const PAGE_FIX = '.wk ul { list-style: disc; } .wk ol { list-style: decimal; } .wk li { display: list-item; }';
const REGEN_POLL_MS = 5000;

type HrefOf = (docId: string) => string;

function ListItem({ m, active, hrefOf }: { m: WeeklyMeta; active: boolean; hrefOf: HrefOf }) {
  return (
    <Link to={hrefOf(m.doc_id)} aria-current={active ? 'page' : undefined}
      className={`block rounded-xl border p-3.5 transition-colors ${active ? 'border-accent/50 bg-surface-elevated shadow-sm' : 'border-border-l1 hover:bg-button-ghost-hover'}`}>
      <span className="flex items-center gap-2 text-sm font-medium tabular-nums">
        {range(m)}
        {m.kind === 'summary' && <span className="rounded-full bg-accent/15 px-2 py-px text-xs font-semibold text-accent">汇总</span>}
      </span>
      <span className="mt-1 line-clamp-3 block text-[13px] leading-relaxed text-fg-secondary">{m.headline || m.title}</span>
    </Link>
  );
}

function useRegenerate(admin: boolean) {
  const qc = useQueryClient();
  const start = useMutation({
    mutationFn: (target: WeeklyMeta) => api.runTask('weekly_report', { week_start:target.period_start, force:true }),
  });
  const runId = start.data?.run_id;
  const target = start.variables;
  const receipt = useQuery({
    queryKey: ['weekly-task', runId],
    enabled: admin && !!runId && !!target,
    queryFn: async () => {
      if (!runId || !target) throw new Error('缺少这次周报的任务记录');
      const task = await api.task(runId);
      const result = weeklyReceipt(task, {runId, docId:target.doc_id, previous:target.version});
      if (result.status === 'done') await qc.invalidateQueries({queryKey:['weekly']});
      return result;
    },
    refetchInterval: (q) => !q.state.error && isTaskPending(q.state.data?.status) ? REGEN_POLL_MS : false,
    staleTime: Infinity,
    retry: false,
  });
  const busy = start.isPending || Boolean(runId && (!receipt.data || isTaskPending(receipt.data.status)));
  return { start, target, receipt, busy };
}

function GenerationNotice({ generation }: { generation: ReturnType<typeof useRegenerate> }) {
  const { start, target, receipt, busy } = generation;
  if (!target) return null;
  const result = receipt.data;
  const pending = receipt.error || result?.status === 'invalid';
  const message = start.error || start.isSuccess && !start.data.run_id ? '未取得任务编号，尚未确认提交成功。'
    : pending ? '暂未核实任务结果，原周报仍可查看。'
    : result?.status === 'queued' ? '已提交，等任务进程开始生成，完成后自动刷新。'
    : busy ? '正在生成，完成后自动刷新。'
    : result?.status === 'done' ? '已生成第 ' + result.version + ' 版。'
    : result?.status === 'skipped' ? '本次没有生成新版本。'
    : '生成失败，原版本已保留，可稍后重试。';
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg bg-surface-l1 p-3 text-sm" role="status">
      <strong>{range(target)}</strong><span>{message}</span>
      {pending && <button type="button" className="btn-secondary btn-sm" disabled={receipt.isFetching}
        onClick={() => void receipt.refetch()}>重新核对</button>}
      {!busy && <button type="button" className="btn-ghost btn-sm" onClick={() => start.reset()}>关闭</button>}
    </div>
  );
}

function WeeklyReader({ meta, admin, generation }: {
  meta: WeeklyMeta; admin: boolean; generation: ReturnType<typeof useRegenerate>;
}) {
  const [version, setVersion] = useState<number>();
  const [shot, setShot] = useState({busy:false,error:''});
  const history = useQuery({
    queryKey: ['weekly',meta.doc_id,'versions',meta.version],
    queryFn: () => api.weeklyVersions(meta.doc_id),
    enabled: admin && meta.version > 1,
  });
  const chosen = admin ? version : undefined;
  const doc = useQuery({
    queryKey: ['weekly',meta.doc_id,chosen ?? 'latest',chosen ?? meta.version],
    queryFn: () => api.weeklyDoc(meta.doc_id,chosen),
  });
  const value = doc.data;
  const html = useMemo(() => value ? weeklyArticle(value) : '',[value]);
  const saveImage = async () => {
    if (!value) return;
    setShot({busy:true,error:''});
    try { await downloadWeeklyPng(value); setShot({busy:false,error:''}); }
    catch { setShot({busy:false,error:'长图生成失败，仍可下载 HTML。'}); }
  };
  // 历史汇总及旧周期的周报只供回看，任务只接受完整的周一至周日。
  const canGenerate = admin && chosen === undefined && meta.kind === 'weekly'
    && meta.doc_id === 'w-' + meta.period_start && new Date(meta.period_start + 'T00:00:00Z').getUTCDay() === 1;
  const historical = (history.data?.items ?? []).filter((v) => v.version < meta.version);
  return (
    <section aria-label="周报正文" className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {admin && meta.version > 1 && <Select label="周报版本" value={chosen?.toString() ?? ''}
          onChange={(v) => setVersion(v ? Number(v) : undefined)}
          options={[{value:'',label:'最新版本'},...historical.map((v) => ({
            value:String(v.version),label:'第 ' + v.version + ' 版 · ' + fmtDateTime(v.built_at),
          }))]} />}
        <button type="button" className="btn-filled" disabled={!value || shot.busy} onClick={saveImage}>
          <Image size={16} aria-hidden="true" />{shot.busy ? '生成中…' : '保存长图'}</button>
        {value && <a className="btn-secondary" href={`/api/weekly/${encodeURIComponent(value.doc_id)}/download${admin ? '?version=' + value.version : ''}`} download>
          <FileDown size={16} aria-hidden="true" />下载 HTML</a>}
        {canGenerate && <button type="button" className="btn-secondary" disabled={!value || generation.busy}
          onClick={() => generation.start.mutate(value ?? meta)}>
          <RotateCw size={16} aria-hidden="true" />重新生成</button>}
      </div>
      {value && <p className="mb-4 text-xs text-fg-tertiary">
        {chosen !== undefined ? '历史版本 · ' : ''}第 {value.version} 版 · {fmtDateTime(value.built_at)}
        {value.note && <span> · {value.note}</span>}
      </p>}
      {history.error && <p role="alert" className="mb-3 text-sm text-danger">历史版本加载失败。
        <button type="button" className="btn-secondary btn-sm" onClick={() => void history.refetch()}>重新读取</button></p>}
      {shot.error && <p role="alert" className="mb-3 text-sm text-danger">{shot.error}</p>}
      {doc.isLoading && <Loading lines={6} />}
      {doc.error && <ErrorBox error={doc.error} />}
      {html && <div className="overflow-x-auto rounded-2xl border border-border-l1 bg-white shadow-sm" style={{colorScheme:'light'}}>
        <div dangerouslySetInnerHTML={{ __html:html }} />
      </div>}
    </section>
  );
}

export function WeeklyContent({ docId, hrefOf }: { docId?: string; hrefOf: HrefOf }) {
  const nav = useNavigate();
  const { can } = useAuth();
  const admin = can('admin');
  const list = useQuery({ queryKey: ['weekly'], queryFn: () => api.weekly() });
  const items = useMemo(() => [...(list.data?.items ?? [])].sort((a, b) => b.period_end.localeCompare(a.period_end) || b.period_start.localeCompare(a.period_start)), [list.data]);
  const selectedId = docId ?? items[0]?.doc_id;
  const meta = items.find((m) => m.doc_id === selectedId);
  const generation = useRegenerate(admin);
  return (
    <>
      <style>{WEEKLY_CSS + PAGE_FIX}</style>
      {admin && <GenerationNotice generation={generation} />}
      {list.isLoading && <Loading lines={5} />}
      {list.error && <ErrorBox error={list.error} />}
      {list.data && !items.length && <Empty icon={<FileText size={18} />} text="还没有周报" hint="每周一 09:00（北京时间）在日报之后生成。" />}
      {items.length > 0 && (
        <div className="lg:grid lg:grid-cols-[19rem_minmax(0,1fr)] lg:gap-8">
          {/* 手机与平板：下拉切换 */}
          <div className="mb-4 lg:hidden">
            <Select label="选择周报" className="w-full" value={meta?.doc_id ?? ''} onChange={(v) => nav(hrefOf(v))}
              options={[...(!meta ? [{value:'',label:'请选择周报'}] : []),
                ...items.map((m) => ({ value:m.doc_id, label:(m.kind === 'summary' ? '汇总 ' : '') + range(m) }))]} />
          </div>
          {/* 桌面：左侧历史列表 */}
          <nav aria-label="历史周报" className="hidden lg:block">
            <ul className="sticky top-6 max-h-[calc(100dvh-3rem)] space-y-2 overflow-y-auto pr-1">
              {items.map((m) => <li key={m.doc_id}><ListItem m={m} active={m.doc_id === selectedId} hrefOf={hrefOf} /></li>)}
            </ul>
          </nav>
          {meta ? <WeeklyReader key={meta.doc_id} meta={meta} admin={admin} generation={generation} /> :
            <Empty text="找不到所选周报" hint="请重新选择周报期次。" />}
        </div>
      )}
    </>
  );
}
