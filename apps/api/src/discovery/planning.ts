import type { SearchPath, SearchSpec } from '@medo-radar/shared';
import type { PageReceipt } from './requests.service';
import { firstRequestKey, parsePath, pathKey, publicSnippet } from './paths';

export type Seed = {
  ref: string; origin: string; path: string; work: string; venue: string; locale: string; gap: string;
  kind?: string; constraint?: string; trigger?: string;
};
type Fact = { origin: string; value: string };

/** 同一路径的几十条相似命中不能挤掉小社区或一条真实的业务变化。当前请求优先，旧材料补足余位。 */
export function planningEvidence(facts: Fact[], receipts: Pick<PageReceipt,'path'|'origins'|'hints'>[]): Seed[] {
  const current = new Set(receipts.flatMap((r) => r.origins.map((o) => r.path + '|' + o)));
  const recent = new Map<string, Seed[]>(), history = new Map<string, Seed[]>();
  const used = new Set<string>();
  const add = (s: Omit<Seed,'ref'>, fresh: boolean) => {
    if (!s.work || used.has(s.origin)) return;
    used.add(s.origin);
    const pool = fresh ? recent : history;
    const items = pool.get(s.path) ?? [];
    if (items.some((r) => r.work === s.work && r.venue === s.venue && r.trigger === s.trigger)) return;
    items.push({ ...s, ref: '' });
    pool.set(s.path,items);
  };
  for (const { origin, value } of facts) {
    const v = JSON.parse(value);
    if (!v.operation) continue;
    add({ origin, path: v.source ?? '', work: publicSnippet(v.operation,230), venue: v.venue ?? '', locale: v.locale ?? '',
      kind: v.kind, constraint: publicSnippet(v.constraint ?? '',120), trigger: publicSnippet(v.trigger ?? '',120),
      gap: publicSnippet(v.gap ?? '',120) },current.has(v.source + '|' + origin));
  }
  for (const page of receipts) {
    for (const h of page.hints) {
      add({ origin: h.channel + ':' + h.id, path: page.path, work: publicSnippet(h.name,110),
        venue: h.channel === 'x_groups' || h.channel === 'forums' ? h.id : '', locale: '', gap: '目录条目，待核对实际公开业务' },true);
    }
  }
  const list: Seed[] = [];
  for (const pool of [recent,history]) {
    for (let i = 0; list.length < 48; i++) {
      const before = list.length;
      for (const items of pool.values()) {
        if (items[i]) list.push({ ...items[i], ref: 'e' + (list.length + 1) });
        if (list.length === 48) break;
      }
      if (before === list.length) break;
    }
  }
  return list;
}

/** 原词、真实参数和材料编号一起交给规划器。写入路径前把临时引用还原为持久键。 */
export function planningScope(paths: SearchPath[], seeds: Seed[], tried: Set<string>) {
  const refs = new Set(seeds.map((s) => s.path));
  const selected = paths.filter((p) => refs.has(p.id));
  const recent = paths.filter((p) => !refs.has(p.id)).reverse();
  const scope = [...selected, ...recent.filter((p) => tried.has(p.id)), ...recent.filter((p) => !tried.has(p.id))].slice(0,60);
  const byPath = new Map(scope.map((p,i) => [p.id,'p'+(i+1)]));
  const coverage = scope.map(({ id,channel,language,market,status,term,sort,days,exact,question }) => ({
    ref: byPath.get(id), channel, language, market, status, term: publicSnippet(term,160),
    sort, days, exact, question: publicSnippet(question,140),
  }));
  const evidence = seeds.map(({ ref,work,locale,gap,venue,path,kind,constraint,trigger }) => ({
    ref, path: byPath.get(path), work, locale, gap, kind, constraint, trigger,
    venue: /^\d{5,25}$/.test(venue) ? '已见公开社区' : venue,
  }));
  return { coverage, evidence, byPath };
}

/** 同一请求换个未生效的参数不算新路径。保留原始模型回复供审计。 */
export function proposedPaths(raw: unknown[], paths: SearchPath[], seeds: Seed[], byPath: Map<string,string>, end: Date) {
  const known = new Set(paths.map((p) => firstRequestKey(p,end)));
  const parentRefs = new Map([...byPath].map(([id,ref]) => [ref,id]));
  const unique = new Map<string,SearchSpec>();
  for (const item of raw) {
    const spec = parsePath(item);
    if (!spec || spec.channel === 'thread') continue;
    const seed = seeds.find((r) => r.ref === spec.parent);
    const parent = parentRefs.get(spec.parent);
    if (spec.parent && !seed && !parent) continue;
    if (spec.target && (!seed || spec.target.toLowerCase() !== seed.venue.toLowerCase())) continue;
    spec.parent = seed?.origin ?? parent ?? '';
    if (spec.question !== publicSnippet(spec.question,240) || spec.stop !== publicSnippet(spec.stop,200)) continue;
    const request = firstRequestKey(spec,end);
    if (known.has(request)) continue;
    known.add(request);
    unique.set(pathKey(spec),spec);
  }
  return [...unique.values()];
}
