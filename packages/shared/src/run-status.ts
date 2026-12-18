import type { SearchChannel } from './discovery';
import type { RawLedgerCounts, RawLedgerReport } from './raw-ledger';

// 任务正常退出时也可能留下未处理材料。不能用进程状态替代业务结论。
type Run = { input?: string; kind: string; status: string; output: string; error: string };
type Counts = {
  pending?: number; selected?: number; screened?: number; unselected?: number; deferred?: number; remaining?: number;
  researched?: number; awaitingReview?:number; rejected?: number; rejectionHeld?:number; restrictedSupplemental?: number; qualified?: number; evidenceOnly?: number; errors?: number; reused?: number; resumed?: number;
  excluded?: number; stopped?: number; unqualified?: number; waiting?: number; commercialQualified?: number;
};

type Scope = 'incremental' | 'history' | 'backfill' | 'origin';
type History = {
  activatedAt: string; pending: number; unjudged: number; previouslyJudged: number; delivered: number;
  selected: number; screened: number; remaining: number; reactivated: number;
  days: number; windowPending: number; windowRemaining: number;
};
type Result = Omit<Counts, 'errors'> & {
  scope?: Scope; history?: History; resolvedOnRetry?: number;
  recoveryChecks?: { waitMs:number; recovered:boolean }[];
  queue?: { primary?: Counts; supplemental?: Counts };
  errors?: number | unknown[]; pause?: string; incomplete?: number | unknown[]; llm_warnings?: string[];
  added?: number; attempted?: number; received?: number; labeled?: number; useful?: number; relevant?: number;
  created?: number; merged?: number; investigations?: number; checked?: number; suspects?: unknown[]; skipped?: boolean | string | Record<string, unknown>;
  error?: string; cards?: number; suggestions?: number; proposals?: number; proposals_created?: number;
};

export function taskResult(raw: string): Result | null {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

export const countIssues = (n: unknown) => Array.isArray(n) ? n.length : typeof n === 'number' ? n : 0;

/** 还没结束：排队中或运行中。网页轮询、判断能否再提交都按它。 */
export const isTaskPending = (status: string | undefined) => status === 'queued' || status === 'running';

function isRecord(v: unknown): v is Record<string,unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

// 只读真实的采集层级。跳过列表的键是源 ID，不应当成任务、错误或整轮跳过。
function childReport(kind: string, output: Result) {
  const pipe = kind.startsWith('pipe_'), collect = kind.startsWith('collect_');
  const whole = output.skipped === true || typeof output.skipped === 'string' && Boolean(output.skipped);
  let issues = 0, skipped = 0, executed = 0, pending = 0;
  let sourceGroup: unknown = collect ? output : undefined;
  if (pipe) {
    for (const [k, step] of Object.entries<unknown>(output)) {
      if (k === 'skipped' || k === 'history' || !isRecord(step)) continue;
      if (step.error) issues++;
      else if (k === 'collect') sourceGroup = step;
      else if (countIssues(step.remaining) || countIssues(step.incomplete) || countIssues(step.errors) || step.pause) pending++;
    }
  }
  if (isRecord(sourceGroup)) {
    if (isRecord(sourceGroup.skipped)) skipped += Object.keys(sourceGroup.skipped).length;
    for (const [key, provider] of Object.entries(sourceGroup)) {
      if (key === 'skipped' || !isRecord(provider)) continue;
      if (provider.error) { issues++; continue; }
      if (isRecord(provider.sources)) {
        for (const row of Object.values(provider.sources)) {
          if (typeof row === 'string' && row.startsWith('skipped:')) skipped++;
          else if (isRecord(row)) {
            executed++;
            if (row.error || row.partial) issues++;
          }
        }
      } else {
        if (countIssues(provider.failed)) issues += countIssues(provider.failed);
        if (!provider.skipped || countIssues(provider.posts)) executed++;
      }
    }
  }
  return { issues, skipped, pending, allSkipped: whole || (collect && skipped > 0 && !executed && !issues) };
}

export function taskState(task: Run, output = taskResult(task.output)) {
  if (task.status === 'queued') return '排队中';
  if (task.status === 'running') return '运行中';
  if (task.status === 'failed' || task.error) return '失败';
  if (task.status !== 'done' || !output) return '待核对';
  if (output.error) return '失败';
  if (task.kind === 'outreach' && outreachScope(task) === 'history') {
    const history = historySummary(output);
    if (!history || !history.days) return '待核对';
    // 本次只复核明确选入的材料。范围外余量保留给之后的人工决定。
    return history.selected > history.screened || output.pause || countIssues(output.errors) || countIssues(output.incomplete)
      ? '待续' : '已完成';
  }
  const parts = childReport(task.kind, output);
  if (parts.issues) return '有异常';
  if (parts.pending || output.pause || countIssues(output.incomplete) || countIssues(output.errors) || countIssues(output.remaining)) return '待续';
  if (parts.allSkipped) return '已跳过';
  if (task.kind === 'outreach' && typeof output.remaining !== 'number') return '待核对';
  return '已完成';
}

export function taskSummary(kind: string, output: Result | null) {
  if (!output) return '';
  const o = output;
  const parts = childReport(kind,o);
  if (parts.allSkipped) return '本轮未执行';
  const facts: [string, number | undefined][] = [];
  if (kind === 'outreach' && o.scope === 'history') {
    const h = historySummary(o);
    if (!h) return '未取得完整的历史复核记录';
    facts.push([`近 ${h.days} 天可复核`, h.windowPending], ['选入', h.selected], ['已复核', h.screened],
      ['所选范围剩余', h.windowRemaining], ['近 30 天历史余额', h.remaining]);
  } else if (kind === 'outreach') {
    const resolved = o.waiting !== undefined;
    facts.push(['纳入', o.pending], [resolved ? '已终结' : '原记录已处理', o.screened],
      ['其中只作佐证', o.evidenceOnly || undefined], [resolved ? '未结' : '原记录剩余', o.remaining],
      ['等待复查', o.waiting || undefined]);
  } else if (kind === 'discovery_search') {
    facts.push(['尝试路径', o.attempted], ['返回', o.received], ['新原文', o.added]);
  } else if (kind === 'discovery_review') {
    facts.push(['已调查', o.investigations], ['通过核验的项目', o.qualified], ['新增路径', o.added]);
  } else if (kind === 'label') {
    facts.push(['已分类', o.labeled], ['相关', o.relevant], ['有用', o.useful], ['待处理', o.remaining]);
  } else if (kind === 'cluster') {
    facts.push(['待归并', o.pending], ['新增话题', o.created]);
  } else if (kind === 'audit') {
    facts.push(['抽检', o.checked], ['疑似错误', o.suspects?.length]);
  }
  if (kind === 'cards') facts.push(['生成卡片', o.cards]);
  if (kind === 'suggest') facts.push(['生成建议', o.suggestions]);
  if (kind === 'capability_diff') facts.push(['变更建议', o.proposals]);
  if (kind === 'review') facts.push(['新增提案', o.proposals_created]);
  if (parts.issues) facts.push(['异常子项', parts.issues]);
  if (parts.pending) facts.push(['待续子项', parts.pending]);
  if (parts.skipped) facts.push(['跳过信源', parts.skipped]);
  if (countIssues(o.errors)) facts.push(['报错', countIssues(o.errors)]);
  return facts.filter(([, n]) => typeof n === 'number').map(([k, n]) => k + ' ' + n).join(' · ');
}

export function outreachScope(t: Run): Scope | 'legacy' | 'window' | 'unknown' | null {
  if (t.kind !== 'outreach') return null;
  let input: unknown;
  try { input = JSON.parse(t.input || '{}'); } catch { return 'unknown'; }
  if (!isRecord(input)) return 'unknown';
  const output = taskResult(t.output);
  // 失败和在途任务可能还没有输出。任一侧声明了其他范围，都不能当作日常增量。
  if (input.origin || input.scope === 'origin' || output?.scope === 'origin') return 'origin';
  if (input.scope === 'backfill' || output?.scope === 'backfill') return 'backfill';
  if (input.scope === 'history' || output?.scope === 'history') return 'history';
  if ((input.scope && input.scope !== 'incremental') || (output?.scope && output.scope !== 'incremental')) return 'unknown';
  if (input.days || input.dataset || input.source || input.source_id || input.source_ids) return 'window';
  if (input.scope === 'incremental' || output?.scope === 'incremental' || isTaskPending(t.status)) return 'incremental';
  return 'legacy';
}

export function isQueueRun(t: Run) {
  const scope = outreachScope(t);
  return !isTaskPending(t.status) && (scope === 'incremental' || scope === 'legacy');
}

/** 既有交付和被新证据唤醒的材料单列。不能用缺失、损坏或不平的回执推断没有积压。 */
export function historySummary(output: Result | null) {
  const h = output?.history;
  if (!h || typeof h.activatedAt !== 'string' || !Number.isFinite(Date.parse(h.activatedAt))) return null;
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (![h.pending, h.unjudged, h.previouslyJudged, h.delivered, h.selected, h.screened, h.remaining, h.reactivated].every(count)
    || h.pending !== h.unjudged + h.previouslyJudged || h.screened > h.selected
    || h.selected > h.pending || h.remaining !== h.pending - h.screened) return null;
  if (output?.scope === 'history' && (![h.days, h.windowPending, h.windowRemaining].every(count)
    || h.days < 1 || h.days > 30 || h.selected > h.windowPending || h.windowPending > h.pending
    || h.windowRemaining !== h.windowPending - h.screened)) return null;
  return h;
}

export function historyReviewBounds(days: string, limit: string) {
  if (typeof days !== 'string' || typeof limit !== 'string' || !/^[1-9][0-9]?$/.test(days) || !/^[1-9][0-9]{0,2}$/.test(limit)) return null;
  if (Number(days) > 30 || Number(limit) > 500) return null;
  return { days: Number(days), limit: Number(limit) };
}

/** 只允许选择复核窗口、数量和先后顺序。不能指定对象或发起原文回采。 */
export function historyReviewRequest(days: string, limit: string, confirmed: boolean, order: string) {
  const bounds = historyReviewBounds(days, limit);
  if (confirmed !== true || !bounds || order !== 'priority' && order !== 'expiry') return null;
  return { scope:'history' as const, ...bounds, order };
}

/** 旧任务没有拆出等待项，不能与新任务的未结量作差。 */
export function queueChange(current: Result | null, previous: Result | null) {
  if (!current || !previous || current.scope !== 'incremental' || previous.scope !== current.scope ||
      previous.history?.activatedAt !== current.history?.activatedAt ||
      typeof current.waiting !== 'number' || typeof previous.waiting !== 'number' ||
      typeof current.remaining !== 'number' || typeof previous.remaining !== 'number') return null;
  return current.remaining - previous.remaining;
}

export const unresolved = (r: RawLedgerCounts) => r.pending + r.waiting + r.technicalFailure;

export function ledgerFocus(row: RawLedgerCounts, filter:string) {
  if (filter === 'failure') return {label:'技术失败',count:row.technicalFailure};
  if (filter === 'waiting') return {label:'等待复查',count:row.waiting};
  if (filter === 'expired') return {label:'排队时过期',count:row.expiredInQueue};
  return {label:'未结',count:unresolved(row)};
}

export function platformLedger(report: RawLedgerReport, filter: string) {
  const { checks, rows, totals } = report;
  if (!checks?.eligibleConserved || !checks.totalsConserved || !checks.rawConserved || !Array.isArray(checks.missingPlatforms) ||
      checks.missingPlatforms.length || !Array.isArray(rows) || !totals || rows.length < checks.expectedPlatforms ||
      !Number.isFinite(Date.parse(report.asOf)) || rows.length !== checks.returnedPlatforms ||
      new Set(rows.map((r) => r.platform)).size !== rows.length ||
      ![...rows,totals].every((r) => [r.raw,r.eligible,r.pending,r.waiting,r.technicalFailure,r.terminal,r.expiredInQueue,
        r.expiredAtFetch,r.invalidUnavailable,r.invalidLink,r.priorityZero]
        .every((n) => Number.isSafeInteger(n) && n >= 0) && r.terminal + unresolved(r) === r.eligible &&
          r.raw === r.eligible+r.invalidUnavailable+r.invalidLink+r.expiredAtFetch+r.expiredInQueue+r.priorityZero) ||
      rows.reduce((n,r) => n+unresolved(r),0) !== unresolved(totals)) return null;
  const weight = (r: RawLedgerCounts) => filter === 'all' ? r.raw : ledgerFocus(r,filter).count;
  const ordered = rows.filter((r) => filter === 'all' || weight(r)>0)
    .sort((a,b) => weight(b)-weight(a) || unresolved(b)-unresolved(a) || a.label.localeCompare(b.label));
  return { outstanding:unresolved(totals), rows:ordered };
}

export function queueSummary(items: Run[]) {
  const last = items.find(isQueueRun);
  const current = last && taskResult(last.output);
  if (!last || !current || current.error || typeof current.remaining !== 'number'
    || !Number.isSafeInteger(current.remaining) || current.remaining < 0) return null;
  if (current.waiting !== undefined) {
    const counts=[current.pending,current.screened,current.unselected,current.deferred,current.waiting,current.errors];
    if (!counts.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) ||
        current.pending !== current.screened!+current.remaining ||
        current.unselected!+current.deferred!+current.waiting+countIssues(current.errors)!==current.remaining) return null;
  }
  if (last.status === 'failed') {
    // 只有已落下分项且账目相符的失败快照可报告余额；空响应不能还原为零。
    const a = current.queue?.primary?.remaining, b = current.queue?.supplemental?.remaining;
    if (!current.remaining || current.incomplete !== current.remaining ||
        typeof a !== 'number' || typeof b !== 'number' || !Number.isSafeInteger(a) || !Number.isSafeInteger(b)
        || a < 0 || b < 0 || a + b !== current.remaining || current.pending !== current.remaining || current.screened !== 0) return null;
  } else if (last.error || last.status !== 'done') return null;
  return current;
}

export type ContractBlockSummary = {
  request:string; channel:SearchChannel; reason:string;
};
type Audit = {
  contractBlocks:ContractBlockSummary[];
  requests: { id: string; path: string; amount: number; added: number; outcome: string }[];
  intents: { id: string; type: string }[];
  attempts: { followup?: boolean; path: string; pages: string[]; error: string }[];
};

export function auditCounts({ requests, intents, attempts, contractBlocks }: Audit) {
  const known = new Map(requests.map((p) => [p.id, p]));
  const pending = intents.filter((i) => !known.has(i.id)).length;
  const requested = new Set([...known.keys(), ...intents.map((i) => i.id)]);
  // 同一个请求后续已派发或待核账时，不再重复算在派发前拦截中。
  const blocked = new Map(contractBlocks.filter((b) => !requested.has(b.request)).map((b) => [b.request,b]));
  const byReason = new Map<string,{channel:SearchChannel; reason:string; count:number}>();
  for (const { channel,reason } of blocked.values()) {
    const id = channel + ':' + reason;
    const item = byReason.get(id) ?? { channel,reason,count:0 };
    item.count++;
    byReason.set(id,item);
  }
  const inquiries = new Set(intents.filter((i) => i.type === 'inquiry').map((i) => i.id));
  const pages = [...known.values()];
  const verified = attempts.filter((a) => a.pages.some((id) => known.get(id)?.path === a.path && !inquiries.has(id)));
  return {
    returned: pages.length, blocked:blocked.size, blockReasons:[...byReason.values()],
    pending,
    collected: pages.reduce((n, p) => n + p.amount, 0),
    raw: pages.filter((p) => !inquiries.has(p.id)).reduce((n, p) => n + p.added, 0),
    inquiry: pages.filter((p) => inquiries.has(p.id)).length,
    trial: new Set(verified.filter((a) => a.followup).map((a) => a.path)).size,
    failed: attempts.filter((a) => a.error).length,
    unavailable: pages.filter((p) => p.outcome === 'unavailable' || p.outcome === 'unparsed').length,
  };
}
