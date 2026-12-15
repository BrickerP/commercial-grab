import type { PageReceipt } from '../discovery/requests.service';
import type { Decision, RouteProof } from '../discovery/evaluation';

type Receipt = Pick<PageReceipt, 'id' | 'path' | 'run' | 'day' | 'version' | 'amount' | 'received' | 'freshOrigins'>;
type State = Pick<Decision, 'origin' | 'checked' | 'status' | 'followup'>;
type Order = { id: string; type: string };
type Source = 'initial' | 'learned' | 'evidence';

/** 以首次入库归因，补证和目录不可重复记作新增。只读最后一版判断，历史的重试不再累加。 */
export function observationLedger(orders: Order[], pages: Receipt[], proof: Pick<RouteProof,'request' | 'path'>[], latest: State[]) {
  const status = new Map(latest.map((d) => [d.origin, d]));
  const learned = new Map(proof.map((p) => [p.request, p.path]));
  const kind = new Map(orders.map((r) => [r.id, r.type]));
  const receipts = new Set<string>(), runs = new Set<string>(), origins = new Set<string>();
  const groups = new Map<string, ReturnType<typeof group>>();
  function group(p: Receipt, source: Source) {
    return { day: p.day, version: p.version, source, requests: 0, received: 0, fresh: 0, decided: 0,
      investigated: 0, qualified: 0, wait: 0, stopped: 0, evidenceOnly: 0, undecided: 0, amount: 0 };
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
      } else g.undecided++;
    }
  }
  const windows = [...groups.values()].sort((a,b) => a.day.localeCompare(b.day) || a.version - b.version || a.source.localeCompare(b.source));
  for (const w of windows) w.amount = Number(w.amount.toFixed(8));
  const outstanding = [...kind.keys()].filter((key) => !receipts.has(key)).length;
  return { windows, outstanding, duplicated, unlinked, originConflicts,
    settled: !(outstanding || duplicated || unlinked || originConflicts),
    primaryUndecided: windows.filter((w) => w.source !== 'evidence').reduce((n,w) => n + w.undecided, 0) };
}
