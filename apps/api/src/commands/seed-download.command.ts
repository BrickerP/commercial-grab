// 把 Bright Data 账号里所有 ready 快照下载到 data/seed/<dataset>/<snapshot>.json（只读下载，不触发抓取）。
//   node dist/cli.js seed-download [data/seed]
import { Inject } from '@nestjs/common';
import { Command, CommandRunner } from 'nest-commander';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_CONFIG, type AppConfig } from '../config/config';

const BASE = 'https://api.brightdata.com/datasets/v3';
const NAMES: Record<string, string> = { gd_lvz8ah06191smkebj4: 'reddit_posts', gd_lk56epmy2i5g7lzu0k: 'youtube_videos', gd_lwxkxvnf1cynvib9co: 'x_posts', gd_lvzdpsdlw09j6t702: 'reddit_comments' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

@Command({ name: 'seed-download', arguments: '[dir]', description: '下载 Bright Data 全部 ready 快照作种子' })
export class SeedDownloadCommand extends CommandRunner {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig) { super(); }

  private async get(url: string): Promise<Response> {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${this.cfg.MEDO_BRIGHTDATA_TOKEN}` }, signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r;
  }

  async run([dir = 'data/seed']: string[]) {
    if (!this.cfg.MEDO_BRIGHTDATA_TOKEN) throw new Error('缺 MEDO_BRIGHTDATA_TOKEN');
    const snaps = ((await (await this.get(`${BASE}/snapshots?status=ready`)).json()) as any[]).filter((s) => (s.dataset_size ?? 0) > 0);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'snapshots_index.json'), JSON.stringify(snaps, null, 1));
    console.log(`ready non-empty snapshots: ${snaps.length}`);
    const stats: Record<string, number> = {};
    let i = 0;
    const worker = async () => {
      for (;;) {
        const s = snaps[i++];
        if (!s) return;
        const d = join(dir, NAMES[s.dataset_id] ?? s.dataset_id);
        mkdirSync(d, { recursive: true });
        const p = join(d, `${s.id}.json`);
        let st = 'skip';
        if (!existsSync(p)) {
          st = 'fail';
          for (let attempt = 0; attempt < 4; attempt++) {
            try {
              const body = await (await this.get(`${BASE}/snapshot/${s.id}?format=json`)).text();
              const rows = JSON.parse(body);
              if (!Array.isArray(rows)) { st = 'notready'; break; }
              writeFileSync(p + '.tmp', body); renameSync(p + '.tmp', p); st = 'ok'; break;
            } catch { await sleep(3000 * (attempt + 1)); }
          }
        }
        stats[st] = (stats[st] ?? 0) + 1;
        if (st === 'fail') console.log(`${s.id} fail`);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    console.log(JSON.stringify({ done: stats }));
  }
}
