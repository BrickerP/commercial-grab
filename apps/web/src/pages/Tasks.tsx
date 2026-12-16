import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { SEARCH_CHANNEL_LABEL, auditCounts, countIssues, historyReviewBounds, historyReviewRequest, historySummary, isQueueRun, outreachScope, queueChange, queueSummary, taskResult, taskState, taskSummary, type BudgetDatasetStatus, type TaskKind } from '@medo-radar/shared';
import { useState } from 'react';
import { Empty, ErrorBox, Loading, Modal, Select } from '../components/ui';
import { SourceBalance } from '../components/SourceBalance';
import { api, ApiError, type StrategyView, TASK_LABEL, SOURCE_TYPE_LABEL, type Task, type UsageView } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDateTime, fmtDuration, fmtPrice } from '../lib/format';

const RUNNABLE: Record<string, TaskKind[]> = {
  '商机调查': ['outreach', 'discovery_search', 'discovery_review', 'lead_merge'],
  '采集与判读': ['collect_daily', 'collect_community', 'source_state', 'label', 'cluster', 'consolidate'],
  '产品与报告': ['cards', 'suggest', 'capability_diff', 'digest', 'weekly_report'],
  '质量与维护': ['review', 'audit', 'lessons_distill', 'seed_defaults', 'backup'],
};

const labels: Record<string, string> = {
  ...TASK_LABEL, pipe_daily: '每日采集与调查', pipe_community: '社区采集与调查', pipe_morning: '历史晨间整理', source_test: '历史试抓',
  pipe_digest: '日报与质检', lessons_distill: '提炼判断经验', lead_enrich: '修复档案', outreach: '增量商机调查',
};
const labelOf = (kind: string) => labels[kind] ?? '其他任务';
const scopeLabel = {
  incremental: '增量商机调查', history: '历史材料复核', origin: '单条复核', backfill: '回填调查',
  legacy: '商机调查（旧记录）', window: '限定范围调查', unknown: '范围待核对',
};
const taskGroup = (t: Task) => {
  const scope = outreachScope(t);
  return scope ? 'outreach-' + scope : t.kind;
};
const taskLabel = (t: Task) => {
  const scope = outreachScope(t);
  return scope ? scopeLabel[scope] : labelOf(t.kind);
};
const when = (text: string) => Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(text) ? text : text.replace(' ', 'T') + 'Z');
const today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const statusClass: Record<string, string> = {
  有异常: 'text-warning', 运行中: 'text-info', 已完成: 'text-success', 失败: 'text-danger', 待续: 'text-warning', 待核对: 'text-warning',
};

function advice(error: string) {
  if (/timeout|timed out|超时|abort/i.test(error)) return '响应超时。先确认服务恢复，再决定是否重新运行。';
  if (/并发|容量|限流|429|503|rate.limit/i.test(error)) return '服务容量不足。等待在途任务结束后再试。';
  if (/授权|鉴权|401|403|unauthorized/i.test(error)) return '访问权限异常，请先核对授权。';
  if (/额度|余额|预算/i.test(error)) return '本轮可用额度不足，请核对使用情况。';
  return '请展开查看异常详情，确认原因后再决定是否重跑。';
}

function ReviewAudit() {
  const [day, setDay] = useState(today);
  const q = useQuery({ queryKey: ['discovery-audit', day], queryFn: () => api.discoveryAudit(day), enabled: Boolean(day) });
  const d = q.data;
  const stats = d && auditCounts(d);
  const cross = d?.crossSource;
  return (
    <section className="manage-inset mt-1">
      <label className="manage-line">核对日期（北京时间）
        <input className="input max-w-44" type="date" max={today()} value={day} onChange={(e) => setDay(e.target.value)} />
        <button className="btn-secondary btn-sm" type="button" disabled={!day || q.isFetching} onClick={() => void q.refetch()}>刷新</button>
      </label>
      {q.error ? <ErrorBox error={q.error} /> : !day ? <p>请选择核对日期。</p> : !d || !stats ? <Loading lines={2} />
        : !d.complete && !d.attempts.length && !d.intents.length && !stats.returned && !stats.blocked && !cross?.required
          ? <p className="mt-3 text-fg-secondary">当天暂无商机检索或调查记录。</p>
          : <div className="mt-4 space-y-2">
            <p>检索新增原文 <b>{stats.raw}</b> 条，另收到 {stats.inquiry} 份补证回执。
              {cross?.required ? `需跨来源核实的 ${cross.required} 个主体中，${cross.supported} 个已得到互证。` : '暂无需要跨来源核实的主体。'}</p>
            <p>{d.complete
              ? `${fmtDateTime(d.complete.closedAt)} 完成复盘，新增 ${d.complete.added} 条路径，复盘时有 ${d.complete.qualified} 个项目通过核验。`
              : '当天尚无复盘结果。'}
              {d.followup || stats.trial
                ? `后续试抓中，${stats.trial} 条路径有独立请求回执。`
                : d.complete?.trialAt && `计划试抓时间为 ${fmtDateTime(d.complete.trialAt)}，尚无试抓回执。`}</p>
            <p>Monid 已核对 {stats.returned} 份回执，合计 <b>{stats.collected.toFixed(6)}</b> 美元，不含模型费用。
              {stats.pending > 0 && <span className="text-warning">另有 {stats.pending} 次请求待核账。</span>}</p>
            {stats.blocked > 0 && <details>
              <summary>有 {stats.blocked} 次请求在付费前被拦截，查看原因</summary>
              <ul className="mt-2 space-y-1">{stats.blockReasons.map((b) =>
                <li key={b.channel+':'+b.reason}>{SEARCH_CHANNEL_LABEL[b.channel]} · {b.reason}（{b.count} 次）</li>)}</ul>
              <p className="manage-meta">这些请求未发出，不计入费用或空结果。接口恢复后可在下一轮核对。</p>
            </details>}
            {(stats.failed > 0 || stats.unavailable > 0) && <p className="text-warning">
              {stats.failed} 条路径报错，{stats.unavailable} 份回执不可用或未成功解析。
            </p>}
          </div>}
    </section>
  );
}

function HistoryReview({ busy, onClose, onDone }: { busy: boolean; onClose: () => void; onDone: (id: string) => void }) {
  const { can } = useAuth();
  const [days, setDays] = useState('');
  const [limit, setLimit] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const qc = useQueryClient();
  const [order, setOrder] = useState('priority');
  const request = historyReviewRequest(days, limit, confirmed, order);
  const review = useMutation({
    retry: false,
    mutationFn: async () => {
      if (!request || busy || !can('admin')) throw new Error('请核对权限和复核范围。');
      return api.runTask('outreach', request);
    },
    onSuccess: (r) => onDone(r.run_id),
    onSettled: () => { void qc.invalidateQueries({ queryKey: ['tasks'] }); },
  });
  const valid = historyReviewBounds(days, limit);
  if (!can('admin')) return null;
  return (
    <Modal title="限量复核历史材料" onClose={() => { if (!review.isPending) onClose(); }}>
      <div className="manage-stack">
        <p className="text-sm text-fg-secondary">仅从已有材料中筛选，不抓取历史原文。主动补证和模型判断可能产生费用。结果单独统计，不算自主新增客户。</p>
        <fieldset className="manage-fields" disabled={review.isPending || busy}>
          <label>最近多少天（1–30）
            <input className="input" inputMode="numeric" value={days} onChange={(e) => { setDays(e.target.value); setConfirmed(false); }} />
          </label>
          <label>最多复核多少项（1–500）
            <input className="input" inputMode="numeric" value={limit} onChange={(e) => { setLimit(e.target.value); setConfirmed(false); }} />
          </label>
          <label className="sm:col-span-2">复核顺序
            <select className="input" value={order} onChange={(e) => { setOrder(e.target.value); setConfirmed(false); }}>
              <option value="priority">常规顺序</option>
              <option value="expiry">临近到期优先</option>
            </select>
          </label>
        </fieldset>
        {busy ? <p className="text-warning text-sm">已有商机调查在运行，请等该轮结束。</p> : valid ?
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1 size-4 shrink-0" checked={confirmed} disabled={review.isPending} onChange={(e) => setConfirmed(e.target.checked)} />
            我确认复核近 {valid.days} 天内最多 {valid.limit} 项历史材料，{order === 'expiry' ? '先查临近到期的材料' : '使用常规顺序'}，允许使用现有授权和预算。
          </label> : <p className="manage-meta">请分别填写范围内的整数，最终处理量取决于现有材料和可用额度。</p>}
        {review.error && <p className="text-sm text-danger" role="alert">{review.error.message}</p>}
        <div className="manage-actions">
          <button type="button" className="btn-filled" disabled={busy || !request || review.isPending} onClick={() => review.mutate()}>
            {review.isPending ? '正在提交…' : '确认并启动复核'}
          </button>
          <button type="button" className="btn-ghost" disabled={review.isPending} onClick={onClose}>取消</button>
        </div>
      </div>
    </Modal>
  );
}

function HistoryQueue({ rows, busy, onOpen }: { rows: Task[]; busy: boolean; onOpen: () => void }) {
  const { can } = useAuth();
  const daily = rows.find(isQueueRun);
  const snapshot = historySummary(queueSummary(rows));
  const manual = rows.find((r) => r.status !== 'running' && outreachScope(r) === 'history');
  const result = manual && manual.status === 'done' && !manual.error ? taskResult(manual.output) : null;
  const last = result?.scope === 'history' ? historySummary(result) : null;
  // 只有全量历史分桶可更新近 30 天余额。手动选定的天数窗口永远单列。
  const newer = manual && last && (!daily || when(manual.started_at) > when(daily.started_at))
    && (!snapshot || snapshot.activatedAt === last.activatedAt);
  const h = newer ? last : snapshot;
  const at = newer ? manual : daily;
  return (
    <details>
      <summary>历史待复核 · {h ? `近 30 天 ${h.remaining} 项` : '余额待核对'}</summary>
      <div className="manage-inset space-y-2">
        {h && at ? <>
          <p>截至 {fmtDateTime(at.finished_at || at.started_at)}，仅统计 {fmtDateTime(h.activatedAt)} 启用增量调查前收录、仍在近 30 天有效范围内的历史材料。</p>
          <p>本轮开始时，{h.unjudged} 项未记录判断，{h.previouslyJudged} 项沿用旧判断，共 {h.pending} 项待复核。本轮已复核 {h.screened} 项。</p>
          <p>另有 {h.delivered} 项历史已交付，{h.reactivated} 项因新证据重新进入调查，均不加到待复核量。</p>
        </> : <p>最近的增量记录中没有可核对的完整历史快照，不能据此判定历史待复核量为零。</p>}
        {manual && last && <p>最近一次限量复核 · {fmtDateTime(manual.finished_at || manual.started_at)}　近 {last.days} 天范围内 {last.windowPending} 项，选入 {last.selected} 项，已复核 {last.screened} 项，该范围余 {last.windowRemaining} 项。</p>}
        <p className="manage-meta">按材料计，不能当作客户数，也不能用来还原旧版当时的积压。历史复核不计入自主新增。</p>
        {can('admin') && <button type="button" className="btn-secondary btn-sm" onClick={onOpen} disabled={busy}>限量复核历史材料</button>}
      </div>
    </details>
  );
}

function Queue({ rows, onRun, onHistory, busy }: { rows: Task[]; onRun: () => void; onHistory: () => void; busy: boolean }) {
  const [audit, setAudit] = useState(false);
  const current = queueSummary(rows);
  const last = rows.find(isQueueRun);
  const previous = last ? queueSummary(rows.slice(rows.indexOf(last) + 1)) : null;
  const delta = queueChange(current,previous);
  const separate = typeof current?.waiting === 'number';
  return (
    <section className="manage-focus">
      <div className="manage-row">
        <div className="manage-main">
          <h2>{!current ? last ? '最近一次增量调查余额待核对' : '近期尚无增量调查结果'
            : !separate ? `旧版调查记录剩余 ${current.remaining} 项` : current.remaining ? `最近一轮增量调查还有 ${current.remaining} 项未结` : '最近一轮增量调查已结清'}</h2>
          {current && <p>
            {last?.status === 'failed' && '本次调查失败。'}
            {separate ? `等待复查 ${current.waiting} 项，技术失败 ${countIssues(current.errors)} 项，待处理 ${(current.unselected ?? 0)+(current.deferred ?? 0)} 项。`
              : '这份记录未单列等待复查，不能据此判断全部未结数。'}
            {delta !== null && (delta === 0 ? '与上轮持平。' : `比上轮${delta > 0 ? '增加' : '减少'} ${Math.abs(delta)} 项。`)}
            {current.pause && `${current.pause}。`}
          </p>}
          {current && Boolean(current.commercialQualified || current.qualified) &&
            <p>本轮商业判断通过 {current.commercialQualified ?? '待核'} 项，形成 {current.qualified ?? '待核'} 项可联系建议。按项目计，不代表新增客户数。</p>}
          {last && <small>截至 {fmtDateTime(last.finished_at || last.started_at)}，仅统计这一轮纳入的材料。</small>}
        </div>
        <button className="btn-filled" type="button" disabled={busy} onClick={onRun}>{busy ? '调查进行中' : '运行增量调查'}</button>
      </div>
      <div className="mt-2"><SourceBalance /></div>
      <div><HistoryQueue rows={rows} busy={busy} onOpen={onHistory} /></div>
      <details onToggle={(e) => setAudit(e.currentTarget.open)}>
        <summary>核对自主检索、跨来源互证与采集费用</summary>
        {audit && <ReviewAudit />}
      </details>
    </section>
  );
}

function RunTask({ initial, running, onClose, onDone }: {
  initial: string; running: string[]; onClose: () => void; onDone: (id: string) => void;
}) {
  const [kind, setKind] = useState(initial);
  const qc = useQueryClient();
  const run = useMutation({
    mutationFn: () => api.runTask(kind),
    onSuccess: (data) => onDone(data.run_id),
    onSettled: () => { void qc.invalidateQueries({ queryKey: ['tasks'] }); },
  });
  return (
    <Modal title="手动运行任务" onClose={() => { if (!run.isPending) onClose(); }}>
      <div className="manage-stack">
        <label className="grid gap-2 text-sm">选择任务
          <select className="input" value={kind} onChange={(e) => { setKind(e.target.value); run.reset(); }} disabled={run.isPending}>
            {Object.entries(RUNNABLE).map(([group, keys]) => <optgroup label={group} key={group}>
              {keys.map((k) => <option key={k} value={k}>{labelOf(k)}{running.includes(k) ? '（运行中）' : ''}</option>)}
            </optgroup>)}
          </select>
        </label>
        <p className="text-sm text-fg-secondary">
          {kind === 'backup' ? '将在当前数据库生成一次备份。' :
            kind === 'seed_defaults' ? '补齐默认名单可能重新添加此前移除的信源。' :
              '将使用当前设置执行一次任务，结果会写入系统。调用模型和付费渠道可能产生费用。'}
          {kind === 'outreach' && '只执行增量调查，不启动历史复核或发送消息。'}
        </p>
        {run.error && <p role="alert" className="text-sm text-danger">{run.error.message}</p>}
        <div className="manage-actions">
          <button type="button" className="btn-filled" disabled={run.isPending || running.includes(kind)} onClick={() => run.mutate()}>
            {run.isPending ? '提交中…' : '确认运行'}
          </button>
          <button type="button" className="btn-ghost" disabled={run.isPending} onClick={onClose}>取消</button>
        </div>
      </div>
    </Modal>
  );
}

function TaskLine({ t, busy, onRun }: { t: Task; busy: boolean; onRun: () => void }) {
  const output = taskResult(t.output);
  const state = taskState(t, output);
  const message = taskSummary(t.kind, output);
  const duration = t.finished_at && when(t.finished_at) - when(t.started_at);
  const running = state === '运行中';
  const canRetry = t.kind !== 'outreach' && (state === '待续' || state === '失败') && Object.values(RUNNABLE).some((g) => g.some((entry) => entry === t.kind));
  const unknown = output?.llm_warnings?.some((v) => typeof v === 'string' && v.includes('usage_not_reported'));
  return (
    <li>
      <div className="manage-row">
        <div className="manage-main">
          <div className="manage-line">
            <h3>{taskLabel(t)}</h3>
            <span className={`text-sm font-medium ${statusClass[state] ?? 'text-fg-secondary'}`}>{state}</span>
            <time className="manage-meta">{fmtDateTime(t.started_at)}</time>
          </div>
          {state === '失败' && <p>{advice(t.error || output?.error || '')}</p>}
          {state === '待核对' && <p>本轮记录不完整，无法确认是否处理完毕。</p>}
          {message && <p>{message}</p>}
          {outreachScope(t) === 'history' && <small>复核已有材料，单独计量，不计入自主新增。</small>}
          {output?.pause && <small>暂停原因　{output.pause}</small>}
        </div>
        {canRetry && <button type="button" className="btn-secondary" onClick={onRun} disabled={busy} aria-label={`再运行一次${labelOf(t.kind)}`}>再运行一次</button>}
      </div>
      <details>
        <summary>运行记录{t.cost_usd > 0 && ` · ${fmtPrice(t.cost_usd)}`}</summary>
        <div className="manage-inset">
          <p>{t.trigger === 'schedule' ? '定时执行' : t.trigger.startsWith('manual:') ? '手动执行 · ' + t.trigger.slice(7) : '系统触发'}
            {typeof duration === 'number' && duration >= 0 && ' · 用时 ' + fmtDuration(duration)}
            {t.tokens_in + t.tokens_out > 0 && ` · 已报告 ${(t.tokens_in + t.tokens_out).toLocaleString()} 个模型词元`}</p>
          {t.kind === 'outreach' && output && <>
            {typeof output.unselected === 'number' && <p>尚未选入 {output.unselected} 项，已选待续 {output.deferred ?? 0} 项，技术失败 {countIssues(output.errors)} 项。
              {typeof output.waiting === 'number' && `另有 ${output.waiting} 项已有判断、等待复查。`}</p>}
            {output.queue && <p>{typeof output.waiting === 'number' ? '未结' : '原记录剩余'}中，首发 {output.queue.primary?.remaining ?? '待核'} 项，补证 {output.queue.supplemental?.remaining ?? '待核'} 项。</p>}
            {typeof output.commercialQualified === 'number' && <p>商业判断通过 {output.commercialQualified} 项，形成 {output.qualified ?? '待核'} 项可联系建议。项目可能重复，不等于独立客户数。</p>}
            {Boolean(output.rejected) && <p>报错中有 {output.rejected} 项的请求被模型服务拒绝。本轮未原样重发，材料保留待查。</p>}
            {Array.isArray(output.recoveryChecks) && output.recoveryChecks.length > 0 &&
              <p>网关长时间繁忙后，用本轮尚未深查的材料核查 {output.recoveryChecks.length} 次，其中 {output.recoveryChecks.filter((c) => c.recovered).length} 次恢复处理。</p>}
            {Boolean(output.awaitingReview) && <p>其中 {output.awaitingReview} 项已完成取证，最终复核未完成，暂未交付。</p>}
            {Boolean(output.rejectionHeld) && <p>待续中有 {output.rejectionHeld} 项仍是上游拒绝过的相同请求。本轮未重新发送。</p>}
            {Boolean(output.restrictedSupplemental) && <p>另有 {output.restrictedSupplemental} 条补证只供本案核验。未授权自动开展独立调查。</p>}
            {typeof output.reused === 'number' && <p>复用已提取的材料 {output.reused} 项，本轮尝试恢复 {output.resumed ?? 0} 项。{typeof output.resolvedOnRetry === 'number' && `其中 ${output.resolvedOnRetry} 项已处理。`}</p>}
            {typeof output.excluded === 'number' && <p>结案中，初筛排除 {output.excluded} 项，只作佐证 {output.evidenceOnly ?? 0} 项，完成深查 {output.researched ?? 0} 项。</p>}
          </>}
          {unknown && <p className="text-warning">部分请求未报告模型用量，费用不完整。</p>}
          {t.error && <p className="mt-2 whitespace-pre-wrap text-danger">{t.error}</p>}
          {output?.llm_warnings?.length ? <details><summary>模型服务提示</summary>
            {output.llm_warnings.map((v, i) => <p key={i}>{v}</p>)}
          </details> : null}
          <p className="manage-meta">任务编号　{t.run_id}</p>
          {!running && !output && <p className="text-warning">未取得完整的结果记录。</p>}
        </div>
      </details>
    </li>
  );
}

function Submitted({ id }: { id: string }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['manual-task', id],
    queryFn: async () => {
      const task = await api.task(id);
      if (task.status !== 'running') {
        for (const key of ['tasks', 'raw-ledger', 'discovery-audit', 'usage', 'budget-status', 'strategy', 'proposals', 'annotation-stats', 'daily', 'brief']) {
          void qc.invalidateQueries({ queryKey: [key] });
        }
      }
      return task;
    },
    refetchInterval: (query) => query.state.data?.status === 'running' ? 5_000 : false,
  });
  if (q.error) return <div role="alert" className="manage-inset">任务已提交，暂未读到结果。
    <button type="button" className="btn-secondary btn-sm" onClick={() => void q.refetch()}>重新读取</button>
  </div>;
  const row = q.data;
  return (
    <p role="status" className="manage-inset">
      {row ? `${taskLabel(row)} · ${taskState(row)} · ${fmtDateTime(row.started_at)}` : '已提交后台任务，等待读取运行状态。'}
    </p>
  );
}

function Runs() {
  const [kind, setKind] = useState('');
  const [state, setState] = useState('');
  const [dialog, setDialog] = useState('');
  const [submitted, setSubmitted] = useState('');
  const [take, setTake] = useState(15);
  const q = useQuery({ queryKey: ['tasks', 'recent'], queryFn: () => api.tasks({ limit: 100 }), refetchInterval: 15_000 });
  const rows = q.data?.items ?? [];
  const running = [...new Set([...(q.data?.running ?? []), ...rows.filter((t) => t.status === 'running').map((t) => t.kind)])];
  const progress = running.map((key) => {
    const active = rows.find((r) => r.kind === key && r.status === 'running');
    return active ? taskLabel(active) : key === 'outreach' ? '商机调查' : labelOf(key);
  });
  const current = new Map<string, Task>();
  for (const t of rows) {
    const group = taskGroup(t);
    if (!current.has(group)) current.set(group, t);
  }
  const warning = [...current.values()].filter((t) => ['失败', '待续', '待核对', '有异常'].includes(taskState(t)));
  const shown = (state === 'attention' ? warning : rows).filter((t) => (!kind || taskGroup(t) === kind)
    && (!state || state === 'attention' || taskState(t) === state));
  function reset() { setKind(''); setState(''); setTake(15); }
  function onDone(id: string) { setDialog(''); setSubmitted(id); reset(); }
  if (q.error && !q.data) return <ErrorBox error={q.error} />;
  if (!q.data) return <Loading />;
  return (
    <div className="manage-stack">
      {q.error && <ErrorBox error={q.error} />}
      <Queue rows={rows} onRun={() => setDialog('outreach')} onHistory={() => setDialog('history')} busy={running.includes('outreach')} />
      <div className="manage-row">
        <div className="manage-main">
          <h2>最近任务</h2>
          <p>{running.length ? '正在运行 ' + progress.join('、') : '当前没有任务在运行。'}
            {warning.length > 0 && <button type="button" className="text-fg-link" onClick={() => { reset(); setState('attention'); }}>
              查看 {warning.length} 类待处理任务
            </button>}
          </p>
        </div>
        <div className="manage-actions">
          <button className="btn-secondary" type="button" onClick={() => void q.refetch()} disabled={q.isFetching}>刷新</button>
          <button className="btn-secondary" type="button" onClick={() => setDialog('collect_daily')}>运行其他任务</button>
        </div>
      </div>
      {submitted && <Submitted id={submitted} />}
      <div className="manage-tools">
        <Select label="任务类型" value={kind} onChange={(v) => { setKind(v); setTake(15); }}
          options={[{ value: '', label: '所有任务' }, ...[...current.entries()].map(([k, row]) => ({ value: k, label: taskLabel(row) }))]} />
        <Select label="任务状态" value={state} onChange={(v) => { setState(v); setTake(15); }}
          options={[{ value: '', label: '全部状态' }, { value: 'attention', label: '每类任务最近一次需处理' },
            ...['运行中', '待续', '失败', '有异常', '待核对', '已完成', '已跳过'].map((value) => ({ value, label: value }))]} />
        <span className="manage-meta">近 {rows.length} 次中匹配 {shown.length} 次</span>
        {(state || kind) && <button className="btn-ghost btn-sm" type="button" onClick={reset}>重置</button>}
      </div>
      {shown.length ? <ul className="manage-list">
        {shown.slice(0, take).map((t) => <TaskLine key={t.run_id} t={t} busy={running.includes(t.kind)} onRun={() => setDialog(t.kind)} />)}
      </ul> : <Empty text="没有匹配的任务" />}
      {shown.length > take && <button className="btn-secondary justify-self-center" type="button" onClick={() => setTake(take + 15)}>查看更多</button>}
      {dialog === 'history' ? <HistoryReview busy={running.includes('outreach')} onClose={() => setDialog('')} onDone={onDone} />
        : dialog && <RunTask initial={dialog} running={running} onClose={() => setDialog('')} onDone={onDone} />}
    </div>
  );
}

const daily: Record<string, string> = {
  glasser_daily_usd: '产品情报每日预算', monthly_cap_usd: '产品情报月上限', competitor_stop_usd: '竞品付费采集停止线',
  leads_daily_usd: '线索每日预算', leads_monthly_usd: '线索月上限',
  product_suggestions_daily_usd: '产品建议每日预算', product_suggestions_monthly_usd: '产品建议月上限',
  glasser_low_balance_usd: 'Monid 余额提醒线',
};
const throughput: Record<string, string> = {
  reddit_comment_posts_per_day: '每日读取 Reddit 评论的帖子数', label_batch: '每批分类条数',
  label_max_batches_per_run: '每轮最多分类批数', label_concurrency: '同时分类批数', label_gap_ms: '批次间隔（毫秒）',
  llm_fast_concurrency: '快速模型并发数', llm_heavy_concurrency: '深度调查模型并发数',
};
const rates: Record<string, string> = {
  glasser_price_per_item: 'Monid 单条估价（仅用于分配额度）',
  llm_fast_in_per_1m: '快速模型输入', llm_fast_out_per_1m: '快速模型输出', llm_fast_cache_in_per_1m: '快速模型缓存输入',
  llm_heavy_in_per_1m: '深度调查输入', llm_heavy_out_per_1m: '深度调查输出', llm_heavy_cache_in_per_1m: '深度调查缓存输入',
};
const fields = { ...daily, ...throughput, ...rates };
const labelCap = (n: number, zeroUnlimited: boolean) => n === -1 || (!n && zeroUnlimited) ? '不限' : fmtPrice(n);

type BudgetSnapshot = Pick<StrategyView, 'budget' | 'version'>;

function BudgetEditor({ snapshot, onClose }: { snapshot: BudgetSnapshot; onClose: () => void }) {
  const { budget:original, version } = snapshot;
  const qc = useQueryClient();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const changes = Object.keys(draft).filter((k) => Number(draft[k]) !== original[k]);
  const save = useMutation({
    mutationFn: () => api.putStrategy({ key:'budget', value:{
      ...original, ...Object.fromEntries(changes.map((key) => [key, Number(draft[key])])),
    }, reason:reason.trim(), expectedVersion:version }),
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) void qc.invalidateQueries({ queryKey: ['strategy'] });
    },
    onSuccess: () => {
      for (const k of ['usage', 'budget-status', 'strategy']) void qc.invalidateQueries({ queryKey: [k] });
      onClose();
    },
  });
  const conflict = save.error instanceof ApiError && save.error.status === 409;
  function inputs(group: Record<string, string>) {
    return (
      <div className="manage-fields my-3">
        {Object.entries(group).filter(([k]) => k in original).map(([k, label]) => (
          <label key={k}>{label}
            <input className="input" required type="number" step={k in throughput ? 1 : 'any'}
              min={k in daily && k !== 'glasser_low_balance_usd' ? -1 : k in throughput && k !== 'label_gap_ms' ? 1 : 0}
              value={draft[k] ?? original[k]} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} />
          </label>
        ))}
      </div>
    );
  }
  const invalid = Object.values(draft).some((value) => !value.trim() || (Number(value) < 0 && Number(value) !== -1));
  return (
    <Modal title="调整预算与处理能力" onClose={onClose}>
      <form className="manage-dialog grid gap-3" onSubmit={(e) => { e.preventDefault(); if (changes.length && !invalid && !save.isPending && !conflict) save.mutate(); }}>
        <p className="text-sm text-fg-secondary">按第 {version} 版编辑，金额以美元计。上限填 −1 表示不限。月上限填 0 表示不限。线索或产品建议的日预算填 0 会停止付费采集。</p>
        {inputs(daily)}
        <details>
          <summary>处理能力与采集量</summary>
          {inputs(throughput)}
        </details>
        <details>
          <summary>估算单价</summary>
          <p className="manage-meta">模型按每百万词元计价，实际收费以服务商账单为准。</p>
          {inputs(rates)}
        </details>
        {changes.length > 0 && <div className="manage-inset">
          <h3>本次调整</h3>
          {changes.map((k) => <p key={k}>{fields[k]}　{original[k]} → {draft[k]}</p>)}
        </div>}
        <input className="input" aria-label="改动原因" placeholder="改动原因（选填）" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
        {invalid && <p role="alert" className="text-sm text-danger">请填入完整数值，负数只支持用 −1 表示不限。</p>}
        {save.error && <p role="alert" className="text-sm text-danger">{conflict ? '策略已更新，本次修改未保存。请关闭后重新核对最新预算。' : save.error.message}</p>}
        <div className="manage-actions">
          <button type="submit" className="btn-filled" disabled={!changes.length || invalid || save.isPending || conflict}>保存为新版本</button>
          <button type="button" className="btn-ghost" onClick={onClose}>{conflict ? '关闭' : '取消'}</button>
        </div>
      </form>
    </Modal>
  );
}

function BudgetRow({ row }: { row: BudgetDatasetStatus }) {
  const stopped = row.stops.map((v) => ({ day: '达到日预算', month: '达到月上限', competitor: '达到竞品停采线' })[v]).join('、');
  return (
    <li className="manage-main">
      <div className="manage-line">
        <h3>{row.name}</h3>
        {row.level === 'stopped' ? <span className="text-sm text-danger">{stopped || '已暂停'}</span>
          : row.level === 'warn' && <span className="text-sm text-warning">接近月上限</span>}
      </div>
      <p>今天 {fmtPrice(row.day_spend)} / {labelCap(row.day_cap, row.dataset === 'product_intel')}
       　 本月 {fmtPrice(row.month_spend)} / {labelCap(row.month_cap, true)}</p>
      {row.level === 'stopped' && <small>
        {row.stops.includes('competitor') ? '竞品与行业的付费采集已停。' : row.day_cap === 0 && row.stops.includes('day')
          ? '日预算为 0，付费采集未开启。' : row.stops.includes('month') ? '月初北京时间 8 点重新计算。' : '次日北京时间 8 点重新计算。'}
      </small>}
    </li>
  );
}

function totals(usage: UsageView) {
  const costs = new Map<string, number>();
  const sourceNames: Record<string, string> = {
    ...SOURCE_TYPE_LABEL, reddit_posts: 'Reddit 帖子', reddit_comments: 'Reddit 评论', sample: '试抓',
    x_official: 'X 官方账号', x_mentions: 'X 提及', monid: '其他公开渠道',
  };
  for (const r of usage.by_source) {
    if (!r.cost) continue;
    const label = r.provider === 'llm' ? '模型 · ' + labelOf(r.source)
      : r.provider === 'glasser' ? 'Monid · ' + (sourceNames[r.source] ?? '其他公开渠道') : '其他计费渠道';
    costs.set(label, (costs.get(label) ?? 0) + r.cost);
  }
  return [...costs].sort((a, b) => b[1] - a[1]);
}

function Costs() {
  const [edit, setEdit] = useState<BudgetSnapshot | null>(null);
  const usage = useQuery({ queryKey: ['usage'], queryFn: api.usage });
  const caps = useQuery({ queryKey: ['budget-status'], queryFn: api.budgetStatus });
  const strategy = useQuery({ queryKey: ['strategy'], queryFn: api.strategy });
  const u = usage.data;
  const balance = strategy.data?.glasser_balance;
  const amounts = caps.data?.items ?? [];
  const pay = u?.by_source.filter((r) => r.provider === 'glasser').reduce((n, r) => n + r.cost, 0) ?? 0;
  if (usage.error) return <ErrorBox error={usage.error} />;
  if (!u) return <Loading />;
  return (
    <div className="manage-stack">
      <div className="manage-focus manage-row">
        <div className="manage-main">
          <h2>{u.month} 已记录 {fmtPrice(u.total_cost)}</h2>
          <p>Monid 已核账 {fmtPrice(pay)}，模型按已报告用量估算 {fmtPrice(u.llm_cost)}。</p>
          <small>{u.missing_calls > 0 && <span className="text-warning">{u.missing_calls} 次模型调用未报告用量，已从估算中排除。</span>}实际费用以服务商账单为准。</small>
          {balance != null && <p>Monid 余额 {fmtPrice(balance)}{balance < u.budget.glasser_low_balance_usd &&
            <span className="text-warning"> · 低于提醒线</span>}</p>}
          {strategy.error && <p>暂时无法读取最新账户和预算，刷新后再试。</p>}
        </div>
        <div className="manage-actions">
          <button type="button" className="btn-secondary" disabled={usage.isFetching || caps.isFetching} onClick={() => {
            void usage.refetch(); void caps.refetch(); void strategy.refetch();
          }}>刷新</button>
          <button type="button" className="btn-filled" disabled={strategy.isFetching || !!strategy.error || !strategy.data?.version}
            onClick={() => {
              const s = strategy.data;
              if (s?.version) setEdit({ budget: s.budget, version: s.version });
            }}>调整预算</button>
        </div>
      </div>
      <section>
        <h2 className="text-lg font-semibold">各项额度</h2>
        <p className="manage-meta mt-1 mb-3">按北京时间 8 点换日。产品情报的日支出只计竞品与行业的付费采集，其他日支出和各月支出均含模型费用。</p>
        {caps.error ? <ErrorBox error={caps.error} /> : caps.isLoading ? <Loading /> :
          <ul className="manage-list">{amounts.map((r) => <BudgetRow key={r.dataset} row={r} />)}</ul>}
      </section>
      <details>
        <summary>查看费用明细</summary>
        <ul className="mt-2 divide-y divide-border-l1">
          {totals(u).map(([name, amount]) => <li key={name} className="manage-row py-3 text-sm">
            <span>{name}</span><b className="font-medium tabular-nums">{fmtPrice(amount)}</b>
          </li>)}
        </ul>
        {!u.total_cost && <p className="manage-meta">本月暂无已记录费用。</p>}
      </details>
      {edit && <BudgetEditor snapshot={edit} onClose={() => setEdit(null)} />}
    </div>
  );
}

export function TasksPanel({ view }: { view: string }) {
  return view === 'costs' ? <Costs /> : <Runs />;
}
