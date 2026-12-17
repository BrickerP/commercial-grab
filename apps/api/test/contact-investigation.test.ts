import {
  CONTACT_VERIFY_THRESHOLD, extractBusinessQualifiers, extractOfficialEntries, matchBusinessContext, normalizeContactInput, planContactQueries,
  scoreContactCandidate, shouldVerifyCandidate, verifyOfficialCandidate,
  type ContactInvestigationInput, type ContactInvestigationRecord, type ContactQuery, type ContactSearchResult,
} from '../src/leads/contact-investigation.rules';
import {
  CONTACT_INVESTIGATION_STATE_SCOPE, ContactInvestigationService, MemoryContactInvestigationStore, contactInvestigationId,
  createSafeContactPageFetcher, createStateContactInvestigationStore,
  type ContactFetchedPage, type ContactInvestigationState, type ContactInvestigationStore, type ContactPageFetcherPort, type ContactSearchPort,
} from '../src/leads/contact-investigation.service';
import { normalizeUrl } from '../src/leads/lead-rules';

const NOW = new Date('2026-12-17T08:00:00.000Z');
const NOW_ISO = NOW.toISOString();
const clock = () => NOW;
const THINKBIG: ContactInvestigationInput = {
  companyName: 'ThinkBig Agency',
  businessContext: 'AI video production / digital-human',
  authorUrl: 'https://social.example.org/posts/thinkbig-video',
};

class FakeSearch implements ContactSearchPort {
  readonly queries: ContactQuery[] = [];
  constructor(private readonly handler: (query: ContactQuery) => ContactSearchResult[] | Promise<ContactSearchResult[]>) {}
  async search(query: ContactQuery): Promise<ContactSearchResult[]> {
    this.queries.push(query);
    return this.handler(query);
  }
}

class FakeFetcher implements ContactPageFetcherPort {
  readonly urls: string[] = [];
  constructor(private readonly pages: Record<string, ContactFetchedPage | Error>) {}
  async fetchPage(url: string): Promise<ContactFetchedPage> {
    this.urls.push(url);
    const page = this.pages[url] ?? this.pages[normalizeUrl(url)];
    if (!page) throw new Error('HTTP 404');
    if (page instanceof Error) throw page;
    return page;
  }
}

class RecordingStore implements ContactInvestigationStore {
  readonly saves: string[] = [];
  private readonly inner = new MemoryContactInvestigationStore();
  async save(record: ContactInvestigationRecord): Promise<void> {
    this.saves.push(record.status);
    await this.inner.save(record);
  }
  async get(id: string): Promise<ContactInvestigationRecord | null> {
    return this.inner.get(id);
  }
}

function page(url: string, html: string, finalUrl = url): ContactFetchedPage {
  return { url, finalUrl, status: 200, html };
}

const OFFICIAL_HOME = `<!doctype html><html><head><title>ThinkBig Agency — AI video production &amp; digital humans</title>
<meta property="og:site_name" content="ThinkBig Agency">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"ThinkBig Agency","url":"https://thinkbigagency.example/"}</script>
</head><body><header><a href="/">ThinkBig Agency</a></header>
<main><h1>AI video production and digital humans</h1>
<p>ThinkBig Agency produces AI video production and digital human presenters for brands.</p>
<p>Business: <a href="mailto:hello@thinkbigagency.example">hello@thinkbigagency.example</a></p>
<a href="/contact">Contact us</a>
<a href="https://www.linkedin.com/company/thinkbig-agency">LinkedIn</a>
</main></body></html>`;

const OFFICIAL_CONTACT = `<html><head><title>Contact ThinkBig Agency</title><meta property="og:site_name" content="ThinkBig Agency"></head><body>
<header><a href="/">ThinkBig Agency</a></header>
<main><h1>Business inquiries</h1>
<form action="/contact/send" method="post"><label>Name<input name="name"></label><label>Message<textarea name="message"></textarea></label><button type="submit">Send inquiry</button></form>
<p>Partnerships: <a href="mailto:partners@thinkbigagency.example">partners@thinkbigagency.example</a></p>
</main></body></html>`;

describe('联系调查：查询计划与输入校验', () => {
  test('ThinkBig 原帖的公司名与业务上下文生成带业务限定词的查询计划', () => {
    const plan = planContactQueries(THINKBIG);
    expect(plan.qualifiers).toEqual(['AI video production', 'digital human']);
    expect(plan.authorUrl).toBe('https://social.example.org/posts/thinkbig-video');
    expect(plan.queries.length).toBeGreaterThanOrEqual(4);
    expect(plan.queries.length).toBeLessThanOrEqual(6);
    expect(plan.queries.map((q) => q.text)).toEqual(expect.arrayContaining([
      '"ThinkBig Agency" "AI video production" "digital human"',
      '"ThinkBig Agency" "AI video production"',
      '"ThinkBig Agency" "digital human"',
      '"ThinkBig Agency" "AI video production" official website',
      '"ThinkBig Agency" "AI video production" contact OR partnership',
    ]));
    expect(plan.queries.every((q) => q.text.includes('ThinkBig Agency') && /AI video production|digital human/.test(q.text))).toBe(true);
    expect(plan.queries.map((q) => q.purpose)).toEqual(expect.arrayContaining(['candidate', 'official', 'contact']));
  });

  test('业务限定词拆分去重并支持中文顿号与连字符', () => {
    expect(extractBusinessQualifiers('AI video production / digital-human')).toEqual(['AI video production', 'digital human']);
    expect(extractBusinessQualifiers('AI视频制作、数字人、AI视频制作')).toEqual(['AI视频制作', '数字人']);
  });

  test('输入校验拒绝空公司名、空业务上下文和内网作者链接', () => {
    expect(() => normalizeContactInput({ ...THINKBIG, companyName: ' ' })).toThrow('需要公司名称');
    expect(() => normalizeContactInput({ ...THINKBIG, businessContext: '' })).toThrow('需要业务上下文');
    expect(() => normalizeContactInput({ ...THINKBIG, authorUrl: 'http://127.0.0.1/private' })).toThrow('需要公开的作者链接');
    expect(() => normalizeContactInput({ ...THINKBIG, authorUrl: 'https://user:pass@social.example.org/p' })).toThrow('需要公开的作者链接');
    expect(normalizeContactInput({ ...THINKBIG, authorUrl: 'https://www.social.example.org/posts/1/?utm_source=x' }).authorUrl)
      .toBe('https://social.example.org/posts/1');
  });
});

describe('联系调查：同名消歧评分与归属核验', () => {
  const qualifiers = ['AI video production', 'digital human'];

  test('官网与业务上下文同时命中得分高，同名不同业务保留但分数低', () => {
    const good = scoreContactCandidate('thinkbigagency.example', 'ThinkBig Agency', qualifiers, [
      { queryId: 'q1', title: 'ThinkBig Agency — AI video production & digital humans', snippet: 'AI video production and digital human presenters.' },
      { queryId: 'q2', title: 'ThinkBig Agency | AI video production', snippet: 'Digital human studio.' },
    ]);
    expect(good).toMatchObject({ nameMatch: true, businessMatch: true, domainAligned: true });
    expect(good.matchedQualifiers).toEqual(expect.arrayContaining(['AI video production', 'digital human']));
    expect(good.matchedTokens).toEqual(expect.arrayContaining(['ai', 'video', 'production', 'digital', 'human']));
    expect(good.score).toBeGreaterThanOrEqual(CONTACT_VERIFY_THRESHOLD);
    expect(shouldVerifyCandidate(good)).toBe(true);

    const sameName = scoreContactCandidate('thinkbigprint.example', 'ThinkBig Agency', qualifiers, [
      { queryId: 'q1', title: 'ThinkBig Agency — Print & signage', snippet: 'Brand design, print and signage for retail.' },
    ]);
    expect(sameName).toMatchObject({ nameMatch: true, businessMatch: false, domainAligned: false });
    expect(sameName.score).toBeLessThan(CONTACT_VERIFY_THRESHOLD);
    expect(shouldVerifyCandidate(sameName)).toBe(false);

    const unrelated = scoreContactCandidate('randomtools.example', 'ThinkBig Agency', qualifiers, [
      { queryId: 'q1', title: 'Top AI video production tools', snippet: 'Compare AI video production and digital human platforms.' },
    ]);
    expect(unrelated.nameMatch).toBe(false);
    expect(shouldVerifyCandidate(unrelated)).toBe(false);
  });

  test('业务上下文匹配区分短语与限定词', () => {
    expect(matchBusinessContext(qualifiers, 'We build AI video production workflows for digital humans.')).toMatchObject({
      matchedQualifiers: ['AI video production', 'digital human'],
      matchedTokens: ['ai', 'video', 'production', 'digital', 'human'],
    });
  });

  test('归属核验要求公司归属信号与业务上下文同时成立', () => {
    const plan = planContactQueries(THINKBIG);
    const official = verifyOfficialCandidate(plan, 'thinkbigagency.example', [{ url: 'https://thinkbigagency.example/', html: OFFICIAL_HOME }]);
    expect(official.verified).toBe(true);
    expect(official.reasons).toEqual(expect.arrayContaining(['域名与公司名一致', '结构化组织声明匹配']));
    const nameOnly = '<html><head><title>ThinkBig Agency</title></head><body><p>Welcome to ThinkBig Agency.</p></body></html>';
    expect(verifyOfficialCandidate(plan, 'thinkbigagency.example', [{ url: 'https://thinkbigagency.example/', html: nameOnly }]))
      .toMatchObject({ verified: false, reasons: ['页面未出现业务上下文限定词'] });
    const noName = '<html><head><title>Home</title></head><body><p>AI video production and digital human services.</p></body></html>';
    expect(verifyOfficialCandidate(plan, 'thinkbigagency.example', [{ url: 'https://thinkbigagency.example/', html: noName }]))
      .toMatchObject({ verified: false, reasons: ['页面未能确认公司归属'] });
  });
});

describe('联系调查：最小闭环与状态回传', () => {
  test('同名候选保留，业务匹配的官网经归属核实后才产出带来源的入口候选', async () => {
    const search = new FakeSearch((query) => {
      if (query.purpose === 'contact') {
        return [
          { url: 'https://thinkbigagency.example/contact', title: 'Contact ThinkBig Agency', snippet: 'AI video production partnerships and business inquiries.' },
          { url: 'https://thinkbigprint.example/', title: 'ThinkBig Agency — Print & signage', snippet: 'Brand design, print and signage for retail.' },
        ];
      }
      return [
        { url: 'https://thinkbigagency.example/', title: 'ThinkBig Agency — AI video production & digital humans', snippet: 'AI video production and digital human presenters for brands.' },
        { url: 'https://thinkbigprint.example/', title: 'ThinkBig Agency — Print & signage', snippet: 'Brand design, print and signage for retail.' },
      ];
    });
    const fetcher = new FakeFetcher({
      'https://thinkbigagency.example/': page('https://thinkbigagency.example/', OFFICIAL_HOME),
      'https://thinkbigagency.example/contact': page('https://thinkbigagency.example/contact', OFFICIAL_CONTACT),
    });
    const store = new RecordingStore();
    const service = new ContactInvestigationService({ search, fetcher, store, now: clock });
    const created = await service.create(THINKBIG);
    expect(created.status).toBe('未调查');
    expect((await service.get(created.id))?.status).toBe('未调查');
    const result = await service.investigate(created.id);
    expect(result.status).toBe('查到官方入口');
    expect(store.saves).toEqual(['未调查', '调查中', '查到官方入口']);
    expect(search.queries.length).toBe(created.queryPlan.queries.length);
    expect(fetcher.urls).toEqual(['https://thinkbigagency.example/', 'https://thinkbigagency.example/contact']);
    expect(result.officialDomains.map((item) => item.domain)).toEqual(['thinkbigagency.example']);
    const sameName = result.candidates.find((item) => item.domain === 'thinkbigprint.example');
    expect(sameName).toMatchObject({ disposition: 'unverified', score: { nameMatch: true, businessMatch: false } });
    expect(sameName?.verification).toBeUndefined();
    expect(result.entries.map((entry) => [entry.kind, entry.value])).toEqual(expect.arrayContaining([
      ['email', 'hello@thinkbigagency.example'],
      ['email', 'partners@thinkbigagency.example'],
      ['form', 'https://thinkbigagency.example/contact'],
      ['account', 'https://www.linkedin.com/company/thinkbig-agency'],
    ]));
    for (const entry of result.entries) {
      expect(entry).toMatchObject({
        sourceUrl: expect.stringMatching(/^https:\/\/thinkbigagency\.example\//),
        officialDomain: 'thinkbigagency.example',
        observedAt: NOW_ISO,
        unverified: true,
      });
    }
    expect(result.entries.find((entry) => entry.kind === 'email')?.sourceUrl).toBe('https://thinkbigagency.example/');
    expect(result.entries.find((entry) => entry.kind === 'form')?.sourceUrl).toBe('https://thinkbigagency.example/contact');
    expect(result.candidates.find((item) => item.domain === 'thinkbigagency.example')?.verification?.pages.map((item) => item.status))
      .toEqual(['ok', 'ok']);
  });

  test('只有同名不同业务候选时不直接放弃，记录为候选待确认且不产出入口', async () => {
    const search = new FakeSearch(() => [
      { url: 'https://thinkbigprint.example/', title: 'ThinkBig Agency — Print & signage', snippet: 'Brand design, print and signage for retail.' },
    ]);
    const fetcher = new FakeFetcher({});
    const service = new ContactInvestigationService({ search, fetcher, store: new MemoryContactInvestigationStore(), now: clock });
    const result = await service.start(THINKBIG);
    expect(result.status).toBe('候选待确认');
    expect(result.reason).toContain('thinkbigprint.example');
    expect(result.candidates[0]).toMatchObject({ domain: 'thinkbigprint.example', disposition: 'unverified', score: { nameMatch: true, businessMatch: false } });
    expect(result.entries).toEqual([]);
    expect(result.officialDomains).toEqual([]);
    expect(fetcher.urls).toEqual([]);
  });

  test('未确认归属的页面即使含邮箱与表单也不产出结构化候选', async () => {
    const lookalike = '<html><head><title>Home</title></head><body><main><p>AI video production and digital human services.</p>' +
      '<a href="mailto:hello@lookalike.example">hello@lookalike.example</a>' +
      '<form action="/contact"><textarea name="message"></textarea><button>Send</button></form></main></body></html>';
    const search = new FakeSearch(() => [
      { url: 'https://lookalike.example/', title: 'ThinkBig Agency | AI video production and digital human services', snippet: 'AI video production and digital human services.' },
    ]);
    const fetcher = new FakeFetcher({ 'https://lookalike.example/': page('https://lookalike.example/', lookalike) });
    const service = new ContactInvestigationService({ search, fetcher, store: new MemoryContactInvestigationStore(), now: clock });
    const result = await service.start(THINKBIG);
    expect(result.status).toBe('候选待确认');
    expect(result.candidates[0]).toMatchObject({ domain: 'lookalike.example', disposition: 'unverified', verification: { verified: false } });
    expect(result.candidates[0].verification?.reasons).toContain('页面未能确认公司归属');
    expect(result.entries).toEqual([]);
    expect(result.officialDomains).toEqual([]);
    expect(fetcher.urls).toEqual(['https://lookalike.example/']);
  });

  test('官网候选跳转到其他域时拒绝归属并保留失败证据', async () => {
    const search = new FakeSearch(() => [
      { url: 'https://thinkbigagency.example/', title: 'ThinkBig Agency — AI video production & digital humans', snippet: 'AI video production and digital human presenters.' },
    ]);
    const fetcher = new FakeFetcher({
      'https://thinkbigagency.example/': page('https://thinkbigagency.example/', OFFICIAL_HOME, 'https://otherstudio.example/'),
    });
    const service = new ContactInvestigationService({ search, fetcher, store: new MemoryContactInvestigationStore(), now: clock });
    const result = await service.start(THINKBIG);
    expect(result.status).toBe('候选待确认');
    expect(result.candidates[0]).toMatchObject({
      disposition: 'fetch-failed',
      verification: { verified: false, pages: [{ status: 'failed', error: '页面跳转到非官方域' }] },
    });
    expect(result.entries).toEqual([]);
  });

  test('已确认官网但公开页面没有商务入口时回传未找到并保留官网证据', async () => {
    const northline: ContactInvestigationInput = {
      companyName: 'Northline',
      businessContext: 'AI video production / digital-human',
      authorUrl: 'https://social.example.org/posts/northline',
    };
    const home = '<html><head><title>Northline — AI video production &amp; digital humans</title></head><body>' +
      '<header><a href="/">Northline</a></header><main><p>Northline builds AI video production and digital human content.</p></main></body></html>';
    const search = new FakeSearch(() => [
      { url: 'https://northline.example.org/', title: 'Northline | AI video production & digital humans', snippet: 'AI video production and digital human studio.' },
    ]);
    const fetcher = new FakeFetcher({ 'https://northline.example.org/': page('https://northline.example.org/', home) });
    const service = new ContactInvestigationService({ search, fetcher, store: new MemoryContactInvestigationStore(), now: clock });
    const result = await service.start(northline);
    expect(result.status).toBe('未找到');
    expect(result.reason).toContain('已确认官网 northline.example.org');
    expect(result.officialDomains.map((item) => item.domain)).toEqual(['northline.example.org']);
    expect(result.entries).toEqual([]);
  });

  test('检索成功但没有可用主体候选时回传未找到', async () => {
    const search = new FakeSearch(() => []);
    const fetcher = new FakeFetcher({});
    const service = new ContactInvestigationService({ search, fetcher, store: new MemoryContactInvestigationStore(), now: clock });
    const result = await service.start(THINKBIG);
    expect(result.status).toBe('未找到');
    expect(result.candidates).toEqual([]);
    expect(result.searches.every((item) => item.status === 'ok')).toBe(true);
    expect(fetcher.urls).toEqual([]);
  });

  test('全部检索失败回传失败并记录稳定错误', async () => {
    const search = new FakeSearch(() => {
      throw new Error('quota exceeded');
    });
    const fetcher = new FakeFetcher({});
    const service = new ContactInvestigationService({ search, fetcher, store: new MemoryContactInvestigationStore(), now: clock });
    const result = await service.start(THINKBIG);
    expect(result.status).toBe('失败');
    expect(result.error).toBe('quota exceeded');
    expect(result.reason).toContain('检索失败');
    expect(result.searches.every((item) => item.status === 'failed')).toBe(true);
    expect(result.entries).toEqual([]);
  });

  test('部分查询失败但已确认官网入口时保留成功结果与失败回执', async () => {
    const search = new FakeSearch((query) => {
      if (query.purpose === 'official') throw new Error('timeout');
      if (query.purpose === 'contact') {
        return [{ url: 'https://thinkbigagency.example/contact', title: 'Contact ThinkBig Agency', snippet: 'AI video production partnerships.' }];
      }
      return [
        { url: 'https://thinkbigagency.example/', title: 'ThinkBig Agency — AI video production & digital humans', snippet: 'AI video production and digital human presenters.' },
      ];
    });
    const fetcher = new FakeFetcher({
      'https://thinkbigagency.example/': page('https://thinkbigagency.example/', OFFICIAL_HOME),
      'https://thinkbigagency.example/contact': page('https://thinkbigagency.example/contact', OFFICIAL_CONTACT),
    });
    const service = new ContactInvestigationService({ search, fetcher, store: new MemoryContactInvestigationStore(), now: clock });
    const result = await service.start(THINKBIG);
    expect(result.status).toBe('查到官方入口');
    expect(result.searches.some((item) => item.status === 'failed' && item.error === 'timeout')).toBe(true);
    expect(result.entries.length).toBeGreaterThan(0);
  });

  test('候选页面读取失败时保留待确认状态与抓取失败证据', async () => {
    const search = new FakeSearch(() => [
      { url: 'https://thinkbigagency.example/', title: 'ThinkBig Agency — AI video production & digital humans', snippet: 'AI video production and digital human presenters.' },
    ]);
    const fetcher = new FakeFetcher({ 'https://thinkbigagency.example/': new Error('HTTP 403') });
    const service = new ContactInvestigationService({ search, fetcher, store: new MemoryContactInvestigationStore(), now: clock });
    const result = await service.start(THINKBIG);
    expect(result.status).toBe('候选待确认');
    expect(result.candidates[0]).toMatchObject({
      disposition: 'fetch-failed',
      verification: { verified: false, pages: [{ status: 'failed', error: 'HTTP 403' }] },
    });
    expect(result.entries).toEqual([]);
  });

  test('状态持久化可回读，重复调用不重复检索，状态适配器复用现有 state 作用域', async () => {
    const search = new FakeSearch(() => []);
    const store = new MemoryContactInvestigationStore();
    const service = new ContactInvestigationService({ search, fetcher: new FakeFetcher({}), store, now: clock });
    const created = await service.create(THINKBIG);
    expect(created.id).toBe(contactInvestigationId(THINKBIG));
    expect(await store.get(created.id)).toMatchObject({ status: '未调查', entries: [] });
    const done = await service.investigate(created.id);
    expect(done.status).toBe('未找到');
    expect(await service.get(created.id)).toMatchObject({ status: '未找到' });
    const queries = search.queries.length;
    const again = await service.start(THINKBIG);
    expect(again.status).toBe('未找到');
    expect(search.queries.length).toBe(queries);
    expect(await service.investigate(created.id)).toMatchObject({ status: '未找到' });
    await expect(service.investigate('ci_missing')).rejects.toThrow('调查记录不存在');

    const values = new Map<string, unknown>();
    const state: ContactInvestigationState = {
      async getState<T>(scope: string, key: string, fallback: T): Promise<T> {
        return (values.get(scope + ':' + key) as T | undefined) ?? fallback;
      },
      async setState(scope: string, key: string, value: unknown): Promise<void> {
        values.set(scope + ':' + key, JSON.parse(JSON.stringify(value)));
      },
    };
    const stateStore = createStateContactInvestigationStore(state);
    await stateStore.save(done);
    expect(values.has(CONTACT_INVESTIGATION_STATE_SCOPE + ':' + done.id)).toBe(true);
    expect(await stateStore.get(done.id)).toEqual(done);
    expect(await stateStore.get('ci_missing')).toBeNull();
  });
});

describe('联系调查：官方同域入口抽取与安全抓取边界', () => {
  test('官方同域页面抽取只保留商务角色邮箱、同域商务表单与企业 LinkedIn 账号', () => {
    const html = `<html><head><title>Contact ThinkBig Agency</title></head><body>
<p>Business inquiries: <a href="mailto:hello@thinkbigagency.example">hello@thinkbigagency.example</a>, info@thinkbigagency.example</p>
<p>Personal: <a href="mailto:john.doe@thinkbigagency.example">john.doe@thinkbigagency.example</a>, support@thinkbigagency.example, hello@gmail.com, sales@other.example</p>
<section><h2>Business inquiries</h2><form action="/contact" method="post"><label>Message<textarea name="message"></textarea></label><button type="submit">Send</button></form></section>
<section><h2>Business inquiries</h2><form action="https://other.example/collect" method="post"><textarea name="message"></textarea><button type="submit">Send</button></form></section>
<section><h2>Business inquiries</h2><form action="/login" method="post"><textarea name="message"></textarea><button type="submit">Send</button></form></section>
<section><h2>Business inquiries</h2><form action="/subscribe" method="post"><input type="email" name="email"><button type="submit">Join</button></form></section>
<section><h2>Customer support</h2><form action="/contact"><textarea name="message"></textarea><button type="submit">Send</button></form></section>
<a href="https://www.linkedin.com/company/thinkbig-agency">LinkedIn</a>
<a href="https://www.linkedin.com/in/founder">Founder</a>
</body></html>`;
    const entries = extractOfficialEntries(html, 'https://thinkbigagency.example/contact', 'thinkbigagency.example', NOW_ISO);
    expect(entries.filter((entry) => entry.kind === 'email').map((entry) => entry.value))
      .toEqual(['hello@thinkbigagency.example', 'info@thinkbigagency.example']);
    expect(entries.filter((entry) => entry.kind === 'form').map((entry) => entry.value))
      .toEqual(['https://thinkbigagency.example/contact']);
    expect(entries.filter((entry) => entry.kind === 'account').map((entry) => entry.value))
      .toEqual(['https://www.linkedin.com/company/thinkbig-agency']);
    expect(entries.every((entry) => entry.unverified && entry.sourceUrl === 'https://thinkbigagency.example/contact' &&
      entry.observedAt === NOW_ISO && entry.officialDomain === 'thinkbigagency.example')).toBe(true);
    expect(extractOfficialEntries(html, 'https://other.example/contact', 'thinkbigagency.example', NOW_ISO)).toEqual([]);
    const noPitch = '<html><head><title>Contact ThinkBig Agency</title></head><body>No solicitations. ' +
      '<a href="mailto:hello@thinkbigagency.example">hello@thinkbigagency.example</a>' +
      '<form><textarea name="message"></textarea><button>Send</button></form></body></html>';
    expect(extractOfficialEntries(noPitch, 'https://thinkbigagency.example/contact', 'thinkbigagency.example', NOW_ISO)).toEqual([]);
  });

  test('默认抓取器在发起请求前拒绝非公开地址与非 HTTPS 目标', async () => {
    const fetcher = createSafeContactPageFetcher();
    await expect(fetcher.fetchPage('http://127.0.0.1/admin')).rejects.toThrow('公开 HTTPS');
    await expect(fetcher.fetchPage('https://127.0.0.1/admin')).rejects.toThrow('公开 HTTPS');
    await expect(fetcher.fetchPage('https://localhost/admin')).rejects.toThrow('公开 HTTPS');
    await expect(fetcher.fetchPage('https://user:pass@thinkbigagency.example/')).rejects.toThrow('公开 HTTPS');
  });
});
