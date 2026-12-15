import { bjDate, bjDayStart } from '../tasks/schedule';
import { lastSlotV2, nextSlotV2, pipelineV2Spec } from '../tasks/schedule-v2';
import type { SkipReason } from '../leads/outreach.service';
import type { StoredOpportunity } from '../leads/outreach.store';
import type { PageReceipt } from '../discovery/requests.service';
import type { Decision, RouteProof } from '../discovery/evaluation';

type Receipt = Pick<PageReceipt, 'id' | 'path' | 'run' | 'day' | 'version' | 'amount' | 'received' | 'freshOrigins'>;
type State = Pick<Decision, 'origin' | 'checked' | 'status' | 'followup'>;
type Order = { id: string; type: string };
type Source = 'initial' | 'learned' | 'evidence';

/** 以首次入库归因，补证和目录不可重复记作新增。只读最后一版判断，历史的重试不再累加。 */
export function observationLedger(orders: Order[], pages: Receipt[], proof: Pick<RouteProof,'request' | 'path'>[], latest: State[],
  skipped: ReadonlyMap<string,SkipReason> = new Map()) {
  const status = new Map(latest.map((d) => [d.origin, d]));
  const learned = new Map(proof.map((p) => [p.request, p.path]));
  const kind = new Map(orders.map((r) => [r.id, r.type]));
  const receipts = new Set<string>(), runs = new Set<string>(), origins = new Set<string>();
  const groups = new Map<string, ReturnType<typeof group>>();
  function group(p: Receipt, source: Source) {
    return { day: p.day, version: p.version, source, requests: 0, received: 0, fresh: 0, decided: 0,
      investigated: 0, qualified: 0, wait: 0, stopped: 0, evidenceOnly: 0, undecided: 0, excluded: 0,
      exclusions: {} as Partial<Record<SkipReason,number>>, amount: 0 };
  }
  let duplicated = 0, unlinked = 0, originConflicts = 0;
  for (const p of pages) {
    if (!p.run || !kind.has(p.id)) { unlinked++; continue; }
    if (receipts.has(p.id) || runs.has(p.run)) { duplicated++; continue; }
    receipts.add(p.id);
    runs.add(p.run);
    const source: Source = kind.get(p.id) === 'inquiry' ? 'evidence' : learned.get(p.id) === p.path ? 'learned' : 'initial';
    const k = [p.day,p.version,source].join('/');
    const g = groups.get(k) ?? group(p, source);
    groups.set(k,g);
    g.requests++;
    g.received += p.received;
    g.amount += p.amount;
    for (const id of p.freshOrigins) {
      if (origins.has(id)) { originConflicts++; continue; }
      origins.add(id);
      g.fresh++;
      const d = status.get(id);
      if (d?.status === 'evidence' && source === 'evidence' && d.followup) {
        g.evidenceOnly++;
      } else if (d && ['qualified','wait','stop'].includes(d.status) && (source === 'evidence' || !d.followup)) {
        g.decided++;
        g.investigated += Number(d.checked);
        g.qualified += Number(d.status === 'qualified');
        g.wait += Number(d.status === 'wait');
        g.stopped += Number(d.status === 'stop');
      } else {
        const reason = skipped.get(id);
        if (!reason || reason === 'missingSource' || reason === 'missingRecord') {
          g.undecided++;
        } else {
          g.excluded++;
          g.exclusions[reason] = (g.exclusions[reason] ?? 0) + 1;
        }
      }
    }
  }
  const windows = [...groups.values()].sort((a,b) => a.day.localeCompare(b.day) || a.version - b.version || a.source.localeCompare(b.source));
  for (const w of windows) w.amount = Number(w.amount.toFixed(8));
  const outstanding = [...kind.keys()].filter((key) => !receipts.has(key)).length;
  return { windows, outstanding, duplicated, unlinked, originConflicts,
    settled: !(outstanding || duplicated || unlinked || originConflicts),
    primaryExcluded: windows.filter((w) => w.source !== 'evidence').reduce((n,w) => n+w.excluded,0),
    supplementalUndecided: windows.filter((w) => w.source === 'evidence').reduce((n,w) => n+w.undecided,0),
    primaryUndecided: windows.filter((w) => w.source !== 'evidence').reduce((n,w) => n + w.undecided, 0) };
}

export type DailyReview = { day: string; task: string; recovery?: string; closedAt: string; trialAt?: string };
export type ObservedStep = { day: string; run: string; at: string; incomplete: string[] };

/** 只在真实社区时段继续未完成的调查。错过多个时段只取最近一个，不能补造前一日的请求。 */
export function observationSlot(now: Date, review: DailyReview, steps: ObservedStep[]) {
  const spec = pipelineV2Spec('community');
  const last = steps.filter((s) => s.day === review.day).sort((a,b) => b.at.localeCompare(a.at))[0];
  const pending = last ? last.incomplete.length > 0 : Boolean(review.recovery);
  const trial = review.trialAt && (!last || last.at < review.trialAt) ? new Date(review.trialAt) : null;
  const target = pending ? nextSlotV2(spec,new Date(last?.at ?? review.closedAt)) : trial;
  if (!target || bjDate(target) !== review.day || bjDate(now) !== review.day) return null;
  const latest = lastSlotV2(spec, now);
  return latest && latest >= target ? latest : target;
}

/** 短诊断可以在开跑前约定最后派发时刻，不缩短正式观察，不改变正常业务时段。 */
export function diagnosticDeadline(start: Date, days: number, until?: string) {
  if (until === undefined) return Infinity;
  const end = Date.parse(until);
  if (days > 2 || !Number.isFinite(end) || end <= start.getTime() ||
      bjDayStart(new Date(end)).getTime() !== bjDayStart(start).getTime() + (days - 1) * 86400000) {
    throw new Error('只有一至两天的隔离诊断可预约最后业务日的派发截止时刻');
  }
  return end;
}

/** 开始日、末日以及这些日期上才出现的更新，不能进入正式盲评。 */
export function fullBusinessDays(start: Date, days: number) {
  const midnight = bjDayStart(start).getTime();
  return new Set(Array.from({length: Math.max(0,days-2)}, (_,i) => bjDate(new Date(midnight + (i+1)*86400000))));
}

export type Publication = { origin: string; author: string; platform: string; kind: string };
export type PriorDecision = { day: string; origin: string; subject: string; entity: string };
export type Delivery = { id: string; subject: string; day: string };

/** 首日见过但后来才查清身份的项目不算净增。只凭相同发布者保守排除，不能合并原档案。 */
export function windowCohort(cohort: StoredOpportunity[], days: Set<string>,
  pages: Pick<PageReceipt,'day' | 'freshOrigins'>[], decisions: PriorDecision[], deliveries: Delivery[], publications: Publication[]) {
  const start = [...days].sort()[0];
  if (!start) return [];
  const prior = new Set<string>(), priorProjects = new Set<string>(), fresh = new Set<string>(), eligible = new Set<string>();
  for (const p of pages) if (days.has(p.day)) for (const key of p.freshOrigins) fresh.add(key);
  const earlier = new Set(pages.filter((p) => p.day < start).flatMap((p) => p.freshOrigins));
  for (const d of decisions) {
    if (d.day < start || earlier.has(d.origin)) {
      prior.add(d.subject); prior.add(d.entity);
    }
  }
  for (const item of deliveries) {
    if (item.day < start) { prior.add(item.subject); priorProjects.add(item.id); }
    if (days.has(item.day)) eligible.add(item.id);
  }
  const publisher = (m: Publication) => {
    const author = m.author.trim().toLowerCase();
    if (!author || /^\[(?:removed|deleted)\]$/.test(author)) return '';
    return (m.platform === 'reddit_comment' ? 'reddit' : m.platform) + ':' + author;
  };
  const priorActors = new Set(publications.filter((p) => earlier.has(p.origin)).map(publisher).filter(Boolean));
  return cohort.filter((r) => eligible.has(r.id) && !priorProjects.has(r.id) && !prior.has(r.subject) &&
    fresh.has(r.origin) && !earlier.has(r.origin) && !priorActors.has(publisher(r.data.trace.original)) &&
    days.has(bjDate(new Date(r.updatedAt))));
}

type StateEntry = { scope: string; key: string; value: string };
type Payment = { id: string; amount: number };
/** 原帖核对使用 post_* 三段回执。对照实际 usage，不能因发现请求全部返回就断言已结算。 */
export function receiptCheck(pages: Pick<PageReceipt,'run'|'amount'>[], postLog: StateEntry[], billed: Payment[]) {
  const opened = new Set<string>(), received = new Map<string,string>(), final = new Map<string,{run: string; amount: number}>();
  for (const row of postLog) {
    if (row.scope === 'post_intent') {
      let notSent = false;
      try { notSent = JSON.parse(row.value)?.notSent === true; } catch { /* 没有明确的未发送凭据，仍按待核账处理 */ }
      if (!notSent) opened.add(row.key);
    }
    if (row.scope === 'post_run') received.set(row.key, JSON.parse(row.value));
    if (row.scope === 'post_accounted') final.set(row.key, JSON.parse(row.value));
  }
  const expected = new Map<string,number>();
  const runs = new Set<string>();
  let unsettled = 0, repeated = 0;
  const add = (kind: string, run: string, amount: number) => {
    if (!run || !Number.isFinite(amount) || amount < 0) { unsettled++; return; }
    if (runs.has(run)) repeated++;
    runs.add(run);
    expected.set(kind + ':' + run, amount);
  };
  for (const p of pages) add('discovery',p.run,p.amount);
  for (const k of new Set([...opened,...received.keys(),...final.keys()])) {
    const paid = final.get(k);
    if (!opened.has(k) || !paid || received.get(k) !== paid.run) { unsettled++; continue; }
    add('post',paid.run,paid.amount);
  }
  let mismatched = 0;
  for (const bill of billed) {
    const amount = expected.get(bill.id);
    if (amount === undefined || !Number.isFinite(Number(bill.amount)) || Math.abs(amount-Number(bill.amount)) > 1e-7) mismatched++;
    expected.delete(bill.id);
  }
  mismatched += expected.size;
  return { postRequests: opened.size, unsettled, repeated, mismatched, settled: !(unsettled || repeated || mismatched) };
}
