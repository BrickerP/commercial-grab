// 调度的纯函数：哪个时刻该跑、错过了怎么补跑；备份保留期；简报的清理与数字员工接口的放行规则。全部不连库。
import { BRIEF_SECTIONS, INTERNAL_TASK_KINDS, RunTaskSchema, TASK_DATASET, TASK_KINDS } from '@medo-radar/shared';
import { sanitizeMarkdownLinks } from '../src/weekly/sanitize';
import { digestReadAllowed } from '../src/digest/brief.controller';
import { BRIEF_HIGHLIGHTS_MAX, briefWindow, cleanBrief, renderBriefMarkdown, type BriefCandidate, type BriefInput } from '../src/digest/digest.service';
import { expiredBackups } from '../src/tasks/backup.service';
import { INTERRUPTED_ERROR, bjDate, bjDayStart, type TaskRun } from '../src/tasks/schedule';
import { PIPELINES_V2, duePipelinesV2, lastSlotV2, needsRunV2, pipelineV2Spec } from '../src/tasks/schedule-v2';
import { describePipelinesV2 } from '../src/tasks/scheduler.service';

/** 北京时间的时刻。2026-12-14 是周一。 */
const bj = (s: string) => new Date(`${s.replace(' ', 'T')}:00+08:00`);
const run = (kind: string, started: string, status = 'done', error = ''): TaskRun => ({ run_id: `${kind}-${started}`, kind, status, error, started_at: bj(started) });
const idle = () => false;

describe('时刻表', () => {
  test('北京日期与当天零点按 UTC+8 算，跨 UTC 零点不出错', () => {
    expect(bjDate(new Date('2026-12-13T16:00:00Z'))).toBe('2026-12-14');
    expect(bjDate(new Date('2026-12-13T15:59:59Z'))).toBe('2026-12-13');
    expect(bjDayStart(bj('2026-12-14 07:30')).toISOString()).toBe('2026-12-13T16:00:00.000Z');
    expect(describePipelinesV2()).toBe('daily 00:00 / community 01:00 07:00 13:00 19:00 / backup 03:00 / digest 09:00 / weekly 周一 09:00 / review 周日 22:00');
  });

  test('定时任务有同一份运行与记账定义，历史名称不再入队', () => {
    expect(Object.keys(TASK_DATASET).sort()).toEqual([...TASK_KINDS, ...INTERNAL_TASK_KINDS].sort());
    for (const row of PIPELINES_V2) expect(RunTaskSchema.safeParse({ kind: row.kind }).success).toBe(true);
    // 历史名称，以及只由各自接口排队的内部任务，都不能从手动运行提交
    for (const kind of ['pipe_morning', 'weekly_digest', 'collect_hourly', 'lead_judge', ...INTERNAL_TASK_KINDS]) {
      expect(RunTaskSchema.safeParse({ kind }).success).toBe(false);
    }
  });

  test('当天最近的可执行时段按各自的日期和时间判断', () => {
    const community = pipelineV2Spec('community');
    expect(lastSlotV2(community, bj('2026-12-14 00:30'))).toBeNull();
    expect(lastSlotV2(community, bj('2026-12-14 01:00'))).toEqual(bj('2026-12-14 01:00'));
    expect(lastSlotV2(community, bj('2026-12-14 12:59'))).toEqual(bj('2026-12-14 07:00'));
    expect(lastSlotV2(community, bj('2026-12-14 23:59'))).toEqual(bj('2026-12-14 19:00'));
    expect(lastSlotV2(pipelineV2Spec('daily'), bj('2026-12-14 00:00'))).toEqual(bj('2026-12-14 00:00'));
    expect(lastSlotV2(pipelineV2Spec('weekly'), bj('2026-12-14 09:00'))).toEqual(bj('2026-12-14 09:00'));
    expect(lastSlotV2(pipelineV2Spec('weekly'), bj('2026-12-15 09:00'))).toBeNull();   // 周二
    expect(lastSlotV2(pipelineV2Spec('review'), bj('2026-12-13 21:59'))).toBeNull();
    expect(lastSlotV2(pipelineV2Spec('review'), bj('2026-12-13 22:10'))).toEqual(bj('2026-12-13 22:00'));
    expect(lastSlotV2(pipelineV2Spec('review'), bj('2026-12-14 22:00'))).toBeNull();
  });
});

describe('补跑', () => {
  test('到点后没有记录就跑；最近时刻之后有正在跑或跑完的记录就不跑；更早的记录不算', () => {
    const digest = pipelineV2Spec('digest');
    expect(needsRunV2(digest, bj('2026-12-14 08:59'), [])).toBe(false);
    expect(needsRunV2(digest, bj('2026-12-14 09:00'), [])).toBe(true);
    expect(needsRunV2(digest, bj('2026-12-14 15:00'), [run('pipe_digest', '2026-12-14 09:00', 'running')])).toBe(false);
    expect(needsRunV2(digest, bj('2026-12-14 15:00'), [run('pipe_digest', '2026-12-14 09:01')])).toBe(false);
    // 前一天的记录不算今天跑过；别的流水线的记录也不算
    expect(needsRunV2(digest, bj('2026-12-14 15:00'), [run('pipe_digest', '2026-12-13 09:00'), run('pipe_morning', '2026-12-14 09:30')])).toBe(true);
  });

  test('社区轮次只补最近一轮：07:00 那轮没跑、现在 12:00，只跑一次；13:00 后看的是 13:00 那轮', () => {
    const community = pipelineV2Spec('community');
    const runs = [run('pipe_community', '2026-12-14 01:00')];
    expect(needsRunV2(community, bj('2026-12-14 12:00'), runs)).toBe(true);
    const after = [...runs, run('pipe_community', '2026-12-14 12:00')];
    expect(needsRunV2(community, bj('2026-12-14 12:30'), after)).toBe(false);
    expect(needsRunV2(community, bj('2026-12-14 13:00'), after)).toBe(true);
  });

  test('只补当天：昨天 19:00 那轮没跑，今天 00:30 不补社区（今天的第一轮 01:00 还没到）', () => {
    expect(needsRunV2(pipelineV2Spec('community'), bj('2026-12-14 00:30'), [])).toBe(false);
    expect(needsRunV2(pipelineV2Spec('daily'), bj('2026-12-14 00:30'), [])).toBe(true);
  });

  test('日报失败 15 分钟后可补跑，重启打断的立刻重跑，备份失败当天不重跑', () => {
    const digest = pipelineV2Spec('digest');
    const failed = [run('pipe_digest', '2026-12-14 09:00', 'failed', 'Error: 重活模型断开')];
    expect(needsRunV2(digest, new Date(bj('2026-12-14 09:00').getTime() + 15 * 60_000 - 1), failed)).toBe(false);
    expect(needsRunV2(digest, new Date(bj('2026-12-14 09:00').getTime() + 15 * 60_000), failed)).toBe(true);
    expect(needsRunV2(digest, bj('2026-12-14 09:05'), [run('pipe_digest', '2026-12-14 09:00', 'failed', INTERRUPTED_ERROR)])).toBe(true);
    // 重跑成功后不再跑
    expect(needsRunV2(digest, bj('2026-12-14 11:00'), [...failed, run('pipe_digest', '2026-12-14 09:40')])).toBe(false);
    const backup = pipelineV2Spec('backup');
    expect(needsRunV2(backup, bj('2026-12-14 20:00'), [run('backup', '2026-12-14 03:00', 'failed', 'Error: backups.allowed_disk not set')])).toBe(false);
    expect(needsRunV2(backup, bj('2026-12-14 03:10'), [run('backup', '2026-12-14 03:00', 'failed', INTERRUPTED_ERROR)])).toBe(true);
  });

  test('按时刻表顺序列出到期任务，正在跑的不再启动', () => {
    // 周一 10:30 刚启动、今天什么都没跑过：当天该跑的全部补上
    expect(duePipelinesV2(bj('2026-12-14 10:30'), [], idle)).toEqual(['daily', 'community', 'backup', 'digest', 'weekly']);
    // 周二同一时刻没有周任务
    expect(duePipelinesV2(bj('2026-12-15 10:30'), [], idle)).toEqual(['daily', 'community', 'backup', 'digest']);
    const done = PIPELINES_V2.filter((p) => p.name !== 'digest').map((p) => run(p.kind, '2026-12-14 10:00'));
    expect(duePipelinesV2(bj('2026-12-14 10:30'), done, idle)).toEqual(['digest']);
    expect(duePipelinesV2(bj('2026-12-14 10:30'), done, (p) => p.name === 'digest')).toEqual([]);
    // 凌晨 00:10：只有 daily 到点
    expect(duePipelinesV2(bj('2026-12-14 00:10'), [], idle)).toEqual(['daily']);
  });
});

test('备份保留 14 天（按文件名里的北京日期，今天算第 1 天），别的文件不动', () => {
  const now = bj('2026-12-14 03:00');
  const files = ['2026-11-30.zip', '2026-12-01.zip', '2026-12-13.zip', '2026-12-14.zip', 'notes.txt', '2026-11-01.tar'];
  expect(expiredBackups(files, now)).toEqual(['2026-11-30.zip']);
  expect(expiredBackups(files, now, 1)).toEqual(['2026-11-30.zip', '2026-12-01.zip', '2026-12-13.zip']);
});

describe('每日简报的清理', () => {
  const cand = (ref_type: BriefCandidate['ref_type'], ref_id: string, urls = [`https://e.com/${ref_id}`]): BriefCandidate => ({ ref_type, ref_id, title: `标题 ${ref_id}`, summary: `一句话 ${ref_id}`, urls, facts: {} });
  const input = (sections: Partial<BriefInput['sections']>): BriefInput => ({
    date: '2026-12-14', window: { start: '', end: '' }, sections: { ...Object.fromEntries(BRIEF_SECTIONS.map((s) => [s, []])), ...sections } as BriefInput['sections'],
  });

  test('统计窗口是前一天 09:00 到当天 09:00（北京时间）', () => {
    expect(briefWindow('2026-12-14')).toEqual({ start: new Date('2026-12-13T01:00:00Z'), end: new Date('2026-12-14T01:00:00Z') });
    expect(() => briefWindow('12/14')).toThrow();
  });

  test('只留引用本分区素材的条目，链接按引用回填；漏掉的素材照样列出；空分区保持为空', () => {
    const inp = input({ suggestions: [cand('suggestion', 'L1'), cand('suggestion', 'L2')], newcomers: [cand('card', 'C1')] });
    const out = cleanBrief({
      highlights: [],
      sections: {
        suggestions: [{ title: '模型写的', body: '说明', ref_type: 'suggestion', ref_id: 'L2' }, { title: '编的', body: '', ref_type: 'suggestion', ref_id: 'L9' }, { title: '放错区', body: '', ref_type: 'card', ref_id: 'C1' }],
        narratives: [{ title: '旧内容凑数', body: '', ref_type: 'suggestion', ref_id: 'S1' }],
      },
    }, inp);
    expect(out.sections.suggestions).toEqual([
      { title: '模型写的', body: '说明', ref_type: 'suggestion', ref_id: 'L2', urls: ['https://e.com/L2'] },
      { title: '标题 L1', body: '一句话 L1', ref_type: 'suggestion', ref_id: 'L1', urls: ['https://e.com/L1'] },
    ]);
    expect(out.sections.newcomers.map((x) => x.ref_id)).toEqual(['C1']);
    expect(out.sections.narratives).toEqual([]);
    expect(Object.keys(out.sections)).toEqual([...BRIEF_SECTIONS]);
  });

  test(`要点最多 ${BRIEF_HIGHLIGHTS_MAX} 条、不重复，新兴竞品与外部提及 Wizstar 不占要点名额`, () => {
    const leads = Array.from({ length: 10 }, (_, i) => cand('suggestion', `L${i}`));
    const inp = input({ suggestions: leads, newcomers: [cand('card', 'C1')], wizstar_mentions: [cand('mention', 'x:1')] });
    const ref = (ref_type: string, ref_id: string) => ({ title: '', body: '', ref_type, ref_id });
    const out = cleanBrief({ highlights: [ref('card', 'C1'), ref('mention', 'x:1'), ref('suggestion', 'L0'), ref('suggestion', 'L0'), ...leads.slice(1).map((c) => ref('suggestion', c.ref_id))], sections: {} }, inp);
    expect(out.highlights.map((h) => h.ref_id)).toEqual(['L0', 'L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7']);
  });

  test('周报只保留来自材料的链接', () => {
    const r = sanitizeMarkdownLinks('看 [这条](https://e.com/L1) 和 [那条](https://fake.com/x)，还有 https://fake.com/y 与 <https://e.com/L1>', new Set(['https://e.com/L1']));
    expect(r).toEqual({ markdown: '看 [这条](https://e.com/L1) 和 那条，还有  与 <https://e.com/L1>', removed: 2 });
  });

  test('联系人只能来自在库核验，摘要按真实项目排序，原文只列一次且不能插入外链', () => {
    const inp = input({ contacts: [cand('opportunity','P1')] });
    const out = cleanBrief({ highlights: [
      { title: '伪造采购', body: 'https://fake.example', ref_type: 'opportunity', ref_id: 'P1' },
    ], sections: {} }, inp);
    expect(out.highlights).toEqual(out.sections.contacts);
    const md = renderBriefMarkdown({ date: '2026-12-14', ...out });
    expect(md).toContain('# Wizstar 雷达日报 · 2026-12-14');
    expect(md).toContain('今天值得联系');
    expect(md.match(/https:\/\/e.com\/P1/g)).toHaveLength(1);
    expect(md).not.toMatch(/伪造采购|fake.example|今天没有新动态/);
  });
});

test('数字员工只读接口：本机直连且没有代理头才放行，或带上配置的令牌', () => {
  const req = (remoteAddress: string, headers: Record<string, string> = {}) => ({ socket: { remoteAddress }, headers });
  expect(digestReadAllowed(req('127.0.0.1'), '')).toBe(true);
  expect(digestReadAllowed(req('::ffff:127.0.0.1'), '')).toBe(true);
  expect(digestReadAllowed(req('::1'), '')).toBe(true);
  expect(digestReadAllowed(req('10.0.0.5'), '')).toBe(false);
  for (const h of ['cf-connecting-ip', 'x-forwarded-for', 'forwarded']) expect(digestReadAllowed(req('127.0.0.1', { [h]: '1.2.3.4' }), '')).toBe(false);
  expect(digestReadAllowed(req('10.0.0.5', { 'x-digest-token': 'tok-123' }), 'tok-123')).toBe(true);
  expect(digestReadAllowed(req('10.0.0.5', { 'x-digest-token': 'tok-12' }), 'tok-123')).toBe(false);
  expect(digestReadAllowed(req('10.0.0.5', { 'x-digest-token': '' }), '')).toBe(false);
});
