// AI 打标：提示词版本化（prompts/enrich_vN.md），批量调 OpenAI 兼容接口，解析成 Label。
// 数字员工工作流走 /api/internal/{unlabeled,prompt,labels}；本地开发（公司网络）直接调 OneAPI（labelBatch）。
// DeepSeek 是推理模型：max_tokens 太小会返回空内容，每条给 ~220 token 预算。
import { Inject, Injectable } from '@nestjs/common';
import { BRAND_KEYS, DIRECTIONS, MODULES, PROMPT_VERSION, SENTIMENTS, SIGNAL_TYPES } from '@medo-radar/shared';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Row } from '../clickhouse/clickhouse.service';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { StoreService } from '../mentions/store.service';
import { label, type Label } from '../mentions/types';

export { PROMPT_VERSION };
// 规则预筛：正文和标题都不含任何品牌词 / 赛道词的记录不送模型，直接记一条 relevant=0 的规则标签。
export const RULE_MODEL = 'rule/no-term';
export const TERMS = ['medo', 'miaoda', '秒哒', 'lovable', 'bolt.new', 'boltnew', 'bolt new', 'v0.dev', 'v0.app', 'v0 ', 'replit', 'base44',
  'manus', 'emergent', 'vibe cod', 'vibecod', 'app builder', 'ai builder', 'no-code', 'nocode', 'no code', 'website builder',
  'generate an app', 'build an app', 'build apps', 'ai coding', 'cursor', 'claude code', 'codex', 'windsurf', 'copilot'];

export function termHit(row: Row): boolean {
  const blob = `${row.title ?? ''} ${row.text ?? ''} ${row.community ?? ''}`.toLowerCase();
  return TERMS.some((t) => blob.includes(t));
}

/** 拆成 [送模型的行, 直接写规则标签的 Label]。评论继承父帖相关性，changelog / 官号 / X 一律送模型。 */
export function rulePrefilter(rows: Row[], version = PROMPT_VERSION): [Row[], Label[]] {
  const keep: Row[] = [], rules: Label[] = [];
  for (const r of rows) {
    if ((r.platform === 'reddit' || r.platform === 'youtube') && !termHit(r)) {
      rules.push(label({ platform: String(r.platform), external_id: String(r.external_id), relevant: false, confidence: 1, brand: 'other', summary_zh: '规则：正文不含任何品牌或赛道词', model: RULE_MODEL, prompt_version: version }));
    } else keep.push(r);
  }
  return [keep, rules];
}

/** 把待打标记录压成模型输入：id + 平台 + 命中品牌词 + 互动量 + 正文（截断）。 */
export function packItems(rows: Row[], maxChars = 1200): string {
  return JSON.stringify(rows.map((r) => {
    let metrics: any = r.metrics ?? {};
    if (typeof metrics === 'string') { try { metrics = JSON.parse(metrics); } catch { metrics = {}; } }
    return {
      id: `${r.platform}:${r.external_id}`, platform: r.platform, kind: r.kind ?? '', hint_brand: r.brand_hint ?? '', community: r.community ?? '',
      engagement: Object.fromEntries(Object.entries(metrics).filter(([, v]) => v)), title: String(r.title ?? '').slice(0, 200), text: String(r.text ?? '').slice(0, maxChars),
    };
  }));
}

export function parseLabels(raw: string, rows: { platform: string; external_id: string }[], model: string, version = PROMPT_VERSION): Label[] {
  const m = /\[[\s\S]*\]/.exec(raw);
  if (!m) return [];
  let arr: any[];
  try { arr = JSON.parse(m[0]); } catch { return []; }
  if (!Array.isArray(arr)) return [];
  const byId = new Map(rows.map((r) => [`${r.platform}:${r.external_id}`, r]));
  const out: Label[] = [];
  for (const it of arr) {
    const r = byId.get(String(it?.id ?? ''));
    if (!r) continue;
    const brand = String(it.brand ?? '').toLowerCase();
    out.push(label({
      platform: r.platform, external_id: r.external_id, relevant: Boolean(it.relevant), confidence: Number(it.confidence ?? 0) || 0,
      brand: (BRAND_KEYS as readonly string[]).includes(brand) ? brand : 'other',
      sentiment: (SENTIMENTS as readonly string[]).includes(it.sentiment) ? it.sentiment : 'neutral',
      signal_type: (SIGNAL_TYPES as readonly string[]).includes(it.signal_type) ? it.signal_type : '',
      direction: (DIRECTIONS as readonly string[]).includes(it.direction) ? it.direction : 'neutral',
      impact: Math.trunc(Number(it.impact ?? 2)) || 2, module: (MODULES as readonly string[]).includes(it.module) ? it.module : '',
      summary_zh: String(it.summary_zh ?? '').slice(0, 120), pain_point: String(it.pain_point ?? '').slice(0, 120),
      has_comparison: Boolean(it.has_comparison), model, prompt_version: version,
    }));
  }
  return out;
}

@Injectable()
export class LabelingService {
  private readonly promptDir: string;
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig, private readonly store: StoreService) {
    this.promptDir = cfg.MEDO_RADAR_PROMPT_DIR || join(__dirname, '..', '..', 'prompts');
  }

  promptText(version = PROMPT_VERSION): string {
    if (!/^enrich_v\d+$/.test(version)) throw new Error('bad prompt version');
    const p = join(this.promptDir, `${version}.md`);
    if (!existsSync(p)) throw new Error('unknown prompt version');
    return readFileSync(p, 'utf8');
  }

  /** 取 limit 条需要模型判定的记录：先规则预筛，不含任何品牌 / 赛道词的直接写规则标签，最多 maxRounds 轮。 */
  async unlabeledForModel(limit = 40, promptVersion?: string, maxRounds = 8): Promise<Row[]> {
    const out: Row[] = [];
    for (let i = 0; i < maxRounds; i++) {
      const rows = await this.store.unlabeled(Math.max(limit * 4, 200), promptVersion);
      if (!rows.length) break;
      const [keep, rules] = rulePrefilter(rows);
      if (rules.length) await this.store.upsertLabels(rules);
      out.push(...keep);
      if (out.length >= limit || !rules.length) break;
    }
    return out.slice(0, limit);
  }

  /** 直接调 OpenAI 兼容接口（OneAPI）。主模型偶发超时 / 5xx，重试一次再兜底。 */
  async labelBatch(rows: Row[], model = 'DeepSeek-V4.1-Flash', fallback = 'auto-内部', version = PROMPT_VERSION): Promise<[Label[], Record<string, unknown>]> {
    if (!this.cfg.MEDO_ONEAPI_KEY) throw new Error('缺 MEDO_ONEAPI_KEY');
    const body: Record<string, unknown> = { model, temperature: 0.1, max_tokens: 220 * rows.length + 400,
      messages: [{ role: 'system', content: this.promptText(version) }, { role: 'user', content: packItems(rows) }] };
    let lastErr = '';
    for (const m of [model, model, fallback]) {
      body.model = m;
      let r: Response;
      try {
        r = await fetch(`${this.cfg.MEDO_RADAR_ONEAPI_ENDPOINT}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${this.cfg.MEDO_ONEAPI_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(240_000) });
      } catch (e) { lastErr = `${m}: ${(e as Error).message}`; continue; }
      if (!r.ok) { lastErr = `${m}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`; continue; }
      const d: any = await r.json();
      const content: string = d.choices?.[0]?.message?.content ?? '';
      const labels = parseLabels(content, rows as any, d.model ?? m, version);
      if (labels.length) return [labels, { ...d.usage, model: d.model ?? m }];
      lastErr = `${m}: 无法解析输出 ${JSON.stringify(content.slice(0, 120))}`;
    }
    return [[], { error: lastErr }];
  }
}
