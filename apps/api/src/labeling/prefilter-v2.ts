// 预筛增强（PRD「判定流水线与模型」第 2 步）：
// 1) 越南语去声调（NFD 去掉组合变音符号 + đ→d），避免用户不打声调时漏命中；泰语保持子串匹配。
// 2) 扩充需要规则预筛的平台：除原有 reddit / reddit_comment / feed / producthunt 外，加入整群拉回的 facebook_group / facebook_page / local_forum。
// 3) 1% 漏判抽检：按确定性哈希或给定随机数从被筛掉的内容里抽样送模型，事后按信源与语言统计漏判率。
import { createHash } from 'node:crypto';
import type { Row } from '../clickhouse/clickhouse.service';

/** 需要做关键词规则预筛的平台（不是按精准关键词搜回的，整版/整群/整源拉回）。 */
export const PREFILTER_V2_PLATFORMS = new Set([
  'reddit', 'reddit_comment', 'feed', 'producthunt',
  'facebook_group', 'facebook_page', 'local_forum',
]);

/** 不预筛的平台（本身按精准关键词或公司/产品定向抓回）。 */
export const NO_PREFILTER_PLATFORMS = new Set([
  'x', 'changelog', 'hn', 'linkedin', 'tiktok', 'youtube', 'g2', 'capterra', 'trustpilot', 'app_store', 'google_play', 'jobs', 'ads',
]);

/** 漏判抽检比例：默认 1% 的被筛掉记录照常送模型打标，用来监控规则预筛有没有错杀。 */
export const AUDIT_SAMPLE_RATE = 0.01;

/**
 * 文本归一化：小写 + 去掉越南语/拉丁变音符号（NFD 去 Combining Diacritical Marks）+ đ/Đ → d。
 * 保留中文、泰语、日韩文、数字和空格；泰语声调符号（U+0E31..U+0E4E）不做剥离，避免破坏泰语词义。
 */
export function normalizeForPrefilter(raw: string): string {
  const s = String(raw ?? '').toLowerCase();
  // 只对拉丁扩展区间做 NFD 去声调，避免动到泰语/日文假名等非拉丁组合字符
  let out = '';
  for (const ch of s) {
    if (ch === 'đ') { out += 'd'; continue; }
    const code = ch.charCodeAt(0);
    if (code >= 0x00c0 && code <= 0x1eff) {
      out += ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');
    } else {
      out += ch;
    }
  }
  return out;
}

const reEsc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const termReCache = new Map<string, RegExp>();

/** 单条词命中判断：纯 ASCII 字母数字词要求词首边界（dify 不命中 modify），其余（含空格、中文、泰语、多词短语）子串命中。 */
export function normalizedTermIn(normBlob: string, rawTerm: string): boolean {
  const term = normalizeForPrefilter(rawTerm).trim();
  if (!term) return false;
  if (!/^[a-z0-9]+$/.test(term)) return normBlob.includes(term);
  let re = termReCache.get(term);
  if (!re) {
    re = new RegExp(`(?<![a-z0-9])${reEsc(term)}`);
    termReCache.set(term, re);
  }
  return re.test(normBlob);
}

/** 整条记录是否命中词表（标题 + 正文 + 社区名）。 */
export function termHitV2(row: { title?: unknown; text?: unknown; community?: unknown }, terms: readonly string[]): boolean {
  const blob = normalizeForPrefilter(`${row.title ?? ''} ${row.text ?? ''} ${row.community ?? ''}`);
  return terms.some((t) => normalizedTermIn(blob, t));
}

/**
 * 确定性抽样判断（默认 1%）：同一条记录（platform:external_id）每次判定结果一致，方便测试和复现；
 * 也支持传入自定义的 [0,1) 随机源。
 */
export function shouldSampleDropped(key: string, rate = AUDIT_SAMPLE_RATE, rng?: () => number): boolean {
  if (!(rate > 0)) return false;
  if (rate >= 1) return true;
  if (rng) return rng() < rate;
  const h = createHash('sha1').update(`prefilter-audit:${key}`).digest().readUInt32BE(0);
  return h / 0x1_0000_0000 < rate;
}

export type PrefilterV2Decision = {
  /** 正常命中或豁免平台，照常送模型 */
  keep: Row[];
  /** 未命中词表，直接落规则标签 relevant=0 */
  dropped: Row[];
  /** 从未命中里按 1% 抽出来照常送模型做漏判监控的记录（入库标签里应记 sampled_audit=true 或特定标记） */
  auditSampled: Row[];
};

/**
 * 规则预筛 v2：返回 keep / dropped / auditSampled 三组。
 * 挂了具体产品（brand_hint 非空）或不在 PREFILTER_V2_PLATFORMS 里的平台一律放行。
 */
export function prefilterRowsV2(
  rows: readonly Row[],
  terms: readonly string[],
  opts: { sampleRate?: number; rng?: () => number } = {},
): PrefilterV2Decision {
  const rate = opts.sampleRate ?? AUDIT_SAMPLE_RATE;
  const keep: Row[] = [];
  const dropped: Row[] = [];
  const auditSampled: Row[] = [];
  for (const r of rows) {
    const platform = String(r.platform ?? '');
    const brandHint = String(r.brand_hint ?? '');
    const needCheck = PREFILTER_V2_PLATFORMS.has(platform) && !brandHint;
    if (!needCheck || termHitV2(r, terms)) {
      keep.push(r);
      continue;
    }
    const key = `${platform}:${String(r.external_id ?? '')}`;
    if (shouldSampleDropped(key, rate, opts.rng)) {
      auditSampled.push(r);
    } else {
      dropped.push(r);
    }
  }
  return { keep, dropped, auditSampled };
}

export type MissRateRow = {
  source_id: string;
  language: string;
  sampled: number;
  relevant: number;
  /** 漏判率 = 抽检中模型判为相关的比例（0–1），供信源效果页展示与复盘提加词 */
  miss_rate: number;
};

/** 汇总漏判抽检结果：按信源 × 语言分组计算漏判率，漏判率高的排在前面。 */
export function summarizeMissRates(
  samples: readonly { source_id: string; language: string; relevant: boolean }[],
): MissRateRow[] {
  const map = new Map<string, { source_id: string; language: string; sampled: number; relevant: number }>();
  for (const s of samples) {
    const key = `${s.source_id}\0${s.language || 'unknown'}`;
    let cur = map.get(key);
    if (!cur) { cur = { source_id: s.source_id, language: s.language || 'unknown', sampled: 0, relevant: 0 }; map.set(key, cur); }
    cur.sampled++;
    if (s.relevant) cur.relevant++;
  }
  return [...map.values()]
    .map((x) => ({ ...x, miss_rate: x.sampled ? Math.round((x.relevant / x.sampled) * 1000) / 1000 : 0 }))
    .sort((a, b) => b.miss_rate - a.miss_rate || b.sampled - a.sampled);
}
