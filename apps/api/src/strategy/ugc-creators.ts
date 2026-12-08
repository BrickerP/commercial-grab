// 营销对标账号的出厂名单：从 ugc-creator-seeds.json 读一批，变成 marketing_ugc 数据集的 ugc_creator 信息源。
// 名单经人审过才往 JSON 里写；写入新一批时把 batch 改成新值（如 2026-12-creators-1），每个环境对每个 batch 只自动补一次，
// 之后人在策略中心停用或删掉的账号不会被加回来。batch 为空或名单为空时不补。
import { UGC_CREATOR_PLATFORMS, type Source } from '@medo-radar/shared';
import { z } from 'zod';
import file from './ugc-creator-seeds.json';   // 不和本文件同名：ts-node 按 .js、.json、.ts 的顺序找，同名的 JSON 会被当成这个模块

export const CreatorSeedSchema = z.object({
  batch: z.string().max(40).regex(/^$|^[a-z0-9][a-z0-9-]*$/),
  creators: z.array(z.object({
    platform: z.enum(UGC_CREATOR_PLATFORMS),
    handle: z.string().min(1).max(60).regex(/^@?[A-Za-z0-9_.-]+$/),
    // none 是接口里「没有分类」的保留值
    category: z.string().max(40).refine((v) => v !== 'none', '分类不能叫 none').default(''),
    note: z.string().max(200).default(''),
    // 审名单时已经拿到的资料：账号第一次建档就带上，之后由每天的采集刷新。平时互动量（基线）不收：审名单时的算法和系统口径不同，由第一轮采集按系统口径算
    display_name: z.string().max(80).optional(),
    followers: z.number().int().min(0).optional(),
  })).max(500),
});
export type CreatorSeed = z.infer<typeof CreatorSeedSchema>;

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const LABEL: Record<string, string> = { x: 'X', tiktok: 'TikTok', youtube: 'YouTube' };

/** 名单 → 信息源。同一平台同一 handle 只留第一条。 */
export function creatorSources(seed: CreatorSeed, addedAt = new Date().toISOString().slice(0, 10)): Source[] {
  const seen = new Set<string>();
  return seed.creators.flatMap((c) => {
    const handle = c.handle.replace(/^@/, '').toLowerCase();
    const key = `${c.platform}:${handle}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{
      id: `ugc_creator-${c.platform}-${slug(handle)}`, type: 'ugc_creator', name: `营销 · 对标 · ${LABEL[c.platform]} @${handle}`, enabled: true, dataset: 'marketing_ugc',
      params: { platform: c.platform, handle, origin: 'seed', ...(c.category ? { category: c.category } : {}),
        ...(c.display_name ? { display: c.display_name } : {}), ...(c.followers ? { followers: String(c.followers) } : {}) }, product: '', cap: 0, schedule: 'daily', note: c.note, added_by: 'system', added_at: addedAt,
    } satisfies Source];
  });
}

/** 出厂批次：JSON 写错直接抛（启动时就能发现，不会悄悄少补）。 */
export function creatorBatches(raw: unknown = file): { id: string; sources: Source[]; products: boolean }[] {
  const seed = CreatorSeedSchema.parse(raw);
  if (!seed.batch || !seed.creators.length) return [];
  return [{ id: seed.batch, sources: creatorSources(seed), products: false }];
}

export const UGC_CREATOR_BATCHES = creatorBatches();
