// 经验条目整理服务：检测新标注是否攒够阈值 → 调重活档提炼候选 → 过底线规则与多人约束 →
// （若提供回放器）在排除依据样本的历史标注集上回放 → 写待审批候选，绝不绕过审批自动生效。
import { Injectable } from '@nestjs/common';
import type { Annotation } from '@medo-radar/shared';
import { z } from 'zod';
import { newRunId } from '../common/util';
import { EFFORT_MID, type LlmApi } from '../llm/llm.service';
import {
  LESSON_TRIGGER_MIN_ANNOTATORS, annotationKey, applyLessonOps, checkLessonFloor, findTriggerBuckets,
  type Lesson, type LessonOp, type LessonScope, type TriggerBucket,
} from './lessons.rules';

const RawOpSchema = z.object({
  op: z.enum(['add', 'update', 'retire']),
  lesson_id: z.string().catch(''),
  body: z.string().catch(''),
  triggers: z.array(z.string()).catch([]),
  evidence_annotation_keys: z.array(z.string()).catch([]),
  reason: z.string().catch(''),
});

export const DistillOutputSchema = z.object({
  summary: z.string().catch(''),
  ops: z.array(RawOpSchema).catch([]),
});

export type ReplayVerdict = {
  /** 回放用的样本数（已排除支撑本候选的标注） */
  sample_size: number;
  baseline_accuracy: number;
  candidate_accuracy: number;
  /** 准确率不下降（candidate >= baseline），或暂无额外可回放历史样本时允许提交并注明 sample_size=0 */
  passed: boolean;
  note?: string;
};

/** 回放器接口：由接线层接进具体提示词的历史标注评估；candidateLessons 是假设本候选批准后的完整列表。 */
export type LessonReplayer = (input: {
  bucket: TriggerBucket;
  candidateLessons: Lesson[];
  excludedKeys: ReadonlySet<string>;
}) => Promise<ReplayVerdict>;

export type LessonCandidate = {
  bucket_key: string;
  kind: 'proposal' | 'single_person_hint';
  title: string;
  reason: string;
  summary: string;
  ops: LessonOp[];
  rejected_ops: string[];
  consumed_keys: string[];
  replay?: ReplayVerdict;
  model: string;
};

/** 校验并归一化模型返回的单条整理操作，拒绝单人佐证、伪造标注引用和触碰底线规则的操作。 */
export function validateDistilledOps(
  rawOps: z.infer<typeof RawOpSchema>[],
  bucket: TriggerBucket,
  existing: readonly Lesson[],
): { valid: LessonOp[]; rejected: string[] } {
  const byKey = new Map(bucket.annotations.map((a) => [annotationKey(a), a]));
  const existingIds = new Set(existing.map((l) => l.lesson_id));
  const valid: LessonOp[] = [];
  const rejected: string[] = [];

  for (const r of rawOps) {
    if (r.op === 'retire') {
      if (!existingIds.has(r.lesson_id)) { rejected.push(`retire 找不到 ${r.lesson_id}`); continue; }
      const keys = r.evidence_annotation_keys.filter((k) => byKey.has(k));
      const people = new Set(keys.map((k) => byKey.get(k)!.annotator_email.toLowerCase()).filter(Boolean));
      if (people.size < LESSON_TRIGGER_MIN_ANNOTATORS) { rejected.push(`retire ${r.lesson_id} 独立标注人不足 ${LESSON_TRIGGER_MIN_ANNOTATORS} 人`); continue; }
      valid.push({ op: 'retire', lesson_id: r.lesson_id, reason: r.reason.trim() || '被新标注推翻' });
      continue;
    }
    const floorErr = checkLessonFloor(r.body);
    if (floorErr) { rejected.push(`${r.op} 被底线规则拦截：${floorErr}`); continue; }
    const keys = [...new Set(r.evidence_annotation_keys.filter((k) => byKey.has(k)))];
    const people = new Set(keys.map((k) => byKey.get(k)!.annotator_email.toLowerCase()).filter(Boolean));
    if (keys.length < 2 || people.size < LESSON_TRIGGER_MIN_ANNOTATORS) {
      rejected.push(`${r.op}「${r.body.slice(0, 24)}」佐证不足（需 ≥2 条且 ≥${LESSON_TRIGGER_MIN_ANNOTATORS} 人，实际 ${keys.length} 条 ${people.size} 人）`);
      continue;
    }
    if (r.op === 'update') {
      if (!existingIds.has(r.lesson_id)) { rejected.push(`update 找不到 ${r.lesson_id}`); continue; }
      valid.push({ op: 'update', lesson_id: r.lesson_id, body: r.body.trim(), triggers: r.triggers, annotation_keys: keys, annotator_count: people.size, note: r.reason.trim() });
    } else {
      const id = newRunId('lsn');
      valid.push({ op: 'add', lesson_id: id, prompt: bucket.prompt, scope: { ...bucket.scope }, body: r.body.trim(), triggers: r.triggers, annotation_keys: keys, annotator_count: people.size, note: r.reason.trim() });
    }
  }
  return { valid, rejected };
}

const scopeLabel = (s: LessonScope) => [s.track && `赛道=${s.track}`, s.source_id && `信源=${s.source_id}`].filter(Boolean).join(' / ') || '全局';

@Injectable()
export class LessonsService {
  /**
   * 扫描未消费标注，对达到阈值的桶生成待审批候选。
   * 纯依赖参数传入读写结果，便于独立测试以及接入 StrategyService.createProposal。
   */
  async distill(params: {
    annotations: readonly Annotation[];
    processedKeys: ReadonlySet<string>;
    existingLessons: readonly Lesson[];
    promptTemplate: string;
    llm: LlmApi;
    replayer?: LessonReplayer;
    nowIso?: string;
    minCount?: number;
    minAnnotators?: number;
  }): Promise<{ candidates: LessonCandidate[]; skipped_replay: { bucket_key: string; replay: ReplayVerdict }[] }> {
    const buckets = findTriggerBuckets(params.annotations, params.processedKeys, {
      minCount: params.minCount,
      minAnnotators: params.minAnnotators,
    });
    const candidates: LessonCandidate[] = [];
    const skipped_replay: { bucket_key: string; replay: ReplayVerdict }[] = [];
    const nowIso = params.nowIso ?? new Date().toISOString();

    for (const bucket of buckets) {
      const consumed = bucket.annotations.map(annotationKey);
      if (bucket.kind === 'single_person_hint') {
        candidates.push({
          bucket_key: bucket.key,
          kind: 'single_person_hint',
          title: `单人标注提示：${bucket.prompt}（${scopeLabel(bucket.scope)}）`,
          reason: `仅来自 ${bucket.annotators[0] || '1 人'} 的 ${bucket.annotations.length} 条标注，按规则需至少 ${params.minAnnotators ?? LESSON_TRIGGER_MIN_ANNOTATORS} 人确认才可生成生效经验`,
          summary: '',
          ops: [],
          rejected_ops: [],
          consumed_keys: [],
          model: '',
        });
        continue;
      }

      const relevantExisting = params.existingLessons.filter((l) => l.status === 'active' && l.prompt === bucket.prompt);
      const payload = {
        prompt: bucket.prompt,
        scope: bucket.scope,
        existing_lessons: relevantExisting.map((l) => ({ lesson_id: l.lesson_id, scope: l.scope, body: l.body, triggers: l.triggers })),
        annotations: bucket.annotations.map((a) => ({
          key: annotationKey(a),
          field: a.field,
          model_value: a.model_value,
          human_value: a.human_value,
          note: a.note.slice(0, 300),
          annotator: a.annotator_email,
          model_tier: a.model_tier,
          user_type: a.user_type,
        })),
      };

      const res = await params.llm.object(DistillOutputSchema, params.promptTemplate, JSON.stringify(payload), {
        task: 'lessons',
        tier: 'heavy',
        thinking: EFFORT_MID,
        maxOutputTokens: 8000,
      });

      const { valid, rejected } = validateDistilledOps(res.value.ops, bucket, params.existingLessons);
      if (!valid.length) continue;

      let replay: ReplayVerdict | undefined;
      if (params.replayer) {
        const excluded = new Set<string>();
        for (const o of valid) if (o.op !== 'retire') for (const k of o.annotation_keys) excluded.add(k);
        const candidateLessons = applyLessonOps(params.existingLessons, valid, 'replay', nowIso);
        replay = await params.replayer({ bucket, candidateLessons, excludedKeys: excluded });
        if (!replay.passed || (replay.sample_size > 0 && replay.candidate_accuracy < replay.baseline_accuracy)) {
          skipped_replay.push({ bucket_key: bucket.key, replay });
          continue;
        }
      }

      candidates.push({
        bucket_key: bucket.key,
        kind: 'proposal',
        title: `经验更新：${bucket.prompt}（${scopeLabel(bucket.scope)}，${valid.length} 条）`,
        reason: res.value.summary || `基于 ${bucket.annotations.length} 条标注（${bucket.annotators.length} 人）提炼`,
        summary: res.value.summary,
        ops: valid,
        rejected_ops: rejected,
        consumed_keys: consumed,
        replay,
        model: res.usage.model,
      });
    }

    return { candidates, skipped_replay };
  }
}
