// 经验条目（Lesson）的类型与纯逻辑：按量触发检测、底线规则拦截、按结构化字段精确检索与排序、同批前缀分组。
// 设计原则（PRD「人工标注与自进化」「经验条目」）：
// - 不用向量检索（多语言证据 vs 中文经验跨语言召回差），也不让模型挑（不可复现、多花调用）。
// - 只能用判定前已经知道的字段筛：初判不能按 user_type 筛，复核才能按初判出的 user_type / org_type 筛。
// - 至少 2 个不同标注人且同一范围新增达到 5 条标注才触发候选整理；单人标注只产出「提示」，不生成生效候选。
import type { Annotation } from '@medo-radar/shared';
import { INVALID_NOT_NEGATIVE } from '@medo-radar/shared';
import { normalizeForPrefilter } from '../labeling/prefilter-v2';

export const LESSON_PROMPTS = ['enrich', 'lead_judge', 'lead_recheck', 'cards', 'suggest'] as const;
export type LessonPrompt = (typeof LESSON_PROMPTS)[number];
export const LESSON_STATUSES = ['pending', 'active', 'retired'] as const;
export type LessonStatus = (typeof LESSON_STATUSES)[number];

/** 同一适用范围触发整理的最小新增标注数与最小独立标注人数。 */
export const LESSON_TRIGGER_MIN_ANNOTATIONS = 5;
export const LESSON_TRIGGER_MIN_ANNOTATORS = 2;
/** 单次注入提示词的最大经验条数。 */
export const LESSON_TOP_K = 8;

/** 经验条目的适用范围；未填的维度表示该维度不限（通配）。 */
export type LessonScope = {
  track?: string;
  source_id?: string;
  source_type?: string;
  platform?: string;
  language?: string;
  market?: string;
  /** 仅复核阶段（lead_recheck）允许作为筛选条件 */
  user_type?: string;
  org_type?: string;
};

export type Lesson = {
  lesson_id: string;
  prompt: LessonPrompt;
  scope: LessonScope;
  /** 多语言触发词：命中待判定原文时把排序提前 */
  triggers: string[];
  body: string;
  /** 支撑这条经验的标注唯一键（target_type|target_id|field|created_at） */
  annotation_keys: string[];
  /** 支撑标注涉及的独立标注人数 */
  annotator_count: number;
  status: LessonStatus;
  used_count: number;
  approved_at: string;
  approved_by: string;
  created_at: string;
  updated_at: string;
  note?: string;
};

/** 标注的稳定唯一键（annotations 是只追加 MergeTree，四元组是排序键）。 */
export const annotationKey = (a: Pick<Annotation, 'target_type' | 'target_id' | 'field' | 'created_at'>): string =>
  `${a.target_type}|${a.target_id}|${a.field}|${a.created_at}`;

/** 把某条标注归到它影响的提示词。 */
export function promptForAnnotation(a: Pick<Annotation, 'target_type' | 'field' | 'model_tier'>): LessonPrompt | null {
  if (a.target_type === 'mention') return 'enrich';
  if (a.target_type === 'card') return 'cards';
  if (a.target_type === 'suggestion' || a.target_type === 'capability_diff') return 'suggest';
  if (a.target_type === 'lead' || a.target_type === 'evidence') {
    return a.model_tier === 'heavy' ? 'lead_recheck' : 'lead_judge';
  }
  return null;
}

/** 该条标注是否算有效纠错/学习信号（排除「时机不合适」「无法建联」以及模型与人工值一致且无备注的记录）。 */
export function isLearnableAnnotation(a: Pick<Annotation, 'field' | 'model_value' | 'human_value' | 'note'>): boolean {
  if (a.field === 'invalid_reason' && (INVALID_NOT_NEGATIVE as readonly string[]).includes(a.human_value)) {
    return false;
  }
  if (a.model_value === a.human_value && !a.note.trim()) return false;
  return true;
}

export type TriggerBucket = {
  key: string;
  prompt: LessonPrompt;
  scope: LessonScope;
  annotations: Annotation[];
  annotators: string[];
  /** ready：≥5 条且 ≥2 人，进重活整理；single_person_hint：≥5 条但只有 1 人，仅在收件箱提示，不出生效候选 */
  kind: 'ready' | 'single_person_hint';
};

/**
 * 找出已经攒够触发阈值的新标注桶（按 prompt + track + source_id 分组）。
 * processedKeys 是已经被整理消费过（写进候选或已有经验）的 annotationKey 集合。
 */
export function findTriggerBuckets(
  annotations: readonly Annotation[],
  processedKeys: ReadonlySet<string>,
  opts: { minCount?: number; minAnnotators?: number } = {},
): TriggerBucket[] {
  const minCount = opts.minCount ?? LESSON_TRIGGER_MIN_ANNOTATIONS;
  const minAnnotators = opts.minAnnotators ?? LESSON_TRIGGER_MIN_ANNOTATORS;
  const groups = new Map<string, { prompt: LessonPrompt; scope: LessonScope; annotations: Annotation[]; annotators: Set<string> }>();

  for (const a of annotations) {
    if (processedKeys.has(annotationKey(a))) continue;
    if (!isLearnableAnnotation(a)) continue;
    const prompt = promptForAnnotation(a);
    if (!prompt) continue;
    const scope: LessonScope = {};
    if (a.track) scope.track = a.track;
    if (a.source_id) scope.source_id = a.source_id;
    const key = `${prompt}|${scope.track ?? '*'}|${scope.source_id ?? '*'}`;
    let g = groups.get(key);
    if (!g) {
      g = { prompt, scope, annotations: [], annotators: new Set() };
      groups.set(key, g);
    }
    g.annotations.push(a);
    if (a.annotator_email) g.annotators.add(a.annotator_email.toLowerCase());
  }

  const out: TriggerBucket[] = [];
  for (const [key, g] of groups) {
    if (g.annotations.length < minCount) continue;
    const annotators = [...g.annotators].sort();
    out.push({
      key,
      prompt: g.prompt,
      scope: g.scope,
      annotations: g.annotations.sort((x, y) => x.created_at.localeCompare(y.created_at)),
      annotators,
      kind: annotators.length >= minAnnotators ? 'ready' : 'single_person_hint',
    });
  }
  return out.sort((a, b) => b.annotations.length - a.annotations.length || a.key.localeCompare(b.key));
}

/** 底线规则拦截：如果候选经验正文试图放宽底线规则，拒绝入收件箱。 */
const FLOOR_VIOLATIONS: { pattern: RegExp; reason: string }[] = [
  { pattern: /(没有链接|无链接|省略链接|编造链接).{0,10}(也可|允许|照样|可以进报|入报)/u, reason: '不得放宽「无可靠链接不入报」底线规则' },
  { pattern: /(仅凭|单凭|只看).{0,12}(linkedin|领英|个人资料|社媒主页).{0,10}(判高|高意向)/iu, reason: '不得放宽「个人资料/主页不能判高意向」底线规则' },
  { pattern: /(采集|抓取|收集|保留).{0,10}(个人邮箱|私人邮箱|手机号|电话号码|微信号|whatsapp\s*私号)/iu, reason: '不得采集私人联系方式' },
  { pattern: /(自动发送|自动私信|自动拉群|代发消息)/u, reason: '不得自动发消息或拉群' },
  { pattern: /(覆盖|改写|清除).{0,8}(人工改判|人工锁定|人工标注)/u, reason: '不得覆盖人工永久锁定字段' },
  { pattern: /(推广帖|软广|通稿|官网宣传).{0,10}(算作?|当作?|计入).{0,8}(独立)?用户(正)?反馈/u, reason: '不得把宣传或推广帖算作独立用户反馈' },
  { pattern: /(未观察到|查不到).{0,10}(直接)?(写成|判为|标为).{0,6}(不支持|没有该能力|落后)/u, reason: '公开资料未观察到的能力不得写成「不支持」或「没有」' },
];

export function checkLessonFloor(body: string): string | null {
  const clean = String(body ?? '').trim();
  if (clean.length < 6) return '经验正文过短';
  if (clean.length > 300) return '经验正文超过 300 字';
  for (const r of FLOOR_VIOLATIONS) {
    if (r.pattern.test(clean)) return r.reason;
  }
  return null;
}

/** 检索查询上下文：调用方只填当前阶段「判定前已知」的字段。 */
export type LessonQuery = {
  prompt: LessonPrompt;
  track?: string;
  source_id?: string;
  source_type?: string;
  platform?: string;
  language?: string;
  market?: string;
  /** 仅 prompt === 'lead_recheck' 时生效，初判阶段（lead_judge）会自动忽略以防循环依赖 */
  user_type?: string;
  org_type?: string;
  /** 待判定原文（可选），命中 triggers 时把该经验排序提前 */
  text?: string;
};

/** 计算适用范围的具体度分值：指定信源 > 指定信源类型/平台 > 指定赛道 > 语言/市场 > 全局。 */
export function scopeSpecificity(scope: LessonScope, allowPostJudge: boolean): number {
  let score = 0;
  if (scope.source_id) score += 100;
  if (scope.source_type) score += 50;
  if (scope.platform) score += 40;
  if (scope.track) score += 20;
  if (scope.market) score += 15;
  if (scope.language) score += 10;
  if (allowPostJudge && scope.user_type) score += 12;
  if (allowPostJudge && scope.org_type) score += 12;
  return score;
}

const dimMatch = (required: string | undefined, actual: string | undefined): boolean => {
  if (!required) return true;
  if (!actual) return false;
  return required.toLowerCase() === actual.toLowerCase();
};

function hasTriggerHit(normText: string, triggers: readonly string[]): boolean {
  if (!normText || !triggers.length) return false;
  return triggers.some((t) => {
    const nt = normalizeForPrefilter(t).trim();
    return nt.length >= 2 && normText.includes(nt);
  });
}

/**
 * 确定性检索经验条目：只取 status='active' 且 annotator_count >= 2 且匹配 prompt 和已知范围字段的条目。
 * 排序：1) 命中原文触发词优先 2) 范围具体度高优先 3) 支撑标注数多优先 4) 独立人数多优先 5) 批准时间新优先。
 */
export function selectLessons(lessons: readonly Lesson[], query: LessonQuery, limit = LESSON_TOP_K): Lesson[] {
  const allowPostJudge = query.prompt === 'lead_recheck';
  const normText = query.text ? normalizeForPrefilter(query.text) : '';
  const matched: { lesson: Lesson; triggerHit: number; spec: number }[] = [];

  for (const l of lessons) {
    if (l.status !== 'active') continue;
    if (l.prompt !== query.prompt) continue;
    if (l.annotator_count < LESSON_TRIGGER_MIN_ANNOTATORS) continue;
    const sc = l.scope;
    if (!dimMatch(sc.source_id, query.source_id)) continue;
    if (!dimMatch(sc.source_type, query.source_type)) continue;
    if (!dimMatch(sc.platform, query.platform)) continue;
    if (!dimMatch(sc.track, query.track)) continue;
    if (!dimMatch(sc.language, query.language)) continue;
    if (!dimMatch(sc.market, query.market)) continue;
    if (allowPostJudge) {
      if (!dimMatch(sc.user_type, query.user_type)) continue;
      if (!dimMatch(sc.org_type, query.org_type)) continue;
    } else if (sc.user_type || sc.org_type) {
      // 初判阶段不认识 user_type / org_type，跳过限定了这两个字段的经验
      continue;
    }
    matched.push({
      lesson: l,
      triggerHit: hasTriggerHit(normText, l.triggers) ? 1 : 0,
      spec: scopeSpecificity(sc, allowPostJudge),
    });
  }

  matched.sort((a, b) =>
    b.triggerHit - a.triggerHit ||
    b.spec - a.spec ||
    b.lesson.annotation_keys.length - a.lesson.annotation_keys.length ||
    b.lesson.annotator_count - a.lesson.annotator_count ||
    b.lesson.approved_at.localeCompare(a.lesson.approved_at) ||
    a.lesson.lesson_id.localeCompare(b.lesson.lesson_id),
  );
  return matched.slice(0, Math.max(0, limit)).map((x) => x.lesson);
}

/** 把选出的经验条目格式化为追加在系统提示词之后的固定段落；为空返回空串。 */
export function formatLessonsSection(lessons: readonly Lesson[], strategyVersion: number): string {
  if (!lessons.length) return '';
  const lines = lessons.map((l, i) => `${i + 1}. [${l.lesson_id}] ${l.body}`);
  return `\n\n## 已批准的历史判定经验（策略 v${strategyVersion}，优先遵守；与底线规则冲突时以底线规则为准）\n${lines.join('\n')}`;
}

/**
 * 分批聚类：把同一 source_id + track 的待判定条目尽量聚进同一批，
 * 以便整批共享完全相同的系统提示词经验前缀，提升上游网关缓存命中率。
 */
export function batchByLessonPrefix<T extends { source_id?: string; track?: string }>(items: readonly T[], batchSize: number): T[][] {
  const size = Math.max(1, Math.trunc(batchSize));
  const groups = new Map<string, T[]>();
  for (const it of items) {
    const key = `${it.source_id ?? ''}\0${it.track ?? ''}`;
    let g = groups.get(key);
    if (!g) { g = []; groups.set(key, g); }
    g.push(it);
  }
  const keys = [...groups.keys()].sort();
  const batches: T[][] = [];
  for (const k of keys) {
    const list = groups.get(k)!;
    for (let i = 0; i < list.length; i += size) batches.push(list.slice(i, i + size));
  }
  return batches;
}

/** 策略补丁应用：把整理产出的 add / update / retire 合并进现有 lessons 数组，返回新数组（不原地修改）。 */
export type LessonOp =
  | { op: 'add'; lesson_id: string; prompt: LessonPrompt; scope: LessonScope; body: string; triggers: string[]; annotation_keys: string[]; annotator_count: number; note?: string }
  | { op: 'update'; lesson_id: string; body: string; triggers: string[]; annotation_keys: string[]; annotator_count: number; note?: string }
  | { op: 'retire'; lesson_id: string; reason: string };

export function applyLessonOps(existing: readonly Lesson[], ops: readonly LessonOp[], actor: string, nowIso: string): Lesson[] {
  const byId = new Map(existing.map((l) => [l.lesson_id, { ...l, triggers: [...l.triggers], annotation_keys: [...l.annotation_keys], scope: { ...l.scope } }]));
  for (const o of ops) {
    if (o.op === 'add') {
      byId.set(o.lesson_id, {
        lesson_id: o.lesson_id,
        prompt: o.prompt,
        scope: { ...o.scope },
        triggers: [...new Set(o.triggers.map((t) => t.trim()).filter(Boolean))].slice(0, 10),
        body: o.body.trim(),
        annotation_keys: [...new Set(o.annotation_keys)],
        annotator_count: o.annotator_count,
        status: 'active',
        used_count: 0,
        approved_at: nowIso,
        approved_by: actor,
        created_at: nowIso,
        updated_at: nowIso,
        note: o.note,
      });
    } else if (o.op === 'update') {
      const cur = byId.get(o.lesson_id);
      if (!cur) continue;
      cur.body = o.body.trim();
      cur.triggers = [...new Set(o.triggers.map((t) => t.trim()).filter(Boolean))].slice(0, 10);
      cur.annotation_keys = [...new Set([...cur.annotation_keys, ...o.annotation_keys])];
      cur.annotator_count = Math.max(cur.annotator_count, o.annotator_count);
      cur.status = 'active';
      cur.approved_at = nowIso;
      cur.approved_by = actor;
      cur.updated_at = nowIso;
      if (o.note) cur.note = o.note;
    } else if (o.op === 'retire') {
      const cur = byId.get(o.lesson_id);
      if (!cur) continue;
      cur.status = 'retired';
      cur.updated_at = nowIso;
      cur.note = o.reason;
    }
  }
  return [...byId.values()];
}
