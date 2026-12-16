// 竞品在投广告的读写。表结构见 apps/api/ddl/014_ads.sql。
import { Injectable } from '@nestjs/common';
import type { AdView } from '@medo-radar/shared';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { clip, esc } from '../common/util';
import { adLanding, type Ad } from './normalize';

/**
 * 广告「在投」按最近一次见到算：最近一次抓到时广告库标为在投、且这么多天内（两轮每日采集）还见到过。
 * 每次只抓一页（Meta 30 条、Google 40 条），某一轮没出现不一定是停投了，所以连着两轮没见到才算不在投。
 */
export const ADS_STALE_DAYS = 3;

const D0 = new Date(0);
const isoOf = (v: unknown): string => {
  if (!v) return '';
  const s = String(v).replace(' ', 'T');
  const d = new Date(/[Z+]/.test(s.slice(10)) ? s : s + 'Z');
  return Number.isNaN(d.getTime()) || d.getTime() <= 0 ? '' : d.toISOString();
};
export function adActive(flag: boolean, lastSeen: string, now = Date.now()): boolean {
  return flag && Boolean(lastSeen) && now - Date.parse(lastSeen) < ADS_STALE_DAYS * 86400_000;
}

@Injectable()
export class AdsStore {
  constructor(private readonly db: ClickHouseService) {}
  private get d() { return this.db.database; }

  /** 写一批广告：全部写入（同一条再写一次刷新在投状态与最后见到的时间），返回其中库里原来没有的条数，任务输出与用量的「新增」按它记。 */
  async save(ads: Ad[], meta: { product: string; advertiser: string; sourceId: string }): Promise<number> {
    if (!ads.length) return 0;
    const fresh = new Set<string>();
    for (const network of new Set(ads.map((a) => a.network))) {
      const ids = [...new Set(ads.filter((a) => a.network === network).map((a) => a.ad_id))];
      const have = new Set((await this.db.query<{ ad_id: string }>(`SELECT DISTINCT ad_id FROM ${this.d}.ads WHERE network = '${esc(network)}' AND ad_id IN (${ids.map((x) => `'${esc(x)}'`).join(',')})`)).map((r) => String(r.ad_id)));
      for (const id of ids) if (!have.has(id)) fresh.add(`${network}:${id}`);
    }
    await this.db.insert('ads', ads.map((a) => ({
      network: a.network, ad_id: a.ad_id, product: meta.product, advertiser: meta.advertiser, page_id: a.page_id, domain: a.domain, title: clip(a.title, 500), text: clip(a.text, 5000), cta: clip(a.cta, 200),
      landing_url: clip(a.landing_url, 1000), media_url: clip(a.media_url, 1000), started_at: a.started_at ?? D0, ended_at: a.ended_at ?? D0, active: a.active ? 1 : 0, source_id: meta.sourceId,
      raw: clip(JSON.stringify(a.raw ?? {}), 30000), fetched_at: new Date(),
    })));
    return fresh.size;
  }

  /** 近 days 天见到过的广告，按首次投放从新到旧；给了 product 只取这个竞品的。 */
  async list(f: { product?: string; days: number }, limit: number, offset = 0): Promise<AdView[]> {
    const where = [`fetched_at >= now() - INTERVAL ${Math.trunc(f.days)} DAY`];
    if (f.product) where.push(`product = '${esc(f.product)}'`);
    const rows = await this.db.query<Row>(`SELECT *, JSONExtractString(raw,'format') AS ad_format, JSONExtractString(raw,'adUrl') AS ad_url,
      JSONExtractString(raw,'advertiserName') AS advertiser_name FROM ${this.d}.ads FINAL WHERE ${where.join(' AND ')}
      ORDER BY started_at DESC, ad_id, network LIMIT ${Math.trunc(limit)} OFFSET ${Math.trunc(offset)}`);
    return rows.map((r) => ({ network: String(r.network), ad_id: String(r.ad_id), product: String(r.product), advertiser: String(r.advertiser), page_id: String(r.page_id), domain: String(r.domain),
      title: String(r.title), text: String(r.text), cta: String(r.cta), landing_url: adLanding(r.landing_url), media_url: String(r.media_url),
      format: String(r.ad_format ?? ''), ad_url: String(r.ad_url ?? ''), advertiser_name: String(r.advertiser_name ?? ''),
      started_at: isoOf(r.started_at), ended_at: isoOf(r.ended_at), active: adActive(Number(r.active) === 1, isoOf(r.fetched_at)), fetched_at: isoOf(r.fetched_at) }));
  }
}
