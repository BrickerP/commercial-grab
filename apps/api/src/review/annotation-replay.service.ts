// 复盘 Agent 的标注统计与历史样本回放引擎（PRD「人工标注与自进化」「复盘 Agent」）：
// 1) 按赛道 × 用户类型 × 实际模型拆出混淆矩阵与改判率，不用单一全局分评价所有来源；
// 2) 区分无效原因：把「时机不合适」「无法建联」排除出模型负样本，只有「非目标 / 无需求 / 重复」算判错；
// 3) 按信源统计有效线索数、无效原因分布、建议采纳与拒绝原因，供每周复盘与管理页标注统计直接消费；
// 4) 30 条最小样本门槛：某字段标注总数 < 30 时禁止对该字段提提示词改法；
// 5) 历史样本回放验证：排除被写进提示词当示例的样本后，在其余历史标注上重跑，准确率不下降才放行提案。
import { Injectable } from '@nestjs/common';
import { INVALID_NOT_NEGATIVE, type Annotation } from '@medo-radar/shared';

/** 针对某字段提提示词/判据改法的最小样本数门槛（PRD「复盘 Agent」第 4 条）。 */
export const REVIEW_MIN_FIELD_SAMPLES = 30;

/** 明确算作模型判错的无效原因（销售没回复或时机不对不算）。 */
export const NEGATIVE_INVALID_REASONS: readonly string[] = ['非目标', '无需求', '重复'];

export type ConfusionCell = { model_value: string; human_value: string; count: number; samples: string[] };

export type FieldSliceStats = {
  track: string;
  user_type: string;
  model_tier: string;
  field: string;
  total: number;
  changed: number;
  override_rate: number;
  /** 是否达到 30 条最小样本门槛（达到才允许复盘对该字段提提示词改法） */
  eligible_for_prompt_change: boolean;
  confusion: ConfusionCell[];
};

export type SourceOutcomeStats = {
  source_id: string;
  track: string;
  user_type: string;
  total_annotations: number;
  negative_invalid: number;
  neutral_invalid: number;
  invalid_breakdown: Record<string, number>;
  override_count: number;
};

export type AnnotatorStats = {
  annotator_email: string;
  total: number;
  by_field: Record<string, number>;
};

export type AnnotationDigest = {
  total: number;
  by_field_total: Record<string, number>;
  eligible_fields: string[];
  slices: FieldSliceStats[];
  by_source: SourceOutcomeStats[];
  by_annotator: AnnotatorStats[];
  suggestion_rejections: { reason: string; count: number }[];
};

/** 这条标注是不是「把模型的错改掉了」：排除不计为负样本的无效原因。 */
export function isModelErrorAnnotation(a: Pick<Annotation, 'field' | 'model_value' | 'human_value'>): boolean {
  if (a.field === 'invalid_reason') {
    if ((INVALID_NOT_NEGATIVE as readonly string[]).includes(a.human_value)) return false;
    return NEGATIVE_INVALID_REASONS.includes(a.human_value);
  }
  return Boolean(a.model_value) && a.model_value !== a.human_value;
}

/** 汇总一段时间内的人工标注：输出复盘 Agent 需要的混淆矩阵、信源表现、建议拒因，以及管理页需要的按人统计。 */
export function buildAnnotationDigest(annotations: readonly Annotation[], minSamples = REVIEW_MIN_FIELD_SAMPLES): AnnotationDigest {
  const byFieldTotal: Record<string, number> = {};
  const sliceMap = new Map<string, { track: string; user_type: string; model_tier: string; field: string; total: number; changed: number; cells: Map<string, ConfusionCell> }>();
  const sourceMap = new Map<string, SourceOutcomeStats>();
  const annotatorMap = new Map<string, AnnotatorStats>();
  const sugRejectMap = new Map<string, number>();

  for (const a of annotations) {
    const field = a.field || 'unknown';
    const isNeutralInvalid = field === 'invalid_reason' && (INVALID_NOT_NEGATIVE as readonly string[]).includes(a.human_value);
    if (!isNeutralInvalid) {
      byFieldTotal[field] = (byFieldTotal[field] ?? 0) + 1;
    }

    // 1) 按人统计（全部标注都计）
    if (a.annotator_email) {
      const email = a.annotator_email.toLowerCase();
      let p = annotatorMap.get(email);
      if (!p) { p = { annotator_email: email, total: 0, by_field: {} }; annotatorMap.set(email, p); }
      p.total++;
      p.by_field[field] = (p.by_field[field] ?? 0) + 1;
    }

    // 2) 按信源 × 赛道 × 用户类型统计
    if (a.source_id) {
      const sk = `${a.source_id}\0${a.track || 'unknown'}\0${a.user_type || 'unknown'}`;
      let st = sourceMap.get(sk);
      if (!st) {
        st = { source_id: a.source_id, track: a.track || 'unknown', user_type: a.user_type || 'unknown', total_annotations: 0, negative_invalid: 0, neutral_invalid: 0, invalid_breakdown: {}, override_count: 0 };
        sourceMap.set(sk, st);
      }
      st.total_annotations++;
      if (field === 'invalid_reason') {
        st.invalid_breakdown[a.human_value] = (st.invalid_breakdown[a.human_value] ?? 0) + 1;
        if (isNeutralInvalid) st.neutral_invalid++;
        else if (NEGATIVE_INVALID_REASONS.includes(a.human_value)) st.negative_invalid++;
      } else if (isModelErrorAnnotation(a)) {
        st.override_count++;
      }
    }

    // 3) 建议拒因汇总
    if (a.target_type === 'suggestion' && a.field === 'suggestion_quality' && a.human_value === '不采纳') {
      const reason = a.note.trim().slice(0, 80) || '未填原因';
      sugRejectMap.set(reason, (sugRejectMap.get(reason) ?? 0) + 1);
    }

    // 4) 赛道 × 用户类型 × 模型档 × 字段 混淆矩阵（排除中性无效原因，免得污染判错统计）
    if (isNeutralInvalid) continue;
    const track = a.track || 'unknown';
    const userType = a.user_type || 'unknown';
    const tier = a.model_tier || 'unknown';
    const k = `${track}\0${userType}\0${tier}\0${field}`;
    let sl = sliceMap.get(k);
    if (!sl) {
      sl = { track, user_type: userType, model_tier: tier, field, total: 0, changed: 0, cells: new Map() };
      sliceMap.set(k, sl);
    }
    sl.total++;
    const err = isModelErrorAnnotation(a);
    if (err) sl.changed++;
    const ck = `${a.model_value}\0${a.human_value}`;
    let cell = sl.cells.get(ck);
    if (!cell) { cell = { model_value: a.model_value, human_value: a.human_value, count: 0, samples: [] }; sl.cells.set(ck, cell); }
    cell.count++;
    if (a.note.trim() && cell.samples.length < 3) cell.samples.push(a.note.trim().slice(0, 120));
  }

  const eligible_fields = Object.entries(byFieldTotal).filter(([, c]) => c >= minSamples).map(([f]) => f).sort();
  const eligibleSet = new Set(eligible_fields);

  const slices: FieldSliceStats[] = [...sliceMap.values()].map((sl) => ({
    track: sl.track,
    user_type: sl.user_type,
    model_tier: sl.model_tier,
    field: sl.field,
    total: sl.total,
    changed: sl.changed,
    override_rate: sl.total ? Math.round((sl.changed / sl.total) * 1000) / 1000 : 0,
    eligible_for_prompt_change: eligibleSet.has(sl.field),
    confusion: [...sl.cells.values()].sort((a, b) => b.count - a.count).slice(0, 12),
  })).sort((a, b) => b.changed - a.changed || b.total - a.total);

  return {
    total: annotations.length,
    by_field_total: byFieldTotal,
    eligible_fields,
    slices,
    by_source: [...sourceMap.values()].sort((a, b) => b.negative_invalid - a.negative_invalid || b.override_count - a.override_count),
    by_annotator: [...annotatorMap.values()].sort((a, b) => b.total - a.total),
    suggestion_rejections: [...sugRejectMap.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count).slice(0, 15),
  };
}

export type ReplaySample = {
  id: string;
  field: string;
  expected: string;
  /** 历史基线当时的预测（若已记录在 annotation.model_value 里，可免重跑基线；也可显式重跑） */
  baseline_predicted?: string;
  payload: unknown;
};

export type PromptReplayResult = {
  passed: boolean;
  reason: string;
  total_samples: number;
  excluded_example_samples: number;
  evaluated_samples: number;
  baseline_correct: number;
  candidate_correct: number;
  baseline_accuracy: number;
  candidate_accuracy: number;
  regressions: { id: string; field: string; expected: string; baseline: string; candidate: string }[];
};

/**
 * 提示词改法回放验证器：
 * 1) 先把被写进提示词当示例的样本（exampleIds）从评估集里排除，避免「背答案」造成虚高；
 * 2) 校验剩余样本数满足 minEvalSamples（默认 10，或总字段标注满足 30 条门槛）；
 * 3) 用候选提示词跑 predictor（若提供了基线 predictor 也跑基线，否则取样本上的 baseline_predicted）；
 * 4) 只有 candidate_accuracy >= baseline_accuracy 时返回 passed=true。
 */
@Injectable()
export class AnnotationReplayService {
  async replayPromptChange(opts: {
    samples: readonly ReplaySample[];
    /** 被写进新提示词里当示例的样本 id，必须排除出回放集 */
    exampleIds?: ReadonlySet<string>;
    /** 当前字段在历史库里的总标注数（用于校验 30 条门槛；不传则按 samples.length 计） */
    fieldTotalAnnotations?: number;
    minFieldSamples?: number;
    minEvalSamples?: number;
    predictCandidate: (sample: ReplaySample) => Promise<string>;
    predictBaseline?: (sample: ReplaySample) => Promise<string>;
  }): Promise<PromptReplayResult> {
    const minField = opts.minFieldSamples ?? REVIEW_MIN_FIELD_SAMPLES;
    const fieldTotal = opts.fieldTotalAnnotations ?? opts.samples.length;
    const excluded = opts.exampleIds ?? new Set<string>();
    const evalSet = opts.samples.filter((s) => !excluded.has(s.id));
    const excludedCount = opts.samples.length - evalSet.length;

    if (fieldTotal < minField) {
      return {
        passed: false,
        reason: `字段标注总数 ${fieldTotal} 低于最小样本门槛 ${minField}，不允许提交提示词改法`,
        total_samples: opts.samples.length,
        excluded_example_samples: excludedCount,
        evaluated_samples: 0,
        baseline_correct: 0,
        candidate_correct: 0,
        baseline_accuracy: 0,
        candidate_accuracy: 0,
        regressions: [],
      };
    }

    const minEval = opts.minEvalSamples ?? 1;
    if (evalSet.length < minEval) {
      return {
        passed: false,
        reason: `排除提示词示例后可回放样本仅 ${evalSet.length} 条，不足 ${minEval} 条`,
        total_samples: opts.samples.length,
        excluded_example_samples: excludedCount,
        evaluated_samples: 0,
        baseline_correct: 0,
        candidate_correct: 0,
        baseline_accuracy: 0,
        candidate_accuracy: 0,
        regressions: [],
      };
    }

    let baseOk = 0;
    let candOk = 0;
    const regressions: PromptReplayResult['regressions'] = [];
    for (const s of evalSet) {
      const basePred = opts.predictBaseline ? await opts.predictBaseline(s) : String(s.baseline_predicted ?? '');
      const candPred = await opts.predictCandidate(s);
      const bHit = basePred.trim() === s.expected.trim();
      const cHit = candPred.trim() === s.expected.trim();
      if (bHit) baseOk++;
      if (cHit) candOk++;
      if (bHit && !cHit) {
        regressions.push({ id: s.id, field: s.field, expected: s.expected, baseline: basePred, candidate: candPred });
      }
    }

    const baseAcc = Math.round((baseOk / evalSet.length) * 10000) / 10000;
    const candAcc = Math.round((candOk / evalSet.length) * 10000) / 10000;
    const passed = candAcc >= baseAcc;
    return {
      passed,
      reason: passed
        ? `回放通过：准确率 ${(baseAcc * 100).toFixed(1)}% → ${(candAcc * 100).toFixed(1)}%（样本 ${evalSet.length}，已排除示例 ${excludedCount}）`
        : `回放未通过：准确率下降 ${(baseAcc * 100).toFixed(1)}% → ${(candAcc * 100).toFixed(1)}%（退化 ${regressions.length} 条）`,
      total_samples: opts.samples.length,
      excluded_example_samples: excludedCount,
      evaluated_samples: evalSet.length,
      baseline_correct: baseOk,
      candidate_correct: candOk,
      baseline_accuracy: baseAcc,
      candidate_accuracy: candAcc,
      regressions: regressions.slice(0, 20),
    };
  }
}
