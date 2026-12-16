// 竞品在投广告（产品情报）：出厂源合规、采集写 ads 表并按产品情报记账、/api/ads 要登录且按竞品与天数筛。
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AdsService } from '../src/ads/ads.service';
import { parseAds } from '../src/ads/normalize';
import { StoreService } from '../src/mentions/store.service';
import { AD_SOURCES, DEFAULT_PRODUCTS } from '../src/strategy/defaults';
import { StrategyService, validateSource } from '../src/strategy/strategy.service';
import { PipelineService } from '../src/tasks/pipeline.service';
import { FakeGlasser, anyapi, apiApp, login } from './helpers';

const DB = 'radar_test_ads';
let app: INestApplication;
let cookie = '';
const srv = () => app.getHttpServer();

const metaAd = (id: string, start = '2026-12-01T00:00:00Z') => ({ id, pageId: '544022015466938', title: `t ${id}`, body: `copy ${id}`, ctaText: 'Try it', linkUrl: 'https://lovable.dev/', media: [{ url: 'https://cdn.example/a.png' }], startDate: start, active: true });

beforeAll(async () => {
  app = await apiApp(DB);
  cookie = await login(app);
  await app.get(PipelineService).seedOnce();
});
afterAll(async () => { await app.close(); });

test('出厂广告源：都在产品情报、挂着名单里的产品、能过校验', () => {
  const names = new Set(DEFAULT_PRODUCTS.map((p) => p.name));
  for (const s of AD_SOURCES) {
    expect(s).toMatchObject({ type: 'ugc_ads', dataset: 'product_intel', schedule: 'daily' });
    expect(names.has(s.product)).toBe(true);
    expect(validateSource(s)).toBe(null);
  }
  expect(validateSource({ ...AD_SOURCES[0], dataset: 'leads' })).toContain('product_intel');
  expect(validateSource({ ...AD_SOURCES[0], product: '' })).toContain('product');
});

test('Google 不给文案，末次展示 7 天内算在投', () => {
  const now = new Date('2026-12-10T00:00:00Z');
  const ads = parseAds('google', anyapi({ ads: [{ creativeId: 'g1', domain: 'lovable.dev', advertiserName: 'Lovable', adUrl: 'https://adstransparency.google.com/advertiser/ABC', format: 'video', imageUrl: 'https://x/1.png', firstShown: '2026-11-01', lastShown: '2026-12-08' },
    { creativeId: 'g2', domain: 'lovable.dev', lastShown: '2026-11-20' }] }).output, now);
  expect(ads[0].landing_url).toBe('');
  expect(ads[0].raw).toMatchObject({ adUrl: 'https://adstransparency.google.com/advertiser/ABC' });
  expect(ads[0]).toMatchObject({ format: 'video', ad_url: 'https://adstransparency.google.com/advertiser/ABC', advertiser_name: 'Lovable' });
  expect(ads.map((a) => [a.ad_id, a.active, a.text])).toEqual([['g1', true, ''], ['g2', false, '']]);
});

test('采集：只跑 ugc_ads 源，写 ads 表，新增按库里没有的算，费用记到产品情报', async () => {
  const sources = (await app.get(StrategyService).sources('product_intel')).filter((s) => s.type === 'ugc_ads');
  expect(sources.length).toBe(AD_SOURCES.length);
  const meta = { ...sources[0], id: 'ugc_ads-meta-heygen', params: { network: 'meta', page_id: '544022015466938', advertiser: 'HeyGen' }, product: 'heygen' };
  const fake = new FakeGlasser((_p, endpoint, input) => (endpoint === '/facebook.company_ads' && input.pageId === meta.params.page_id ? anyapi({ ads: [metaAd('m1'), metaAd('m2', '2026-12-05T00:00:00Z')] }) : anyapi({ ads: [] })));
  const out = await app.get(AdsService).collect('ads-test-1', { sources: [meta], api: fake }) as { sources: Record<string, unknown> };
  expect(out.sources[meta.id]).toEqual({ got: 2, new: 2 });
  expect(fake.calls).toEqual([{ provider: 'anyapi', endpoint: '/facebook.company_ads', input: { pageId: meta.params.page_id, status: 'ACTIVE', country: 'US' } }]);
  const again = await app.get(AdsService).collect('ads-test-2', { sources: [meta], api: fake }) as { sources: Record<string, unknown> };
  expect(again.sources[meta.id]).toEqual({ got: 2, new: 0 });
  expect(await app.get(StoreService).monthSpend({ dataset: 'product_intel' })).toBeCloseTo(0.001, 6);
});

test('/api/ads：要登录；按竞品与天数筛，首次投放新的在前', async () => {
  expect((await request(srv()).get('/api/ads')).status).toBe(401);
  const r = await request(srv()).get('/api/ads?product=heygen&days=7').set('Cookie', cookie);
  expect(r.status).toBe(200);
  expect(r.body.items.map((a: { ad_id: string }) => a.ad_id)).toEqual(['m2', 'm1']);
  expect(r.body.items[0]).toMatchObject({ network: 'meta', product: 'heygen', advertiser: 'HeyGen', text: 'copy m2', cta: 'Try it', active: true });
  expect((await request(srv()).get('/api/ads?product=tavus').set('Cookie', cookie)).body.items).toEqual([]);
  expect((await request(srv()).get('/api/ads?days=0').set('Cookie', cookie)).status).toBe(400);
});

test('Google 广告读取公开的格式、来源链接与广告主，不伪造文案或落地页', async () => {
  const google = (await app.get(StrategyService).sources('product_intel')).find((s) => s.type === 'ugc_ads' && s.params.network === 'google')!;
  const source = { ...google, product: 'synthesia' };
  const raw = anyapi({ ads: [{ creativeId: 'g-visible', domain: 'synthesia.io', advertiserName: 'Synthesia', adUrl: 'https://adstransparency.google.com/advertiser/AR1/creative/g-visible', format: 'video', imageUrl: 'https://cdn.example/g-visible.png', firstShown: '2026-12-10', lastShown: '2026-12-15' }] });
  const fake = new FakeGlasser((_p, endpoint) => endpoint === '/google_ads.company_ads' ? raw : anyapi({ ads: [] }));
  await app.get(AdsService).collect('ads-google-1', { sources: [source], api: fake });
  const items = (await request(srv()).get('/api/ads?product=synthesia&days=30').set('Cookie', cookie).expect(200)).body.items;
  expect(items.find((a: { ad_id: string }) => a.ad_id === 'g-visible')).toMatchObject({ network: 'google', format: 'video', ad_url: 'https://adstransparency.google.com/advertiser/AR1/creative/g-visible', advertiser_name: 'Synthesia', media_url: 'https://cdn.example/g-visible.png', title: '', text: '', landing_url: '' });
});
