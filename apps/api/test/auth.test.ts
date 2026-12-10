// 账号与角色：密码哈希、会话、客户端地址、首个管理员、成员管理、按角色鉴权、登录锁定。
import { Controller, Get, HttpCode, Post, Req, UseGuards, type INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { can } from '@medo-radar/shared';
import { CoreModule } from '../src/app.module';
import { AuthController } from '../src/auth/auth.controller';
import { MembersService, hashPassword, verifyPassword } from '../src/auth/members.service';
import { ClickHouseService } from '../src/clickhouse/clickhouse.service';
import { APP_CONFIG, loadConfig, type AppConfig } from '../src/config/config';
import { clientIp, isLoopback } from '../src/http/client-ip';
import { CurrentMember, MemberGuard, RequirePermission, type MemberCtx } from '../src/http/roles';
import { SessionService } from '../src/http/session.service';
import { configureApp } from '../src/main';
import { SqlService } from '../src/open-api/sql.service';
import { ADMIN, setTestEnv } from './helpers';

test('password hash: scrypt$N$salt$hash, salted, constant-time verify, bad hashes never pass', async () => {
  const h = await hashPassword('correct horse 密码');
  expect(h).toMatch(/^scrypt\$32768\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  expect(await hashPassword('correct horse 密码')).not.toBe(h);
  expect(await verifyPassword('correct horse 密码', h)).toBe(true);
  expect(await verifyPassword('correct horse', h)).toBe(false);
  for (const bad of ['', 'plain', 'bcrypt$10$aa$bb', 'scrypt$3$aa$bb', 'scrypt$1073741824$aa$bb', 'scrypt$16384$aa$']) expect(await verifyPassword('x', bad)).toBe(false);
});

test('client ip: the tunnel header is trusted only on loopback connections', () => {
  const req = (remoteAddress: string, headers: Record<string, string> = {}, ip = remoteAddress) => ({ socket: { remoteAddress }, headers, ip }) as never;
  expect(clientIp(req('127.0.0.1', { 'cf-connecting-ip': '203.0.113.9' }), '')).toBe('127.0.0.1');   // 没配头：只认连接地址
  expect(clientIp(req('127.0.0.1', { 'cf-connecting-ip': '203.0.113.9, 10.0.0.1' }), 'cf-connecting-ip')).toBe('203.0.113.9');
  expect(clientIp(req('::ffff:127.0.0.1', { 'cf-connecting-ip': '203.0.113.9' }), 'cf-connecting-ip')).toBe('203.0.113.9');
  expect(clientIp(req('::1', { 'cf-connecting-ip': '2001:db8::1' }), 'cf-connecting-ip')).toBe('2001:db8::1');
  expect(clientIp(req('10.1.2.3', { 'cf-connecting-ip': '203.0.113.9' }), 'cf-connecting-ip')).toBe('10.1.2.3');   // 办公网直连伪造的头不信
  expect(clientIp(req('127.0.0.1'), 'cf-connecting-ip')).toBe('127.0.0.1');   // 本机直接访问
  expect(clientIp(req('127.0.0.1', {}, '198.51.100.7'), '')).toBe('198.51.100.7');   // 开了 trust proxy 时 req.ip 由 Express 算
  expect(isLoopback('127.0.0.1.evil')).toBe(false); expect(isLoopback('::ffff:10.0.0.1')).toBe(false); expect(isLoopback('127.8.9.10')).toBe(true);
});

test('trust proxy is off unless MEDO_RADAR_TRUST_PROXY is set', () => {
  const fake = () => ({ use: jest.fn(), set: jest.fn(), disable: jest.fn() });
  const off = fake(), on = fake();
  configureApp(off as never, { MEDO_RADAR_TRUST_PROXY: false } as AppConfig);
  configureApp(on as never, { MEDO_RADAR_TRUST_PROXY: true } as AppConfig);
  expect(off.set).toHaveBeenCalledWith('trust proxy', false);
  expect(on.set).toHaveBeenCalledWith('trust proxy', 1);
});

test('deployment defaults: no proxy trust, no tunnel header, no office anonymous /v1, no /v1/sql without the reader account', () => {
  const cfg = loadConfig({});
  expect(cfg).toMatchObject({ MEDO_RADAR_TRUST_PROXY: false, MEDO_RADAR_CLIENT_IP_HEADER: '', MEDO_RADAR_OFFICE_HOSTS: '', MEDO_RADAR_HOST: '0.0.0.0', MEDO_RADAR_COOKIE_SECURE: false });
  expect(loadConfig({ MEDO_RADAR_CLIENT_IP_HEADER: ' CF-Connecting-IP ' }).MEDO_RADAR_CLIENT_IP_HEADER).toBe('cf-connecting-ip');
  expect(new SqlService({ ...cfg, MEDO_CH_HOST: '127.0.0.1' }, null as never).available).toBe(false);
});

test('session cookie: signed email, tamper and expiry rejected, no secret no session', () => {
  const s = new SessionService({ MEDO_RADAR_SESSION_SECRET: 's' } as never);
  expect(s.verify(s.issue(ADMIN))).toBe(ADMIN);
  const [email, exp, sig] = s.issue(ADMIN).split('|');
  expect(s.verify(`other@example.com|${exp}|${sig}`)).toBeNull();
  expect(s.verify(`${email}|${Number(exp) + 1}|${sig}`)).toBeNull();
  expect(s.verify(`${email}|${exp}|${sig}|x`)).toBeNull();
  expect(new SessionService({ MEDO_RADAR_SESSION_SECRET: 't' } as never).verify(s.issue(ADMIN))).toBeNull();
  expect(new SessionService({ MEDO_RADAR_SESSION_SECRET: '' } as never).verify(s.issue(ADMIN))).toBeNull();
  const expired = `${ADMIN}|${Math.floor(Date.now() / 1000) - 1}`;
  expect(s.verify(`${expired}|${(s as unknown as { sign: (p: string) => string }).sign(expired)}`)).toBeNull();
});

test('permission matrix (PRD 账号与角色)', () => {
  expect(can('sales', 'lead_write')).toBe(true); expect(can('product', 'lead_write')).toBe(false);
  expect(can('product', 'baseline_write')).toBe(true); expect(can('sales', 'baseline_write')).toBe(false);
  expect(can('sales', 'product_review')).toBe(false); expect(can('product', 'product_review')).toBe(true);
  for (const p of ['evidence_add', 'narrative_card'] as const) for (const r of ['admin', 'sales', 'product']) expect(can(r, p)).toBe(true);
  for (const r of ['sales', 'product', '', undefined]) expect(can(r, 'admin')).toBe(false);
  for (const p of ['lead_write', 'evidence_add', 'narrative_card', 'product_review', 'baseline_write', 'admin'] as const) expect(can('admin', p)).toBe(true);
});

/** 只在测试里挂的路由：验证守卫按 RequirePermission 拦角色。 */
@Controller('probe')
class ProbeController {
  @Get('any') @UseGuards(MemberGuard)
  any(@Req() req: { member: MemberCtx; adminUser: string }) { return { member: req.member, adminUser: req.adminUser }; }
  @Post('claim') @HttpCode(200) @UseGuards(MemberGuard) @RequirePermission('lead_write')
  claim(@CurrentMember() m: MemberCtx) { return { ok: true, by: m.email }; }
  @Post('baseline') @HttpCode(200) @UseGuards(MemberGuard) @RequirePermission('baseline_write')
  baseline(@CurrentMember() m: MemberCtx) { return { ok: true, by: m.email }; }
}

describe('members and roles over HTTP', () => {
  const DB = 'radar_test_auth';
  let app: INestApplication;
  const srv = () => app.getHttpServer();
  const loginAs = (user: string, password: string, ip?: string) => {
    const r = request(srv()).post('/api/admin/login');
    return (ip ? r.set('cf-connecting-ip', ip) : r).send({ user, password });
  };
  const cookieOf = (r: request.Response) => String(r.headers['set-cookie'][0]).split(';')[0];
  let admin = '';

  beforeAll(async () => {
    setTestEnv(DB, { MEDO_RADAR_CLIENT_IP_HEADER: 'cf-connecting-ip', MEDO_RADAR_COOKIE_SECURE: '1' });
    const mod = await Test.createTestingModule({ imports: [CoreModule], controllers: [AuthController, ProbeController] }).compile();
    app = configureApp(mod.createNestApplication<NestExpressApplication>(), mod.get<AppConfig>(APP_CONFIG));
    await app.init();
    const db = app.get(ClickHouseService);
    await db.command(`DROP DATABASE IF EXISTS ${DB}`);
    await db.applyDdl();
    expect(await app.get(MembersService).ensureFirstAdmin()).toBe(ADMIN);
    const r = await loginAs(ADMIN, 'pw', '198.51.100.1');
    expect(r.headers['set-cookie'][0]).toMatch(/Secure/);
    admin = cookieOf(r);
  });
  afterAll(async () => { await app.get(ClickHouseService).command(`DROP DATABASE IF EXISTS ${DB}`); await app.close(); });

  test('first admin comes from env once; the members list never returns password hashes', async () => {
    expect(await app.get(MembersService).ensureFirstAdmin()).toBe('');
    const list = (await request(srv()).get('/api/admin/members').set('Cookie', admin)).body.items;
    expect(list).toEqual([expect.objectContaining({ email: ADMIN, role: 'admin', enabled: true, added_by: 'system' })]);
    expect(JSON.stringify(list)).not.toContain('scrypt');
  });

  test('login failures look the same whether or not the email exists', async () => {
    const unknown = await loginAs('nobody@example.com', 'whatever', '198.51.100.2');
    const wrong = await loginAs(ADMIN, 'whatever', '198.51.100.2');
    expect([unknown.status, wrong.status]).toEqual([401, 401]);
    expect(unknown.body).toEqual(wrong.body);
  });

  test('admin manages members; roles gate writes; disabling kills the session at once', async () => {
    expect((await request(srv()).post('/api/admin/members').set('Cookie', admin).send({ email: 'sales@example.com', role: 'sales' })).status).toBe(400);   // 新增必须带密码
    expect((await request(srv()).post('/api/admin/members').set('Cookie', admin).send({ email: 'sales@example.com', role: 'sales', password: 'short' })).status).toBe(400);
    const add = await request(srv()).post('/api/admin/members').set('Cookie', admin).send({ email: 'Sales@Example.com', role: 'sales', password: 'sales-pass-1' });
    expect(add.body).toMatchObject({ ok: true, item: { email: 'sales@example.com', role: 'sales', enabled: true, added_by: ADMIN } });
    await request(srv()).post('/api/admin/members').set('Cookie', admin).send({ email: 'product@example.com', role: 'product', password: 'product-pass-1' });
    const sales = cookieOf(await loginAs('sales@example.com', 'sales-pass-1', '198.51.100.3'));
    const product = cookieOf(await loginAs('product@example.com', 'product-pass-1', '198.51.100.3'));

    expect((await request(srv()).get('/probe/any').set('Cookie', sales)).body).toEqual({ member: { email: 'sales@example.com', role: 'sales' }, adminUser: 'sales@example.com' });
    const st = async (path: string, c: string) => (await request(srv()).post(path).set('Cookie', c)).status;
    expect([await st('/probe/claim', sales), await st('/probe/baseline', sales)]).toEqual([200, 403]);       // 销售不能改能力基线
    expect([await st('/probe/claim', product), await st('/probe/baseline', product)]).toEqual([403, 200]);   // 产品不能领取线索
    expect([await st('/probe/claim', admin), await st('/probe/baseline', admin)]).toEqual([200, 200]);
    expect(await st('/probe/claim', '')).toBe(401);
    expect((await request(srv()).get('/api/admin/members').set('Cookie', sales)).status).toBe(403);
    expect((await request(srv()).post('/api/admin/members').set('Cookie', product).send({ email: 'x@example.com', role: 'admin', password: 'xxxxxxxx' })).status).toBe(403);

    // 改角色立即生效（同一进程清缓存）
    await request(srv()).post('/api/admin/members').set('Cookie', admin).send({ email: 'sales@example.com', role: 'product' });
    expect(await st('/probe/claim', sales)).toBe(403);
    // 停用：已签发的会话立即 401，再登录也不行，报错和密码错一样
    await request(srv()).post('/api/admin/members').set('Cookie', admin).send({ email: 'product@example.com', role: 'product', enabled: false });
    expect((await request(srv()).get('/probe/any').set('Cookie', product)).status).toBe(401);
    const disabled = await loginAs('product@example.com', 'product-pass-1', '198.51.100.4');
    expect(disabled.status).toBe(401); expect(disabled.body.message).toBe('账号或密码不对');
    // 管理员重置密码
    await request(srv()).post('/api/admin/members').set('Cookie', admin).send({ email: 'sales@example.com', role: 'sales', password: 'reset-pass-2' });
    expect((await loginAs('sales@example.com', 'sales-pass-1', '198.51.100.4')).status).toBe(401);
    expect((await loginAs('sales@example.com', 'reset-pass-2', '198.51.100.4')).body).toEqual({ ok: true, user: 'sales@example.com', role: 'sales' });
  });

  test('the last enabled admin cannot be disabled or demoted', async () => {
    for (const body of [{ role: 'admin', enabled: false }, { role: 'sales', enabled: true }]) {
      const r = await request(srv()).post('/api/admin/members').set('Cookie', admin).send({ email: ADMIN, ...body });
      expect(r.status).toBe(400); expect(r.body.message).toContain('至少要留一个启用的管理员');
    }
  });

  test('members change their own password; env never overwrites it afterwards', async () => {
    expect((await request(srv()).post('/api/admin/password').send({ old_password: 'pw', new_password: 'new-admin-pass' })).status).toBe(401);
    expect((await request(srv()).post('/api/admin/password').set('Cookie', admin).set('cf-connecting-ip', '198.51.100.5').send({ old_password: 'nope', new_password: 'new-admin-pass' })).status).toBe(400);
    expect((await request(srv()).post('/api/admin/password').set('Cookie', admin).send({ old_password: 'pw', new_password: 'new-admin-pass' })).body).toEqual({ ok: true });
    expect(await app.get(MembersService).ensureFirstAdmin()).toBe('');
    expect((await loginAs(ADMIN, 'pw', '198.51.100.6')).status).toBe(401);
    expect((await loginAs(ADMIN, 'new-admin-pass', '198.51.100.6')).status).toBe(200);
  });

  test('behind the tunnel the lockout counts per cf-connecting-ip, not per loopback socket', async () => {
    for (let i = 0; i < 5; i++) expect((await loginAs(ADMIN, 'nope', '203.0.113.1')).status).toBe(401);
    expect((await loginAs(ADMIN, 'new-admin-pass', '203.0.113.1')).status).toBe(429);
    expect((await loginAs(ADMIN, 'new-admin-pass', '203.0.113.2')).status).toBe(200);
    expect((await loginAs(ADMIN, 'new-admin-pass')).status).toBe(200);   // 本机直接访问（没有隧道头）按回环地址单独计数
  });
});
