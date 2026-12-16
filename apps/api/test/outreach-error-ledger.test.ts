// 技术失败挂回原文：真实抽取/调查失败才持久化 discovery_error，恢复后的终局或 wait 优先，deferred 不混入。
import { RawLedgerService } from '../src/analytics/raw-ledger.service';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { DispatchDeadline } from '../src/common/dispatch-deadline';
import { IntelJobsService } from '../src/intel/intel-jobs.service';
import { StoreService } from '../src/mentions/store.service';
import { mention } from '../src/mentions/types';
import { DISCOVERY_ERROR_SCOPE, OutreachService } from '../src/leads/outreach.service';
import { StrategyService } from '../src/strategy/strategy.service';
import { coreModule, FakeLlm } from './helpers';

const job = (i: number, text: string) => mention({ platform: 'jobs', kind: '招聘', external_id: 'job-' + i,
  source_id: 'job-source', source_run: 'source-run', text, url: 'https://example.org/opening/' + i,
  published_at: new Date(Date.now() - 86400000) });

function failureState(value: string) {
  return JSON.parse(value) as Record<string, unknown>;
}

test('extract 失败落安全分类并计入 technicalFailure，后续成功结案转为 terminal 且技术失败下降', async () => {
  let phase: 'fail' | 'recover' = 'fail';
  const privateText = 'upstream-private-body-xyz';
  const model = new FakeLlm((_system, raw) => {
    const data = JSON.parse(raw);
    if (Array.isArray(data)) {
      if (phase === 'fail') throw Object.assign(new Error('HTTP 500 ' + privateText), { statusCode: 500 });
      return { items: data.map((v) => ({ id: v.id, kind: 'exclude', request: v.text, reason: '核实后排除' })) };
    }
    throw new Error('extract 用例不应进入深查');
  });
  const name = 'radar_test_error_extract_ledger';
  const mod = await coreModule(name, model);
  const db = mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    const svc = mod.get(OutreachService), store = mod.get(StoreService), ledger = mod.get(RawLedgerService);
    await svc.start();
    await store.upsertMentions([job(301, 'We need a partner for video localization campaigns.')]);
    await expect(svc.run('extract-fail', {})).rejects.toThrow('未完成');
    const origin = 'jobs:job-301';
    const persisted = await store.getState<Record<string, unknown> | null>(DISCOVERY_ERROR_SCOPE, origin, null);
    expect(persisted).toMatchObject({ runId: 'extract-fail', stage: 'extract', errorKind: 'server' });
    expect(Object.keys(persisted ?? {}).sort()).toEqual(['at', 'errorKind', 'runId', 'stage']);
    expect(typeof persisted?.at).toBe('string');
    expect(Number.isNaN(Date.parse(String(persisted?.at)))).toBe(false);
    expect(JSON.stringify(persisted)).not.toContain(privateText);
    expect(await store.getState('buyer_decision_v2', origin, null)).toBeNull();
    const failed = await ledger.report();
    expect(failed.totals).toMatchObject({ raw: 1, eligible: 1, technicalFailure: 1, terminal: 0, waiting: 0, pending: 0 });
    expect(failed.rows.find((row) => row.platform === 'jobs')).toMatchObject({ raw: 1, eligible: 1, technicalFailure: 1 });
    expect(failed.checks).toMatchObject({ rawConserved: true, eligibleConserved: true, totalsConserved: true });
    phase = 'recover';
    const recovered = await svc.run('extract-recover', {});
    expect(recovered).toMatchObject({ pending: 1, screened: 1, errors: 0, excluded: 1, waiting: 0 });
    expect(await store.getState<{ status?: string } | null>('buyer_decision_v2', origin, null)).toMatchObject({ status: 'stop' });
    expect(await store.getState(DISCOVERY_ERROR_SCOPE, origin, null)).toMatchObject({ cleared: true, runId: 'extract-recover' });
    const closed = await ledger.report();
    expect(closed.totals).toMatchObject({ raw: 1, eligible: 1, terminal: 1, technicalFailure: 0, waiting: 0, pending: 0 });
    expect(closed.checks).toMatchObject({ rawConserved: true, eligibleConserved: true, totalsConserved: true });
  } finally { await db.command('DROP DATABASE IF EXISTS ' + name); await mod.close(); }
});

test('深查失败落安全分类并计入 technicalFailure，恢复为明确 wait 后不再计技术失败', async () => {
  let phase: 'fail' | 'wait' = 'fail';
  const privateText = 'gateway-secret-response-body';
  const model = new FakeLlm((_system, raw) => {
    const data = JSON.parse(raw);
    if (Array.isArray(data)) return { items: data.map((v) => ({ id: v.id, kind: 'watch', request: v.text, reason: '核对交付' })) };
    if (phase === 'fail') throw Object.assign(new Error('HTTP 500 ' + privateText), { statusCode: 500 });
    return { action: 'wait', reason: '待补证' };
  });
  const name = 'radar_test_error_investigate_ledger';
  const mod = await coreModule(name, model);
  const db = mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    const svc = mod.get(OutreachService), store = mod.get(StoreService), ledger = mod.get(RawLedgerService);
    await svc.start();
    await store.upsertMentions([job(302, 'We update course materials every quarter.')]);
    await expect(svc.run('deep-fail', {})).rejects.toThrow('未完成');
    const origin = 'jobs:job-302';
    const persisted = await store.getState<Record<string, unknown> | null>(DISCOVERY_ERROR_SCOPE, origin, null);
    expect(persisted).toMatchObject({ runId: 'deep-fail', stage: 'investigate', errorKind: 'server' });
    expect(Object.keys(persisted ?? {}).sort()).toEqual(['at', 'errorKind', 'runId', 'stage']);
    expect(JSON.stringify(persisted)).not.toContain(privateText);
    expect(await store.getState('buyer_decision_v2', origin, null)).toBeNull();
    const failed = await ledger.report();
    expect(failed.totals).toMatchObject({ raw: 1, eligible: 1, technicalFailure: 1, terminal: 0, waiting: 0, pending: 0 });
    expect(failed.checks).toMatchObject({ rawConserved: true, eligibleConserved: true, totalsConserved: true });
    phase = 'wait';
    const recovered = await svc.run('deep-recover', {});
    expect(recovered).toMatchObject({ pending: 1, screened: 0, errors: 0, waiting: 1, reused: 1, remaining: 1 });
    expect(await store.getState<{ status?: string } | null>('buyer_decision_v2', origin, null)).toMatchObject({ status: 'wait' });
    expect(await store.getState(DISCOVERY_ERROR_SCOPE, origin, null)).toMatchObject({ cleared: true, runId: 'deep-recover' });
    const waiting = await ledger.report();
    expect(waiting.totals).toMatchObject({ raw: 1, eligible: 1, terminal: 0, waiting: 1, technicalFailure: 0, pending: 0 });
    expect(waiting.checks).toMatchObject({ rawConserved: true, eligibleConserved: true, totalsConserved: true });
  } finally { await db.command('DROP DATABASE IF EXISTS ' + name); await mod.close(); }
});

test('抽取成功后即持久化清除，深查尚未出决定时 technicalFailure 归零并恢复 pending', async () => {
  let phase: 'extract-fail' | 'deep-deferred' = 'extract-fail';
  const model = new FakeLlm((_system, raw) => {
    const data = JSON.parse(raw);
    if (Array.isArray(data)) {
      if (phase === 'extract-fail') throw Object.assign(new Error('HTTP 500 upstream-private-message'), { statusCode: 500 });
      return { items: data.map((v) => ({ id: v.id, kind: 'watch', request: v.text, reason: '核实工作' })) };
    }
    throw new DispatchDeadline();
  });
  const name = 'radar_test_error_pending_recovery';
  const mod = await coreModule(name, model);
  const db = mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    const svc = mod.get(OutreachService), store = mod.get(StoreService), ledger = mod.get(RawLedgerService);
    await svc.start();
    const origin = 'jobs:job-303';
    await store.upsertMentions([job(303, 'We need a localization partner for product videos.')]);
    await expect(svc.run('extract-fail-before-defer', {})).rejects.toThrow('未完成');
    expect(await store.getState(DISCOVERY_ERROR_SCOPE, origin, null)).toMatchObject({ stage: 'extract', errorKind: 'server' });
    expect((await ledger.report()).totals).toMatchObject({ raw: 1, eligible: 1, technicalFailure: 1, pending: 0 });
    phase = 'deep-deferred';
    const deferred = await svc.run('extract-ok-deep-deferred', {});
    expect(deferred).toMatchObject({ pending: 1, errors: 0, deferred: 1, deadlineHeld: 1, waiting: 0 });
    expect(await store.getState<{ cleared?: boolean } | null>(DISCOVERY_ERROR_SCOPE, origin, null)).toMatchObject({ cleared: true, runId: 'extract-ok-deep-deferred' });
    expect(await store.getState('buyer_decision_v2', origin, null)).toBeNull();
    const report = await ledger.report();
    expect(report.totals).toMatchObject({ raw: 1, eligible: 1, terminal: 0, waiting: 0, technicalFailure: 0, pending: 1 });
    expect(report.rows.find((row) => row.platform === 'jobs')).toMatchObject({ raw: 1, eligible: 1, technicalFailure: 0, pending: 1 });
    expect(report.checks).toMatchObject({ rawConserved: true, eligibleConserved: true, totalsConserved: true });
  } finally { await db.command('DROP DATABASE IF EXISTS ' + name); await mod.close(); }
});

test('只有真实尝试后报错的原文写 discovery_error，调查额度用尽的 deferred 不计技术失败', async () => {
  const model = new FakeLlm((_system, raw) => {
    const data = JSON.parse(raw);
    if (Array.isArray(data)) return { items: data.map((v) => ({ id: v.id, kind: 'watch', request: v.text, reason: '核实工作' })) };
    throw Object.assign(new Error('rate limited'), { statusCode: 429 });
  });
  const name = 'radar_test_error_deferred_ledger';
  const mod = await coreModule(name, model);
  const db = mod.get(ClickHouseService);
  try {
    await mod.get(IntelJobsService).seedBaseline();
    await mod.get(StrategyService).set('discovery', { maxInvestigations: 1 }, 'admin');
    const svc = mod.get(OutreachService), store = mod.get(StoreService), ledger = mod.get(RawLedgerService);
    await svc.start();
    const items = [310, 311, 312].map((i) => ({ ...job(i, 'Materials to re-record next quarter.'), author: 'Same Publisher' }));
    await store.upsertMentions(items);
    await expect(svc.run('capacity-deferred', {})).rejects.toThrow('未完成');
    const states = await db.query<{ key: string; value: string }>(`SELECT key, value FROM ${name}.state FINAL WHERE scope = '${DISCOVERY_ERROR_SCOPE}'`);
    const errors = states.filter((row) => failureState(row.value).cleared !== true);
    expect(errors).toHaveLength(1);
    expect(errors[0].key).toMatch(/^jobs:job-31[0-2]$/);
    expect(failureState(errors[0].value)).toMatchObject({ runId: 'capacity-deferred', stage: 'investigate', errorKind: 'rate_limit' });
    for (const id of [310, 311, 312].filter((id) => 'jobs:job-' + id !== errors[0].key)) {
      expect(await store.getState(DISCOVERY_ERROR_SCOPE, 'jobs:job-' + id, null)).toMatchObject({ cleared: true, runId: 'capacity-deferred' });
    }
    const report = await ledger.report();
    expect(report.totals).toMatchObject({ raw: 3, eligible: 3, technicalFailure: 1, pending: 2, terminal: 0, waiting: 0 });
    expect(report.rows.find((row) => row.platform === 'jobs')).toMatchObject({ raw: 3, eligible: 3, technicalFailure: 1, pending: 2 });
    expect(report.checks).toMatchObject({ rawConserved: true, eligibleConserved: true, totalsConserved: true });
  } finally { await db.command('DROP DATABASE IF EXISTS ' + name); await mod.close(); }
});
