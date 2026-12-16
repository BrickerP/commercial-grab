import { createHash } from 'node:crypto';
import type { StoredOpportunity } from '../leads/outreach.store';
import { normName } from '../leads/lead-rules';
import type { PageReceipt } from './requests.service';
import type { SearchPath } from '@medo-radar/shared';

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export type Baseline = Record<'keys' | 'actors' | 'hosts' | 'texts' | 'names' | 'subjects' | 'communities', string[]>;
export type Decision = { followup?: boolean; subject: string; entity: string; origin: string; sourceId: string; checked: boolean; cross: boolean;
  corroborated: boolean; status: string; opportunities: string[] };
export type Trial = { day?: string; version?: number; followup?: boolean; path: string; pages: string[]; hits: number; fresh: number; stage: string; error: string; cutoff: string };

export function crossSource(decisions: Decision[]) {
  const required = new Set<string>(), supported = new Set<string>();
  for (const d of decisions) {
    if (!d.checked || !d.cross || !d.entity) continue;
    required.add(d.entity);
    if (d.corroborated) supported.add(d.entity);
  }
  return { supported: supported.size, required: required.size, ratio: required.size ? supported.size / required.size : null };
}

/** 历史排除集合仅供封存后的验收，禁止传给模型、检索或资格判断。 */
export function knownBefore(b: Baseline) {
  const get = (xs: string[]) => new Set(xs);
  const hosts = get(b.hosts), actors = get(b.actors), keys = get(b.keys), texts = get(b.texts);
  const names = get(b.names), subjects = get(b.subjects);
  const has = (set: Set<string>, s: string) => Boolean(s && set.has(digest(s)));
  return (row: StoredOpportunity) => {
    const m = row.data.trace.original;
    const host = row.subject.startsWith('web:') ? row.subject.slice(4) : '';
    const id = row.origin.split(':').slice(1).join(':').replace(/^t3_/, '');
    const shortUrl = m.url.split('?')[0].replace(/\/+$/, '').toLowerCase();
    const body = (m.title + ' ' + m.text).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '').slice(0,450);
    const company = row.data.trace.scan.organization;
    return has(subjects,row.subject) || has(keys,id) || has(keys,row.origin) || has(keys,shortUrl) ||
      has(keys,shortUrl.match(/\/comments\/([\w-]+)/)?.[1] ?? '') ||
      has(actors,m.author) || has(actors,m.author.toLowerCase()) || has(hosts,host) ||
      has(names, normName(company)) || has(names, normName(row.data.proposal.who)) || body.length >= 65 && has(texts,body);
  };
}

export type RouteProof = { day: string; path: string; parent: string; trigger: string; request: string; run: string;
  channel: string; received: number; fresh: number; status: string; first: string[] };
export function pathProof(paths: SearchPath[], trials: Trial[], pages: PageReceipt[], facts: Map<string, { source: string; anchor: string; venue: string }>) {
  const byPath = new Map(paths.map((p) => [p.id,p]));
  const byId = new Map(pages.map((r) => [r.id,r]));
  const evidence = new Map<string, string>();
  for (const [origin, f] of facts) if (f.anchor && f.venue) evidence.set(f.source + '|' + f.venue.toLowerCase(),origin);
  const proof: RouteProof[] = [];
  for (const t of trials) {
    const p = byPath.get(t.path);
    if (!p?.parent) continue;
    const priorHint = pages.find((r) => r.hints.some((h) => h.channel + ':' + h.id === p.parent));
    const parent = facts.get(p.parent)?.source ?? priorHint?.path ?? p.parent;
    const origin = facts.has(p.parent) ? p.parent : evidence.get(parent + '|' + p.target.toLowerCase());
    for (const k of t.pages) {
      const request = byId.get(k);
      if (!request?.run || request.type === 'inquiry' || request.path !== p.id || !['ok','empty','undated'].includes(request.outcome)) continue;
      const earlier = (r: PageReceipt) => r.day < request.day || (r.day === request.day &&
        r.version < request.version && Date.parse(r.receivedAt ?? '') < Date.parse(request.upper));
      const cause = pages.find((r) => r.path === parent && earlier(r) && r.run &&
        (origin && r.origins.includes(origin) || r.id === priorHint?.id || p.target && r.hints.some((h) => h.id.toLowerCase() === p.target.toLowerCase())));
      if (!cause) continue;
      proof.push({ day: request.day, path: p.id, parent, trigger: cause.id, request: k, run: request.run,
        channel: p.channel, received: request.received, fresh: request.added, status: request.outcome,
        first: request.freshOrigins.map(digest) });
    }
  }
  return proof;
}

/** 每个主体最多一票。随机种子在试验启动前生成，后来的展示顺序无权改变抽样。 */
export function evaluate(
  cohort: StoredOpportunity[], historical: Baseline, seed: string, proof: RouteProof[], decisions: Decision[],
  hits: { origin: string; source: string; request: string }[], complete: boolean,
  published: { origin: string; platform: string; author: string; kind: string }[] = [],
) {
  const known = knownBefore(historical);
  const subjects = new Map<string, StoredOpportunity[]>();
  const prior = new Set<string>();
  for (const row of cohort) {
    if (known(row)) prior.add(row.subject);
    const rows = subjects.get(row.subject) ?? [];
    rows.push(row);
    subjects.set(row.subject, rows);
  }
  // 只有帖子键时仍保留可回复项目，但无法据此证明两个不同的独立主体。
  const unidentified = [...subjects.entries()].filter(([who]) => who.startsWith('post:'));
  const fresh = [...subjects.entries()].filter(([who]) => !who.startsWith('post:') && !prior.has(who));
  const via = new Set(proof.map((p) => p.path));
  // 只认产生首条入库记录的实际请求。路径名相同、补证已见或在另一页重复命中都不能冒领新增。
  const receipts = new Map(proof.map((p) => [p.request, p]));
  const firstHit = new Map<string, RouteProof>();
  const all = new Map<string, Set<string>>();
  for (const hit of hits) {
    const set = all.get(hit.origin) ?? new Set<string>();
    set.add(hit.source); all.set(hit.origin,set);
    const receipt = receipts.get(hit.request);
    if (receipt?.path === hit.source && receipt.first.includes(digest(hit.origin))) firstHit.set(hit.origin, receipt);
  }
  // 同一主体的其他原文即使尚未通过交付，也能推翻“只有新路径找到”的归因。
  const overlap = new Set<string>();
  for (const d of decisions) {
    if (d.followup) continue;
    const sources = all.get(d.origin);
    if (!via.has(d.sourceId) || !sources?.size || [...sources].some((source) => !via.has(source))) {
      overlap.add(d.subject); overlap.add(d.entity);
    }
  }
  // 覆盖已入库但未排到调查的原文。单凭同名不能合并客户，这里仅保守拒绝独占归因。
  const byPublisher = new Set<string>();
  const publisher = (r: { platform: string; author: string; kind: string }) => {
    if (!r.author?.trim()) return '';
    const platform = r.platform === 'reddit_comment' ? 'reddit' : r.platform;
    return r.platform === 'jobs' || r.kind === '广告' ? 'org:' + normName(r.author) :
      platform + ':' + r.author.trim().toLowerCase();
  };
  for (const doc of published) {
    const key = publisher(doc);
    if (key && [...(all.get(doc.origin) ?? [])].some((id) => !via.has(id))) byPublisher.add(key);
  }
  const independent = fresh.filter(([subject,rows]) => !overlap.has(subject) && rows.every((r) => {
    if (byPublisher.has(publisher(r.data.trace.original))) return false;
    const sources = all.get(r.origin);
    return sources?.size && firstHit.get(r.origin)?.path === r.sourceId && [...sources].every((k) => via.has(k));
  }));
  const order = (id: string) => digest(seed + '|' + id);
  const sample = fresh.map(([key,rows]) => ({
    key: order(key), row: [...rows].sort((a,b) => order(a.id).localeCompare(order(b.id)))[0],
  })).sort((a,b) => a.key.localeCompare(b.key)).slice(0,20);
  return {
    eligible: cohort.length, uniqueSubjects: subjects.size - unidentified.length, unidentifiedProjects: unidentified.flatMap(([,r]) => r).length,
    priorSubjects: [...prior].filter((k) => !k.startsWith('post:')).length,
    freshSubjects: fresh.length, freshCompanies: fresh.filter(([id]) => id.startsWith('web:')).length,
    indirect: fresh.flatMap(([,rows]) => rows).filter((r) => !r.data.proposal.direct).length,
    indirectSubjects: fresh.filter(([,rows]) => rows.some((r) => !r.data.proposal.direct)).length,
    uniqueToLearnedScope: independent.length,
    companiesFromLearnedScope: independent.filter(([subject]) => subject.startsWith('web:')).length,
    indirectFromLearnedScope: independent.filter(([,rows]) => rows.some((r) => !r.data.proposal.direct)).length,
    learnedProjects: independent.flatMap(([subject,rows]) => rows.map((r) => ({
      subject: digest(subject), project: digest(r.id), request: firstHit.get(r.origin)!.request,
    }))),
    crossSource: crossSource(decisions),
    sample: complete ? sample.map(({ row }) => ({ id: row.id, revision: row.revision })) : [],
    willingness: null,
  };
}

/** 只比较实际执行、窗口一致且只差一个参数的试抓。返回空组也保留，复用一次请求不能算两组。 */
export function comparisons(paths: SearchPath[], pages: PageReceipt[], decisions: Decision[]) {
  const route = new Map(paths.map((p) => [p.id,p]));
  const inspected = new Map(decisions.map((d) => [d.origin,d]));
  const groups = new Map<string, PageReceipt[]>();
  for (const r of pages) {
    const p = route.get(r.path);
    if (!p || r.type === 'inquiry' || !r.run || !['ok','empty','undated'].includes(r.outcome) || r.rank !== 1) continue;
    const k = digest(JSON.stringify([r.day,r.lower,r.upper,p.channel,p.market,p.language,p.term.toLowerCase(),p.target]));
    const group = groups.get(k) ?? [];
    const separate = new Set([...(r.incremental ?? []), ...(r.undated ?? [])]);
    group.push({ ...r, origins: r.origins.filter((o) => !separate.has(o)) });
    groups.set(k,group);
  }
  const pairs = [];
  const measure = (r: PageReceipt, other: PageReceipt) => {
    const ids = new Set(r.origins), unique = [...ids].filter((k) => !other.origins.includes(k));
    const read = [...ids].map((k) => inspected.get(k)).filter((d) => d !== undefined);
    return { request: r.id, path: r.path, amount: r.amount, hits: r.received, inWindow: ids.size,
      incremental: r.incremental?.length ?? 0, undated: r.undated?.length ?? 0, unique: unique.length,
      read: read.length, checked: read.filter((d) => d.checked).length,
      qualified: new Set(read.filter((d) => d.status === 'qualified').map((d) => d.entity)).size };
  };
  for (const group of groups.values()) {
    for (const [i,a] of group.entries()) for (const b of group.slice(i+1)) {
      const x = route.get(a.path)!, y = route.get(b.path)!;
      if (a.run === b.run || (x.sort !== y.sort) === (x.exact !== y.exact)) continue;
      const left = measure(a,b), right = measure(b,a);
      pairs.push({ parameter: x.sort !== y.sort ? 'sort' : 'exact', left, right,
        comparable: left.amount === right.amount && left.read === right.read && left.checked === right.checked &&
          !left.undated && !right.undated && !left.incremental && !right.incremental,
        overlap: new Set(a.origins.filter((k) => b.origins.includes(k))).size });
    }
  }
  return pairs;
}
