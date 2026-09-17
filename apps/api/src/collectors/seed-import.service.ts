// 把 data/seed/ 下的 Bright Data 历史快照导入 mentions（免费种子数据）。品牌归属：discovery_input.keyword / input.url 反查品牌关键词。
import { Injectable } from '@nestjs/common';
import type { Brand } from '@medo-radar/shared';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrandsService } from '../brands/brands.service';
import { newRunId } from '../common/util';
import { fromBdRedditPost, fromBdXPost, fromBdYoutube } from '../mentions/normalize';
import { StoreService } from '../mentions/store.service';
import type { Mention } from '../mentions/types';

function brandFor(keyword: string, url: string, bs: Brand[]): string {
  const k = (keyword ?? '').toLowerCase(), u = (url ?? '').toLowerCase();
  for (const b of bs) {
    const names = [b.name, b.label.toLowerCase(), ...(b.reddit_keywords ?? []).map((x) => x.toLowerCase()), ...(b.x_official ?? []).map((x) => x.toLowerCase())];
    if (names.some((n) => n && (k.includes(n) || u.includes(n)))) return b.name;
  }
  return '';
}

@Injectable()
export class SeedImportService {
  constructor(private readonly store: StoreService, private readonly brands: BrandsService) {}

  async importDir(root: string): Promise<Record<string, { raw: number; new: number }>> {
    const bs = await this.brands.brands(false);
    const run = newRunId('seed');
    const stats: Record<string, { raw: number; new: number }> = {};
    const subs: [string, (r: any, b: string, k: string, run: string) => Mention | null][] = [['reddit_posts', fromBdRedditPost], ['youtube_videos', fromBdYoutube], ['x_posts', fromBdXPost]];
    for (const [sub, fn] of subs) {
      const dir = join(root, sub);
      if (!existsSync(dir)) continue;
      let rawN = 0;
      const batch: Mention[] = [];
      for (const f of readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
        let rows: any;
        try { rows = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { continue; }
        if (!Array.isArray(rows)) continue;
        for (const r of rows) {
          if (r.error || r.warning_code) continue;
          const inp = r.discovery_input ?? r.input ?? {};
          const kw = inp.keyword ?? inp.url ?? '';
          const m = fn(r, brandFor(kw, r.url ?? '', bs), String(kw).slice(0, 200), run);
          if (m) { rawN++; batch.push(m); }
        }
      }
      const [, nw] = await this.store.upsertMentions(batch);
      await this.store.recordUsage('brightdata', `seed_${sub}`, '', rawN, nw, run, 0);
      stats[sub] = { raw: rawN, new: nw };
    }
    return stats;
  }
}
