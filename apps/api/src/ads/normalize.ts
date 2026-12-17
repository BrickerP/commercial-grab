// 竞品广告的端点写法与返回归一：Meta 广告库按主页 id、Google 广告透明度中心按域名。端点与字段是 2026-12-07 实跑确认过的。
import type { Step } from '../collectors/monid-client';
import { unwrap } from '../collectors/monid-client';

export const AD_NETWORKS = ['meta', 'google'] as const;
export type AdNetwork = (typeof AD_NETWORKS)[number];
export const isAdNetwork = (x: unknown): x is AdNetwork => (AD_NETWORKS as readonly unknown[]).includes(x);

export type Ad = {
  network: AdNetwork; ad_id: string; page_id: string; domain: string; title: string; text: string; cta: string; landing_url: string; media_url: string;
  format: string; ad_url: string; advertiser_name: string;
  started_at?: Date; ended_at?: Date; active: boolean; raw: unknown;
};

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const fromUnix = (v: unknown): Date | undefined => { const x = Number(v); return Number.isFinite(x) && x > 0 ? new Date(x * 1000) : undefined; };
const fromIso = (v: unknown): Date | undefined => { if (!v) return undefined; const d = new Date(String(v)); return Number.isNaN(d.getTime()) ? undefined : d; };
const list = (d: Record<string, any>, ...keys: string[]): Record<string, any>[] => {
  for (const k of keys) if (Array.isArray(d[k])) return d[k];
  return Array.isArray(d) ? (d as unknown as Record<string, any>[]) : [];
};

/** 透明度中心与素材托管页只能定位广告，不是企业落地页。 */
export function adLanding(raw: unknown): string {
  try {
    const u = new URL(str(raw));
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password ||
      /(^|\.)(?:adstransparency\.google\.com|googleusercontent\.com|doubleclick\.net|googlesyndication\.com)$/i.test(u.hostname) ||
      /(^|\.)facebook\.com$/i.test(u.hostname) && /^\/ads\/library/i.test(u.pathname)) return '';
    return u.href;
  } catch { return ''; }
}

/** Meta 必须按主页 id 查（按公司名会撞同名品牌），Google 按域名查。 */
export function adSteps(network: AdNetwork, params: Record<string, string>): Step[] {
  if (network === 'meta') return [{ provider: 'anyapi', endpoint: '/facebook.company_ads', input: { pageId: params.page_id, status: 'ACTIVE', country: params.country || 'US' } }];
  return [{ provider: 'anyapi', endpoint: '/google_ads.company_ads', input: { domain: params.domain, region: params.region || 'US' } }];
}

export function parseAds(network: AdNetwork, output: unknown, now = new Date()): Ad[] {
  const d = unwrap(output);
  const rows = list(d, 'ads', 'results', 'items');
  if (network === 'meta') return rows.map((a) => ({
    network, ad_id: str(a.id ?? a.adArchiveId ?? a.ad_archive_id), page_id: str(a.pageId), domain: '', title: str(a.title), text: str(a.text ?? a.body),
    cta: str(a.ctaText), landing_url: adLanding(a.linkUrl), media_url: str(Array.isArray(a.media) ? (a.media[0]?.url ?? a.media[0]) : a.media?.url ?? ''),
    format: str(a.format ?? a.displayFormat), ad_url: '', advertiser_name: str(a.pageName ?? a.advertiserName ?? ''),
    started_at: fromIso(a.startDate) ?? fromUnix(a.startDate), ended_at: fromIso(a.endDate) ?? fromUnix(a.endDate), active: a.active !== false, raw: a,
  })).filter((a) => a.ad_id);
  return rows.map((a) => ({
    // 广告透明度中心不给文案，只有素材图、形式（raw.format：text / image / video）与首末展示时间；末次展示在 7 天内算还在投
    network, ad_id: str(a.creativeId ?? a.id), page_id: '', domain: str(a.domain), title: '', text: '', cta: '', landing_url: adLanding(a.landingPageUrl ?? a.finalUrl ?? a.linkUrl), media_url: str(a.imageUrl),
    format: str(a.format), ad_url: str(a.adUrl), advertiser_name: str(a.advertiserName),
    started_at: fromIso(a.firstShown), ended_at: fromIso(a.lastShown), active: (now.getTime() - (fromIso(a.lastShown)?.getTime() ?? 0)) < 7 * 86400_000, raw: a,
  })).filter((a) => a.ad_id);
}
