import { Injectable } from '@nestjs/common';
import { type DiscoveryPolicy, type SearchSpec } from '@medo-radar/shared';
import { GlasserError, runOk, type CatalogEntry, type GlasserRun, GlasserService } from '../collectors/glasser';
import { esc, sha1 } from '../common/util';
import { DispatchDeadline, timeLeft } from '../common/dispatch-deadline';
import type { IntakeScope } from '../leads/outreach.queue';
import { StoreService } from '../mentions/store.service';
import { mentionKey, type Mention } from '../mentions/types';
import { PurseService } from '../sources/purse.service';
import { StrategyService } from '../strategy/strategy.service';
import { allowed, catalogBlock, CONTRACTS, DAY_MS, parsePage, pathKey, searchInput, timeBucket, type SourceHint } from './paths';

type Intent = { at: string; id: string; day: string; source: string; max: number; owner: string; type: 'trial' | 'regular' | 'inquiry'; notSent?: boolean };
export type PageReceipt = {
  id: string; path: string; run: string; rank: number; issued: boolean; version: number; day: string;
  type?: Intent['type'];
  amount: number; status: 'zero' | 'charged'; outcome: 'ok' | 'empty' | 'unavailable' | 'undated' | 'unparsed';
  received: number; admitted: number; added: number; missingDate: number; oldest: string; lower: string; upper: string;
  receivedAt?: string; incremental?: string[]; undated?: string[];
  publishers?: number; identified?: number;
  comments?: Record<string, { hash: string; published: string | null }>;
  origins: string[]; freshOrigins: string[]; hints: SourceHint[]; cursor: string; truncated: boolean;
};
export class SearchBlocked extends Error {}
type RequestInfo = {
  spec: SearchSpec; version: number; end: Date; day: string; page: number; cursor: string;
  type: Intent['type']; subject?: string; task: string;
  parentAttempt?: string; parentFollowup?: boolean; deadlineMs?: number; intakeScope?: IntakeScope;
};

/** 只在这一进程内串行发放探索配额。模型拿不到供应商密钥、余额或执行句柄。 */
@Injectable()
export class DiscoveryRequests {
  private pending: Promise<unknown> = Promise.resolve();
  constructor(private readonly store: StoreService, private readonly strategy: StrategyService,
    private readonly glasser: GlasserService, private readonly purse: PurseService) {}

  async read<T>(scope: string, prefix: string): Promise<T[]> {
    const rows = await this.store.db.query<{ value: string }>(`SELECT value FROM ${this.store.d}.state FINAL
      WHERE scope='${esc(scope)}' AND startsWith(key, '${esc(prefix)}')
      ${scope === 'discovery_intent' ? "AND NOT JSONExtractBool(value,'notSent')" : ''} ORDER BY key`);
    return rows.map((row) => JSON.parse(row.value) as T);
  }

  async catalog(query: string) {
    const api = this.glasser.client();
    const endpoints = api.discover ? await api.discover(query) : [];
    return endpoints.filter((v) => v && typeof v.provider === 'string' && typeof v.endpoint === 'string' && !v.outage)
      .map(({ provider, endpoint }) => `${provider}${endpoint}`).filter((key) => /^[a-z0-9/._-]{3,150}$/i.test(key));
  }

  /** 只检查目录元数据。没有匹配执行合同的新端点不能作为 run 的输入。 */
  async inspectCandidates(day: string, entries: string[]) {
    const api = this.glasser.client();
    if (!api.inspect) return [];
    const mapped = new Set(Object.values(CONTRACTS).map((c) => c.provider + c.endpoint));
    const candidates = entries.filter((id) => !mapped.has(id) &&
      /^[a-z0-9_.-]+\/[a-z0-9/._-]+$/i.test(id) && /search|forum|group|hiring|jobs|advertis|communit|tender|project/i.test(id));
    const records: string[] = [];
    for (const id of candidates.slice(0, 3)) {
      const key = day + ':' + sha1(id);
      if (await this.store.getState('discovery_capability', key, false)) continue;
      const at = id.indexOf('/'), provider = id.slice(0,at), endpoint = id.slice(at);
      try {
        const d = await api.inspect(provider,endpoint);
        if (d.provider !== provider || d.endpoint !== endpoint) continue;
        const result = { provider, endpoint, day, price: d.price?.amount, billing: d.price?.type,
          unavailable: Boolean(d.outage || d.metrics?.status === 'outage'),
          input: Object.fromEntries(Object.entries(d.input ?? {}).map(([where, fields]) =>
            [where,{ keys: Object.keys(fields.properties ?? {}), required: fields.required ?? [] }])), status: 'needs_contract' };
        await this.store.setState('discovery_capability', key, result);
        records.push(id);
      } catch {
        await this.store.setState('discovery_capability',key,{ provider, endpoint, day, status: 'inspect_failed' });
      }
    }
    return records;
  }

  private async quota(p: DiscoveryPolicy, intent: Intent) {
    const prefix = intent.day + ':';
    const costs = await this.read<Intent>('discovery_intent', prefix);
    if (costs.length >= p.dailyCalls) throw new SearchBlocked('当日探索请求已用完');
    if (intent.type === 'trial' && costs.filter((x) => x.type === 'trial').length >= p.exploratoryCalls) {
      throw new SearchBlocked('试抓额度不足');
    }
    if (intent.owner && costs.filter((x) => x.owner === intent.owner).length >= p.perCompany) throw new SearchBlocked('主体当日额度不足');
    // 未知费用按上界预留。已知费用按最终回执，不按初次响应猜零。
    // 每次发放额度只读金额，不能随有效原文、评论和目录明细的增长反复载入整日回执。
    const receipts = await this.store.db.query<{ id: string; amount: number }>(`SELECT key AS id,
      JSONExtractFloat(value,'amount') AS amount FROM ${this.store.d}.state FINAL
      WHERE scope='discovery_page' AND startsWith(key,'${esc(prefix)}') AND JSONHas(value,'amount')`);
    const known = new Map(receipts.map((r) => [r.id, r.amount]));
    const spent = costs.reduce((sum, r) => sum + (known.get(r.id) ?? r.max), 0);
    if (p.dailyUsd !== -1 && spent + intent.max > p.dailyUsd + 1e-9) throw new SearchBlocked('当日探索费用不足');
  }

  page(request: RequestInfo): Promise<PageReceipt> {
    const job = this.pending.then(() => this.execute(request));
    this.pending = job.catch(() => undefined);
    return job;
  }

  private async execute(req: RequestInfo): Promise<PageReceipt> {
    const { day, spec, cursor, page, version } = req;
    const { strategy } = await this.strategy.pinned();
    const policy = strategy.discovery!;
    const path = pathKey(spec);
    const c = CONTRACTS[spec.channel];
    if (!allowed(spec, policy) || !policy.dailyCalls || (req.type === 'trial' && !policy.exploratoryCalls)) {
      throw new SearchBlocked('渠道、路径或额度未授权');
    }
    // 语义检索带毫秒级起止时间。相同的补证查询在同一业务日沿用第一次的真实时间窗，
    // 否则同一企业的多个项目会各买一遍结果，超时后也无法按原编号核账。试抓与次日不复用。
    const windowKey = req.type === 'inquiry' && spec.channel === 'semantic'
      ? day + ':' + sha1(JSON.stringify([c.provider, c.endpoint, spec.term, spec.target, spec.days, cursor])) : '';
    const window = windowKey ? await this.store.getState('discovery_inquiry_window', windowKey, '') : '';
    const end = window ? new Date(window) : req.end;
    const input = searchInput(spec, end, cursor);
    const id = day + ':' + sha1(JSON.stringify([c.provider, c.endpoint, input]));
    const finished = await this.store.getState<PageReceipt | null>('discovery_page', id, null);
    if (finished) {
      // 一份回执被不同用途读到时保留用途，不能把补证首次付费重新算作新路径的产出。
      const use = [day,path,page,req.type,req.task,req.parentAttempt].filter(Boolean).join(':');
      await this.store.setState('discovery_reuse', use, { path, request: id, sharedWith: finished.path, type: req.type,
        version, task: req.task, parentAttempt: req.parentAttempt, parentFollowup: req.parentFollowup, intakeScope: req.intakeScope });
      return { ...finished, issued: false };
    }
    const api = this.glasser.client();
    const saved = await this.store.getState<Intent | null>('discovery_intent', id, null);
    const opened = saved?.notSent ? null : saved;
    const receipt = await this.store.getState<string>('discovery_run', id, '');
    const owner = req.subject ? sha1(req.subject) : '';
    const at = opened?.at ?? new Date().toISOString();
    if (opened && !receipt) throw new SearchBlocked(`${id} 上次请求结果不明，等待核账`);
    if (!opened) {
      timeLeft(req.deadlineMs);
      const anomalies = await this.read<{ path: string }>('discovery_anomaly', day + ':');
      if (anomalies.some((v) => v.path === path)) throw new SearchBlocked('端点实收超出合同，停止试抓');
      let contract: CatalogEntry | undefined;
      try { contract = await api.inspect?.(c.provider, c.endpoint); }
      catch (err) {
        if (err instanceof DispatchDeadline) throw err;
        // 目录服务错误可能含账户和任意响应正文，只保留统一诊断。
      }
      const failure = catalogBlock(contract, c, input);
      if (failure) {
        await this.store.setState('discovery_contract_block', id, { request: id, day, at, path, channel: spec.channel, ...failure });
        if (failure.code === 'inspect_failed') throw new GlasserError(failure.reason);
        throw new SearchBlocked(failure.reason);
      }
      if (c.provider === 'sft') {
        const recent = await this.store.db.query<{ n: number; hour_count: number }>(`SELECT count() AS n,
          countIf(updated_at > now() - INTERVAL 1 HOUR) AS hour_count FROM ${this.store.d}.state FINAL
          WHERE scope='discovery_intent' AND updated_at > now() - INTERVAL 1 DAY
            AND JSONExtractString(value, 'provider')='sft' AND NOT JSONExtractBool(value,'notSent')`);
        if (Number(recent[0]?.hour_count) >= 50 || Number(recent[0]?.n) >= 200) throw new SearchBlocked('SFT 共享额度待恢复');
      }
    }
    const release = receipt ? () => {} : await this.purse.reserve('leads', c.maxUsd);
    try {
      let run: GlasserRun;
      if (receipt) {
        if (!api.receipt) throw new GlasserError('端点不支持回读', true);
        run = await api.receipt(receipt);
      } else {
        const current = (await this.strategy.pinned()).strategy.discovery!;
        if (!allowed(spec, current) || !current.dailyCalls || current.dailyUsd !== -1 && c.maxUsd > current.dailyUsd) throw new SearchBlocked('授权已经撤销');
        const intent = { id, owner, provider: c.provider, endpoint: c.endpoint, source: path, day, type: req.type, max: c.maxUsd,
          ...(req.parentAttempt ? { parentAttempt: req.parentAttempt, parentFollowup: !!req.parentFollowup } : {}),
          ...(req.type === 'inquiry' && req.intakeScope ? { intakeScope: req.intakeScope } : {}),
          task: req.task, version, rank: page, cursorHash: sha1(cursor), at };
        await this.quota(current, intent);
        timeLeft(req.deadlineMs);
        if (windowKey && !window) await this.store.setState('discovery_inquiry_window', windowKey, end.toISOString());
        await this.store.setState('discovery_intent', id, intent);
        // 等待配额和写入意图可能跨过截止。只标记确定没有发出的请求，旧的未知费用仍须核账。
        if (req.deadlineMs !== undefined && Date.now() >= req.deadlineMs) {
          await this.store.setState('discovery_intent', id, { ...intent, notSent: true });
          throw new DispatchDeadline();
        }
        run = await api.run(c.provider, c.endpoint, c.query && c.provider !== 'scrapecreators' ? { queryParams: input } : input, {
          idempotencyKey: id, onAccepted: (nr) => this.store.setState('discovery_run', id, nr),
        });
        if (run.id && !await this.store.getState('discovery_run', id, '')) await this.store.setState('discovery_run', id, run.id);
      }
      if (run.charge > c.maxUsd + 1e-9) {
        await this.store.setState('discovery_anomaly', id, { day, path, run: run.id, expected: c.maxUsd, actual: run.charge });
      }
      if (run.provider !== c.provider || run.endpoint !== c.endpoint || (receipt && receipt !== run.id) ||
        !run.id || run.billing === 'pending' || !Number.isFinite(run.charge) || ['QUEUED','RUNNING'].includes(run.status)) {
        throw new GlasserError('运行或费用尚待核对', true);
      }
      // 规划和队列可能需要数分钟。窗口保持可比，同时留住供应商在此期间实际取回的新帖。
      const receivedAt = new Date();
      const parsed = parsePage(spec, runOk(run) ? run.output : {}, run.id, path, cursor, receivedAt);
      const since = new Date(end.getTime() - spec.days * DAY_MS);
      const timestamps = [...parsed.items.map((hit) => hit.post.published_at), ...(parsed.verificationOnly ?? []).map((c) => c.published)];
      const dated = timestamps.map((v) => v.getTime()).filter((v) => v > 0);
      const bucket = (m: Mention) => timeBucket(m.published_at, since, end, receivedAt);
      const accepted = parsed.items.filter(({ post }) => bucket(post) !== 'outside');
      // 相同原文可能同时出现在回复树和搜索列表中。保留每次命中与原始排名，只占一个入库名额。
      const unique = new Map<string, typeof accepted[number]>();
      for (const hit of accepted) {
        const key = mentionKey(hit.post);
        if (!unique.has(key)) unique.set(key, hit);
      }
      const items = [...unique.values()].slice(0, 50);
      const origins = items.map(({ post }) => mentionKey(post));
      const incremental = items.filter(({ post }) => bucket(post) === 'incremental').map(({ post }) => mentionKey(post));
      const undated = items.filter(({ post }) => bucket(post) === 'undated').map(({ post }) => mentionKey(post));
      const first = await this.store.getState<string[] | null>('discovery_fresh', id, null);
      const freshOrigins = first ?? [];
      if (!first) {
        for (const platform of new Set(items.map(({ post }) => post.platform))) {
          const group = items.filter(({ post }) => post.platform === platform);
          const exists = await this.store.existingKeys(platform, group.map(({ post }) => post.external_id));
          for (const { post } of group) if (!exists.has(post.external_id) && !freshOrigins.includes(mentionKey(post))) freshOrigins.push(mentionKey(post));
        }
        await this.store.setState('discovery_fresh', id, freshOrigins);
      }
      const admitted = new Set(origins);
      await this.store.recordHits(parsed.items.map((hit) => ({ ...hit, reason: bucket(hit.post) === 'outside' ? 'outside' :
        !admitted.has(mentionKey(hit.post)) ? 'cap' : unique.get(mentionKey(hit.post)) !== hit ? 'known' :
          bucket(hit.post) === 'incremental' ? 'incremental' :
          freshOrigins.includes(mentionKey(hit.post)) ? 'included' : 'known' })), id);
      await this.store.upsertMentions(items.map((m) => m.post), false);
      const added = freshOrigins.length;
      const publicAuthors = items.flatMap(({ post }) => {
        const author = post.author.normalize('NFKC').trim().toLowerCase();
        return !author || /^(?:\[deleted\]|\[removed\]|\[object object\]|null|unknown|anonymous)$/.test(author) ? [] : [author];
      });
      const missingDate = timestamps.length - dated.length;
      const oldest = dated.length ? new Date(Math.min(...dated)).toISOString() : '';
      const comments: PageReceipt['comments'] = {};
      if (spec.channel === 'thread') {
        for (const { post } of items) comments[mentionKey(post)] = {
          hash: sha1(post.text.normalize('NFKC').replace(/\s+/gu,' ').trim()),
          published: post.published_at.getTime() ? post.published_at.toISOString() : null,
        };
        let slots = 50 - items.length;
        for (const v of parsed.verificationOnly ?? []) {
          if (slots <= 0) break;
          if (comments[v.origin] || timeBucket(v.published,since,end,receivedAt) === 'outside') continue;
          comments[v.origin] = { hash:v.hash, published:v.published.getTime() ? v.published.toISOString() : null };
          slots--;
        }
      }
      const outcome = !runOk(run) ? 'unavailable' : !parsed.recognized ? 'unparsed' : !parsed.raw ? 'empty' :
        !timestamps.length && !parsed.hints.length ? 'unparsed' : !dated.length && missingDate ? 'undated' : 'ok';
      const out: PageReceipt = {
        id, path, type: opened?.type ?? req.type, run: run.id, rank: page, issued: true, version, day, amount: run.charge,
        status: run.charge === 0 ? 'zero' : 'charged', outcome, received: parsed.raw, admitted: items.length, added,
        ...(spec.channel === 'thread' ? { comments } : {}),
        publishers: new Set(publicAuthors).size, identified: publicAuthors.length,
        missingDate, oldest, receivedAt: receivedAt.toISOString(), incremental, undated, lower: since.toISOString(), upper: end.toISOString(), origins, freshOrigins,
        hints: parsed.hints.slice(0, 30), cursor: parsed.cursor, truncated: items.length < unique.size || !!parsed.cursor || (parsed.verificationOnly?.length ?? 0) + items.length > 50,
      };
      await this.store.recordUsage({ provider: 'glasser', dataset: 'leads', source: 'monid:' + c.provider + c.endpoint,
        sourceId: path, costUsd: run.charge, occurredAt: new Date(at), runId: 'discovery:' + run.id, brand: '', records: parsed.raw, newRecords: added });
      await this.store.setState('discovery_page', id, out);
      return out;
    } finally { release(); }
  }

  async mentions(page: PageReceipt): Promise<Mention[]> {
    if (!page.origins.length) return [];
    const keys = page.origins.map((key) => `'${esc(key)}'`).join(',');
    const rows = await this.store.db.query<any>(`SELECT * FROM ${this.store.d}.mentions FINAL
      WHERE concat(platform, ':', external_id) IN (${keys})`);
    return rows.map((r) => ({ ...r, published_at: new Date(String(r.published_at).replace(' ', 'T') + 'Z') }));
  }
}
