import type { TestingModule } from '@nestjs/testing';
import { WebHydrationService } from '../src/mentions/web-hydration.service';
import {
  canRetryHydrationState, classifyHttpStatus, extractPublicPage, hydrationAttemptCount, isGoogleRedirectUrl,
  needsRawHydration, parseRawHydrationState, RAW_HYDRATION_MAX_ATTEMPTS, RAW_HYDRATION_SCOPE, resolveWebTarget,
  type HydrationPage, type RawHydrationState,
} from '../src/mentions/web-hydration';
import { StoreService } from '../src/mentions/store.service';
import { HydrateWebCommand } from '../src/commands/commands';
import { coreModule } from './helpers';

const OLD = new Date('2024-01-02T00:00:00Z');
const ARTICLE = 'Acme Studio builds commercial video production workflows for retail brands and works with regional partners across Southeast Asia. Its team handles scripting, filming and localization for live commerce campaigns every week.';

const page = (url: string, html: string, contentType = 'text/html; charset=utf-8', status = 200): HydrationPage => ({
  status, ok: status >= 200 && status < 300, contentType, url, html,
});
const articleHtml = (title: string, body = ARTICLE, head = '') =>
  `<!doctype html><html><head><title>${title}</title>${head}</head><body><article><p>${body}</p></article></body></html>`;

describe('Web 原文补全：目标解析与提取', () => {
  test('Google /goto 与 /url 只安全解一层，直接引用保留原地址', () => {
    const target = 'https://example.org/news/a?x=1&y=2';
    const goto = `https://www.google.com/goto?url=${encodeURIComponent(target)}`;
    expect(isGoogleRedirectUrl(goto)).toBe(true);
    expect(resolveWebTarget(goto)).toMatchObject({ ok: true, kind: 'redirect', targetUrl: target, sourceUrl: goto });
    expect(resolveWebTarget('https://www.google.co.jp/url?q=' + encodeURIComponent('https://example.com/post'))).toMatchObject({
      ok: true, kind: 'redirect', targetUrl: 'https://example.com/post',
    });
    expect(resolveWebTarget('https://example.org/post')).toMatchObject({ ok: true, kind: 'direct', targetUrl: 'https://example.org/post' });
    expect(isGoogleRedirectUrl('https://www.google.com.evil.com/goto?url=https%3A%2F%2Fexample.org%2F')).toBe(false);
    expect(isGoogleRedirectUrl('https://google.com.attacker.test/url?url=https%3A%2F%2Fexample.org%2F')).toBe(false);
  });

  test('缺失参数、内网、凭据、非 http(s) 与畸形目标都明确拒绝，不解也不抓', () => {
    const cases: [string, string][] = [
      ['https://www.google.com/goto', 'redirect_unresolved'],
      ['https://www.google.com/goto?url=', 'redirect_unresolved'],
      ['https://www.google.com/goto?url=not%20a%20url', 'redirect_unresolved'],
      [`https://www.google.com/goto?url=${encodeURIComponent('javascript:alert(1)')}`, 'target_rejected'],
      [`https://www.google.com/goto?url=${encodeURIComponent('file:///etc/passwd')}`, 'target_rejected'],
      [`https://www.google.com/goto?url=${encodeURIComponent('http://127.0.0.1/admin')}`, 'target_rejected'],
      [`https://www.google.com/goto?url=${encodeURIComponent('http://169.254.169.254/latest/meta-data')}`, 'target_rejected'],
      [`https://www.google.com/goto?url=${encodeURIComponent('http://10.0.0.8/internal')}`, 'target_rejected'],
      [`https://www.google.com/goto?url=${encodeURIComponent('http://localhost:3000/')}`, 'target_rejected'],
      [`https://www.google.com/goto?url=${encodeURIComponent('https://user:pass@example.org/private')}`, 'target_rejected'],
      [`https://www.google.com/goto?url=${encodeURIComponent('https://example.org/article?access_token=secret')}`, 'target_rejected'],
      [`https://www.google.com/goto?url=${encodeURIComponent('https://example.org/article?X-Amz-Signature=secret')}`, 'target_rejected'],
      [`https://www.google.com/goto?url=${encodeURIComponent('https://www.google.com/goto?url=https%3A%2F%2Fexample.org%2F')}`, 'target_rejected'],
    ];
    for (const [url, result] of cases) expect(resolveWebTarget(url)).toMatchObject({ ok: false, result });
    expect(needsRawHydration({ title: '  ', text: '', url: 'https://example.org/a' })).toBe(true);
    expect(needsRawHydration({ title: 'Google 标题', text: '摘要', url: 'https://www.google.com/goto?url=https%3A%2F%2Fexample.org' })).toBe(true);
    expect(needsRawHydration({ title: '真实标题', text: '真实正文', url: 'https://example.org/a' })).toBe(false);
  });

  test('提取主标题、正文与明确发布日期，并识别访问限制页面', () => {
    const now = new Date('2026-12-16T00:00:00Z');
    const dated = extractPublicPage(articleHtml('Acme expands retail video service',
      ARTICLE, '<meta property="article:published_time" content="2024-05-01T08:00:00Z">'), 'https://example.org/news/a', now);
    expect(dated).toMatchObject({ title: 'Acme expands retail video service', publishedAt: '2024-05-01T08:00:00.000Z', blocker: null });
    expect(dated.text).toContain('Acme Studio builds commercial video production workflows');
    expect(dated.text).not.toContain('Acme expands retail video service');
    const jsonLd = extractPublicPage(articleHtml('Structured date', ARTICLE,
      '<script type="application/ld+json">' + JSON.stringify({ '@type': 'NewsArticle', url: 'https://example.org/news/b', datePublished: '2024-06-02T03:04:05Z' }) + '</script>'),
    'https://example.org/news/b', now);
    expect(jsonLd.publishedAt).toBe('2024-06-02T03:04:05.000Z');
    expect(extractPublicPage('<html><head><title>Sign in</title></head><body><main>Log in to continue reading this report.</main></body></html>', 'https://example.org/a', now).blocker).toBe('login_required');
    expect(extractPublicPage('<html><head><title>Members</title></head><body><main>This article is for subscribers only. Subscribe to continue reading.</main></body></html>', 'https://example.org/a', now).blocker).toBe('paywall');
    expect(extractPublicPage('<html><head><title>App</title></head><body><div id="root"></div><script src="/a.js"></script><script src="/b.js"></script><noscript>You need to enable JavaScript to run this app.</noscript></body></html>', 'https://example.org/a', now).blocker).toBe('js_required');
    expect(extractPublicPage('<html><head><title>Just a moment...</title></head><body><main>Checking your browser before accessing the site.</main></body></html>', 'https://example.org/a', now).blocker).toBe('access_denied');
  });

  test('临时失败重试规则：只放行 timeout、网络 fetch_failed 与 HTTP 408/429/5xx，累计最多 3 次', () => {
    expect(canRetryHydrationState({ result: 'timeout', http_status: null, attempts: 1 })).toBe(true);
    expect(canRetryHydrationState({ result: 'timeout', http_status: null, attempts: 3 })).toBe(false);
    expect(canRetryHydrationState({ result: 'fetch_failed', http_status: null })).toBe(true);
    expect(canRetryHydrationState({ result: 'fetch_failed', http_status: null, attempts: 3 })).toBe(false);
    for (const status of [408, 429, 500, 503, 599]) {
      expect(canRetryHydrationState({ result: 'http_failed', http_status: status, attempts: 1 })).toBe(true);
      expect(canRetryHydrationState({ result: 'http_failed', http_status: status, attempts: 3 })).toBe(false);
    }
    expect(canRetryHydrationState({ result: 'http_failed', http_status: 404, attempts: 1 })).toBe(false);
    expect(canRetryHydrationState({ result: 'http_failed', http_status: null, attempts: 1 })).toBe(false);
    expect(canRetryHydrationState({ result: 'access_denied', http_status: 429, attempts: 1 })).toBe(true);
    expect(canRetryHydrationState({ result: 'access_denied', http_status: 403, attempts: 1 })).toBe(false);
    expect(canRetryHydrationState({ result: 'access_denied', http_status: null, attempts: 1 })).toBe(false);
    for (const result of ['login_required', 'paywall', 'js_required', 'search_result_page', 'target_rejected', 'target_blocked', 'redirect_unresolved', 'not_html', 'low_quality', 'too_large', 'hydrated'] as const) {
      expect(canRetryHydrationState({ result, http_status: 503, attempts: 1 })).toBe(false);
    }
    expect(RAW_HYDRATION_MAX_ATTEMPTS).toBe(3);
    expect(hydrationAttemptCount({ attempts: undefined })).toBe(1);
    expect(hydrationAttemptCount({ attempts: 2 })).toBe(2);
    expect(parseRawHydrationState('not-json')).toBeNull();
    expect(parseRawHydrationState('{"result":"timeout"}')).toMatchObject({ result: 'timeout' });
    expect(classifyHttpStatus(429)).toMatchObject({ result: 'http_failed' });
    expect(classifyHttpStatus(403)).toMatchObject({ result: 'access_denied' });
  });
});

describe('Web 原文补全服务', () => {
  let mod: TestingModule;
  let store: StoreService;
  let svc: WebHydrationService;

  beforeAll(async () => {
    mod = await coreModule('radar_test_web_hydration');
    store = mod.get(StoreService);
    svc = mod.get(WebHydrationService);
  });
  afterAll(async () => { await mod.close(); });
  beforeEach(async () => {
    await store.db.command(`TRUNCATE TABLE ${store.d}.mentions`);
    await store.db.command(`TRUNCATE TABLE ${store.d}.state`);
  });

  async function insertMention(id: string, patch: Record<string, unknown> = {}) {
    await store.db.insert('mentions', [{
      platform: 'web', external_id: id, kind: '搜索摘要', brand_hint: '', keyword: 'query', author: '', author_id: '',
      title: '', text: '', url: 'https://example.org/default', lang: 'en', community: '', metrics: {}, parent_id: '',
      published_at: new Date('2024-01-01T00:00:00Z'), raw: '{}', source_run: 'old-run', source_id: 'old-source', fetched_at: OLD, ...patch,
    }]);
  }
  const readMention = async (id: string) => (await store.db.query<Record<string, unknown>>(
    `SELECT title, text, url, raw, toString(fetched_at) AS fetched_at, toString(published_at) AS published_at FROM ${store.d}.mentions FINAL WHERE platform = 'web' AND external_id = '${id}'`))[0];
  const stateOf = (id: string) => store.getState<RawHydrationState | null>(RAW_HYDRATION_SCOPE, `web:${id}`, null);

  test('空白引用补全标题正文与日期，保留原 raw 并写可追溯 state；重复执行不再抓取或写入', async () => {
    const url = 'https://example.org/news/acme';
    await insertMention('blank-1', { title: '   ', text: '', url, raw: '{"url":"https://example.org/news/acme","host":"example.org","shell":"keep-me"}' });
    const fetcher = jest.fn(async (target: string) => page(target, articleHtml('Acme expands retail video service', ARTICLE, '<meta property="article:published_time" content="2024-05-01T08:00:00Z">')));
    svc.fetchPage = fetcher;
    const first = await svc.hydrate(10, 'run-1');
    expect(first).toMatchObject({ requested: 10, candidates: 1, attempted: 1, hydrated: 1, failed: 0, mentions_updated: 1, url_updated: 0, remaining: 0, by_result: { hydrated: 1 } });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(url, expect.any(Number), expect.any(Number));
    const row = await readMention('blank-1');
    expect(row.title).toBe('Acme expands retail video service');
    expect(String(row.text)).toContain('Acme Studio builds commercial video production workflows');
    expect(row.url).toBe(url);
    expect(String(row.fetched_at) > '2024-01-02 00:00:00').toBe(true);
    expect(row.published_at).toBe('2024-05-01 08:00:00');
    expect(String(row.published_at) < String(row.fetched_at)).toBe(true);
    const raw = JSON.parse(String(row.raw)) as Record<string, any>;
    expect(raw).toMatchObject({ url, host: 'example.org', shell: 'keep-me' });
    expect(raw.raw_hydration).toMatchObject({
      source_url: url, target_url: url, final_url: url, final_host: 'example.org', published_at: '2024-05-01T08:00:00.000Z',
      text_chars: expect.any(Number), original: { title: '   ', text: '', url },
    });
    expect(raw.raw_hydration.text_sha1).toMatch(/^[a-f0-9]{40}$/);
    const state = await stateOf('blank-1');
    expect(state).toMatchObject({
      result: 'hydrated', source: 'public_web', source_url: url, target_url: url, final_url: url, final_host: 'example.org',
      http_status: 200, content_type: 'text/html', published_at: '2024-05-01T08:00:00.000Z', mentions_updated: true, url_updated: false, run_id: 'run-1',
    });
    expect(Date.parse(String(state?.at))).not.toBeNaN();
    expect(state).toMatchObject({ attempts: 1, first_at: state?.at, last_at: state?.at });
    const second = await svc.hydrate(10, 'run-2');
    expect(second).toMatchObject({ candidates: 0, attempted: 0, hydrated: 0, failed: 0, mentions_updated: 0 });
    const afterSuccess = await svc.hydrate(10, 'run-2-retry', { retryTransient: true });
    expect(afterSuccess).toMatchObject({ candidates: 0, attempted: 0, hydrated: 0, failed: 0 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test('Google 跳转壳解到真实地址，成功时更新 URL/标题/正文并保留原链接事实', async () => {
    const target = 'https://example.org/news/acme?ref=google';
    const wrapper = `https://www.google.com/goto?url=${encodeURIComponent(target)}`;
    const finalUrl = 'https://www.example.org/news/acme';
    await insertMention('goto-1', { title: 'Google 壳标题', text: 'Google 壳摘要', url: wrapper, raw: '{"link":"' + wrapper + '","title":"Google 壳标题"}' });
    const fetcher = jest.fn(async () => page(finalUrl, articleHtml('Acme retail video', ARTICLE)));
    svc.fetchPage = fetcher;
    const summary = await svc.hydrate(10, 'run-goto');
    expect(summary).toMatchObject({ candidates: 1, attempted: 1, hydrated: 1, mentions_updated: 1, url_updated: 1 });
    expect(fetcher).toHaveBeenCalledWith(target, expect.any(Number), expect.any(Number));
    const row = await readMention('goto-1');
    expect(row).toMatchObject({ title: 'Acme retail video', url: finalUrl });
    expect(String(row.text)).toContain('Acme Studio builds commercial video production workflows');
    const raw = JSON.parse(String(row.raw)) as Record<string, any>;
    expect(raw.link).toBe(wrapper);
    expect(raw.raw_hydration).toMatchObject({ source_url: wrapper, target_url: target, final_url: finalUrl, original: { title: 'Google 壳标题', text: 'Google 壳摘要', url: wrapper } });
    expect(await stateOf('goto-1')).toMatchObject({ result: 'hydrated', source_url: wrapper, target_url: target, final_url: finalUrl, url_updated: true, mentions_updated: true });
  });

  test('无法解析或不安全的跳转、AI 搜索页只记状态，不请求也不改 mentions', async () => {
    await insertMention('goto-missing', { title: '壳', text: '摘要', url: 'https://www.google.com/goto' });
    await insertMention('goto-private', { title: '壳', text: '摘要', url: 'https://www.google.com/goto?url=' + encodeURIComponent('http://169.254.169.254/latest/meta-data') });
    await insertMention('ai-answer', { url: 'https://www.perplexity.ai/search/abc123' });
    await insertMention('serp', { url: 'https://www.google.com/search?q=video+agency' });
    const fetcher = jest.fn();
    svc.fetchPage = fetcher;
    const summary = await svc.hydrate(20, 'run-invalid');
    expect(summary).toMatchObject({ candidates: 4, attempted: 4, hydrated: 0, failed: 4, mentions_updated: 0 });
    expect(summary.by_result).toEqual({ redirect_unresolved: 1, target_rejected: 1, search_result_page: 2 });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await stateOf('goto-missing')).toMatchObject({ result: 'redirect_unresolved', target_url: '', mentions_updated: false });
    expect(await stateOf('goto-private')).toMatchObject({ result: 'target_rejected', target_url: 'http://169.254.169.254/latest/meta-data', mentions_updated: false });
    expect(await stateOf('ai-answer')).toMatchObject({ result: 'search_result_page', mentions_updated: false });
    expect(await stateOf('serp')).toMatchObject({ result: 'search_result_page', mentions_updated: false });
    const raw = await readMention('goto-missing');
    expect(raw).toMatchObject({ title: '壳', text: '摘要', url: 'https://www.google.com/goto' });
    const again = await svc.hydrate(20, 'run-invalid-2');
    expect(again).toMatchObject({ candidates: 0, attempted: 0 });
  });

  test('登录、付费、JS、拒绝访问、技术失败与正文质量差分别记录，失败不写 mentions 且不重复尝试', async () => {
    const cases: Record<string, { url: string; html?: string; contentType?: string; status?: number; error?: Error; expected: string }> = {
      login: { url: 'https://example.org/case/login', html: '<html><head><title>Sign in</title></head><body><main>Log in to continue reading this report.</main></body></html>', expected: 'login_required' },
      paywall: { url: 'https://example.org/case/paywall', html: '<html><head><title>Members</title></head><body><main>This article is for subscribers only. Subscribe to continue reading.</main></body></html>', expected: 'paywall' },
      js: { url: 'https://example.org/case/js', html: '<html><head><title>App</title></head><body><div id="root"></div><script src="/a.js"></script><script src="/b.js"></script><noscript>You need to enable JavaScript to run this app.</noscript></body></html>', expected: 'js_required' },
      denied: { url: 'https://example.org/case/denied', status: 403, html: '', expected: 'access_denied' },
      notFound: { url: 'https://example.org/case/404', status: 404, html: '', expected: 'http_failed' },
      notHtml: { url: 'https://example.org/case/pdf', contentType: 'application/pdf', html: '%PDF', expected: 'not_html' },
      thin: { url: 'https://example.org/case/thin', html: '<html><head><title>Thin</title></head><body><main><p>Too short.</p></main></body></html>', expected: 'low_quality' },
      timeout: { url: 'https://example.org/case/timeout', error: Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }), expected: 'timeout' },
      network: { url: 'https://example.org/case/network', error: new Error('fetch failed'), expected: 'fetch_failed' },
      blocked: { url: 'https://example.org/case/blocked', error: new Error('地址指向内网，已拦截'), expected: 'target_blocked' },
      tooLarge: { url: 'https://example.org/case/large', error: new Error('响应体超过上限 1500000 字节'), expected: 'too_large' },
    };
    for (const [id, c] of Object.entries(cases)) await insertMention('fail-' + id, { url: c.url });
    const fetcher = jest.fn(async (url: string) => {
      const c = Object.values(cases).find((x) => x.url === url)!;
      if (c.error) throw c.error;
      return page(url, c.html ?? '', c.contentType ?? 'text/html', c.status ?? 200);
    });
    svc.fetchPage = fetcher;
    const summary = await svc.hydrate(50, 'run-fail');
    expect(summary).toMatchObject({ candidates: Object.keys(cases).length, attempted: Object.keys(cases).length, hydrated: 0, failed: Object.keys(cases).length, mentions_updated: 0 });
    expect(summary.by_result).toEqual(Object.fromEntries(Object.values(cases).map((c) => [c.expected, 1])));
    for (const [id, c] of Object.entries(cases)) {
      const state = await stateOf('fail-' + id);
      expect(state).toMatchObject({ result: c.expected, mentions_updated: false, url_updated: false, target_url: c.url, attempts: 1, first_at: state?.at, last_at: state?.at });
      expect((state?.reason ?? '').length).toBeGreaterThan(0);
      const row = await readMention('fail-' + id);
      expect(row).toMatchObject({ title: '', text: '', url: c.url, raw: '{}' });
    }
    const calls = fetcher.mock.calls.length;
    const again = await svc.hydrate(50, 'run-fail-2');
    expect(again).toMatchObject({ candidates: 0, attempted: 0, hydrated: 0, failed: 0 });
    expect(fetcher).toHaveBeenCalledTimes(calls);
    // 显式重试只碰两条临时失败（timeout、fetch_failed），各自在本轮内重试到累计 3 次耗尽；确定性失败不重试。
    const retried = await svc.hydrate(50, 'run-fail-retry', { retryTransient: true });
    expect(retried).toMatchObject({ candidates: 2, attempted: 2, hydrated: 0, failed: 2, mentions_updated: 0, retried: 2 });
    expect(retried.by_result).toEqual({ timeout: 1, fetch_failed: 1 });
    expect(fetcher).toHaveBeenCalledTimes(calls + 4);
    for (const [id] of Object.entries(cases)) {
      const state = await stateOf('fail-' + id);
      expect(state?.attempts).toBe(['timeout', 'network'].includes(id) ? 3 : 1);
      expect(state?.mentions_updated).toBe(false);
    }
    const exhausted = await svc.hydrate(50, 'run-fail-retry-again', { retryTransient: true });
    expect(exhausted).toMatchObject({ candidates: 0, attempted: 0, hydrated: 0, failed: 0 });
    expect(fetcher).toHaveBeenCalledTimes(calls + 4);
  });

  test('显式 --retry-transient：临时失败重试成功、保留首次/最近时间与总尝试数，成功幂等', async () => {
    const url = 'https://example.org/retry/success';
    await insertMention('retry-ok', { url });
    let calls = 0;
    const fetcher = jest.fn(async (target: string) => {
      calls++;
      if (calls === 1) throw Object.assign(new Error('first timeout'), { name: 'TimeoutError' });
      return page(target, articleHtml('Retry recovered', ARTICLE));
    });
    svc.fetchPage = fetcher;
    const first = await svc.hydrate(10, 'run-r1');
    expect(first).toMatchObject({ candidates: 1, attempted: 1, hydrated: 0, failed: 1, retried: 0, by_result: { timeout: 1 } });
    const state1 = await stateOf('retry-ok');
    expect(state1).toMatchObject({ result: 'timeout', attempts: 1, mentions_updated: false });
    expect(state1?.first_at).toBeTruthy();
    expect(state1?.last_at).toBe(state1?.first_at);
    expect(state1?.at).toBe(state1?.first_at);
    expect((await readMention('retry-ok')).title).toBe('');
    const defaultAgain = await svc.hydrate(10, 'run-r2');
    expect(defaultAgain).toMatchObject({ candidates: 0, attempted: 0 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const retried = await svc.hydrate(10, 'run-r3', { retryTransient: true });
    expect(retried).toMatchObject({ candidates: 1, attempted: 1, hydrated: 1, failed: 0, mentions_updated: 1, retried: 1, by_result: { hydrated: 1 } });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const state2 = await stateOf('retry-ok');
    expect(state2).toMatchObject({ result: 'hydrated', attempts: 2, mentions_updated: true, run_id: 'run-r3', first_at: state1?.first_at });
    expect(Date.parse(String(state2?.last_at))).toBeGreaterThanOrEqual(Date.parse(String(state1?.last_at)));
    expect(state2?.at).toBe(state2?.last_at);
    expect((await readMention('retry-ok')).title).toBe('Retry recovered');
    const after = await svc.hydrate(10, 'run-r4', { retryTransient: true });
    expect(after).toMatchObject({ candidates: 0, attempted: 0 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  test('显式 --retry-transient：累计 3 次仍失败则耗尽不再入选，保留最后一次诊断', async () => {
    const url = 'https://example.org/retry/exhaust';
    await insertMention('retry-exhaust', { url });
    const errors = [
      Object.assign(new Error('attempt 1 timeout'), { name: 'TimeoutError' }),
      new Error('attempt 2 network reset'),
      Object.assign(new Error('attempt 3 final timeout'), { name: 'TimeoutError' }),
    ];
    let call = 0;
    const fetcher = jest.fn(async () => { throw errors[call++]; });
    svc.fetchPage = fetcher;
    const first = await svc.hydrate(10, 'run-e1');
    expect(first).toMatchObject({ candidates: 1, attempted: 1, failed: 1, hydrated: 0, by_result: { timeout: 1 } });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const state1 = await stateOf('retry-exhaust');
    expect(state1).toMatchObject({ result: 'timeout', attempts: 1 });
    expect(String(state1?.reason)).toContain('attempt 1');
    const retried = await svc.hydrate(10, 'run-e2', { retryTransient: true });
    expect(retried).toMatchObject({ candidates: 1, attempted: 1, failed: 1, hydrated: 0, retried: 1, by_result: { timeout: 1 } });
    expect(fetcher).toHaveBeenCalledTimes(3);
    const state3 = await stateOf('retry-exhaust');
    expect(state3).toMatchObject({ result: 'timeout', attempts: 3, run_id: 'run-e2', first_at: state1?.first_at });
    expect(String(state3?.reason)).toContain('attempt 3 final');
    expect(state3?.at).toBe(state3?.last_at);
    expect((await readMention('retry-exhaust')).title).toBe('');
    for (const options of [{}, { retryTransient: true }]) {
      const again = await svc.hydrate(10, 'run-e3', options);
      expect(again).toMatchObject({ candidates: 0, attempted: 0 });
    }
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  test('旧格式 state 无 attempts 视为已 1 次；旧 429/access_denied 仍可重试，已耗尽不入列', async () => {
    const legacy = (id: string, url: string, patch: Record<string, unknown>) => ({
      version: 1, platform: 'web', external_id: id, run_id: 'old-run', at: '2025-01-01T00:00:00.000Z',
      result: 'timeout', reason: 'old timeout', source: 'public_web', source_url: url, target_url: url, final_url: '',
      final_host: '', http_status: null, content_type: '', published_at: null, title: '', text_chars: 0, text_sha1: '',
      mentions_updated: false, url_updated: false, ...patch,
    });
    const timeoutUrl = 'https://example.org/retry/legacy-timeout';
    await insertMention('legacy-timeout', { url: timeoutUrl });
    await store.setState(RAW_HYDRATION_SCOPE, 'web:legacy-timeout', legacy('legacy-timeout', timeoutUrl, {}));
    const rateUrl = 'https://example.org/retry/legacy-429';
    await insertMention('legacy-429', { url: rateUrl });
    await store.setState(RAW_HYDRATION_SCOPE, 'web:legacy-429', legacy('legacy-429', rateUrl, {
      at: '2025-01-02T00:00:00.000Z', result: 'access_denied', reason: 'HTTP 429：站点拒绝访问或限流', http_status: 429,
    }));
    const exhaustedUrl = 'https://example.org/retry/legacy-exhausted';
    await insertMention('legacy-exhausted', { url: exhaustedUrl });
    await store.setState(RAW_HYDRATION_SCOPE, 'web:legacy-exhausted', legacy('legacy-exhausted', exhaustedUrl, {
      attempts: 3, first_at: '2025-01-01T00:00:00.000Z', last_at: '2025-01-02T00:00:00.000Z', at: '2025-01-02T00:00:00.000Z',
    }));
    const fetcher = jest.fn(async (target: string) => page(target, articleHtml('Legacy recovered', ARTICLE)));
    svc.fetchPage = fetcher;
    const normal = await svc.hydrate(10, 'run-legacy-normal');
    expect(normal).toMatchObject({ candidates: 0, attempted: 0 });
    const retried = await svc.hydrate(10, 'run-legacy-retry', { retryTransient: true });
    expect(retried).toMatchObject({ candidates: 2, attempted: 2, hydrated: 2, failed: 0, retried: 2 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledWith(timeoutUrl, expect.any(Number), expect.any(Number));
    expect(fetcher).toHaveBeenCalledWith(rateUrl, expect.any(Number), expect.any(Number));
    expect(await stateOf('legacy-timeout')).toMatchObject({ result: 'hydrated', attempts: 2, first_at: '2025-01-01T00:00:00.000Z' });
    expect(await stateOf('legacy-429')).toMatchObject({ result: 'hydrated', attempts: 2, first_at: '2025-01-02T00:00:00.000Z' });
    expect(await stateOf('legacy-exhausted')).toMatchObject({ result: 'timeout', attempts: 3 });
  });

  test('HTTP 5xx/408/429 临时失败可显式重试成功；404/403 不重试', async () => {
    const statuses: Record<string, number> = { s503: 503, s408: 408, s429: 429, s404: 404, s403: 403 };
    for (const id of Object.keys(statuses)) await insertMention('status-' + id, { url: `https://example.org/retry/${id}` });
    let phase = 'initial';
    const fetcher = jest.fn(async (url: string) => {
      if (phase === 'initial') return page(url, '<html><body>error</body></html>', 'text/html', statuses[url.split('/').pop()!]);
      return page(url, articleHtml('Status recovered', ARTICLE));
    });
    svc.fetchPage = fetcher;
    const first = await svc.hydrate(20, 'run-status');
    expect(first).toMatchObject({ candidates: 5, attempted: 5, hydrated: 0, failed: 5 });
    expect(first.by_result).toEqual({ http_failed: 4, access_denied: 1 });
    expect(await stateOf('status-s429')).toMatchObject({ result: 'http_failed', http_status: 429, attempts: 1 });
    phase = 'retry';
    const retried = await svc.hydrate(20, 'run-status-retry', { retryTransient: true });
    expect(retried).toMatchObject({ candidates: 3, attempted: 3, hydrated: 3, failed: 0, retried: 3 });
    expect(fetcher).toHaveBeenCalledTimes(8);
    for (const id of ['s503', 's408', 's429']) expect(await stateOf('status-' + id)).toMatchObject({ result: 'hydrated', attempts: 2 });
    expect(await stateOf('status-s404')).toMatchObject({ result: 'http_failed', http_status: 404, attempts: 1 });
    expect(await stateOf('status-s403')).toMatchObject({ result: 'access_denied', http_status: 403, attempts: 1 });
    const again = await svc.hydrate(20, 'run-status-again', { retryTransient: true });
    expect(again).toMatchObject({ candidates: 0, attempted: 0 });
    expect(fetcher).toHaveBeenCalledTimes(8);
  });

  test('--limit 分批处理，空白正文已有内容后不再入选', async () => {
    await insertMention('batch-1', { url: 'https://example.org/batch/1' });
    await insertMention('batch-2', { url: 'https://example.org/batch/2' });
    const fetcher = jest.fn(async (url: string) => page(url, articleHtml('Batch article ' + url)));
    svc.fetchPage = fetcher;
    const first = await svc.hydrate(1, 'run-b1');
    expect(first).toMatchObject({ candidates: 2, attempted: 1, hydrated: 1, remaining: 1 });
    expect(await stateOf('batch-1')).toMatchObject({ result: 'hydrated' });
    const noDate = await readMention('batch-1');
    expect(noDate.published_at).toBe(noDate.fetched_at);
    expect((await stateOf('batch-1'))?.published_at).toBeNull();
    expect(JSON.parse(String(noDate.raw)).raw_hydration.published_at).toBeNull();
    expect(await stateOf('batch-2')).toBeNull();
    const second = await svc.hydrate(1, 'run-b2');
    expect(second).toMatchObject({ candidates: 1, attempted: 1, hydrated: 1, remaining: 0 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await expect(svc.hydrate(0, 'run-bad')).rejects.toThrow('1～500');
    await expect(svc.hydrate(501, 'run-bad')).rejects.toThrow('1～500');
  });

  test('布尔 CLI 选项 --retry-transient 无参数时明确解析为 true，避免显式重试被静默忽略', () => {
    const command = new HydrateWebCommand({} as never, {} as never);
    expect(command.retryTransient()).toBe(true);
  });
});
