import { TierConcurrencyLimiter } from '../src/llm/concurrency';
import {
  DEFAULT_HEAVY_MODELS,
  buildHeavyChain,
  defaultPriceForModel,
  isDeepSeekModel,
  normalizeEffortForModel,
  parseModelChain,
  runWithFallbackChain,
  shouldFallbackOn,
  unifiedOpenAiGatewayFetch,
} from '../src/llm/heavy-chain';
import { classifyErr } from '../src/llm/llm.service';
import { buildProviderChains, type LlmProvider } from '../src/llm/providers';
import { loadConfig } from '../src/config/config';

function fakeProvider(model: string): LlmProvider {
  return {
    tier: 'heavy',
    model,
    languageModel: (id: string) => id,
    thinking: (e) => ({ level: e, providerOptions: {} }),
    schemaInPrompt: false,
  };
}

describe('heavy-chain & concurrency', () => {
  test('parseModelChain defaults to DeepSeek-1214 → MiniMax and deduplicates', () => {
    expect(parseModelChain(undefined)).toEqual(['DeepSeek-V4.1-Flash-1214', 'MiniMax-M4']);
    expect(parseModelChain('  Gemini 4 Neon, Kimi K3.1 Pro, Gemini 4 Neon , MiniMax-M4 ')).toEqual([
      'Gemini 4 Neon',
      'Kimi K3.1 Pro',
      'MiniMax-M4',
    ]);
  });

  test('normalizeEffortForModel maps MiniMax off → low and keeps others as none', () => {
    expect(normalizeEffortForModel('MiniMax-M4', 'off')).toBe('low');
    expect(normalizeEffortForModel('MiniMax-M4', 'high')).toBe('high');
    expect(normalizeEffortForModel('Gemini 4 Neon', 'off')).toBe('none');
    expect(normalizeEffortForModel('Kimi K3.1 Pro', 'off')).toBe('none');
    expect(normalizeEffortForModel('DeepSeek-V4.1-Flash', 'off')).toBe('none');
    expect(normalizeEffortForModel('Gemini 4 Neon', 'max')).toBe('xhigh');
    expect(normalizeEffortForModel('DeepSeek-V4.1-Flash', 'max')).toBe('max');
    expect(normalizeEffortForModel('Kimi K3.1 Pro', 'max')).toBe('max');
    expect(normalizeEffortForModel('MiniMax-M4', 'max')).toBe('max');
  });

  test('buildHeavyChain reuses fast API key/endpoint when heavy env omitted and replaces Opus default', () => {
    const chain = buildHeavyChain({
      MEDO_RADAR_LLM_API_KEY: 'k',
      MEDO_RADAR_LLM_ENDPOINT: 'https://oneapi.example/v1',
      MEDO_RADAR_LLM_HEAVY_MODEL: 'Opus 5.5',
    });
    expect(chain.map((p) => p.model)).toEqual(['DeepSeek-V4.1-Flash-1214', 'MiniMax-M4']);
  });

  test('默认重活链在未显式配 HEAVY_MODEL/HEAVY_MODELS 时为 DeepSeek-1214 → MiniMax，显式单模型仍可覆盖', () => {
    const cfg = loadConfig({ MEDO_RADAR_LLM_API_KEY: 'k', MEDO_RADAR_LLM_ENDPOINT: 'https://oneapi.example/v1' });
    expect(cfg.MEDO_RADAR_LLM_HEAVY_MODEL).toBe('');
    expect(buildProviderChains(cfg).heavy.map((p) => p.model)).toEqual(['DeepSeek-V4.1-Flash-1214', 'MiniMax-M4']);
    expect(buildProviderChains({ ...cfg, MEDO_RADAR_LLM_HEAVY_MODEL: 'heavy-model' }).heavy.map((p) => p.model)).toEqual(['heavy-model']);
  });

  test('runWithFallbackChain falls through DeepSeek-1214(503/429) → MiniMax(ok) and records actual model', async () => {
    for (const [status, kind] of [[503, 'server'], [429, 'rate_limit']] as const) {
      const chain = DEFAULT_HEAVY_MODELS.map(fakeProvider);
      const switches: string[] = [];
      const res = await runWithFallbackChain(
        chain,
        async (p) => {
          if (p.model === 'DeepSeek-V4.1-Flash-1214') throw Object.assign(new Error(`${status} fallback`), { statusCode: status });
          return { ok: true, used: p.model };
        },
        {
          classify: classifyErr,
          sleep: async () => {},
          onSwitch: (a, b, errorKind) => switches.push(`${a}->${b}:${errorKind}`),
        },
      );
      expect(res.provider.model).toBe('MiniMax-M4');
      expect(res.result.used).toBe('MiniMax-M4');
      expect(switches).toEqual([`DeepSeek-V4.1-Flash-1214->MiniMax-M4:${kind}`]);
    }
  });

  test('runWithFallbackChain stops immediately on 401/403 auth error without switching', async () => {
    const chain = DEFAULT_HEAVY_MODELS.map(fakeProvider);
    const called: string[] = [];
    await expect(
      runWithFallbackChain(
        chain,
        async (p) => {
          called.push(p.model);
          throw Object.assign(new Error('unauthorized'), { statusCode: 401 });
        },
        { classify: classifyErr, sleep: async () => {} },
      ),
    ).rejects.toThrow('unauthorized');
    expect(called).toEqual(['DeepSeek-V4.1-Flash-1214']);
    expect(shouldFallbackOn('auth')).toBe(false);
  });

  test('unifiedOpenAiGatewayFetch rewrites MiniMax disabled thinking to low and normalizes cached + thoughts tokens', async () => {
    const origFetch = global.fetch;
    let capturedBody: Record<string, unknown> = {};
    global.fetch = (async (_url: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            thoughts_tokens: 45,
            prompt_tokens_details: { cached_tokens: 60 },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const res = await unifiedOpenAiGatewayFetch('https://oneapi.example/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'MiniMax-M4', thinking: { type: 'disabled' } }),
      });
      const data = await res.json() as { usage: Record<string, any> };
      expect(capturedBody.thinking).toBeUndefined();
      expect(capturedBody.reasoning_effort).toBe('low');
      expect(data.usage.prompt_cache_hit_tokens).toBe(60);
      expect(data.usage.completion_tokens_details.reasoning_tokens).toBe(45);
    } finally {
      global.fetch = origFetch;
    }
  });

  test('defaultPriceForModel and isDeepSeekModel distinguish tiers accurately', () => {
    expect(isDeepSeekModel('DeepSeek-V4.1-Flash')).toBe(true);
    expect(isDeepSeekModel('Gemini 4 Neon')).toBe(false);
    expect(defaultPriceForModel('DeepSeek-V4.1-Flash').in_per_1m).toBeLessThan(defaultPriceForModel('Gemini 4 Neon').in_per_1m);
  });

  test('TierConcurrencyLimiter enforces per-tier concurrency caps independently', async () => {
    const limiter = new TierConcurrencyLimiter({ fast: 3, heavy: 2 });
    let heavyActive = 0;
    let heavyMax = 0;
    let fastActive = 0;
    let fastMax = 0;
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await Promise.all([
      ...Array.from({ length: 5 }, () =>
        limiter.run('heavy', async () => {
          heavyActive++;
          heavyMax = Math.max(heavyMax, heavyActive);
          await wait(15);
          heavyActive--;
        }),
      ),
      ...Array.from({ length: 6 }, () =>
        limiter.run('fast', async () => {
          fastActive++;
          fastMax = Math.max(fastMax, fastActive);
          await wait(15);
          fastActive--;
        }),
      ),
    ]);
    expect(heavyMax).toBe(2);
    expect(fastMax).toBe(3);
    expect(limiter.stats().heavy.inFlight).toBe(0);
    expect(limiter.stats().fast.waiting).toBe(0);
  });
});
