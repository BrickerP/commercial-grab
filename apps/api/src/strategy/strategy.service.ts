// 策略（白盒配置）：产品名单 / 信息源 / 预算 / 提示词。每次改动写一行 strategy_versions（含完整快照，可回滚），读取取最新版本。
// 提案（proposals）：复盘 Agent 或人提出的改动，批准时通过 applyChanges 落成新版本。
// 提案一律等管理员批准才落地，复盘 Agent 和系统任务都只能提。
import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { DiscoveryPolicy, type SearchPath, COLLECT_DATASETS, DATASET_IDS, isDatasetId, TRACKS, TRACK_LABEL, PROMPT_FILES, isTrack, DEFAULT_TRACK, PRODUCT_TIERS, PRODUCT_TIER_LABEL, PROMPT_NAMES, SOURCE_SCHEDULES, SOURCE_TYPES, STRATEGY_KEYS, type Budget, type DatasetId, type Change, type Product, type Proposal, type Source, type SourceSchedule, type Strategy, type StrategyKey, type StrategyVersion, type Track } from '@medo-radar/shared';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ClickHouseService, type Row } from '../clickhouse/clickhouse.service';
import { FileLocks, type FileLock } from '../common/file-lock';
import { esc, newRunId } from '../common/util';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { DEFAULT_BUDGET, DEFAULT_PRODUCTS, DEFAULT_SOURCES, WIZSTAR_SOURCES } from './defaults';
import { monidEndpoint, monidParams, validateMonidSource } from '../collectors/monid';
import { checkLessonFloor, LESSON_PROMPTS, LESSON_STATUSES, type Lesson } from '../lessons/lessons.rules';

export { PROMPT_FILES };

export const ProductSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/), label: z.string().min(1).max(60), is_own: z.boolean().default(false), enabled: z.boolean().default(true),
  tier: z.enum(PRODUCT_TIERS).default('extended'), track: z.enum(TRACKS).default(DEFAULT_TRACK), tracks: z.array(z.enum(TRACKS)).default([]),
  aliases: z.array(z.string().min(1).max(60)).default([]), website: z.string().max(200).default(''), note: z.string().max(500).default(''),
});
export const SourceSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,60}$/), type: z.enum(SOURCE_TYPES), name: z.string().min(1).max(120), enabled: z.boolean().default(true),
  dataset: z.enum(DATASET_IDS).default('product_intel'),
  params: z.record(z.string(), z.string()).default({}), product: z.string().max(40).default(''), cap: z.number().int().min(0).max(1000).default(0),
  schedule: z.enum(SOURCE_SCHEDULES).default('daily'), track: z.string().max(40).default(''), language: z.string().max(16).default(''), note: z.string().max(500).default(''), added_by: z.string().max(64).default(''), added_at: z.string().max(32).default(''),
});
const REQUIRED_PARAM: Record<string, string | null> = { x_search: 'query', x_account: 'handle', reddit_subreddit: 'subreddit', reddit_keyword: 'keyword', hn_query: 'query', feed: 'url', changelog: 'url', producthunt: null,
  ugc_ads: 'network', monid: 'endpoint' };
/** 主赛道与全部赛道对齐：tracks 去重、去掉不认识的值，主赛道放第一个。 */
export function withTracks(p: Product): Product {
  return { ...p, tracks: [...new Set([p.track, ...(p.tracks ?? []).filter(isTrack)])] };
}

/** 数据集是后加的字段：之前的策略快照里只有产品情报的源，读取时补上，不用改库也不用重存一版。 */
export function withDatasetDefaults(sources: Source[]): Source[] {
  return sources.map((s) => (s.dataset ? s : { ...s, dataset: 'product_intel' }));
}

/** 写入路径用：只写了全部赛道、没写主赛道的，取第一个当主赛道；写了的原样交给 schema 校验（写错要报错，不能悄悄改成别的）。 */
function fillTrack<T>(p: T): T {
  if (!p || typeof p !== 'object' || (p as { track?: unknown }).track) return p;
  const first = (p as { tracks?: unknown[] }).tracks?.[0];
  return (first ? { ...p, track: first } : p) as T;
}

/**
 * 判断两个信息源是不是同一个：类型 + 规范化后的关键参数。
 * 采集器对写法是宽容的（@handle、r/社区、带不带 www 都认），所以这里也要抹平，否则同一个账号会被当成两个源各抓一遍。
 * 订阅源与更新页按地址比，不分类型：同一个地址登记成两种类型会各入库一份。
 * 不同数据集里的同一个账号是两个源，各抓各判。
 */
export function sourceKey(s: Source): string {
  const v = (k: string) => String(s.params[k] ?? '').trim().toLowerCase();
  const ds = s.dataset;
  if (s.type === 'x_account') return `${ds}|x_account|${v('handle').replace(/^@/, '')}`;
  if (s.type === 'reddit_subreddit') return `${ds}|reddit_subreddit|${v('subreddit').replace(/^\/?r\//, '')}`;
  if (s.type === 'feed' || s.type === 'changelog') return `${ds}|url|${v('url').replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '')}`;
  const normalize = s.type === 'monid' ? monidEndpoint(v('provider'), v('endpoint'))?.normalize : undefined;
  let input = v('input');
  if (normalize) {
    try { input = JSON.stringify(normalize(monidParams(s.params))).toLowerCase(); } catch { /* 参数校验会单独报告 */ }
  }
  return `${ds}|${s.type}|${Object.keys(s.params).sort().map((k) => k === 'input' ? input : v(k)).join('|')}`;
}

export function validateSource(s: Source): string | null {
  if (!COLLECT_DATASETS.some((id) => s.dataset === id)) return '请选择有采集任务的产品情报或线索';
  const p = REQUIRED_PARAM[s.type];
  if (p && !s.params[p]?.trim()) return `${s.type} 需要参数 ${p}`;
  if ((s.type === 'feed' || s.type === 'changelog') && !/^https?:\/\//.test(s.params.url)) return 'url 必须以 http(s):// 开头';
  // 竞品广告只有产品情报的每日采集会跑，挂到别的数据集上没人抓；广告按竞品查看，必须指向一个产品
  if (s.type === 'ugc_ads') {
    if (s.dataset !== 'product_intel') return 'ugc_ads 类型的源只能放在 product_intel 数据集';
    if (!s.product) return '竞品广告源要填 product（属于哪个竞品）';
    if (s.params.network === 'meta' && !/^\d{5,20}$/.test(s.params.page_id ?? '')) return 'Meta 广告源需要数字 page_id（按公司名查会撞同名品牌）';
    if (s.params.network === 'google' && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(s.params.domain ?? '')) return 'Google 广告源需要 domain（如 lovable.dev）';
    if (s.params.network !== 'meta' && s.params.network !== 'google') return 'network 只能是 meta / google';
  }
  // Monid 端点：白名单、禁用个人联系方式类端点、按条计费必须设 cap（见 collectors/monid.ts）
  if (s.type === 'monid') return validateMonidSource(s);
  return null;
}

@Injectable()
export class StrategyService {
  private readonly promptDir: string;
  private cache?: { at: number; s: Strategy };
  // 版本号 = max+1 再插入，两个并发写会拿到同一个号（strategy_versions 按 version 排序，合并后丢一版）。
  // 成员在 API 里改策略，worker 补出厂名单、发布检索路径，命令行也会写，所以用本机文件锁跨进程串行。提案的批准与驳回同理。
  private readonly versionLock: FileLock;
  private readonly decideLock: FileLock;
  constructor(private readonly db: ClickHouseService, @Inject(APP_CONFIG) cfg: AppConfig, locks: FileLocks) {
    this.promptDir = cfg.MEDO_RADAR_PROMPT_DIR || join(__dirname, '..', '..', 'prompts');
    this.versionLock = locks.get('strategy');
    this.decideLock = locks.get('proposals');
  }
  private get d() { return this.db.database; }

  // ---------- 读 ----------
  async get(): Promise<Strategy> {
    if (this.cache && Date.now() - this.cache.at < 5_000) return this.cache.s;
    // version 单调递增，不受同一秒内多次写入影响
    const rows = await this.db.query<{ snapshot: string }>(`SELECT argMax(snapshot, version) AS snapshot FROM ${this.d}.strategy_versions`);
    const got = rows.length && rows[0].snapshot ? (JSON.parse(rows[0].snapshot) as Partial<Strategy>) : {};
    if (!got.products || !got.sources) {
      // 第一次启动：写默认值成第 1 版
      const s: Strategy = {
        products: DEFAULT_PRODUCTS.map(withTracks), sources: DEFAULT_SOURCES.map((v) => SourceSchema.parse(v)),
        discovery: DiscoveryPolicy.parse({}), paths: [], budget: { ...DEFAULT_BUDGET }, prompts: {}, lessons: [],
      };
      // 不走 writeAll 的锁：get() 本身会在锁内被调用，再抢同一把锁会死锁；并发的首次调用共用同一次初始化
      this.initOnce ??= this.insertVersion(s, 'system', '初始化默认策略', STRATEGY_KEYS).finally(() => { this.initOnce = undefined; });
      await this.initOnce;
      return s;
    }
    const s: Strategy = { paths: got.paths ?? [], discovery: DiscoveryPolicy.parse(got.discovery ?? {}), products: got.products.map(withTracks), sources: withDatasetDefaults(got.sources), budget: knownBudget(got.budget), prompts: got.prompts ?? {}, lessons: Array.isArray(got.lessons) ? got.lessons : [] };
    this.cache = { at: Date.now(), s };
    return s;
  }
  async products(enabledOnly = true): Promise<Product[]> { const p = (await this.get()).products; return enabledOnly ? p.filter((x) => x.enabled) : p; }
  /** 某个数据集的信息源。必须指明数据集：各数据集的源由各自的流水线采集。 */
  async sources(dataset: DatasetId, enabledOnly = true, schedule?: SourceSchedule): Promise<Source[]> {
    let s = (await this.get()).sources.filter((x) => x.dataset === dataset);
    if (enabledOnly) s = s.filter((x) => x.enabled);
    if (schedule) s = s.filter((x) => (x.schedule || 'daily') === schedule);
    return s;
  }
  async budget(): Promise<Budget> { return (await this.get()).budget; }
  async lessons(): Promise<Lesson[]> { return ((await this.get()).lessons ?? []) as Lesson[]; }
  async currentVersion(): Promise<number> {
    const r = await this.db.query<{ v: number | string }>(`SELECT max(version) AS v FROM ${this.d}.strategy_versions`);
    return Number(r[0]?.v ?? 0);
  }
  async ownProduct(): Promise<Product | undefined> { return (await this.get()).products.find((p) => p.is_own); }
  /** 产品别名 → slug 的查找表（小写）。 */
  async aliasMap(): Promise<Map<string, string>> {
    const m = new Map<string, string>();
    for (const p of (await this.get()).products) { m.set(p.name, p.name); m.set(p.label.toLowerCase(), p.name); for (const a of p.aliases) m.set(a.toLowerCase(), p.name); }
    return m;
  }

  /** 提示词里 {{PRODUCTS}} 的渲染。打标与评测必须用同一份写法，否则评出来的差异里混着名单格式的差异。 */
  async productLines(): Promise<string> {
    return (await this.products(false)).map((p) => `- ${p.name}：${p.label}（${p.is_own ? 'Wizstar 自家' : PRODUCT_TIER_LABEL[p.tier]}；${p.tracks.map((t) => TRACK_LABEL[t]).join('、')}），别名 ${p.aliases.join(' / ') || '无'}`).join('\n');
  }
  /** 产品 slug → 全部赛道（主赛道在第一个）。名单外的 brand 用 shared 的 trackOf 兜底。 */
  async trackMap(): Promise<Map<string, readonly Track[]>> { return new Map((await this.products(false)).map((p) => [p.name, p.tracks])); }

  promptDefault(name: string): string {
    const file = (PROMPT_FILES as Record<string, string | undefined>)[name];
    if (!file) throw new Error(`未知提示词 ${name}`);
    const p = join(this.promptDir, `${file}.md`);
    if (!existsSync(p)) throw new Error(`提示词文件不存在 ${p}`);
    return readFileSync(p, 'utf8');
  }
  async prompt(name: string): Promise<string> {
    const s = await this.get();
    return (s.prompts[name] ?? '').trim() || this.promptDefault(name);
  }
  async promptsView(snapshot?: Strategy): Promise<{ name: string; text: string; customized: boolean }[]> {
    const s = snapshot ?? await this.get();
    return PROMPT_NAMES.map((name) => ({ name, text: (s.prompts[name] ?? '').trim() || this.promptDefault(name), customized: Boolean((s.prompts[name] ?? '').trim()) }));
  }

  // ---------- 写 ----------
  private validate(key: StrategyKey, value: unknown): unknown {
    if (key === 'discovery') return DiscoveryPolicy.parse(value);
    if (key === 'products') {
      const v = z.array(ProductSchema).parse(Array.isArray(value) ? value.map(fillTrack) : value).map(withTracks);
      if (new Set(v.map((p) => p.name)).size !== v.length) throw new Error('产品 slug 重复');
      if (v.filter((p) => p.is_own).length !== 1) throw new Error('必须且只能有一个 is_own 的产品');
      return v;
    }
    if (key === 'sources') {
      const v = z.array(SourceSchema).parse(value);
      if (new Set(v.map((s) => s.id)).size !== v.length) throw new Error('信息源 id 重复');
      for (const s of v) { const err = validateSource(s); if (err) throw new Error(`${s.id}: ${err}`); }
      return v;
    }
    if (key === 'budget') {
      const v = z.record(z.string(), z.number()).parse(value);
      const unknown = Object.keys(v).filter((k) => !Object.hasOwn(DEFAULT_BUDGET, k));
      if (unknown.length) throw new Error(`预算里没有这些项：${unknown.join('、')}`);
      return v;
    }
    if (key === 'prompts') {
      const v = z.partialRecord(z.enum(PROMPT_NAMES), z.string().max(20000)).parse(value);
      if (v.enrich && !v.enrich.includes('{{PRODUCTS}}')) throw new Error('enrich 提示词必须包含 {{PRODUCTS}} 占位符');
      if (v.cluster && !v.cluster.includes('{{KIND}}')) throw new Error('cluster 提示词必须包含 {{KIND}} 占位符');
      if (v.consolidate && !v.consolidate.includes('{{KIND}}')) throw new Error('consolidate 提示词必须包含 {{KIND}} 占位符');
      return v;
    }
    if (key === 'lessons') {
      const LessonSchema = z.object({
        lesson_id: z.string().min(1),
        prompt: z.enum(LESSON_PROMPTS),
        scope: z.record(z.string(), z.string().optional()).default({}),
        triggers: z.array(z.string()).default([]),
        body: z.string().min(1),
        annotation_keys: z.array(z.string()).default([]),
        annotator_count: z.number().int().min(0).default(0),
        status: z.enum(LESSON_STATUSES).default('active'),
        used_count: z.number().int().min(0).default(0),
        approved_at: z.string().default(''),
        approved_by: z.string().default(''),
        created_at: z.string().default(''),
        updated_at: z.string().default(''),
        note: z.string().optional(),
      });
      const v = z.array(LessonSchema).parse(value);
      for (const l of v) {
        if (l.status !== 'retired') {
          const err = checkLessonFloor(l.body);
          if (err) throw new Error(`经验 ${l.lesson_id} 违反底线规则：${err}`);
        }
      }
      return v;
    }
    throw new Error(`未知策略键 ${key}`);
  }

  private async nextVersion(): Promise<number> {
    const r = await this.db.query<{ v: number | string }>(`SELECT max(version) AS v FROM ${this.d}.strategy_versions`);
    return Number(r[0]?.v ?? 0) + 1;
  }
  private initOnce?: Promise<number>;
  /** 锁内先丢掉缓存：别的进程刚写的版本这个进程还没看到，按旧缓存算新策略会覆盖它。 */
  private serial<T>(which: 'version' | 'decide', fn: () => Promise<T>): Promise<T> {
    return (which === 'version' ? this.versionLock : this.decideLock).run(() => {
      this.cache = undefined;
      return fn();
    });
  }
  /** 读当前策略、算出新策略、写入新版本，三步都在同一把锁里，避免并发改不同键时后写的覆盖先写的。 */
  private writeAll(by: string, build: () => Promise<{ next: Strategy; keys: readonly StrategyKey[]; reason: string }>,
    expectedVersion?: number): Promise<number> {
    return this.serial('version', async () => {
      if (expectedVersion !== undefined && await this.currentVersion() !== expectedVersion) {
        throw new ConflictException('策略已更新，请关闭编辑框，核对最新内容后再保存');
      }
      const { next, keys, reason } = await build();
      return this.insertVersion(next, by, reason, keys);
    });
  }
  private async insertVersion(s: Strategy, by: string, reason: string, changed: readonly StrategyKey[]): Promise<number> {
    const now = new Date();
    const version = await this.nextVersion();
    await this.db.insert('strategy_versions', [{ version, created_by: by, reason, changed_keys: [...changed], snapshot: JSON.stringify(s), created_at: now }]);
    this.cache = undefined;
    return version;
  }
  /** 版本和快照必须同读，不能在不同请求中拼接。 */
  async pinned(): Promise<{ version: number; strategy: Strategy }> {
    const version = await this.currentVersion();
    if (!version) { await this.get(); return this.pinned(); }
    const strategy = await this.snapshot(version);
    return { version, strategy: { ...strategy, products: strategy.products.map(withTracks), sources: withDatasetDefaults(strategy.sources),
      budget: knownBudget(strategy.budget), discovery: DiscoveryPolicy.parse(strategy.discovery ?? {}) } };
  }

  async publishPaths(expected: number, paths: SearchPath[], day: string): Promise<number> {
    return this.serial('version', async () => {
      const { version, strategy } = await this.pinned();
      if (version !== expected) throw new Error('当天策略已变化，需按最新授权重新比较');
      const ids = new Set(paths.map((p) => p.id));
      if (ids.size !== paths.length || strategy.paths?.some((p) => !ids.has(p.id))) throw new Error('检索历史路径不能丢失');
      return this.insertVersion({ ...strategy, paths }, 'system:discovery', '商机检索范围 ' + day, ['discovery']);
    });
  }

  async set(key: StrategyKey, value: unknown, by: string, reason = '', expectedVersion?: number): Promise<number> {
    return this.writeAll(by, async () => {
      return { next: { ...(await this.get()), [key]: this.validate(key,value) } as Strategy,
        keys: [key], reason: reason || `修改 ${key}` };
    },expectedVersion);
  }
  async setMany(patch: Partial<Strategy>, by: string, reason: string): Promise<number> {
    const keys = STRATEGY_KEYS.filter((k) => patch[k] !== undefined);
    if (!keys.length) throw new Error('没有要改的键');
    return this.writeAll(by, async () => {
      const next = { ...(await this.get()) } as Strategy;
      for (const k of keys) (next as any)[k] = this.validate(k, patch[k]);
      return { next, keys, reason };
    });
  }
  async versions(limit = 50): Promise<StrategyVersion[]> {
    const rows = await this.db.query<Row>(`SELECT version, argMax(created_by, created_at) AS created_by, argMax(reason, created_at) AS reason, argMax(changed_keys, created_at) AS changed_keys, max(created_at) AS created_last
      FROM ${this.d}.strategy_versions GROUP BY version ORDER BY version DESC LIMIT ${Math.trunc(limit)}`);
    return rows.map(({ created_last, ...r }) => ({ ...r, created_at: created_last, version: Number(r.version) })) as unknown as StrategyVersion[];
  }
  async snapshot(version: number): Promise<Strategy> {
    const r = await this.db.query<{ snapshot: string }>(`SELECT argMax(snapshot, created_at) AS snapshot FROM ${this.d}.strategy_versions WHERE version = ${Math.trunc(version)}`);
    if (!r.length || !r[0].snapshot) throw new Error(`没有第 ${version} 版`);
    return JSON.parse(r[0].snapshot) as Strategy;
  }
  async rollback(version: number, by: string, reason = ''): Promise<number> {
    const s = await this.snapshot(version);
    return this.writeAll(by, async () => {
      const current = await this.get();
      // 恢复旧策略不能一并恢复已撤销权限。新路径仍保留在历史版本和候选记录中。
      const enabled = DiscoveryPolicy.parse(current.discovery ?? {});
      const prior = DiscoveryPolicy.parse(s.discovery ?? {});
      const discovery = DiscoveryPolicy.parse({ ...prior, channels: prior.channels.filter((k) => enabled.channels.includes(k)),
        disabled: [...new Set([...enabled.disabled, ...prior.disabled])],
        dailyCalls: Math.min(prior.dailyCalls, enabled.dailyCalls),
        exploratoryCalls: Math.min(prior.exploratoryCalls, enabled.exploratoryCalls),
        perCompany: Math.min(prior.perCompany, enabled.perCompany),
        maxInvestigations: Math.min(prior.maxInvestigations, enabled.maxInvestigations),
        maxActions: Math.min(prior.maxActions, enabled.maxActions),
        maxSeconds: Math.min(prior.maxSeconds, enabled.maxSeconds),
        dailyUsd: prior.dailyUsd === -1 ? enabled.dailyUsd : enabled.dailyUsd === -1 ? prior.dailyUsd : Math.min(prior.dailyUsd, enabled.dailyUsd),
      });
      // 检索知识属于期间积累的事实，不随历史规则一起倒退。实际派发仍受新的收紧结果约束。
      return { next: { ...s, paths: current.paths ?? [], discovery, budget: knownBudget(s.budget), prompts: s.prompts ?? {}, lessons: Array.isArray(s.lessons) ? s.lessons : [] },
        keys: STRATEGY_KEYS, reason: reason || `回滚到第 ${version} 版` };
    });
  }

  /**
   * 把一个出厂批次的产品与信息源补进当前策略（一次策略版本，可回滚）。
   * 线上策略只在第一次启动时从出厂值生成，之后出厂值的改动不会自己过去；每个批次只补一次（seedOnce），之后人删掉的不会再被加回来。
   * 产品按 slug 对齐；信息源按「类型 + 规范化后的关键参数」对齐（见 sourceKey），线上已经有的（哪怕 id 不同、被人停用了）不会重复加，也不会被重新启用。
   */
  async seedDefaults(by: string, list: Source[] = WIZSTAR_SOURCES, withProducts = true): Promise<{ version: number | null; products: string[]; sources: string[] }> {
    // 在锁里读当前名单再追加，成员同时改的信息源不会被这一版盖掉
    return this.serial('version', async () => {
      const cur = await this.get();
      const haveP = new Set(cur.products.map((p) => p.name));
      const haveS = new Set(cur.sources.map(sourceKey)), haveId = new Set(cur.sources.map((s) => s.id));
      const products = withProducts ? DEFAULT_PRODUCTS.filter((p) => !haveP.has(p.name)) : [];
      const sources = list.filter((s) => !haveS.has(sourceKey(s)) && !haveId.has(s.id));
      const added = { products: products.map((p) => p.name), sources: sources.map((s) => s.id) };
      if (!products.length && !sources.length) return { version: null, ...added };
      const next = { ...cur, products: this.validate('products', [...cur.products, ...products]), sources: this.validate('sources', [...cur.sources, ...sources]) } as Strategy;
      const version = await this.insertVersion(next, by, `补齐出厂名单：新增 ${products.length} 个产品、${sources.length} 个信息源`, ['products', 'sources']);
      return { version, ...added };
    });
  }

  /** 把一组改动套到当前策略上（不落库），供预览与批准共用。 */
  async preview(changes: Change[]): Promise<{ next: Strategy; keys: StrategyKey[] }> {
    const cur = await this.get();
    const next: Strategy = JSON.parse(JSON.stringify(cur));
    const keys = new Set<StrategyKey>();
    for (const c of changes) {
      keys.add(c.key);
      if (c.key === 'discovery') {
        if (c.op !== 'add' || c.field !== 'channels') throw new Error('复盘只可提议新增登记渠道');
        const policy = DiscoveryPolicy.parse(next.discovery ?? {});
        next.discovery = DiscoveryPolicy.parse({ ...policy, channels: [...new Set([...policy.channels, c.value])] });
      } else if (c.key === 'budget') {
        if (!c.field) throw new Error('budget 改动需要 field');
        if (!Object.hasOwn(DEFAULT_BUDGET, c.field)) throw new Error(`预算里没有 ${c.field}`);
        next.budget[c.field] = Number(c.value);
      } else if (c.key === 'prompts') {
        if (!c.field) throw new Error('prompts 改动需要 field');
        next.prompts[c.field] = String(c.value ?? '');
      } else if (c.key === 'lessons') {
        const list = (next.lessons ??= []) as Lesson[];
        if (c.op === 'set') {
          next.lessons = Array.isArray(c.value) ? c.value : [];
        } else if (c.op === 'add') {
          const item = c.value as Lesson;
          const idx = list.findIndex((x) => x.lesson_id === item.lesson_id);
          if (idx >= 0) list[idx] = item; else list.push(item);
        } else if (c.op === 'update') {
          const idx = list.findIndex((x) => x.lesson_id === c.id);
          if (idx < 0) throw new Error(`lessons 里没有 ${c.id}`);
          list[idx] = { ...list[idx], ...(c.value as Partial<Lesson>), lesson_id: list[idx].lesson_id };
        } else if (c.op === 'remove') {
          const idx = list.findIndex((x) => x.lesson_id === c.id);
          if (idx < 0) throw new Error(`lessons 里没有 ${c.id}`);
          list.splice(idx, 1);
        }
      } else {
        const list = next[c.key] as (Product | Source)[];
        const idOf = (x: Product | Source) => ('id' in x ? x.id : x.name);
        if (c.op === 'add') {
          const v = c.value as Record<string, unknown>;
          if (c.key === 'sources') {
            const s = SourceSchema.parse({ id: c.id || newId(String(v.type ?? 'src')), added_by: 'proposal', added_at: new Date().toISOString().slice(0, 10), ...v });
            if (list.some((x) => idOf(x) === s.id)) throw new Error(`信息源 ${s.id} 已存在`);
            list.push(s);
          } else {
            const p = withTracks(ProductSchema.parse(fillTrack({ name: c.id, ...v })));
            if (list.some((x) => idOf(x) === p.name)) throw new Error(`产品 ${p.name} 已存在`);
            list.push(p);
          }
        } else if (c.op === 'update') {
          const i = list.findIndex((x) => idOf(x) === c.id);
          if (i < 0) throw new Error(`${c.key} 里没有 ${c.id}`);
          const patch = (c.field ? { [c.field]: c.value } : (c.value as Record<string, unknown>)) ?? {};
          // 字段名写错（例如 params.query 这种点号路径）会被 schema 静默丢掉，改动看着成功其实没生效，所以先挡住
          const allowed = c.key === 'sources' ? SourceSchema.shape : ProductSchema.shape;
          for (const k of Object.keys(patch)) if (!Object.hasOwn(allowed, k)) throw new Error(`${c.key} 没有字段 ${k}`);
          list[i] = { ...list[i], ...patch, ...(c.key === 'sources' ? { id: (list[i] as Source).id } : { name: (list[i] as Product).name }) } as Product | Source;
        } else if (c.op === 'remove') {
          const i = list.findIndex((x) => idOf(x) === c.id);
          if (i < 0) throw new Error(`${c.key} 里没有 ${c.id}`);
          list.splice(i, 1);
        } else if (c.op === 'set') {
          (next as any)[c.key] = c.value;
        }
      }
    }
    for (const k of keys) (next as any)[k] = this.validate(k, next[k]);
    return { next, keys: [...keys] };
  }
  async applyChanges(changes: Change[], by: string, reason: string, expectedVersion?: number): Promise<number> {
    return this.writeAll(by, async () => ({ ...(await this.preview(changes)), reason }),expectedVersion);
  }

  // ---------- 提案 ----------
  async createProposal(p: Pick<Proposal, 'title' | 'reason' | 'evidence' | 'changes'>, by: string): Promise<string> {
    // 没有改动的提案不收：模型把 op 之类写错时 zod 会把整个 changes 降级成空数组，收下来就是一条什么都不改的提案
    if (!p.changes.length) throw new Error('提案没有改动');
    await this.preview(p.changes); // 提案本身必须能套上去，否则不收
    const id = newRunId('prop');
    const now = new Date();
    const dataset = proposalDataset(p.changes, (await this.get()).sources);
    await this.db.insert('proposals', [{ proposal_id: id, created_by: by, dataset, status: 'pending', title: p.title.slice(0, 200), reason: p.reason.slice(0, 2000), evidence: p.evidence.slice(0, 8000),
      changes: JSON.stringify(p.changes), decided_by: '', decision_note: '', applied_version: 0, created_at: now, updated_at: now }]);
    return id;
  }
  /** where：额外的 HAVING 条件（列名用下面的别名，如 dataset、created_by），在库里筛完再截 limit 条。 */
  async proposals(status = '', limit = 100, where = ''): Promise<Proposal[]> {
    const having = [status ? `status = '${esc(status)}'` : '', where].filter(Boolean).join(' AND ');
    const rows = await this.db.query<Row>(`SELECT proposal_id, argMax(created_by, updated_at) AS created_by, argMax(dataset, updated_at) AS dataset, argMax(status, updated_at) AS status, argMax(title, updated_at) AS title, argMax(reason, updated_at) AS reason,
        argMax(evidence, updated_at) AS evidence, argMax(changes, updated_at) AS changes, argMax(decided_by, updated_at) AS decided_by, argMax(decision_note, updated_at) AS decision_note,
        argMax(applied_version, updated_at) AS applied_version, min(created_at) AS created_first, max(updated_at) AS updated_last
      FROM ${this.d}.proposals GROUP BY proposal_id ${having ? `HAVING ${having}` : ''} ORDER BY created_first DESC LIMIT ${Math.trunc(limit)}`);
    return rows.map(({ created_first, updated_last, ...r }) => ({ ...r, created_at: created_first, updated_at: updated_last, changes: JSON.parse(String(r.changes || '[]')), applied_version: Number(r.applied_version) })) as unknown as Proposal[];
  }
  /**
   * 待处理超过 days 天的提案自动驳回，备注写明是过期：复盘每天都会按最新数据重新提，留着旧的只会让收件箱越积越多、
   * 也会被复盘 Agent 当成「已经提过」而不再提。只动 pending，已批准 / 已驳回的不碰。
   */
  async expireProposals(days: number, by = 'system:expire'): Promise<number> {
    const rows = await this.db.query<Row>(`SELECT proposal_id FROM ${this.d}.proposals GROUP BY proposal_id
      HAVING argMax(status, updated_at) = 'pending' AND min(created_at) < now() - INTERVAL ${Math.trunc(days)} DAY`);
    let n = 0;
    for (const r of rows) {
      try { await this.decide(String(r.proposal_id), 'reject', by, `过期：${days} 天无人处理，自动驳回`); n++; } catch { /* 刚被人处理掉了 */ }
    }
    return n;
  }
  async proposal(id: string): Promise<Proposal | undefined> { return (await this.proposals('', 1000)).find((p) => p.proposal_id === id); }
  decide(id: string, decision: 'approve' | 'reject', by: string, note = ''): Promise<{ status: string; version?: number }> {
    return this.serial('decide', () => this.decideOnce(id, decision, by, note));
  }
  private async decideOnce(id: string, decision: 'approve' | 'reject', by: string, note = ''): Promise<{ status: string; version?: number }> {
    const p = await this.proposal(id);
    if (!p) throw new Error('提案不存在');
    if (p.status !== 'pending') throw new Error(`提案已经是 ${p.status}`);
    let version: number | undefined;
    if (decision === 'approve') version = await this.applyChanges(p.changes, by, `批准提案「${p.title}」${note ? '：' + note : ''}`);
    const status = decision === 'approve' ? 'approved' : 'rejected';
    await this.db.insert('proposals', [{ proposal_id: id, created_by: p.created_by, dataset: p.dataset ?? '', status, title: p.title, reason: p.reason, evidence: p.evidence, changes: JSON.stringify(p.changes),
      decided_by: by, decision_note: note, applied_version: version ?? 0, created_at: toDate(p.created_at), updated_at: new Date() }]);
    return { status, version };
  }
}

/** ClickHouse 返回的是 'YYYY-MM-DD hh:mm:ss.SSS'（UTC），没有时区后缀，直接 new Date 会按本地时区解释 */
export function toDate(v: string): Date {
  return new Date(v.replace(' ', 'T') + (v.endsWith('Z') ? '' : 'Z'));
}

function newId(type: string): string {
  return `${type}-${Date.now().toString(36)}`;
}

/**
 * 提案属于哪个数据集：改到（或新增）别的数据集的源，算那个数据集；其余算产品情报。
 * 复盘回喂「最近提过什么」按它在库里筛，不用先取一大批再在代码里滤。
 */
export function proposalDataset(changes: Change[], sources: Source[]): DatasetId {
  if (changes.some((c) => c.key === 'discovery')) return 'leads';
  const dsOf = new Map(sources.map((x) => [x.id, x.dataset]));
  for (const c of changes) {
    if (c.key !== 'sources') continue;
    const v = c.value as { dataset?: string; type?: string; id?: string } | undefined;
    const ds = (c.id && dsOf.get(c.id)) || (v && typeof v === 'object' && (isDatasetId(v.dataset) ? v.dataset : v.id ? dsOf.get(v.id) : undefined));
    if (ds && ds !== 'product_intel') return ds;
  }
  return 'product_intel';
}

/** 预算只认出厂默认里有的键：改版后废弃的键（旧服务商的单价与日预算）留在历史快照里，但不再出现在当前策略中。 */
export function knownBudget(stored: Budget | undefined): Budget {
  return Object.fromEntries(Object.entries(DEFAULT_BUDGET).map(([k, v]) => [k, Number.isFinite(Number(stored?.[k])) && stored?.[k] !== undefined ? Number(stored[k]) : v]));
}
