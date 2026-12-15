import type { SearchPath } from '@medo-radar/shared';
import type { Decision } from './evaluation';
import { CONTRACTS } from './paths';
import type { PageReceipt } from './requests.service';

export type LearningDecision = Decision & {
  day: string; scope: string; attempt: string; confirmed: boolean; result: string;
  unverifiedOriginal?: boolean; missingContactRoute?: boolean;
};
export type Contribution = {
  kind: 'delayed' | 'directory'; trial: string; path: string; request: string; attempt: string;
  trigger?: string; hint?: string;
};
export type LearningPage = { page: PageReceipt; pendingOrigins: string[] };

/** 只使用自动任务的首入回执和增量判断。每场试抓只记一次调度贡献，不回写首入日的请求/客户数。 */
export function learnFromReceipts(paths: Map<string, SearchPath>, receipts: LearningPage[], decisions: LearningDecision[],
  credited: Set<string>) {
  const pages = receipts.filter(({ page: r }) => r.issued && r.run && (r.type === 'trial' || r.type === 'regular')
    && ['ok','undated'].includes(r.outcome) && paths.has(r.path));
  const firstHint = new Map<string, PageReceipt>();
  for (const { page } of pages) {
    const route = paths.get(page.path)!;
    if (!CONTRACTS[route.channel].directory) continue;
    for (const h of page.hints) {
      if (h.channel !== route.channel || !h.id || !h.name) continue;
      const key = h.channel + ':' + h.id;
      const prior = firstHint.get(key);
      if (!prior || page.day < prior.day || page.day === prior.day && (page.receivedAt ?? '') < (prior.receivedAt ?? '')) {
        firstHint.set(key, page);
      }
    }
  }
  const hintCounts = new Map<string,number>();
  for (const p of firstHint.values()) hintCounts.set(p.id,(hintCounts.get(p.id) ?? 0)+1);
  const first = new Map<string, LearningPage>();
  for (const row of pages) {
    const { page } = row;
    for (const id of page.freshOrigins) if (page.origins.includes(id) && !first.has(id)) first.set(id,row);
  }
  const contributions = new Map<string, Contribution>();
  const inspected = new Map<string, LearningDecision[]>();
  const add = (p: PageReceipt, proof: Omit<Contribution,'path'|'trial'>) => {
    const trial = p.day + ':' + p.path;
    if (!credited.has(trial) && !contributions.has(trial)) contributions.set(trial,{ trial, path: p.path, ...proof });
  };
  for (const d of decisions) {
    if (d.scope !== 'incremental' || d.followup || !d.attempt) continue;
    const entry = first.get(d.origin);
    if (!entry || d.sourceId !== entry.page.path || d.day < entry.page.day) continue;
    const { page, pendingOrigins } = entry;
    if (pendingOrigins.length && !pendingOrigins.includes(d.origin)) continue;
    const rows = inspected.get(page.id) ?? [];
    rows.push(d);
    inspected.set(page.id,rows);
    if (!d.checked || !d.confirmed || !d.subject || d.subject.startsWith('post:')) continue;
    if (pendingOrigins.includes(d.origin)) add(page,{ kind:'delayed', request:page.id, attempt:d.attempt });
    const child = paths.get(page.path)!;
    if (!child.parent || CONTRACTS[child.channel].directory) continue;
    const hint = child.channel === 'x_community' ? 'x_groups:' + child.target : child.parent;
    const parent = firstHint.get(hint);
    if (!parent || (child.parent !== hint && child.parent !== parent.path)) continue;
    // 同日必须先收到目录回执，再发布带父证据的新版本并打开实际请求。
    if (!(parent.day < page.day || (parent.day === page.day && parent.version < page.version &&
      Date.parse(parent.receivedAt ?? '') < Date.parse(page.upper)))) continue;
    add(parent,{ kind:'directory', request:page.id, trigger:parent.id, hint, attempt:d.attempt });
  }
  const measure = (data: PageReceipt[]) => {
    const rows = data.flatMap((p) => inspected.get(p.id) ?? []);
    const checked = rows.filter((d) => d.checked);
    const identified = checked.filter((d) => d.subject && !d.subject.startsWith('post:'));
    const subjects = (test: (d: LearningDecision) => boolean) => new Set(identified.filter(test).map((d) => d.subject)).size;
    const gaps = (test: (d: LearningDecision) => boolean) => new Set(checked.filter(test).map((d) => d.origin)).size;
    return {
      read: new Set(rows.map((d) => d.origin)),
      subjects: subjects((d) => d.confirmed),
      deliveredSubjects: subjects((d) => d.opportunities.length > 0),
      distinctSubjects: new Set(identified.map((d) => d.entity).filter(Boolean)).size,
      verifiedActivity: new Set(identified.filter((d) => d.corroborated).map((d) => d.entity).filter(Boolean)).size,
      unverifiedOriginals: gaps((d) => d.unverifiedOriginal ?? d.result === '尚未核实首发原文'),
      missingContactRoutes: gaps((d) => d.missingContactRoute ?? d.result === '没有核实到联系入口'),
      newDirectoryHints: data.reduce((n,p) => n + (hintCounts.get(p.id) ?? 0),0),
    };
  };
  return { measure, contributions:[...contributions.values()] };
}
