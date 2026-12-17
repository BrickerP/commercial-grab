// 卡片并行赛道：一条赛道失败时，等待并保留其他赛道的卡片、输入指纹和安全归因。
import { z } from 'zod';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { IntelJobsService } from '../src/intel/intel-jobs.service';
import { PROMPT_VERSION } from '../src/labeling/labeling.service';
import type { LlmApi, LlmResult } from '../src/llm/llm.service';
import { StoreService } from '../src/mentions/store.service';
import { label, mention } from '../src/mentions/types';
import { IncompleteTask } from '../src/tasks/task-context';
import { coreModule, FakeLlm } from './helpers';

test('卡片单个赛道失败不丢弃已成功赛道，输出安全归因且只把成功赛道记为已处理', async () => {
  const name = 'radar_test_cards_partial';
  const calls: string[] = [];
  const llm: LlmApi = {
    async object<T>(schema: z.ZodType<T>, _system: string, user: string): Promise<LlmResult<T>> {
      const input = JSON.parse(user) as { track: string; groups: { items: { id: string }[] }[] };
      calls.push(input.track);
      if (input.track === 'failing_track') {
        throw Object.assign(new Error('private upstream body'), { statusCode: 503, responseHeaders: { 'x-request-id': 'req-bad-track' },
          data: { error: { code: 'model_not_found', type: 'invalid_request_error', message: 'private upstream body' } } });
      }
      // 成功赛道晚于失败赛道返回，验证不会在失败时提前结束并丢失在途结果。
      await new Promise((resolve) => setTimeout(resolve, 25));
      const evidence = input.groups[0]?.items[0]?.id;
      return { value: schema.parse({ cards: [{ kind: 'narrative', product: 'heygen', title: '多店铺直播运营', evidence_ids: [evidence], capability_ids: [], fields: { 推广重点: '多店铺分组运营' } }], newcomers: [] }),
        usage: { model: 'MiniMax-M4', tokens_in: 100, cached_in: 0, tokens_out: 20, reasoning_out: 0, cost_usd: 0.001, ms: 25, transport: '{}' } };
    },
  };
  const mod = await coreModule(name, llm as unknown as FakeLlm);
  const db = mod.get(ClickHouseService), store = mod.get(StoreService), jobs = mod.get(IntelJobsService);
  try {
    await jobs.seedBaseline();
    const at = new Date();
    await store.upsertMentions([
      mention({ platform: 'reddit', external_id: 'bad1', title: 'failing track item', text: 'Private upstream body should never enter task output. Track failure fixture.', author: 'bad_user', url: 'https://reddit.com/r/Shopee/comments/bad1/', published_at: at }),
      mention({ platform: 'reddit', external_id: 'good1', title: 'good track item', text: 'Sellers need group operations for multiple shops and brands. Successful track fixture.', author: 'good_user', url: 'https://reddit.com/r/Shopee/comments/good1/', published_at: new Date(at.getTime() - 1000) }),
    ]);
    const base = { relevant: true, useful: true, brand: 'heygen', products: ['heygen'], signal_type: '用户卡点', source_role: 'user', impact: 6, summary_zh: '多店铺直播运营', model: 'm', prompt_version: PROMPT_VERSION };
    await store.upsertLabels([
      label({ ...base, platform: 'reddit', external_id: 'bad1', track: 'failing_track' }),
      label({ ...base, platform: 'reddit', external_id: 'good1', track: 'good_track' }),
    ]);
    const error = await jobs.cards({ runId: 'partial' }).then(() => null, (e: unknown) => e);
    expect(calls.sort()).toEqual(['failing_track', 'good_track']);
    expect(error).toBeInstanceOf(IncompleteTask);
    expect((error as IncompleteTask).output).toMatchObject({ cards: 1, newcomers: 0, cost: 0.001, failedTracks: [
      { track: 'failing_track', kind: 'server', status: 503, code: 'model_not_found', type: 'invalid_request_error', requestId: 'req-bad-track' },
    ] });
    expect(JSON.stringify((error as IncompleteTask).output)).not.toContain('private upstream body');
    expect((error as Error).message).toContain('failing_track');
    expect(await db.query(`SELECT track FROM ${store.d}.intel_cards FINAL`)).toEqual([{ track: 'good_track' }]);
    expect(await db.query(`SELECT key FROM ${store.d}.state FINAL WHERE scope='intel_cards' ORDER BY key`)).toEqual([{ key: 'reddit:good1' }]);
  } finally {
    await db.command('DROP DATABASE IF EXISTS ' + name);
    await mod.close();
  }
});
