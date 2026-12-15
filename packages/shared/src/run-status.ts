// 任务正常退出时也可能留下未处理材料。不能用进程状态替代业务结论。
type Run = { input?: string; kind: string; status: string; output: string; error: string };
type Counts = {
  pending?: number; selected?: number; screened?: number; unselected?: number; deferred?: number; remaining?: number;
  researched?: number; qualified?: number; evidenceOnly?: number; errors?: number; reused?: number; resumed?: number;
};

type Result = Omit<Counts, 'errors'> & {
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
      if (k === 'skipped' || !isRecord(step)) continue;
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
  if (task.status === 'running') return '运行中';
  if (task.status === 'failed' || task.error) return '失败';
  if (task.status !== 'done' || !output) return '待核对';
  if (output.error) return '失败';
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
  if (kind === 'outreach') {
    facts.push(['待判', o.pending], ['已处理', o.screened], ['其中只作佐证', o.evidenceOnly || undefined], ['深入调查', o.researched], ['待处理', o.remaining]);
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

export function isQueueRun(t: Run) {
  if (t.kind !== 'outreach' || t.status === 'running') return false;
  // 单条手工复核和指定窗口的回查都不能覆盖整轮积压。
  if (!t.input) return true;
  try {
    const params = JSON.parse(t.input);
    return !params?.origin && !params?.days;
  } catch { return false; }
}

export function queueSummary(items: Run[]) {
  const last = items.find(isQueueRun);
  const current = last && taskResult(last.output);
  if (!last || last.error || last.status !== 'done' || !current || typeof current.remaining !== 'number') return null;
  return current;
}

type Audit = {
  requests: { id: string; path: string; amount: number; added: number; outcome: string }[];
  intents: { id: string; type: string }[];
  attempts: { followup?: boolean; path: string; pages: string[]; error: string }[];
};

export function auditCounts({ requests, intents, attempts }: Audit) {
  const known = new Map(requests.map((p) => [p.id, p]));
  const pending = intents.filter((i) => !known.has(i.id)).length;
  const inquiries = new Set(intents.filter((i) => i.type === 'inquiry').map((i) => i.id));
  const pages = [...known.values()];
  const verified = attempts.filter((a) => a.pages.some((id) => known.get(id)?.path === a.path && !inquiries.has(id)));
  return {
    returned: pages.length,
    pending,
    collected: pages.reduce((n, p) => n + p.amount, 0),
    raw: pages.filter((p) => !inquiries.has(p.id)).reduce((n, p) => n + p.added, 0),
    inquiry: pages.filter((p) => inquiries.has(p.id)).length,
    trial: new Set(verified.filter((a) => a.followup).map((a) => a.path)).size,
    failed: attempts.filter((a) => a.error).length,
    unavailable: pages.filter((p) => p.outcome === 'unavailable' || p.outcome === 'unparsed').length,
  };
}
