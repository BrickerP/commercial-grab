import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileDown, FileText, Image, RotateCw } from 'kubai-icons-react/line';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { WEEKLY_CSS, weeklyArticle } from '@medo-radar/shared';
import { Empty, ErrorBox, Loading, Page, Select } from '../components/ui';
import { api, type WeeklyMeta } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDateTime } from '../lib/format';
import { downloadWeeklyHtml, downloadWeeklyPng } from '../lib/weekly-export';

const md = (day: string) => `${day.slice(5, 7)}-${day.slice(8, 10)}`;
const range = (m: Pick<WeeklyMeta, 'period_start' | 'period_end'>) => `${md(m.period_start)} ～ ${md(m.period_end)}`;
/** 页面的基础样式会清掉列表符号；周报样式是为单文件下载写的，这里在页面里补回来，长图也用它 */
const PAGE_FIX = '.wk ul { list-style: disc; } .wk ol { list-style: decimal; } .wk li { display: list-item; }';
const REGEN_POLL_MS = 5000;
const REGEN_MAX_MS = 5 * 60_000;

type HrefOf = (docId: string) => string;
const weeklyHref: HrefOf = (docId) => `/weekly/${encodeURIComponent(docId)}`;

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

function useRegenerate(meta: WeeklyMeta | undefined) {
  const qc = useQueryClient();
  const [state, setState] = useState<{ busy: boolean; error: string }>({ busy: false, error: '' });
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const run = async () => {
    if (!meta) return;
    setState({ busy: true, error: '' });
    try {
      await api.runTask('weekly_report', { week_start: meta.period_start, force: true });
      const started = Date.now();
      // 后台任务：每隔几秒看一次这份周报有没有出新版本
      for (;;) {
        await new Promise((r) => setTimeout(r, REGEN_POLL_MS));
        if (!alive.current) return;
        const list = await api.weekly();
        const now = list.items.find((x) => x.doc_id === meta.doc_id);
        if (now && now.version > meta.version) break;
        if (Date.now() - started > REGEN_MAX_MS) throw new Error('等了 5 分钟还没有新版本，到「任务与费用」里看这次任务的结果');
      }
      await qc.invalidateQueries({ queryKey: ['weekly'] });
      setState({ busy: false, error: '' });
    } catch (e) {
      if (alive.current) setState({ busy: false, error: String((e as Error).message ?? e) });
    }
  };
  return { ...state, run };
}

export function Weekly() {
  const { docId } = useParams();
  return (
    <Page title="周报" eyebrow="每周一早上" intro="一周的趋势、团队采纳情况和线索转化，按人读的方式写成一页；可以保存成长图或下载成单个 HTML 文件转发。" wide>
      <WeeklyContent docId={docId} hrefOf={weeklyHref} />
    </Page>
  );
}

/** 周报列表 + 正文；每日简报页的「本周周报」也用它，hrefOf 决定切换周报时去哪 */
export function WeeklyContent({ docId, hrefOf }: { docId?: string; hrefOf: HrefOf }) {
  const nav = useNavigate();
  const { can } = useAuth();
  const admin = can('admin');
  const list = useQuery({ queryKey: ['weekly'], queryFn: () => api.weekly() });
  const items = useMemo(() => [...(list.data?.items ?? [])].sort((a, b) => b.period_end.localeCompare(a.period_end) || b.period_start.localeCompare(a.period_start)), [list.data]);
  const selectedId = docId && items.some((m) => m.doc_id === docId) ? docId : items[0]?.doc_id;
  const meta = items.find((m) => m.doc_id === selectedId);
  const doc = useQuery({ queryKey: ['weekly', selectedId, meta?.version], queryFn: () => api.weeklyDoc(selectedId!), enabled: Boolean(selectedId) });
  const html = useMemo(() => (doc.data ? weeklyArticle(doc.data) : ''), [doc.data]);
  const [shot, setShot] = useState<{ busy: boolean; error: string }>({ busy: false, error: '' });
  const regen = useRegenerate(admin ? meta : undefined);

  const saveImage = async () => {
    if (!doc.data) return;
    setShot({ busy: true, error: '' });
    try { await downloadWeeklyPng(doc.data); setShot({ busy: false, error: '' }); }
    catch (e) { setShot({ busy: false, error: `长图生成失败：${String((e as Error).message ?? e)}。可以先「下载 HTML」，用浏览器打开后自己截图。` }); }
  };

  const actions = (
    <>
      <button type="button" className="btn-filled" disabled={!doc.data || shot.busy} onClick={saveImage}><Image size={16} aria-hidden="true" />{shot.busy ? '生成中…' : '保存长图'}</button>
      <button type="button" className="btn-secondary" disabled={!doc.data} onClick={() => doc.data && downloadWeeklyHtml(doc.data)}><FileDown size={16} aria-hidden="true" />下载 HTML</button>
      {admin && meta?.kind === 'weekly' && <button type="button" className="btn-secondary" disabled={regen.busy} onClick={regen.run}><RotateCw size={16} className={regen.busy ? 'animate-spin' : ''} aria-hidden="true" />{regen.busy ? '重新生成中…' : '重新生成'}</button>}
    </>
  );

  return (
    <>
      <style>{WEEKLY_CSS + PAGE_FIX}</style>
      {list.isLoading && <Loading lines={5} />}
      {list.error && <ErrorBox error={list.error} />}
      {list.data && !items.length && <Empty icon={<FileText size={18} />} text="还没有周报" hint="每周一 09:00（北京时间）在每日简报之后生成；第一份生成后会出现在这里。" />}
      {items.length > 0 && (
        <div className="lg:grid lg:grid-cols-[19rem_minmax(0,1fr)] lg:gap-8">
          {/* 手机与平板：下拉切换 */}
          <div className="mb-4 lg:hidden">
            <Select label="选择周报" className="w-full" value={selectedId ?? ''} onChange={(v) => nav(hrefOf(v))}
              options={items.map((m) => ({ value: m.doc_id, label: `${m.kind === 'summary' ? '汇总 ' : ''}${range(m)}` }))} />
          </div>
          {/* 桌面：左侧历史列表 */}
          <nav aria-label="历史周报" className="hidden lg:block">
            <ul className="sticky top-6 max-h-[calc(100dvh-3rem)] space-y-2 overflow-y-auto pr-1">
              {items.map((m) => <li key={m.doc_id}><ListItem m={m} active={m.doc_id === selectedId} hrefOf={hrefOf} /></li>)}
            </ul>
          </nav>
          <section aria-label="周报正文" className="min-w-0">
            <div className="mb-4 flex flex-wrap items-center gap-2">
              {actions}
              {meta && <span className="ml-auto text-xs text-fg-quaternary">第 {meta.version} 版 · {fmtDateTime(meta.built_at)}{meta.note ? ` · ${meta.note}` : ''}</span>}
            </div>
            {shot.error && <p role="alert" className="mb-3 rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-danger">{shot.error}</p>}
            {regen.error && <p role="alert" className="mb-3 rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-danger">重新生成失败：{regen.error}</p>}
            {doc.isLoading && <Loading lines={6} />}
            {doc.error && <ErrorBox error={doc.error} />}
            {html && (
              <div className="overflow-x-auto rounded-2xl border border-border-l1 bg-white shadow-sm" style={{ colorScheme: 'light' }}>
                <div dangerouslySetInnerHTML={{ __html: html }} />
              </div>
            )}
          </section>
        </div>
      )}
    </>
  );
}
