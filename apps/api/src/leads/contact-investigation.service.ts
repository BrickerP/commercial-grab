// 公开主体联系调查的最小闭环：创建记录 → 调查中 → 检索主体候选 → 同名消歧与官网归属核验 → 官方同域商务入口候选 → 状态回传。
// 搜索与页面抓取都通过可注入端口；默认抓取复用 safeFetch 的逐跳公网校验，不调用付费接口、不提交表单。
import { readCapped, safeFetch } from '../common/safe-fetch';
import { sha1 } from '../common/util';
import { normDomain, normalizeUrl } from './lead-rules';
import { publicUrl } from './outreach.rules';
import {
  discoverOfficialContactLinks, extractOfficialEntries, extractPageTitle, looksBlockedHtml, looksLikeOfficialContactPath,
  normalizeContactInput, planContactQueries, scoreContactCandidate, shouldVerifyCandidate, verifyOfficialCandidate,
  type ContactCandidateEvidence, type ContactCandidateVerification, type ContactEntryCandidate, type ContactInvestigationInput,
  type ContactInvestigationRecord, type ContactInvestigationStatus, type ContactPageEvidence, type ContactQuery, type ContactQueryPlan,
  type ContactSearchHit, type ContactSearchReceipt, type ContactSearchResult, type OfficialDomainEvidence,
} from './contact-investigation.rules';

export type ContactSearchPort = {
  search(query: ContactQuery): Promise<ContactSearchResult[]>;
};

export type ContactFetchedPage = {
  url: string;
  finalUrl: string;
  status: number;
  html: string;
};

export type ContactPageFetcherPort = {
  fetchPage(url: string): Promise<ContactFetchedPage>;
};

export type ContactInvestigationStore = {
  save(record: ContactInvestigationRecord): Promise<void>;
  get(id: string): Promise<ContactInvestigationRecord | null>;
};

export type ContactInvestigationState = {
  getState<T = unknown>(scope: string, key: string, fallback: T): Promise<T>;
  setState(scope: string, key: string, value: unknown): Promise<void>;
};

export type ContactInvestigationOptions = {
  search: ContactSearchPort;
  fetcher: ContactPageFetcherPort;
  store: ContactInvestigationStore;
  now?: () => Date;
  maxVerifyCandidates?: number;
  maxPagesPerCandidate?: number;
};

const cleanSnippet = (value: unknown, max: number): string =>
  Array.from(String(value ?? '').normalize('NFKC')).map((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 32 || code === 127 ? ' ' : ch;
  }).join('').replace(/\s+/g, ' ').trim().slice(0, max);

function safeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '未知错误');
  const cleaned = raw.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[邮箱已隐去]').replace(/\s+/g, ' ').trim().slice(0, 200);
  return cleaned || '未知错误';
}

/** 记录编号由规范化输入派生，同一输入重复 start 不会重复检索或产生多条记录。 */
export function contactInvestigationId(input: ContactInvestigationInput): string {
  const normalized = normalizeContactInput(input);
  return 'ci_' + sha1([normalized.companyName.toLowerCase(), normalized.businessContext.toLowerCase(), normalized.authorUrl].join('|')).slice(0, 24);
}

export class MemoryContactInvestigationStore implements ContactInvestigationStore {
  private readonly records = new Map<string, ContactInvestigationRecord>();

  async save(record: ContactInvestigationRecord): Promise<void> {
    this.records.set(record.id, JSON.parse(JSON.stringify(record)) as ContactInvestigationRecord);
  }

  async get(id: string): Promise<ContactInvestigationRecord | null> {
    const value = this.records.get(id);
    return value ? JSON.parse(JSON.stringify(value)) as ContactInvestigationRecord : null;
  }
}

export const CONTACT_INVESTIGATION_STATE_SCOPE = 'contact_investigation';

/** 复用现有 ClickHouse state 表的 JSON 持久化适配器，不新增表结构。 */
export function createStateContactInvestigationStore(state: ContactInvestigationState): ContactInvestigationStore {
  return {
    async save(record) {
      await state.setState(CONTACT_INVESTIGATION_STATE_SCOPE, record.id, record);
    },
    async get(id) {
      return state.getState<ContactInvestigationRecord | null>(CONTACT_INVESTIGATION_STATE_SCOPE, id, null);
    },
  };
}

/** 默认公开页面抓取器：只读公开 HTTPS HTML，逐跳校验公网地址，限制超时与响应体大小。 */
export function createSafeContactPageFetcher(): ContactPageFetcherPort {
  return {
    async fetchPage(url: string): Promise<ContactFetchedPage> {
      const target = publicUrl(url);
      if (!target || target.protocol !== 'https:') throw new Error('只读取公开 HTTPS 页面');
      const response = await safeFetch(target.href, {
        timeoutMs: 9000,
        headers: { accept: 'text/html,application/xhtml+xml' },
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`HTTP ${response.status}`);
      }
      if (!response.headers.get('content-type')?.includes('html')) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error('非 HTML 页面');
      }
      const html = await readCapped(response, 1_500_000);
      return { url: target.href, finalUrl: response.url || target.href, status: response.status, html };
    },
  };
}

export class ContactInvestigationService {
  private readonly now: () => Date;
  private readonly maxVerifyCandidates: number;
  private readonly maxPagesPerCandidate: number;

  constructor(private readonly deps: ContactInvestigationOptions) {
    this.now = deps.now ?? (() => new Date());
    this.maxVerifyCandidates = Math.max(1, Math.min(5, deps.maxVerifyCandidates ?? 3));
    this.maxPagesPerCandidate = Math.max(1, Math.min(6, deps.maxPagesPerCandidate ?? 4));
  }

  async get(id: string): Promise<ContactInvestigationRecord | null> {
    return this.deps.store.get(id);
  }

  /** 只创建并保存“未调查”记录；已存在同一输入记录时原样返回，避免覆盖已有结论。 */
  async create(rawInput: ContactInvestigationInput): Promise<ContactInvestigationRecord> {
    const plan = planContactQueries(rawInput);
    const id = contactInvestigationId(plan);
    const existing = await this.deps.store.get(id);
    if (existing) return existing;
    const at = this.now().toISOString();
    const record: ContactInvestigationRecord = {
      id,
      input: { companyName: plan.companyName, businessContext: plan.businessContext, authorUrl: plan.authorUrl },
      status: '未调查',
      reason: '等待开始调查',
      createdAt: at,
      updatedAt: at,
      queryPlan: plan,
      searches: [],
      candidates: [],
      officialDomains: [],
      entries: [],
    };
    await this.deps.store.save(record);
    return record;
  }

  /** 创建后立即调查；重复调用时返回已有记录，不重复检索或抓取。 */
  async start(rawInput: ContactInvestigationInput): Promise<ContactInvestigationRecord> {
    const created = await this.create(rawInput);
    return created.status === '未调查' ? this.investigate(created.id) : created;
  }

  /** 从“未调查”推进到终态；其他状态原样返回，防止重复调用外部检索。 */
  async investigate(id: string): Promise<ContactInvestigationRecord> {
    const current = await this.deps.store.get(id);
    if (!current) throw new Error('调查记录不存在');
    if (current.status !== '未调查') return current;
    const startedAt = this.now().toISOString();
    const working: ContactInvestigationRecord = { ...current, status: '调查中', reason: '正在检索主体候选', updatedAt: startedAt };
    await this.deps.store.save(working);
    let result: ContactInvestigationRecord;
    try {
      result = await this.runInvestigation(working);
    } catch (error) {
      result = {
        ...working,
        status: '失败',
        reason: '调查过程出现未预期错误',
        error: safeError(error),
        updatedAt: this.now().toISOString(),
      };
    }
    const finished: ContactInvestigationRecord = { ...result, updatedAt: this.now().toISOString() };
    await this.deps.store.save(finished);
    return finished;
  }

  private async runInvestigation(record: ContactInvestigationRecord): Promise<ContactInvestigationRecord> {
    const plan = record.queryPlan;
    const searches: ContactSearchReceipt[] = [];
    const hitsByDomain = new Map<string, ContactSearchHit[]>();
    for (const query of plan.queries) {
      const at = this.now().toISOString();
      try {
        const raw = await this.deps.search.search(query);
        const results = Array.isArray(raw) ? raw.slice(0, 20) : [];
        searches.push({ queryId: query.id, query: query.text, status: 'ok', resultCount: results.length, observedAt: at });
        results.forEach((item, index) => {
          const rawUrl = String(item?.url ?? '').trim();
          const url = rawUrl ? publicUrl(rawUrl) : undefined;
          if (!url) return;
          const domain = normDomain(url.href);
          if (!domain) return;
          const hit: ContactSearchHit = {
            queryId: query.id,
            query: query.text,
            url: normalizeUrl(url.href),
            title: cleanSnippet(item.title, 200),
            snippet: cleanSnippet(item.snippet, 300),
            rank: typeof item.rank === 'number' && Number.isFinite(item.rank) ? item.rank : index + 1,
            observedAt: at,
          };
          const existing = hitsByDomain.get(domain) ?? [];
          if (existing.length < 8 && !existing.some((h) => h.url === hit.url)) {
            existing.push(hit);
            hitsByDomain.set(domain, existing);
          }
        });
      } catch (error) {
        searches.push({ queryId: query.id, query: query.text, status: 'failed', resultCount: 0, error: safeError(error), observedAt: at });
      }
    }

    const candidates: ContactCandidateEvidence[] = [...hitsByDomain.entries()]
      .map(([domain, evidence]) => ({
        domain,
        homepageUrl: `https://${domain}/`,
        score: scoreContactCandidate(domain, plan.companyName, plan.qualifiers, evidence),
        evidence,
        disposition: 'unverified' as const,
      }))
      .sort((a, b) => b.score.score - a.score.score || a.domain.localeCompare(b.domain))
      .slice(0, 10);

    const officialDomains: OfficialDomainEvidence[] = [];
    const entries: ContactEntryCandidate[] = [];
    let verifyAttempts = 0;
    for (const candidate of candidates) {
      if (!shouldVerifyCandidate(candidate.score)) {
        candidate.disposition = candidate.score.nameMatch ? 'unverified' : 'low-score';
        continue;
      }
      if (verifyAttempts >= this.maxVerifyCandidates) {
        candidate.disposition = 'unverified';
        continue;
      }
      verifyAttempts++;
      const result = await this.verifyCandidate(candidate, plan);
      candidate.verification = result.verification;
      candidate.disposition = result.verification.verified
        ? 'verified'
        : result.verification.pages.some((page) => page.status === 'ok') ? 'unverified' : 'fetch-failed';
      if (!result.verification.verified) continue;
      officialDomains.push({
        domain: candidate.domain,
        verifiedAt: result.verification.observedAt,
        matchedQualifiers: result.verification.matchedQualifiers,
        matchedTokens: result.verification.matchedTokens,
        pages: result.verification.pages,
      });
      for (const page of result.readablePages) {
        for (const entry of extractOfficialEntries(page.html, page.url, candidate.domain, page.observedAt)) {
          if (entries.length >= 30) break;
          const key = entry.kind + ':' + entry.value.toLowerCase();
          if (!entries.some((existing) => existing.kind + ':' + existing.value.toLowerCase() === key)) entries.push(entry);
        }
      }
    }

    const okSearches = searches.filter((item) => item.status === 'ok');
    const failedSearches = searches.filter((item) => item.status === 'failed');
    const pending = candidates.filter((candidate) => candidate.score.nameMatch && candidate.disposition !== 'verified');
    let status: ContactInvestigationStatus;
    let reason: string;
    let error: string | undefined;
    if (entries.length > 0) {
      status = '查到官方入口';
      reason = `已确认官网 ${officialDomains.map((item) => item.domain).join('、')}，找到 ${entries.length} 个公开商务入口候选（未核验）`;
    } else if (okSearches.length === 0) {
      status = '失败';
      error = failedSearches[0]?.error ?? '检索全部失败';
      reason = '检索失败，无法完成调查';
    } else if (pending.length > 0) {
      status = '候选待确认';
      reason = `存在待确认主体候选：${pending.slice(0, 3).map((item) => item.domain).join('、')}`;
      if (failedSearches.length) reason += `；另有 ${failedSearches.length} 个查询失败`;
    } else if (officialDomains.length > 0) {
      status = '未找到';
      reason = `已确认官网 ${officialDomains.map((item) => item.domain).join('、')}，但公开页面未找到商务入口候选`;
    } else if (failedSearches.length > 0) {
      status = '失败';
      error = failedSearches[0]?.error ?? '部分检索失败';
      reason = '部分检索失败且未获得可确认的主体候选';
    } else {
      status = '未找到';
      reason = '检索完成，未找到与业务上下文相符的主体候选';
    }
    return {
      ...record,
      status,
      reason,
      ...(error ? { error } : {}),
      searches,
      candidates,
      officialDomains,
      entries,
    };
  }

  private async verifyCandidate(
    candidate: ContactCandidateEvidence,
    plan: ContactQueryPlan,
  ): Promise<{
    verification: ContactCandidateVerification;
    readablePages: Array<{ url: string; html: string; observedAt: string }>;
  }> {
    const domain = candidate.domain;
    const pages: ContactPageEvidence[] = [];
    const readablePages: Array<{ url: string; html: string; observedAt: string }> = [];
    const queue: string[] = [];
    const seen = new Set<string>();
    const enqueue = (raw: string) => {
      const url = raw ? publicUrl(raw) : undefined;
      if (!url || url.protocol !== 'https:' || normDomain(url.href) !== domain) return;
      url.hash = '';
      const key = normalizeUrl(url.href);
      if (seen.has(key)) return;
      seen.add(key);
      queue.push(url.href);
    };
    enqueue(candidate.homepageUrl);
    let extraFromSearch = 0;
    for (const hit of candidate.evidence) {
      if (extraFromSearch >= 2) break;
      const url = publicUrl(hit.url);
      if (!url || url.protocol !== 'https:' || normDomain(url.href) !== domain) continue;
      if (normalizeUrl(url.href) === normalizeUrl(candidate.homepageUrl)) continue;
      if (!looksLikeOfficialContactPath(url.pathname)) continue;
      enqueue(url.href);
      extraFromSearch++;
    }
    while (queue.length && pages.length < this.maxPagesPerCandidate) {
      const url = queue.shift() as string;
      const at = this.now().toISOString();
      let finalUrl = '';
      try {
        const page = await this.deps.fetcher.fetchPage(url);
        if (!page || typeof page.html !== 'string' || !page.html.trim()) throw new Error('页面内容为空');
        const rawFinal = typeof page.finalUrl === 'string' && page.finalUrl ? page.finalUrl : url;
        const final = publicUrl(rawFinal);
        if (!final || final.protocol !== 'https:') throw new Error('页面跳转到非 HTTPS 地址');
        finalUrl = final.href;
        if (normDomain(final.href) !== domain) throw new Error('页面跳转到非官方域');
        const title = extractPageTitle(page.html);
        if (looksBlockedHtml(page.html, title)) throw new Error('页面拒绝访问');
        pages.push({
          url,
          finalUrl: final.href,
          status: 'ok',
          httpStatus: typeof page.status === 'number' ? page.status : 200,
          title,
          observedAt: at,
        });
        readablePages.push({ url: final.href, html: page.html, observedAt: at });
        for (const link of discoverOfficialContactLinks(page.html, final.href, domain)) enqueue(link);
      } catch (error) {
        pages.push({ url, finalUrl, status: 'failed', error: safeError(error), observedAt: at });
      }
    }
    const verification = verifyOfficialCandidate(
      plan,
      domain,
      readablePages.map((page) => ({ url: page.url, html: page.html })),
    );
    return {
      verification: {
        verified: verification.verified,
        reasons: verification.reasons,
        observedAt: this.now().toISOString(),
        pages,
        matchedQualifiers: verification.matchedQualifiers,
        matchedTokens: verification.matchedTokens,
      },
      readablePages,
    };
  }
}
