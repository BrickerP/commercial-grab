import { Injectable } from '@nestjs/common';
import { DiscoveryPolicy, SEARCH_CHANNELS, type SearchChannel, type SearchPath, SearchSpec } from '@medo-radar/shared';
import { z } from 'zod';
import { esc, sha1 } from '../common/util';
import { DispatchDeadline } from '../common/dispatch-deadline';
import { LlmService } from '../llm/llm.service';
import { comparisons, crossSource, type Trial } from './evaluation';
import { learnFromReceipts, type LearningDecision } from './learning';
import { LeadStore } from '../leads/lead.store';
import { StoreService } from '../mentions/store.service';
import { StrategyService } from '../strategy/strategy.service';
import { bjAt, bjDate } from '../tasks/schedule';
import { nextSlotV2, pipelineV2Spec } from '../tasks/schedule-v2';
import { advance, allowed, CONTRACTS, firstRequestKey, later, parsePath, pathKey, publicSnippet, type RouteResult } from './paths';
import { planningEvidence, planningScope, proposedPaths, type Seed } from './planning';
import { DiscoveryRequests, type PageReceipt, SearchBlocked } from './requests.service';

const allowedChannel = (k: SearchChannel, p: DiscoveryPolicy) => p.channels.includes(k) && !p.disabled.includes(k);

type Followup = { trialAt: string; ready: string[] };
export function nextTrialSlot(day: string, closedAt: Date) {
  const due = nextSlotV2(pipelineV2Spec('community'),closedAt);
  return bjDate(due) === day ? due.toISOString() : '';
}

type Window = { day: string; version: number; end: string; task: string; policy: DiscoveryPolicy; paths: SearchPath[] };
const isDue = (p: SearchPath, w: Window) => allowed(p,w.policy) && p.next <= w.day && p.last !== w.day;
type ObservedTrial = Trial & { publishers?: number; identified?: number; verifiedActivity?: number; distinctSubjects?: number;
  deliveredSubjects?: number; unverifiedOriginals?: number; missingContactRoutes?: number; newDirectoryHints?: number;
  read?: number; pending?: number; undated?: number; truncated?: boolean };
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
    const active = [...new Set(receipts.map((p) => p.path))];
    const selected = active.length ? `JSONExtractString(value,'source') IN (${active.map((id) => `'${esc(id)}'`).join(',')}) DESC,` : '';
    const facts = await this.store.db.query<{ origin: string; value: string }>(`SELECT key AS origin, value FROM ${this.store.d}.state FINAL
      WHERE scope='discovery_fact' AND JSONExtractString(value,'scope') IN ('','incremental') AND updated_at >= now() - INTERVAL 30 DAY
      ORDER BY ${selected} updated_at DESC, key LIMIT 12 BY JSONExtractString(value,'source') LIMIT 480`);
    return planningEvidence(facts,receipts);
  }

  private async propose(kind: 'search_plan' | 'discovery_review', w: Window, seeds: Seed[], trials: ObservedTrial[],
    deadlineMs: number): Promise<Plan> {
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
    type Draft = { value: z.infer<typeof Recommendations>; usage: { model: string }; seq?: number; seeds: Seed[];
      paths: [string,string][]; task: string };
    const generated = await this.store.getState<Draft | null>('discovery_plan_call', key, null);
    if (generated) seeds = generated.seeds;
    const { evidence, coverage, byPath } = planningScope(w.paths, seeds, new Set(trials.map((t) => t.path)));
    if (!generated) await this.store.setState('discovery_phase', key + ':planning', { task: w.task, at: new Date().toISOString(), version: w.version });
    const result = generated ?? await this.llm.object(Recommendations, pinned.prompts?.[kind] || this.strategy.promptDefault(kind), JSON.stringify({
      date: w.day, capabilities, channels, evidence, coverage,
      outcomes: trials.filter((t) => byPath.has(t.path)).map(({ path, hits, fresh, stage, error, publishers, identified,
        verifiedActivity, distinctSubjects, deliveredSubjects, unverifiedOriginals, missingContactRoutes, newDirectoryHints,
        read, pending, undated, truncated }) => ({
        ref: byPath.get(path), hits, fresh, publishers, identified, verifiedActivity, distinctSubjects, read, pending, undated, truncated,
        deliveredSubjects, unverifiedOriginals, missingContactRoutes, newDirectoryHints,
        stage: ['ok','empty','undated','unavailable','unparsed'].includes(stage) ? stage : 'blocked', error: !!error })),
    }), { task: kind, tier: 'heavy', maxOutputTokens: 10000, deadlineMs });
    if (!generated) await this.store.setState('discovery_plan_call', key, {
      value: result.value, usage: { model: result.usage.model }, seq: result.seq, seeds, paths: [...byPath], task: w.task,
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
    const paths = proposedPaths(result.value.paths, w.paths, seeds, generated ? new Map(generated.paths) : byPath, new Date(w.end));
    const expand = seeds.filter((s) => s.venue && (result.value.expand ?? []).includes(s.ref)).map((s) => s.origin);
    const data = { paths, expand, model: result.usage.model, seq: result.seq,
      rejected: result.value.paths.length - paths.length, catalog, task: author };
    await this.store.setState('discovery_' + kind, w.day, data);
    return data;
  }

  /** 已批准且到期的路径由服务直接执行。只有无路径可运行时才需先规划，避免模型拥堵阻断已有检索。 */
  private async prepare(task: string, now: Date, deadlineMs: number) {
    const day = bjDate(now);
    if (await this.store.getState('discovery_window', day, false)) return;
    const { strategy, version } = await this.strategy.pinned();
    const policy = DiscoveryPolicy.parse(strategy.discovery ?? {});
    if (!policy.channels.length || !policy.dailyCalls || !policy.exploratoryCalls) return;
    const w = { day, version, policy, paths: strategy.paths ?? [], task, end: now.toISOString() };
    if (w.paths.some((p) => isDue(p,w))) return;
    const plan = await this.propose('search_plan', w, await this.seeds([]), [], deadlineMs);
    const initial: SearchPath[] = [];
    for (const spec of plan.paths) {
      if (!allowed(spec, policy) || policy.dailyUsd !== -1 && CONTRACTS[spec.channel].maxUsd > policy.dailyUsd) continue;
      const candidate: SearchPath = { ...spec, id: pathKey(spec), status: 'candidate', next: day,
        misses: 0, successes: 0, reason: '首次公开试抓' };
      await this.store.setState('discovery_candidate', day + ':' + candidate.id, { task, version, candidate });
      initial.push(candidate);
    }
    if (initial.length) await this.strategy.publishPaths(version, [...w.paths, ...initial], day);
  }

  async search(task: string, now = new Date(), until = Infinity) {
    const deadlineMs = Math.min(bjAt(new Date(),24).getTime(),until);
    await this.store.setState('discovery_started', bjDate(now), { task });
    await this.prepare(task, now, deadlineMs);
    const w = await this.freeze(task, now);
    // 新检索词和替代来源由本日复盘结合真实回执生成。不能为了填提案计数再调用一次规划模型。
    const plan = await this.store.getState<Plan | null>('discovery_search_plan',w.day,null);
    return this.execute(task, w, plan?.paths.length ?? 0, false, deadlineMs);
  }

  /** 日复盘完成后的下一次社区轮，用新版本试抓有出处的新路径。当天不再规划或复盘。 */
  async followup(task: string, now: Date, until = Infinity) {
    const deadlineMs = Math.min(bjAt(new Date(),24).getTime(),until);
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
    return this.execute(task,w,w.paths.length,true,deadlineMs);
  }

  private async execute(task: string, w: Window, count: number, followup: boolean, deadlineMs: number) {
    const due = w.paths.filter((p) => isDue(p,w));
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
            day: w.day, page, cursor, type, task, deadlineMs });
          const primary = record.path === path.id && record.type !== 'inquiry';
          attempt.pages.push(record.id);
          attempt.hits += record.received;
          if (primary) attempt.fresh += record.added;
          attempt.stage = primary ? record.outcome : 'shared';
          if (record.issued) {
            summary.received += record.received; summary.added += record.added;
            summary.incremental += record.incremental?.length ?? 0;
          }
          if (!record.cursor || seen.has(record.cursor) || !record.received || record.outcome === 'unavailable') break;
          cursor = record.cursor; seen.add(cursor);
        } catch (err) {
          if (err instanceof DispatchDeadline) {
            attempt.stage = '未派发';
            attempt.error = '本业务日的请求时限已到';
          } else if (err instanceof SearchBlocked) {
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

  private outcome(t: ObservedTrial, issued: number, subjects: number): RouteResult {
    const failed = !!t.error || t.stage === 'unavailable' || t.stage === 'unparsed';
    const reason = failed ? (t.stage === 'unparsed' ? '解析失败或内容受限' : '端点或执行失败') :
      t.newDirectoryHints ? '新目录条目待核实业务' : !t.hits ? '空结果' : !t.fresh ? '无净新' :
      subjects ? '有已核实业务主体' : t.pending ? '新增原文仍有调查断点' : '待独立核实';
    return { issued, hits: t.hits, fresh: t.fresh, subjects, reason, failed, pending: t.pending, newDirectoryHints: t.newDirectoryHints };
  }

  async review(task: string, now = new Date(), recovery = '', until = Infinity) {
    const deadlineMs = Math.min(bjAt(new Date(),24).getTime(),until);
    const day = bjDate(now);
    const done = await this.store.getState<{ version: number } | null>('discovery_complete', day, null);
    if (done) return { ...done, day, replay: true };
    const w = await this.store.getState<Window | null>('discovery_window', day, null);
    if (!w || !await this.store.getState('discovery_searched', day, false)) throw new Error('缺少当天检索记录');
    // 上一次完成复盘后，社区试抓和积压补判都可能跨日。按真实复盘边界续读，不假定每天都有运行。
    const closed = await this.store.db.query<{ key: string; credits: string[] }>(`SELECT key,
      arrayMap(v -> JSONExtractString(v,'trial'), JSONExtractArrayRaw(value,'contributions')) AS credits
      FROM ${this.store.d}.state FINAL WHERE scope='discovery_complete' AND key<'${esc(day)}' ORDER BY key DESC`);
    const since = closed[0]?.key ?? later(day,-1);
    const previousTrials = (await this.api.read<ObservedTrial>('discovery_trial', since + ':'))
      .filter((t) => t.followup && t.pages.length && !t.error);
    const today = await this.api.read<ObservedTrial>('discovery_trial', day + ':');
    const trials = [...previousTrials,...today];
    const refs = new Set(trials.flatMap((t) => t.pages));
    const allDecisions = await this.decisions(day,since);
    const decisions = allDecisions.filter((d) => d.day === day);
    const loaded = await this.reviewPages(since,day,allDecisions);
    const receipts = loaded.map((r) => r.page).filter((r) => refs.has(r.id) && r.type !== 'inquiry');
    const pages = new Map(receipts.map((r) => [r.id,r]));
    const unfinished = recovery ? await this.store.getState<{ ids: string[] } | null>('discovery_incomplete',recovery,null) : null;
    const pending = new Set(unfinished?.ids ?? []);
    const history = new Map(w.paths.map((p) => [p.id, p]));
    const valid = new Set(trials.filter((t) => !t.error && t.stage !== 'shared')
      .flatMap((t) => t.pages.filter((id) => pages.get(id)?.path === t.path)));
    const eligible = loaded.filter(({ page, automatic, pendingOrigins }) =>
      automatic && (pendingOrigins.length || valid.has(page.id) || page.day < day && page.hints.some((h) => CONTRACTS[h.channel].directory)));
    const learning = learnFromReceipts(history,eligible,allDecisions,new Set(closed.flatMap((r) => r.credits)));
    for (const credit of learning.contributions) {
      const previous = history.get(credit.path)!;
      const reason = credit.kind === 'directory' ? '目录衍生路径已核实业务' : '首入原文后续调查已核实业务';
      history.set(previous.id,advance(previous,{ contribution:credit.kind, reason },day,w.policy));
    }
    for (const t of trials) {
      const previous = history.get(t.path);
      if (!previous) continue;
      const data = t.pages.flatMap((id) => {
        const r = pages.get(id);
        return r && r.path === t.path ? [r] : [];
      });
      // 单页试抓能够准确统计不同发布者。多页不能累加去重数。
      if (data.length === 1) {
        t.publishers = data[0].publishers;
        t.identified = data[0].identified;
      }
      const fresh = [...new Set(data.flatMap((r) => r.freshOrigins))];
      const { read, subjects, ...outcomes } = learning.measure(data);
      Object.assign(t,outcomes);
      t.read = read.size;
      const pendingOrigins = fresh.filter((origin) => pending.has(origin) && !read.has(origin));
      t.pending = pendingOrigins.length;
      t.undated = new Set(data.flatMap((r) => r.undated ?? [])).size;
      t.truncated = data.some((r) => r.truncated);
      const score = this.outcome(t,data.length,subjects);
      const probe = previous.status === 'paused' || previous.status === 'cooldown' || previous.status === 'probe';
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
        previous: previous.status, probe, status: next.status, next: next.next, score, requests: t.pages, pendingOrigins });
    }
    const seeds = await this.seeds(receipts);
    const plan = await this.store.getState<Plan | null>('discovery_search_plan', day, null);
    const reflection = await this.propose('discovery_review', { ...w, task }, seeds, trials, deadlineMs);
    const retained = await this.store.db.query<{ value: string }>(`SELECT value FROM ${this.store.d}.state FINAL
      WHERE scope='discovery_candidate' AND key < '${esc(day)}:' ORDER BY key DESC`);
    const menu = [...reflection.paths];
    const expanded = new Set<SearchSpec>();
    // 明确选择的社区与原文衍生词优先，不能让先前的无依据同义提议抢占其父证据。
    for (const s of seeds) {
      const parent = history.get(s.path);
      if (!parent || !s.venue || !reflection.expand.includes(s.origin)) continue;
      const channel = s.origin.startsWith('forums:') && s.venue.includes('.') ? 'semantic' :
        parent.channel === 'x_groups' ? 'x_community' :
        ['reddit','sft_reddit','forums','semantic','web','comments'].includes(parent.channel) ? 'subreddit' : null;
      if (!channel) continue;
      const { term, language, market, sort, days, exact, question, stop } = parent;
      const proposal = parsePath({ term, language, market, sort, days, exact, question, stop,
        channel, target: s.venue, pages: 1, parent: parent.id });
      if (proposal) { menu.push(proposal); expanded.add(proposal); }
    }
    menu.push(...(plan?.paths ?? []));
    for (const row of retained) {
      const prior = SearchSpec.strip().safeParse(JSON.parse(row.value).candidate);
      if (prior.success && parsePath(prior.data) && !history.has(pathKey(prior.data)) &&
        allowed(prior.data, w.policy)) menu.push(prior.data);
    }
    const current = await this.strategy.pinned();
    const nextScope = new Map((current.strategy.paths ?? []).map((x) => [x.id, x]));
    const applied = new Set<string>();
    for (const old of w.paths) {
      const changed = history.get(old.id);
      if (!changed || !nextScope.has(old.id) || !allowed(old, current.strategy.discovery!)) continue;
      if (JSON.stringify(nextScope.get(old.id)) === JSON.stringify(old)) nextScope.set(old.id, changed);
      // 发布后、完成标记前重启时，已发布的结果也须封账，不能在下一日再次追加。
      if (JSON.stringify(nextScope.get(old.id)) === JSON.stringify(changed)) applied.add(old.id);
    }
    const asks = new Set<SearchChannel>();
    const parents = new Set(seeds.map((s) => s.origin));
    const ready: string[] = [];
    const end = new Date(w.end);
    const requests = new Set([...nextScope.values()].map((p) => firstRequestKey(p,end)));
    let added = 0;
    for (const spec of menu) {
      const id = pathKey(spec);
      const request = firstRequestKey(spec,end);
      if (nextScope.has(id) || requests.has(request)) continue;
      requests.add(request);
      // 只有明确选中的原文或目录目标可进当日社区轮。只引用一个路径编号的改法留到次日检验。
      const anchored = parents.has(spec.parent) || expanded.has(spec);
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
    const contributions = learning.contributions.filter((c) => applied.has(c.path));
    const summary = { day, version, recovery, ready, contributions, trialAt: ready.length ? nextTrialSlot(day,closedAt) : '',
      closedAt: closedAt.toISOString(), carried: previousTrials.length, paired: paired.length, crossSource: crossSource(decisions),
      investigations: decisions.filter((d) => d.checked).length, qualified: new Set(decisions.flatMap((d) => d.opportunities)).size, frozen: w.version, added, candidates: menu.length, task, tried: today.length,
      requests: receipts.filter((p) => p.day === day).length, amount: receipts.filter((p) => p.day === day).reduce((sum, r) => sum + r.amount, 0), model: reflection.model };
    await this.store.setState('discovery_complete', day, summary);
    return summary;
  }

  private automatedTasks(kind: 'discovery_search' | 'outreach') {
    return `SELECT run_id FROM ${this.store.d}.tasks FINAL WHERE kind='${kind}'
      AND trigger IN ('schedule','observation','observation:followup')
      AND JSONExtractString(input,'scope') IN ('','incremental') AND JSONExtractString(input,'origin')=''`;
  }

  /** 批量回读本轮、目录以及本轮可能补判成功的真实首入回执。不重跑检索，也不把补判页交给当日计费。 */
  private async reviewPages(since: string, day: string, decisions: LearningDecision[]) {
    const sources = [...new Set(decisions.filter((r) => r.sourceId && r.checked && r.confirmed && !r.followup).map((r) => r.sourceId))];
    const directories = SEARCH_CHANNELS.filter((k) => CONTRACTS[k].directory).map((k) => `'${k}'`).join(',');
    const rows = await this.store.db.query<{ value: string; automatic: number; waiting: string[]; allPending: number }>(`
      SELECT p.value AS value, q.waiting AS waiting, q.allPending AS allPending,
      (p.key,JSONExtractString(p.value,'path')) IN (SELECT key,JSONExtractString(value,'source') FROM ${this.store.d}.state FINAL
        WHERE scope='discovery_intent' AND NOT JSONExtractBool(value,'notSent')
          AND JSONExtractString(value,'type') IN ('regular','trial')
          AND JSONExtractString(value,'task') IN (${this.automatedTasks('discovery_search')})) AS automatic
      FROM (SELECT key,value FROM ${this.store.d}.state FINAL WHERE scope='discovery_page' AND key<'${esc(later(day,1))}:') AS p
      LEFT JOIN (SELECT arrayJoin(JSONExtract(value,'requests','Array(String)')) AS request, JSONExtractString(value,'path') AS path,
          JSONExtract(value,'pendingOrigins','Array(String)') AS waiting,
          JSONExtractUInt(value,'score','pending')=JSONExtractUInt(value,'score','fresh') AS allPending
        FROM ${this.store.d}.state FINAL WHERE scope='discovery_result' AND JSONExtractString(value,'reviewed')<'${esc(day)}'
          AND JSONExtractString(value,'path') IN (${sources.map((s) => `'${esc(s)}'`).join(',') || "''"})
          AND JSONExtractUInt(value,'score','issued')>0 AND JSONExtractUInt(value,'score','fresh')>0
          AND JSONExtractUInt(value,'score','pending')>0 AND JSONExtractUInt(value,'score','subjects')=0
          AND NOT JSONExtractBool(value,'score','failed')) AS q ON p.key=q.request AND JSONExtractString(p.value,'path')=q.path
      WHERE p.key>='${esc(since)}:' OR JSONExtractString(p.value,'hints',1,'channel') IN (${directories}) OR q.request!=''
      ORDER BY p.key`);
    return rows.map((r) => {
      const page = JSON.parse(r.value) as PageReceipt;
      return { page, automatic:!!r.automatic, pendingOrigins:r.allPending ? page.freshOrigins : r.waiting ?? [] };
    });
  }

  private async decisions(day: string, since = day) {
    const data = await this.store.db.query<{ value: string }>(`SELECT value FROM ${this.store.d}.state FINAL
      WHERE scope='discovery_decision' AND JSONExtractString(value,'day') BETWEEN '${esc(since)}' AND '${esc(day)}'
        AND JSONExtractString(value,'scope')='incremental'
        AND JSONExtractString(value,'runId') IN (${this.automatedTasks('outreach')}) ORDER BY updated_at,key`);
    return data.map((r) => JSON.parse(r.value) as LearningDecision);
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
      contractBlocks: await this.api.read('discovery_contract_block', prefix),
      reused: await this.api.read('discovery_reuse', prefix),
      paths: await this.api.read('discovery_result', prefix), attempts: await this.api.read('discovery_trial', prefix),
      proposals: await this.api.read('discovery_candidate', prefix), requests: await this.api.read('discovery_page', prefix),
      intents: await this.api.read('discovery_intent', prefix) };
  }
}
