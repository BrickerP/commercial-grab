import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Distribution, Empty, ErrorBox, Loading, Page, Section, Stat } from '../components/ui';
import { api, TASK_LABEL, type Task, type UsageView } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDateTime, fmtDuration, fmtUsd, fmtPrice } from '../lib/format';

const RUNNABLE = ['collect_hourly', 'collect_daily', 'collect_reddit', 'label', 'cluster', 'consolidate', 'digest', 'weekly_digest', 'review', 'audit', 'source_state', 'seed_defaults', 'recluster'] as const;
const STATUS_CLS: Record<string, string> = { running: 'text-info', done: 'text-success', failed: 'text-danger' };

function TaskRow({ t }: { t: Task }) {
  const [open, setOpen] = useState(false);
  const ms = t.finished_at ? new Date(t.finished_at.replace(' ', 'T') + 'Z').getTime() - new Date(t.started_at.replace(' ', 'T') + 'Z').getTime() : 0;
  let summary = '';
  try { const o = JSON.parse(t.output || '{}'); summary = summarize(t.kind, o); } catch { /* 非 JSON */ }
  return (
    <li className="card p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="font-medium">{TASK_LABEL[t.kind] ?? t.kind}</span>
        <span className={`text-xs font-medium ${STATUS_CLS[t.status] ?? ''}`}>{t.status === 'running' ? '运行中' : t.status === 'done' ? '完成' : '失败'}</span>
        <span className="text-xs text-fg-tertiary">{t.trigger === 'schedule' ? '定时' : t.trigger.replace('manual:', '手动 · ')}</span>
        <span className="text-xs text-fg-tertiary tabular-nums">{fmtDateTime(t.started_at)}{ms ? ` · ${fmtDuration(ms)}` : ''}</span>
        <span className="ml-auto text-xs text-fg-tertiary tabular-nums">{t.cost_usd ? fmtUsd(t.cost_usd) : ''}{t.tokens_in ? ` · ${((t.tokens_in + t.tokens_out) / 1000).toFixed(1)}k tok` : ''}</span>
      </div>
      {t.error && <p className="mt-2 break-words text-sm text-danger">{t.error}</p>}
      {summary && <p className="mt-2 text-sm text-fg-secondary">{summary}</p>}
      <button type="button" className="mt-2 text-xs text-fg-link" onClick={() => setOpen(!open)}>{open ? '收起详情' : '看详情'}</button>
      {open && <pre className="mt-2 max-h-96 overflow-auto rounded-lg bg-surface-l1 p-3 text-xs">{pretty(t.input)}{'\n\n'}{pretty(t.output)}</pre>}
    </li>
  );
}
// 历史导入（seed_*）不是采集，不计入本月抓取
const crawled = (u: UsageView) => u.by_source.filter((r) => r.provider !== 'llm' && !r.source.startsWith('seed_'));
const PROVIDER_LABEL: Record<string, string> = { x_api: 'X API', brightdata: 'Bright Data', llm: '模型', free: '免费源' };
const SOURCE_LABEL: Record<string, string> = { x_search: '关键词搜索', x_account: '竞品官号', x_official: '自家官号', x_mentions: 'v1 旧提及源', reddit_posts: 'Reddit 帖子', reddit_comments: 'Reddit 评论', sample: '试抓' };
const PAID = ['x_api', 'brightdata', 'llm'];
/** 按服务商合计（by_source 按信息源分行，同一类有多行） */
const byProvider = (u: UsageView) => Object.fromEntries(PAID.map((p) => [p, u.by_source.filter((r) => r.provider === p).reduce((a, r) => a + r.cost, 0)]));
/** 按「服务商 · 来源类型」合计，同类多个信息源合成一行 */
function byKind(u: UsageView): Record<string, number> {
  const m = new Map<string, number>();
  for (const r of u.by_source) {
    if (!r.cost) continue;
    const k = r.provider === 'llm' ? `模型 · ${TASK_LABEL[r.source] ?? r.source}` : `${PROVIDER_LABEL[r.provider] ?? r.provider} · ${SOURCE_LABEL[r.source] ?? r.source}`;
    m.set(k, (m.get(k) ?? 0) + r.cost);
  }
  return Object.fromEntries([...m].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => [k, Math.round(v * 100) / 100]));
}
const pretty = (s: string) => { try { return JSON.stringify(JSON.parse(s || '{}'), null, 2); } catch { return s; } };
function summarize(kind: string, o: any): string {
  if (kind === 'label') return `打标 ${o.labeled ?? 0} 条（相关 ${o.relevant ?? 0}，有用 ${o.useful ?? 0}），${o.batches ?? 0} 批，还剩 ${o.remaining ?? 0}${o.errors?.length ? `，${o.errors.length} 批失败` : ''}`;
  if (kind === 'cluster') return `待归并 ${o.pending ?? 0}，归入 ${o.assigned ?? 0}，新建话题 ${o.created ?? 0}`;
  if (kind === 'consolidate') return `合并 ${o.groups ?? 0} 组重复话题，并掉 ${o.merged ?? 0} 个${o.errors?.length ? `，${o.errors.length} 类失败` : ''}`;
  if (kind === 'digest' || kind === 'weekly_digest') return o.brief?.headline || (o.markdown ? '简报已生成' : '');
  if (kind === 'audit') return `抽查 ${o.checked ?? 0} 条热点，${o.suspects?.length ?? 0} 条标题疑似与原文不符`;
  if (kind === 'recluster') return `放掉 ${o.release?.released ?? 0} 条归属重新归并，保留人工话题 ${o.release?.kept_human_topics ?? 0} 个，去重并掉 ${o.consolidate?.merged ?? 0} 个`;
  if (kind === 'review') return `${o.assessment ? o.assessment.slice(0, 120) : ''}${o.proposals_created !== undefined ? ` · 提案 ${o.proposals_created} 条` : ''}`;
  if (kind.startsWith('collect')) {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(o as Record<string, any>)) {
      if (v?.error) { parts.push(`${k} 失败`); continue; }
      if (v?.sources) { const n = Object.values(v.sources as Record<string, any>).reduce((a: number, s: any) => a + (Number(s?.new) || 0), 0); const f = Object.values(v.sources as Record<string, any>).filter((s: any) => s?.error).length; parts.push(`${k} 新增 ${n}${f ? `，${f} 个源失败` : ''}`); }
      else if (v?.jobs !== undefined) parts.push(`${k} 触发 ${v.jobs} 个快照`);
      else if (v?.new !== undefined) parts.push(`${k} 新增 ${v.new}`);
      else if (v?.collected !== undefined) parts.push(`${k} 收 ${v.collected} 个快照，新增 ${v.new}`);
    }
    return parts.join('；');
  }
  return '';
}

export function Tasks() {
  const { user, loading } = useAuth();
  if (loading) return <Page title="任务与费用"><Loading /></Page>;
  if (!user) return <Page title="任务与费用"><Empty text="这一页只对管理员开放" hint="左下角的钥匙图标可以登录" /></Page>;
  return <TasksAdmin />;
}

function TasksAdmin() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['tasks'], queryFn: () => api.tasks({ limit: 80 }), refetchInterval: 15_000 });
  const usage = useQuery({ queryKey: ['usage'], queryFn: api.usage });
  const run = useMutation({ mutationFn: (kind: string) => api.runTask(kind), onSettled: () => { qc.invalidateQueries({ queryKey: ['tasks'] }); qc.invalidateQueries({ queryKey: ['usage'] }); qc.invalidateQueries({ queryKey: ['brief'] }); } });
  const u = usage.data;
  const running = q.data?.running ?? [];
  return (
    <Page eyebrow="管理" title="任务与费用" intro="每一轮采集、打标、归并、去重、简报、复盘都在这里；花了多少钱按来源和模型分开算。">
      {usage.error && <ErrorBox error={usage.error} />}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label={`${u?.month ?? ''} 已花`} value={u ? fmtUsd(u.total_cost) : '—'} hint={u ? `预算 ${fmtUsd(u.budget.monthly_cap_usd)}` : ''} />
        <Stat label="其中 X API" value={u ? fmtUsd(byProvider(u).x_api) : '—'} hint={u ? `Bright Data ${fmtUsd(byProvider(u).brightdata)} · 模型 ${fmtUsd(byProvider(u).llm)}` : ''} />
        <Stat label="本月抓取" value={u ? crawled(u).reduce((a, r) => a + r.records, 0) : '—'} hint={u ? `新入库 ${crawled(u).reduce((a, r) => a + r.new_records, 0)}（不含历史导入）` : ''} />
        <Stat label="正在运行" value={running.length ? running.map((k) => TASK_LABEL[k] ?? k).join('、') : '空闲'} />
      </div>
      <div className="mt-5 grid gap-5 lg:grid-cols-[1fr_20rem]">
        <div>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold">最近任务</h2>
            {user && <span className="ml-auto flex flex-wrap gap-1">{RUNNABLE.map((k) => <button key={k} type="button" className="btn-secondary btn-sm" disabled={run.isPending || running.includes(k)} onClick={() => run.mutate(k)}>{TASK_LABEL[k]}</button>)}</span>}
          </div>
          {run.error && <ErrorBox error={run.error} />}
          {run.isPending && <p className="mb-3 text-sm text-fg-tertiary">任务在跑，采集类可能要几分钟…</p>}
          {q.error && <ErrorBox error={q.error} />}
          {q.isLoading ? <Loading /> : q.data?.items.length ? <ul className="space-y-3">{q.data.items.map((t) => <TaskRow key={t.run_id} t={t} />)}</ul> : <Empty text="还没跑过任务" hint="线上每小时 :07 自动采集打标，每天 08:30（北京）出简报和复盘" />}
        </div>
        <div className="space-y-4">
          <Section title="本月花费按来源">
            {u ? (Object.keys(byKind(u)).length ? <Distribution data={byKind(u)} wide /> : <Empty text="本月还没有花费" />) : <Loading />}
            <p className="mt-3 text-xs text-fg-tertiary">X API 按条计价（每条 {u ? fmtPrice(u.budget.x_price_per_post) : '—'}），Bright Data 按每千条 {u ? fmtPrice(u.budget.bd_price_per_1k) : '—'}，模型按 token；HN、更新页、RSS、Product Hunt 免费。</p>
          </Section>
          <div className="card p-5 text-sm text-fg-secondary">
            <p>定时：每小时 :07 采集 MeDo 提及并打标、归并；每天北京 00:00 跑全部每日源；08:30 话题去重、出简报、跑策略复盘。</p>
            <p className="mt-2">信息源与预算在 <Link to="/strategy" className="text-fg-link">策略中心</Link> 改。</p>
          </div>
        </div>
      </div>
    </Page>
  );
}
