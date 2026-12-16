import { RequestLogService, type ApiRequestRow } from '../src/open-api/request-log.service';

const row = (n: number): ApiRequestRow => ({ ts: new Date(1000 + n), key_id: 'key', ip_hash: 'ip', method: 'GET', route: '/v1/items',
  status: 200, ms: 1, rows: n });

test('timer 在途写入与显式 flush 串行，空缓冲 flush 也等待先前写入完成', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const inserted: number[][] = [];
  const db = { insert: jest.fn(async (_table: string, rows: ApiRequestRow[]) => {
    inserted.push(rows.map((r) => r.rows));
    if (inserted.length === 1) await gate;
  }) };
  const service = new RequestLogService(db as never);
  service.add(row(1));
  const timerWrite = service.flush();
  let visible = false;
  const readback = service.flush().then(() => { visible = true; });
  await Promise.resolve();
  expect(inserted).toEqual([[1]]);
  expect(visible).toBe(false);
  release();
  await Promise.all([timerWrite, readback]);
  expect(visible).toBe(true);
  expect(db.insert).toHaveBeenCalledTimes(1);
});

test('在途写入期间的新日志排在同一个队列，不被早先 flush 的空缓冲分支漏掉', async () => {
  const gates: Array<() => void> = [];
  const inserted: number[][] = [];
  const db = { insert: jest.fn(async (_table: string, rows: ApiRequestRow[]) => {
    inserted.push(rows.map((r) => r.rows));
    await new Promise<void>((resolve) => { gates.push(resolve); });
  }) };
  const service = new RequestLogService(db as never);
  service.add(row(1));
  const first = service.flush();
  service.add(row(2));
  let allDone = false;
  const second = service.flush().then(() => { allDone = true; });
  await Promise.resolve();
  expect(inserted).toEqual([[1]]);
  expect(allDone).toBe(false);
  gates[0]();
  await first;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(inserted).toEqual([[1], [2]]);
  gates[1]();
  await second;
  expect(allDone).toBe(true);
});
