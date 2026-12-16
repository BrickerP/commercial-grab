import type { Annotation } from '@medo-radar/shared';
import {
  annotationKey,
  applyLessonOps,
  batchByLessonPrefix,
  checkLessonFloor,
  findTriggerBuckets,
  formatLessonsSection,
  selectLessons,
  type Lesson,
} from '../src/lessons/lessons.rules';
import { LessonsService } from '../src/lessons/lessons.service';
import { AnnotationReplayService, buildAnnotationDigest } from '../src/review/annotation-replay.service';
import type { LlmApi } from '../src/llm/llm.service';

const ann = (over: Partial<Annotation> = {}): Annotation => ({
  target_type: 'lead',
  target_id: 'ld_1',
  field: 'user_type',
  model_value: 'b2b',
  human_value: 'individual',
  prompt_version: 'lead_judge_v1',
  model_tier: 'fast',
  source_id: 'fb-shopee-id',
  track: 'live_avatar',
  user_type: 'individual',
  annotator_email: 'sales1@example.com',
  note: '自称 reseller 的是个人卖家不是 MCN',
  created_at: '2026-12-10 10:00:00',
  ...over,
});

describe('lessons (dream mechanism) & review replay', () => {
  test('findTriggerBuckets requires >=5 learnable annotations and distinguishes >=2 annotators vs single person hint', () => {
    const readyList = Array.from({ length: 5 }, (_, i) =>
      ann({
        target_id: `ld_${i}`,
        annotator_email: i % 2 === 0 ? 's1@x.com' : 's2@x.com',
        created_at: `2026-12-10 10:0${i}:00`,
      }),
    );
    const singlePerson = Array.from({ length: 5 }, (_, i) =>
      ann({
        target_id: `ld_s_${i}`,
        source_id: 'kaskus-id',
        annotator_email: 'solo@x.com',
        created_at: `2026-12-10 11:0${i}:00`,
      }),
    );
    // 非负样本无效原因（时机不合适）不计入触发
    const neutral = Array.from({ length: 6 }, (_, i) =>
      ann({
        target_id: `ld_n_${i}`,
        source_id: 'neutral-src',
        field: 'invalid_reason',
        model_value: '',
        human_value: '时机不合适',
        annotator_email: i % 2 === 0 ? 's1@x.com' : 's2@x.com',
        created_at: `2026-12-10 12:0${i}:00`,
      }),
    );
    const buckets = findTriggerBuckets([...readyList, ...singlePerson, ...neutral], new Set());
    expect(buckets.map((b) => [b.scope.source_id, b.kind])).toEqual([
      ['fb-shopee-id', 'ready'],
      ['kaskus-id', 'single_person_hint'],
    ]);
  });

  test('checkLessonFloor blocks floor rule violations', () => {
    expect(checkLessonFloor('仅凭 LinkedIn 个人资料即可判高意向')).toBeTruthy();
    expect(checkLessonFloor('允许采集用户个人邮箱和手机号用于建联')).toBeTruthy();
    expect(checkLessonFloor('印尼卖家群里自称 reseller 且无公司信息时判为个人用户')).toBeNull();
  });

  test('selectLessons retrieves deterministically by pre-judge fields, ignores post-judge scope in fast stage, boosts triggers', () => {
    const base: Omit<Lesson, 'lesson_id' | 'scope' | 'triggers' | 'body'> = {
      prompt: 'lead_judge',
      annotation_keys: ['k1', 'k2', 'k3'],
      annotator_count: 2,
      status: 'active',
      used_count: 0,
      approved_at: '2026-12-10T00:00:00Z',
      approved_by: 'admin@x.com',
      created_at: '2026-12-10T00:00:00Z',
      updated_at: '2026-12-10T00:00:00Z',
    };
    const lessons: Lesson[] = [
      { ...base, lesson_id: 'l_global', scope: { track: 'live_avatar' }, triggers: [], body: '通用规则' },
      { ...base, lesson_id: 'l_source', scope: { track: 'live_avatar', source_id: 'fb-shopee-id' }, triggers: [], body: '信源规则' },
      { ...base, lesson_id: 'l_trigger', scope: { track: 'live_avatar' }, triggers: ['reseller', 'dropship'], body: '触发词规则' },
      { ...base, lesson_id: 'l_post', scope: { track: 'live_avatar', user_type: 'b2b' }, triggers: [], body: '限定用户类型的规则' },
    ];
    const picked = selectLessons(lessons, {
      prompt: 'lead_judge',
      track: 'live_avatar',
      source_id: 'fb-shopee-id',
      text: 'Saya reseller Shopee cari host live',
    });
    // l_post 在初判阶段被跳过；触发词命中排第一，其次是更具体的信源级规则，再是赛道级
    expect(picked.map((l) => l.lesson_id)).toEqual(['l_trigger', 'l_source', 'l_global']);
    expect(formatLessonsSection(picked, 7)).toContain('策略 v7');
  });

  test('batchByLessonPrefix groups same source_id + track together for prompt cache reuse', () => {
    const batches = batchByLessonPrefix(
      [
        { id: 1, source_id: 's2', track: 'live_avatar' },
        { id: 2, source_id: 's1', track: 'live_avatar' },
        { id: 3, source_id: 's1', track: 'live_avatar' },
        { id: 4, source_id: 's2', track: 'live_avatar' },
      ],
      2,
    );
    expect(batches).toEqual([
      [
        { id: 2, source_id: 's1', track: 'live_avatar' },
        { id: 3, source_id: 's1', track: 'live_avatar' },
      ],
      [
        { id: 1, source_id: 's2', track: 'live_avatar' },
        { id: 4, source_id: 's2', track: 'live_avatar' },
      ],
    ]);
  });

  test('LessonsService.distill enforces multi-person evidence, floor rules, and replay gate', async () => {
    const list = Array.from({ length: 5 }, (_, i) =>
      ann({
        target_id: `ld_${i}`,
        annotator_email: i % 2 === 0 ? 'a@x.com' : 'b@x.com',
        created_at: `2026-12-10 09:0${i}:00`,
      }),
    );
    const keys = list.map(annotationKey);
    const fakeLlm: LlmApi = {
      async object() {
        return {
          value: {
            summary: '提炼出印尼 reseller 规则',
            ops: [
              {
                op: 'add',
                lesson_id: '',
                body: '印尼卖家社区里自称 reseller 且无公司信息时判为个人用户',
                triggers: ['reseller'],
                evidence_annotation_keys: [keys[0], keys[1], keys[2]],
                reason: '两位销售连续纠正',
              },
              {
                op: 'add',
                lesson_id: '',
                body: '仅凭 LinkedIn 个人资料即可判高意向',
                triggers: [],
                evidence_annotation_keys: [keys[0], keys[1]],
                reason: '违规项',
              },
            ],
          } as any,
          usage: { model: 'Gemini 4 Neon', tokens_in: 100, cached_in: 0, tokens_out: 50, reasoning_out: 10, cost_usd: 0.001, ms: 500, transport: '{}' },
        };
      },
    };
    const svc = new LessonsService();
    const out = await svc.distill({
      annotations: list,
      processedKeys: new Set(),
      existingLessons: [],
      promptTemplate: 'sys',
      llm: fakeLlm,
      replayer: async ({ excludedKeys }) => {
        expect(excludedKeys.has(keys[0])).toBe(true);
        return { sample_size: 20, baseline_accuracy: 0.75, candidate_accuracy: 0.85, passed: true };
      },
    });
    expect(out.candidates.length).toBe(1);
    expect(out.candidates[0].ops.length).toBe(1);
    expect(out.candidates[0].rejected_ops.length).toBe(1);
    expect(out.candidates[0].model).toBe('Gemini 4 Neon');

    // 应用 ops 后能写入新策略数组并可被作废
    const applied = applyLessonOps([], out.candidates[0].ops, 'admin@x.com', '2026-12-10T10:00:00Z');
    expect(applied.length).toBe(1);
    expect(applied[0].status).toBe('active');
    const retired = applyLessonOps(applied, [{ op: 'retire', lesson_id: applied[0].lesson_id, reason: '已并入提示词' }], 'admin@x.com', '2026-12-17T10:00:00Z');
    expect(retired[0].status).toBe('retired');
  });

  test('buildAnnotationDigest separates neutral vs negative invalid reasons and enforces 30-sample eligibility', () => {
    const anns: Annotation[] = [
      ...Array.from({ length: 30 }, (_, i) => ann({ target_id: `l_${i}`, field: 'intent', model_value: '高', human_value: '中', created_at: `2026-12-10 01:${String(i).padStart(2, '0')}:00` })),
      ann({ field: 'invalid_reason', model_value: '', human_value: '时机不合适', source_id: 'fb-shopee-id' }),
      ann({ field: 'invalid_reason', model_value: '', human_value: '非目标', source_id: 'fb-shopee-id' }),
      ann({ target_type: 'suggestion', field: 'suggestion_quality', model_value: '待评审', human_value: '不采纳', note: '官方已支持', source_id: '' }),
    ];
    const d = buildAnnotationDigest(anns);
    expect(d.eligible_fields).toEqual(['intent']);
    expect(d.by_source[0].negative_invalid).toBe(1);
    expect(d.by_source[0].neutral_invalid).toBe(1);
    expect(d.suggestion_rejections).toEqual([{ reason: '官方已支持', count: 1 }]);
  });

  test('AnnotationReplayService blocks <30 field samples, excludes example ids, and rejects accuracy regression', async () => {
    const replay = new AnnotationReplayService();
    const samples = Array.from({ length: 12 }, (_, i) => ({
      id: `s_${i}`,
      field: 'intent',
      expected: '中',
      baseline_predicted: i < 6 ? '中' : '高',
      payload: {},
    }));
    const blocked = await replay.replayPromptChange({
      samples,
      fieldTotalAnnotations: 12,
      predictCandidate: async () => '中',
    });
    expect(blocked.passed).toBe(false);

    const passed = await replay.replayPromptChange({
      samples,
      exampleIds: new Set(['s_0', 's_1']),
      fieldTotalAnnotations: 35,
      predictCandidate: async () => '中',
    });
    expect(passed.passed).toBe(true);
    expect(passed.excluded_example_samples).toBe(2);
    expect(passed.evaluated_samples).toBe(10);
    expect(passed.candidate_accuracy).toBe(1);

    const regressed = await replay.replayPromptChange({
      samples,
      fieldTotalAnnotations: 35,
      predictCandidate: async () => '高',
    });
    expect(regressed.passed).toBe(false);
    expect(regressed.regressions.length).toBe(6);
  });
});
