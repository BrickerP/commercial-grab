import { Injectable } from '@nestjs/common';
import { DiscoveryPolicy, SEARCH_CHANNELS, type SearchChannel, type SearchPath, SearchSpec } from '@medo-radar/shared';
import { z } from 'zod';
import { esc, sha1 } from '../common/util';
import { EFFORT_MID, LlmService } from '../llm/llm.service';
import { comparisons, crossSource, type Decision, type Trial } from './evaluation';
import { LeadStore } from '../leads/lead.store';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';
import { bjDate } from '../tasks/schedule';
import { nextSlotV2, pipelineV2Spec } from '../tasks/schedule-v2';
import { advance, allowed, CONTRACTS, later, parsePath, pathKey, publicSnippet, type RouteResult } from './paths';
import { DiscoveryRequests, type PageReceipt, SearchBlocked } from './requests.service';

const allowedChannel = (k: SearchChannel, p: DiscoveryPolicy) => p.channels.includes(k) && !p.disabled.includes(k);

type Seed = { ref: string; origin: string; path: string; work: string; venue: string; locale: string; gap: string };
type Followup = { trialAt: string; ready: string[] };
export function nextTrialSlot(day: string, closedAt: Date) {
  const due = nextSlotV2(pipelineV2Spec('community'),closedAt);
  return bjDate(due) === day ? due.toISOString() : '';
}

type Window = { day: string; version: number; end: string; task: string; policy: DiscoveryPolicy; paths: SearchPath[] };
type ObservedTrial = Trial & { publishers?: number; identified?: number; verifiedActivity?: number; distinctSubjects?: number };
type Plan = { paths: SearchSpec[]; model: string; seq?: number; rejected: number; catalog: string[]; task: string; expand: string[] };
const Recommendations = z.object({
  paths: z.array(SearchSpec.nullable().catch(null)).max(16),
  discover: z.array(z.string().trim().max(120)).max(3).default([]),
  expand: z.array(z.string().max(6)).max(16).default([]),
});

/** 只复盘客观的公开工作、检索缺口和取证结果。没有展示排序或用户操作的输入口。 */
@Injectable()
export class DiscoveryService {
  constructor(private readonly store: StoreService, private readonly strategy: StrategyService,
    private readonly api: DiscoveryRequests, private readonly llm: LlmService, private readonly leads: LeadStore) {}

  private async freeze(task: string, now: Date): Promise<Window> {
    const day = bjDate(now);
    const frozen = await this.store.getState<Window | null>('discovery_window', day, null);
    if (frozen) return frozen;
    const { version, strategy } = await this.strategy.pinned();
    const window: Window = { day, version, end: now.toISOString(), task,
      policy: DiscoveryPolicy.parse(strategy.discovery ?? {}), paths: strategy.paths ?? [] };
    await this.store.setState('discovery_window', day, window);
    return window;
  }

  private async seeds(receipts: PageReceipt[]): Promise<Seed[]> {
    const facts = await this.store.db.query<{ origin: string; value: string }>(`SELECT key AS origin, value FROM ${this.store.d}.state FINAL
      WHERE scope='discovery_fact' AND updated_at >= now() - INTERVAL 30 DAY
      ORDER BY updated_at DESC, key LIMIT 100`);
    const list: Seed[] = [];
    const used = new Set<string>();
    const add = (s: Omit<Seed,'ref'>) => {
      if (used.has(s.origin) || !s.work) return;
      used.add(s.origin); list.push({ ...s, ref: 'e' + (list.length + 1) });
    };
    for (const r of facts) {
      const v = JSON.parse(r.value);
      if (v.operation) add({ origin: r.origin, path: v.source ?? '', work: publicSnippet(v.operation, 230),
        venue: v.venue ?? '', locale: v.locale ?? '', gap: publicSnippet(v.gap ?? '', 120) });
      if (list.length >= 36) break;
    }
    for (const page of receipts) {
      for (const h of page.hints.slice(0, 4)) add({ origin: h.channel + ':' + h.id, path: page.path, work: h.name,
        venue: h.channel === 'x_groups' || h.channel === 'forums' ? h.id : '', locale: '', gap: '目录条目，待核对实际公开业务' });
    }
    return list.slice(0, 48);
  }

  private async propose(kind: 'search_plan' | 'discovery_review', w: Window, seeds: Seed[], trials: ObservedTrial[]): Promise<Plan> {
    const saved = await this.store.getState<Plan | null>('discovery_' + kind, w.day, null);
    if (saved) return saved;
    const previous = await this.store.getState<string[]>('discovery_catalog', w.day, []);
    const query = kind === 'search_plan' ? 'search public community posts forums jobs projects and business events' :
      'search public discussions product launches trade directories and partnership announcements';
    const key = w.day + ':' + kind;
    const savedCatalog = await this.store.getState<string[] | null>('discovery_catalog_input', key, null);
    const catalog = savedCatalog ?? [...new Set([...previous, ...await this.api.catalog(query)])];
    if (!savedCatalog) await this.store.setState('discovery_catalog_input', key, catalog);
    const capabilities = (await this.leads.capabilities()).filter((v) => v.status === '官方确认' && !v.conflict)
      .map((v) => ({ name: publicSnippet(v.name, 90), statement: publicSnippet(v.statement, 200), limits: publicSnippet(v.limits, 100) }));
    const channels = SEARCH_CHANNELS.map((k) => ({ channel: k, directory: !!CONTRACTS[k].directory,
      alreadySampled: w.paths.some((p) => p.channel === k && !!p.last),
      estimatedMax: CONTRACTS[k].maxUsd,
      observed: catalog.includes(CONTRACTS[k].provider + CONTRACTS[k].endpoint), permitted: allowedChannel(k, w.policy) }));
    const pinned = await this.strategy.snapshot(w.version);
    type Draft = { value: z.infer<typeof Recommendations>; usage: { model: string }; seq?: number; seeds: Seed[]; task: string };
    const generated = await this.store.getState<Draft | null>('discovery_plan_call', key, null);
    if (generated) seeds = generated.seeds;
    if (!generated) await this.store.setState('discovery_phase', key + ':planning', { task: w.task, at: new Date().toISOString(), version: w.version });
    const result = generated ?? await this.llm.object(Recommendations, pinned.prompts?.[kind] || this.strategy.promptDefault(kind), JSON.stringify({
      date: w.day, capabilities, channels, evidence: seeds.map(({ ref, work, locale, gap, venue }) => ({ ref, work, locale, gap, venue })),
      outcomes: trials.map(({ path, hits, fresh, stage, error, publishers, identified, verifiedActivity, distinctSubjects }) => ({
        ref: path, hits, fresh, publishers, identified, verifiedActivity, distinctSubjects,
        stage: ['ok','empty','undated','unavailable','unparsed'].includes(stage) ? stage : 'blocked', error: !!error })),
      coverage: w.paths.slice(-60).map(({ id, channel, language, market, status }) => ({ ref: id, channel, language, market, status })),
    }), { task: kind, tier: 'heavy', thinking: EFFORT_MID, maxOutputTokens: 10000 });
    if (!generated) await this.store.setState('discovery_plan_call', key, {
      value: result.value, usage: { model: result.usage.model }, seq: result.seq, seeds, task: w.task,
    } satisfies Draft);
    const author = generated?.task ?? w.task;
    // 目录调用没有运行权限。新端点只能作为合同候选留在后台。
    for (const idea of result.value.discover ?? []) {
      if (!/^[\p{L}\p{M} -]{4,120}$/u.test(idea)) continue;
      const ideaKey = w.day + ':' + sha1(idea);
      const done = await this.store.getState<{ options: string[] } | null>('discovery_directory', ideaKey, null);
      if (done) {
        for (const entry of done.options) if (!catalog.includes(entry)) catalog.push(entry);
        continue;
      }
      const options = await this.api.catalog(idea);
      const inspected = await this.api.inspectCandidates(w.day, options);
      await this.store.setState('discovery_directory', ideaKey, {
        query: idea, version: w.version, options, inspected, task: author, seq: result.seq,
      });
      for (const entry of options) if (!catalog.includes(entry)) catalog.push(entry);
    }
    await this.store.setState('discovery_catalog', w.day, catalog);
    const unique = new Map<string, SearchSpec>();
    for (const raw of result.value.paths) {
      const spec = parsePath(raw);
      if (!spec) continue;
      const seed = seeds.find((r) => r.ref === spec.parent);
      const parent = w.paths.find((r) => r.id === spec.parent);
      if (spec.parent && !seed && !parent) continue;
      if (spec.target && (!seed || spec.target.toLowerCase() !== seed.venue.toLowerCase())) continue;
      if (spec.channel === 'thread') continue;
      if (seed) spec.parent = seed.origin;
      if (spec.question !== publicSnippet(spec.question, 240) || spec.stop !== publicSnippet(spec.stop, 200)) continue;
      unique.set(pathKey(spec), spec);
      if (unique.size === (kind === 'search_plan' ? 14 : 8)) break;
    }
    const expand = seeds.filter((s) => s.venue && (result.value.expand ?? []).includes(s.ref)).map((s) => s.origin);
    const data = { paths: [...unique.values()], expand, model: result.usage.model, seq: result.seq,
      rejected: result.value.paths.length - unique.size, catalog, task: author };
    await this.store.setState('discovery_' + kind, w.day, data);
    return data;
  }

  /** 首次开通时把初始提议作为独立策略提交。随后检索任务重新读取生效版本，不在冻结窗口内插入路径。 */
  async prepare(task: string, now: Date) {
    const day = bjDate(now);
    if (await this.store.getState('discovery_window', day, false)) return;
    const { strategy, version } = await this.strategy.pinned();
    const policy = DiscoveryPolicy.parse(strategy.discovery ?? {});
    if (strategy.paths?.length || !policy.channels.length || !policy.dailyCalls || !policy.exploratoryCalls) return;
    const w = { day, version, policy, paths: [], task, end: now.toISOString() };
    const plan = await this.propose('search_plan', w, await this.seeds([]), []);
    const initial: SearchPath[] = [];
    for (const spec of plan.paths) {
      if (!allowed(spec, policy) || policy.dailyUsd !== -1 && CONTRACTS[spec.channel].maxUsd > policy.dailyUsd) continue;
      const candidate: SearchPath = { ...spec, id: pathKey(spec), status: 'candidate', next: day,
        misses: 0, successes: 0, reason: '首次公开试抓' };
      await this.store.setState('discovery_candidate', day + ':' + candidate.id, { task, version, candidate });
      initial.push(candidate);
    }
    if (initial.length) await this.strategy.publishPaths(version, initial, day);
  }

  async search(task: string, now = new Date()) {
    await this.store.setState('discovery_started', bjDate(now), { task });
    await this.prepare(task, now);
    const w = await this.freeze(task, now);
    const plan = await this.propose('search_plan', w, await this.seeds([]), []);
    return this.execute(task, w, plan.paths.length, false);
  }

  /** 日复盘完成后的下一次社区轮，用新版本试抓有出处的新路径。当天不再规划或复盘。 */
  async followup(task: string, now: Date) {
    const day = bjDate(now);
    const report = await this.store.getState<Followup | null>('discovery_complete', day, null);
    if (!report?.trialAt || Date.parse(report.trialAt) > now.getTime() || !report.ready.length ||
      await this.store.getState('discovery_tested', day, false)) return { skipped: true, incomplete: 0 };
    let w = await this.store.getState<Window | null>('discovery_community_window', day, null);
    if (!w) {
      const { version, strategy } = await this.strategy.pinned();
      const paths = (strategy.paths ?? []).filter((p) => p.status === 'candidate' && report.ready.includes(p.id));
      w = { day, task, version, end: now.toISOString(), paths, policy: DiscoveryPolicy.parse(strategy.discovery ?? {}) };
      await this.store.setState('discovery_community_window',day,w);
    }
    return this.execute(task,w,w.paths.length,true);
  }

  private async execute(task: string, w: Window, count: number, followup: boolean) {
    const due = w.paths.filter((p) => allowed(p, w.policy) && p.next <= w.day && p.last !== w.day);
    due.sort((a, b) => a.next.localeCompare(b.next) || sha1(w.day + a.id).localeCompare(sha1(w.day + b.id)));
    const summary = { day: w.day, version: w.version, proposals: count, attempted: 0, shared: 0, incremental: 0, incomplete: 0, received: 0, added: 0 };
    for (const path of due) {
      const key = w.day + ':' + path.id;
      const existing = await this.store.getState<Trial | null>('discovery_trial', key, null);
      if (existing && !existing.error) { summary.attempted += Number(Boolean(existing.pages.length)); continue; }
      const attempt: Trial = { day: w.day, version: w.version, followup, path: path.id, pages: [], hits: 0, fresh: 0, stage: '未执行', error: '', cutoff: w.end };
      const type = path.status === 'active' ? 'regular' : 'trial';
      let cursor = '';
      const seen = new Set<string>();
      for (let page = 1; page <= (type === 'trial' ? 1 : path.pages); page++) {
        try {
          const record = await this.api.page({ spec: path, version: w.version, end: new Date(w.end),
            day: w.day, page, cursor, type, task });
          attempt.pages.push(record.id);
          attempt.hits += record.received;
          if (record.path === path.id) attempt.fresh += record.added;
          attempt.stage = record.path === path.id ? record.outcome : 'shared';
          if (record.issued) {
            summary.received += record.received; summary.added += record.added;
            summary.incremental += record.incremental?.length ?? 0;
          }
          if (!record.cursor || seen.has(record.cursor) || !record.received || record.outcome === 'unavailable') break;
          cursor = record.cursor; seen.add(cursor);
        } catch (err) {
          if (err instanceof SearchBlocked) {
            attempt.stage = err.message;
            if (err.message.includes('等待核账')) attempt.error = '等待核账';
          }
          else attempt.error = '回执待核对或端点异常';
          break;
        }
      }
      summary.attempted += Number(Boolean(attempt.pages.length));
      summary.shared += Number(attempt.stage === 'shared');
      if (attempt.error) summary.incomplete++;
      await this.store.setState('discovery_trial', key, attempt);
      if (/当日探索/.test(attempt.stage)) break;
    }
    if (summary.incomplete) {
      await this.store.setState('discovery_incomplete', task, { day: w.day, step: 'discovery_search', count: summary.incomplete });
    } else await this.store.setState(followup ? 'discovery_tested' : 'discovery_searched', w.day, summary);
    return summary;
  }

  private async outcome(t: Trial, pages: Map<string, PageReceipt>): Promise<RouteResult> {
    const keys = t.pages.flatMap((p) => {
      const receipt = pages.get(p);
      return receipt?.path === t.path ? receipt.freshOrigins : [];
    });
    let subjects = 0;
    if (keys.length) {
      const rows = await this.store.db.query<{ n: number }>(`SELECT uniqExact(JSONExtractString(value,'subject')) AS n
        FROM ${this.store.d}.state FINAL WHERE scope='discovery_decision' AND JSONExtractBool(value,'confirmed')
          AND JSONExtractString(value,'origin') IN (${keys.map((k) => `'${esc(k)}'`).join(',')})`);
      subjects = Number(rows[0]?.n ?? 0);
    }
    const failed = !!t.error || t.stage === 'unavailable' || t.stage === 'unparsed';
    const reason = failed ? (t.stage === 'unparsed' ? '解析失败或内容受限' : '端点或执行失败') : !t.hits ? '空结果' : !t.fresh ? '无净新' : !subjects ? '待独立核实' : '有已核实业务主体';
    return { issued: t.pages.filter((id) => pages.get(id)?.path === t.path).length, hits: t.hits, fresh: t.fresh, subjects, reason, failed };
  }

  async review(task: string, now = new Date(), recovery = '') {
    const day = bjDate(now);
    const done = await this.store.getState<{ version: number } | null>('discovery_complete', day, null);
    if (done) return { ...done, day, replay: true };
    const w = await this.store.getState<Window | null>('discovery_window', day, null);
    if (!w || !await this.store.getState('discovery_searched', day, false)) throw new Error('缺少当天检索记录');
    const priorDay = later(day,-1);
    const previousTrials = (await this.api.read<ObservedTrial>('discovery_trial', priorDay + ':'))
      .filter((t) => t.followup && t.pages.length && !t.error);
    const today = await this.api.read<ObservedTrial>('discovery_trial', day + ':');
    const trials = [...previousTrials,...today];
    const refs = new Set(trials.flatMap((t) => t.pages));
    const currentPages = await this.api.read<PageReceipt>('discovery_page', day + ':');
    const priorPages = previousTrials.length ? await this.api.read<PageReceipt>('discovery_page', priorDay + ':') : [];
    const receipts = [...priorPages,...currentPages].filter((r) => refs.has(r.id));
    const pages = new Map(receipts.map((r) => [r.id,r]));
    const decisions = await this.decisions(day);
    const allDecisions = previousTrials.length ? [...await this.decisions(priorDay),...decisions] : decisions;
    const history = new Map(w.paths.map((p) => [p.id, p]));
    for (const t of trials) {
      const previous = history.get(t.path);
      if (!previous) continue;
      const score = await this.outcome(t, pages);
      const data = t.pages.flatMap((id) => {
        const r = pages.get(id);
        return r && r.path === t.path ? [r] : [];
      });
      // 单页试抓能够准确统计不同发布者。多页不能累加去重数。
      if (data.length === 1) {
        t.publishers = data[0].publishers;
        t.identified = data[0].identified;
      }
      const observed = new Set(data.flatMap((r) => r.origins));
      const studied = allDecisions.filter((r) => r.checked && observed.has(r.origin));
      t.distinctSubjects = new Set(studied.map((r) => r.entity)).size;
      t.verifiedActivity = new Set(studied.filter((r) => r.corroborated).map((r) => r.entity)).size;
      const probe = previous.status === 'paused' || previous.status === 'cooldown';
      const observedDay = t.day ?? day;
      const next = advance(probe ? { ...previous, status: 'probe' } : previous, score, observedDay, w.policy);
      if (!score.issued && t.stage !== 'shared') continue;
      if (t.stage === 'shared') {
        next.reason = '相同请求已结算，保留辅助路径并降频';
        next.status = 'cooldown'; next.next = later(observedDay,w.policy.retryDays); next.last = observedDay;
        score.reason = '共享请求';
      }
      history.set(next.id, next);
      await this.store.setState('discovery_result', observedDay + ':' + next.id, { task, reviewed: day, version: t.version ?? w.version, path: next.id,
        previous: previous.status, probe, status: next.status, next: next.next, score, requests: t.pages });
    }
    const seeds = await this.seeds(receipts);
    const plan = await this.store.getState<Plan | null>('discovery_search_plan', day, null);
    const reflection = await this.propose('discovery_review', { ...w, task }, seeds, trials);
    const retained = await this.store.db.query<{ value: string }>(`SELECT value FROM ${this.store.d}.state FINAL
      WHERE scope='discovery_candidate' AND key < '${esc(day)}:' ORDER BY key DESC`);
    const menu = [...(plan?.paths ?? []), ...reflection.paths];
    for (const row of retained) {
      const prior = SearchSpec.strip().safeParse(JSON.parse(row.value).candidate);
      if (prior.success && parsePath(prior.data) && !history.has(pathKey(prior.data)) &&
        allowed(prior.data, w.policy)) menu.push(prior.data);
    }
    // 只把 Astra 明确选中的新社区变成后续试抓，程序绑定父任务和已见公开目标。
    for (const s of seeds) {
      const parent = history.get(s.path);
      if (!parent || !s.venue || !reflection.expand.includes(s.origin)) continue;
      const channel = parent.channel === 'forums' && s.venue.includes('.') ? 'semantic' : parent.channel === 'x_groups' ? 'x_community' : ['reddit','sft_reddit','forums','semantic','web','comments'].includes(parent.channel) ? 'subreddit' : null;
      if (!channel) continue;
      const { term, language, market, sort, days, exact, question, stop } = parent;
      const proposal = parsePath({ term, language, market, sort, days, exact, question, stop,
        channel, target: s.venue, pages: 1, parent: parent.id });
      if (proposal) menu.push(proposal);
    }
    const current = await this.strategy.pinned();
    const nextScope = new Map((current.strategy.paths ?? []).map((x) => [x.id, x]));
    for (const old of w.paths) {
      const changed = history.get(old.id);
      if (!changed || !nextScope.has(old.id) || !allowed(old, current.strategy.discovery!)) continue;
      if (JSON.stringify(nextScope.get(old.id)) === JSON.stringify(old)) nextScope.set(old.id, changed);
    }
    const asks = new Set<SearchChannel>();
    const parents = new Set(seeds.flatMap((s) => [s.origin,s.path]).filter(Boolean));
    const ready: string[] = [];
    let added = 0;
    for (const spec of menu) {
      const id = pathKey(spec);
      if (nextScope.has(id)) continue;
      const anchored = parents.has(spec.parent);
      const candidate: SearchPath = { ...spec, id, status: 'candidate', next: anchored ? day : later(day, 1), misses: 0, successes: 0, reason: '等待试抓' };
      await this.store.setState('discovery_candidate', day + ':' + id, { task, version: w.version, candidate });
      const policy = current.strategy.discovery!;
      if (!policy.channels.includes(spec.channel)) { asks.add(spec.channel); continue; }
      if (!allowed(spec, policy) || !policy.dailyCalls || !policy.exploratoryCalls ||
        policy.dailyUsd !== -1 && CONTRACTS[spec.channel].maxUsd > policy.dailyUsd) continue;
      nextScope.set(id, candidate); added++;
      if (anchored) ready.push(id);
    }
    if (asks.size) {
      const pending = await this.strategy.proposals('pending', 200);
      const channels = [...asks].filter((ch) => !pending.some((p) => p.changes.some((c) => c.key === 'discovery' && c.value === ch)));
      if (channels.length) await this.strategy.createProposal({
        title: '商机检索渠道需要授权', reason: '目录发现的能力只可在授权及明确的探索额度内使用',
        evidence: channels.map((k) => k + ' ' + CONTRACTS[k].provider + CONTRACTS[k].endpoint + ' ≤ $' + CONTRACTS[k].maxUsd).join('\n'),
        changes: channels.map((value) => ({ key: 'discovery', op: 'add', field: 'channels', value })),
      }, 'system:discovery');
    }
    let version = current.version;
    if (JSON.stringify(current.strategy.paths ?? []) !== JSON.stringify([...nextScope.values()])) {
      version = await this.strategy.publishPaths(current.version, [...nextScope.values()], day);
    }
    const paired = comparisons(w.paths, receipts.filter((p) => p.day === day), decisions);
    await this.store.setState('discovery_comparisons', day, paired);
    const closedAt = new Date();
    const summary = { day, version, recovery, ready, trialAt: ready.length ? nextTrialSlot(day,closedAt) : '',
      closedAt: closedAt.toISOString(), carried: previousTrials.length, paired: paired.length, crossSource: crossSource(decisions),
      investigations: decisions.filter((d) => d.checked).length, qualified: new Set(decisions.flatMap((d) => d.opportunities)).size, frozen: w.version, added, candidates: menu.length, task, tried: today.length,
      requests: receipts.filter((p) => p.day === day).length, amount: receipts.filter((p) => p.day === day).reduce((sum, r) => sum + r.amount, 0), model: reflection.model };
    await this.store.setState('discovery_complete', day, summary);
    return summary;
  }

  private async decisions(day: string) {
    const data = await this.store.db.query<{ value: string }>(`SELECT value FROM ${this.store.d}.state FINAL
      WHERE scope='discovery_decision' AND JSONExtractString(value,'day')='${esc(day)}' ORDER BY key`);
    return data.map((r) => JSON.parse(r.value) as Decision);
  }

  async audit(day: string) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw new Error('日期格式不正确');
    const prefix = day + ':';
    return { complete: await this.store.getState('discovery_complete', day, null),
      followup: await this.store.getState('discovery_tested', day, null),
      crossSource: crossSource(await this.decisions(day)),
      comparisons: await this.store.getState('discovery_comparisons', day, []),
      discovered: await this.api.read('discovery_directory', prefix),
      contracts: await this.api.read('discovery_capability', prefix),
      reused: await this.api.read('discovery_reuse', prefix),
      paths: await this.api.read('discovery_result', prefix), attempts: await this.api.read('discovery_trial', prefix),
      proposals: await this.api.read('discovery_candidate', prefix), requests: await this.api.read('discovery_page', prefix),
      intents: await this.api.read('discovery_intent', prefix) };
  }
}
