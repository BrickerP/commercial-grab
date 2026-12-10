import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageSquarePlus } from 'kubai-icons-react/line';
import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { FeedbackDialog } from '../components/FeedbackDialog';
import { Markdown } from '../components/Markdown';
import { Empty, ErrorBox, Loading, Modal, Page, Section, Select, Stat, Tabs } from '../components/ui';
import { DEFAULT_TRACK, PRODUCT_TIERS, PRODUCT_TIER_LABEL, type AuditReport, type ProductTier, type QualityDrift } from '@medo-radar/shared';
import { api, SOURCE_HEALTH, SOURCE_HEALTH_LABEL, SOURCE_PROVIDER, type SourceHealth, type SourceState, TRACKS, TRACK_HINT, TRACK_LABEL, SOURCE_TYPE_LABEL, SOURCE_TYPES, type Change, type Feedback, type Product, type Proposal, type Track, type Source, type SourceStat, type StrategyView } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDateTime, fmtUsd, pct } from '../lib/format';

// 提案、访客建议、预算只对管理员；信息源、名单、提示词、版本对所有人公开（白盒）
const TABS: { value: string; label: string; admin?: boolean }[] = [{ value: 'proposals', label: '提案收件箱', admin: true }, { value: 'feedback', label: '访客建议', admin: true }, { value: 'sources', label: '信息源' }, { value: 'products', label: '产品名单' }, { value: 'prompts', label: '提示词' }, { value: 'budget', label: '预算', admin: true }, { value: 'versions', label: '版本记录' }];
const PARAM_KEY: Record<string, string> = { x_search: 'query', x_account: 'handle', reddit_subreddit: 'subreddit', reddit_keyword: 'keyword', hn_query: 'query', feed: 'url', changelog: 'url', producthunt: '' };
const PARAM_HINT: Record<string, string> = { x_search: 'X 搜索串，例如 (lovable.dev OR "lovable ai")', x_account: '账号名，不带 @', reddit_subreddit: '社区名，不带 r/', reddit_keyword: '精确关键词，最好是域名', hn_query: '搜索词', feed: 'RSS / Atom 地址', changelog: '更新日志 / 博客页地址（HTML 或 Markdown）', producthunt: '无参数' };
const paramOf = (s: Source) => s.params[PARAM_KEY[s.type]] ?? '';
const useSave = (key: string) => {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (v: { value: unknown; reason: string }) => api.putStrategy(key, v.value, v.reason), onSuccess: () => { qc.invalidateQueries({ queryKey: ['strategy'] }); qc.invalidateQueries({ queryKey: ['proposals'] }); } });
};
function SaveBar({ mut, dirty, onSave, label = '保存并生成新版本' }: { mut: ReturnType<typeof useSave>; dirty: boolean; onSave: (reason: string) => void; label?: string }) {
  const [reason, setReason] = useState('');
  return (
    <div className="mt-4 flex flex-wrap items-center gap-2">
      <input className="input w-full sm:w-72" placeholder="改动原因（写进版本记录）" aria-label="改动原因" value={reason} onChange={(e) => setReason(e.target.value)} />
      <button type="button" className="btn-filled" disabled={!dirty || mut.isPending} onClick={() => { onSave(reason); setReason(''); }}>{label}</button>
      {mut.isSuccess && !dirty && <span className="text-sm text-success">已保存为第 {mut.data?.version} 版，下一轮生效</span>}
      {mut.error && <span className="text-sm text-danger">{String((mut.error as Error).message)}</span>}
    </div>
  );
}

// ---------- 信息源 ----------
/** 营销的三类源参数不止一个，用 JSON 编辑；数据集跟着类型走（营销源只能在 marketing_ugc）。 */
const UGC_PARAM_HINT: Record<string, string> = {
  ugc_search: '参数 JSON，例如 {"platform": "x", "query": "vibe coding", "min_faves": "500"}；platform 取 x / tiktok / youtube / instagram / threads / linkedin',
  ugc_creator: '参数 JSON，例如 {"platform": "tiktok", "handle": "someone", "category": "游戏"}；platform 取 x / tiktok / youtube',
  ugc_ads: '参数 JSON：Meta 用 {"network": "meta", "page_id": "数字主页 id", "advertiser": "名称"}，Google 用 {"network": "google", "domain": "example.com", "advertiser": "名称"}',
};
function ParamsJson({ s, setS }: { s: Source; setS: (s: Source) => void }) {
  const [text, setText] = useState(JSON.stringify(s.params));
  const [bad, setBad] = useState(false);
  return (
    <label className="text-sm text-fg-tertiary sm:col-span-2">{UGC_PARAM_HINT[s.type]}
      <input className="input mt-1 font-mono" value={text} aria-invalid={bad} onChange={(e) => setText(e.target.value)}
        onBlur={() => { try { const v = JSON.parse(text) as Record<string, unknown>; setBad(false); setS({ ...s, params: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)])) }); } catch { setBad(true); } }} />
      {bad && <span className="text-xs text-danger">不是合法的 JSON 对象</span>}
    </label>
  );
}
function SourceEditor({ s, setS, onTest }: { s: Source; setS: (s: Source) => void; onTest: (s: Source) => void }) {
  const key = PARAM_KEY[s.type];
  const ugc = s.type in UGC_PARAM_HINT;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="text-sm text-fg-tertiary">类型<select className="input mt-1" value={s.type} onChange={(e) => { const type = e.target.value as Source['type']; setS({ ...s, type, params: {}, dataset: type in UGC_PARAM_HINT ? 'marketing_ugc' : 'product_intel' }); }}>{SOURCE_TYPES.map((t) => <option key={t} value={t}>{SOURCE_TYPE_LABEL[t]}</option>)}</select></label>
      <label className="text-sm text-fg-tertiary">名称<input className="input mt-1" value={s.name} onChange={(e) => setS({ ...s, name: e.target.value })} /></label>
      {ugc ? <ParamsJson key={s.type} s={s} setS={setS} />
        : key && <label className="text-sm text-fg-tertiary sm:col-span-2">{PARAM_HINT[s.type]}<input className="input mt-1 font-mono" value={s.params[key] ?? ''} onChange={(e) => setS({ ...s, params: { ...s.params, [key]: e.target.value } })} /></label>}
      <label className="text-sm text-fg-tertiary">归属产品（slug，空 = 领域）<input className="input mt-1" value={s.product} onChange={(e) => setS({ ...s, product: e.target.value })} /></label>
      <div className="grid grid-cols-2 gap-3">
        <label className="text-sm text-fg-tertiary">硬上限（0 = 不设；付费源每天抓多少条由系统按预算分配）<input className="input mt-1" type="number" value={s.cap} onChange={(e) => setS({ ...s, cap: Number(e.target.value) })} /></label>
        <label className="text-sm text-fg-tertiary">频率<select className="input mt-1" value={s.schedule} onChange={(e) => setS({ ...s, schedule: e.target.value as 'hourly' | 'daily' })}><option value="daily">每天</option><option value="hourly">每小时</option></select></label>
      </div>
      <label className="text-sm text-fg-tertiary sm:col-span-2">备注<input className="input mt-1" value={s.note} onChange={(e) => setS({ ...s, note: e.target.value })} /></label>
      <div className="sm:col-span-2"><button type="button" className="btn-secondary btn-sm" onClick={() => onTest(s)}>试抓 10 条（不入库）</button></div>
    </div>
  );
}

const HEALTH_CLS: Record<SourceHealth, string> = { healthy: 'text-success', degraded: 'text-warning', failed: 'text-danger', unknown: 'text-fg-quaternary' };
/** 健康状态 + 质量分。不只靠颜色：状态写成字。 */
function HealthCell({ x }: { x?: SourceState }) {
  if (!x) return <span className="text-fg-quaternary">还没算过</span>;
  const why = x.health === 'healthy' ? '' : x.last_error ? `最近报错：${x.last_error}` : x.last_item_at ? `最近一条内容：${x.last_item_at.slice(0, 10)}` : '';
  return (
    <div title={why}>
      <span className={`font-medium ${HEALTH_CLS[x.health]}`}>{SOURCE_HEALTH_LABEL[x.health]}</span>
      <div className="text-xs text-fg-tertiary tabular-nums">质量 {x.quality.toFixed(2)}{x.consecutive_failures > 0 && ` · 连错 ${x.consecutive_failures} 轮`}</div>
    </div>
  );
}
/** 付费源：今天的额度与频率；免费源：每轮新条目的封顶。 */
function QuotaCell({ r, x, admin }: { r: Source; x?: SourceState; admin: boolean }) {
  const every = r.schedule === 'hourly' ? '每小时' : '每天';
  if (!admin) return <span className="text-fg-secondary">{every}</span>;   // 额度与预算有关，只给管理员
  if (SOURCE_PROVIDER[r.type] === 'free') return <span className="text-fg-secondary">{every}{r.cap ? ` · 每轮最多 ${r.cap} 条新的` : ''}</span>;
  if (!x) return <span className="text-fg-secondary">{every} · 额度待算{r.cap ? `（封顶 ${r.cap}）` : ''}</span>;
  const main = x.quota < 0 ? '不限量' : x.quota === 0 ? '今天不抓' : `今天 ${x.quota} 条`;
  return (
    <div title={x.note}>
      <span className={x.quota === 0 ? 'text-warning' : 'text-fg-secondary'}>{main}{x.cadence_days > 1 && ` · 每 ${x.cadence_days} 天一次`}</span>
      {x.note && <div className="max-w-[14rem] truncate text-xs text-fg-quaternary">{x.note}</div>}
    </div>
  );
}

function SourcesTab({ s, admin }: { s: StrategyView; admin: boolean }) {
  const [rows, setRows] = useState(s.sources);
  const [editing, setEditing] = useState<{ draft: Source; isNew: boolean } | null>(null);
  const [test, setTest] = useState<{ s: Source; items?: Partial<{ title: string; text: string; url: string; author: string; community: string }>[]; error?: string; loading: boolean } | null>(null);
  const [filter, setFilter] = useState('');
  const [health, setHealth] = useState('');
  const mut = useSave('sources');
  const dirty = JSON.stringify(rows) !== JSON.stringify(s.sources);
  const st = (id: string): SourceStat | undefined => s.source_stats[id];
  const runTest = async (src: Source) => {
    setTest({ s: src, loading: true });
    try { const r = await api.sourceTest({ type: src.type, params: src.params, cap: 10 }); setTest({ s: src, items: r.items as any, loading: false }); } catch (e) { setTest({ s: src, error: (e as Error).message, loading: false }); }
  };
  const state = (id: string): SourceState | undefined => s.source_states?.[id];
  const list = rows.filter((r) => (!filter || r.type === filter) && (!health || (state(r.id)?.health ?? 'unknown') === health));
  const healthCount = (h: string) => rows.filter((r) => r.enabled && (state(r.id)?.health ?? 'unknown') === h).length;
  const totals = { enabled: rows.filter((r) => r.enabled).length, cost: Object.values(s.source_stats).reduce((a, x) => a + x.cost, 0) };
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Select label="类型" value={filter} onChange={setFilter} options={[{ value: '', label: `全部类型（${rows.length}）` }, ...SOURCE_TYPES.map((t) => ({ value: t, label: `${SOURCE_TYPE_LABEL[t]}（${rows.filter((r) => r.type === t).length}）` }))]} />
        <Select label="状态" value={health} onChange={setHealth} options={[{ value: '', label: '全部状态' }, ...SOURCE_HEALTH.map((h) => ({ value: h, label: `${SOURCE_HEALTH_LABEL[h]}（${healthCount(h)}）` }))]} />
        <span className="text-sm text-fg-tertiary">启用 {totals.enabled}{admin && ` · 近 7 天花费 ${fmtUsd(totals.cost)}`}{admin && s.day_spend && ` · 今天 Glasser ${fmtUsd(s.day_spend.glasser)} / ${fmtUsd(Number(s.budget.glasser_daily_usd ?? 0))}`}</span>
        {admin && s.glasser_balance != null && <span className={`text-sm ${s.glasser_balance < Number(s.budget.glasser_low_balance_usd ?? 0) ? 'font-semibold text-danger' : 'text-fg-tertiary'}`}>Glasser 余额 {fmtUsd(s.glasser_balance)}{s.glasser_balance < Number(s.budget.glasser_low_balance_usd ?? 0) ? '（低于提醒线，请充值）' : ''}</span>}
        {admin && <button type="button" className="btn-secondary btn-sm ml-auto" onClick={() => setEditing({ isNew: true, draft: { id: `src-${Date.now().toString(36)}`, type: 'changelog', name: '', enabled: true, dataset: 'product_intel', params: {}, product: '', cap: 10, schedule: 'daily', note: '', added_by: '', added_at: new Date().toISOString().slice(0, 10) } })}>+ 新增信息源</button>}
      </div>
      <div className="overflow-x-auto rounded-xl border border-border-l1">
        <table className={`w-full ${admin ? 'min-w-[78rem]' : 'min-w-[56rem]'} text-sm`}>
          <thead className="bg-surface-l1 text-left text-xs text-fg-tertiary"><tr>{['启用', '信息源', '状态', '产品', '7 天抓取', '相关率', '有用率', ...(admin ? ['花费', '每条有用成本'] : []), admin ? '频率与额度' : '频率', '类型', '参数', ...(admin ? ['操作'] : [])].map((h) => <th key={h} scope="col" className="whitespace-nowrap px-3 py-2 font-medium">{h}</th>)}</tr></thead>
          <tbody>
            {list.map((r) => { const x = st(r.id); return (
              <tr key={r.id} className={`border-t border-border-l1 align-top ${r.enabled ? '' : 'opacity-50'}`}>
                <td className="px-3 py-2"><input type="checkbox" aria-label={`启用 ${r.name}`} checked={r.enabled} disabled={!admin} onChange={(e) => setRows(rows.map((y) => (y.id === r.id ? { ...y, enabled: e.target.checked } : y)))} /></td>
                <td className="px-3 py-2 font-medium"><Link to={`/stream?source=${encodeURIComponent(r.id)}&mode=all&days=30`} className="hover:underline">{r.name}</Link>
                  {x?.last_error_at && (!x.last_run || x.last_error_at > x.last_run) && <div className="mt-0.5 max-w-[18rem] text-xs text-danger" title={x.last_error}>正在报错：{x.last_error?.slice(0, 80)}</div>}
                  {r.note && <div className="text-xs text-fg-quaternary">{r.note}</div>}</td>
                <td className="whitespace-nowrap px-3 py-2"><HealthCell x={state(r.id)} /></td>
                <td className="whitespace-nowrap px-3 py-2 text-fg-secondary">{r.product || <span className="text-fg-quaternary">领域</span>}</td>
                <td className="whitespace-nowrap px-3 py-2 tabular-nums">{x ? <>{x.records}（新 {x.new_records}）{x.new_ratio !== undefined && x.new_ratio < 0.5 && x.cost > 0 && <div className="text-xs text-danger" title="付费源按抓回条数计费，新增占比低说明在为已经入库的内容付钱">新增只占 {Math.round(x.new_ratio * 100)}%</div>}</> : <span className="text-fg-quaternary">—</span>}</td>
                <td className="whitespace-nowrap px-3 py-2 tabular-nums">{x?.labeled ? pct(x.relevant, x.labeled) : <span className="text-fg-quaternary">—</span>}</td>
                <td className="whitespace-nowrap px-3 py-2 tabular-nums">{x?.labeled ? pct(x.useful, x.labeled) : <span className="text-fg-quaternary">—</span>}</td>
                {admin && <td className="whitespace-nowrap px-3 py-2 tabular-nums">{x?.cost ? fmtUsd(x.cost) : <span className="text-fg-quaternary">免费</span>}</td>}
                {admin && <td className="whitespace-nowrap px-3 py-2 tabular-nums">{!x?.cost ? <span className="text-fg-quaternary">—</span> : x.cost_per_useful !== undefined ? `$${x.cost_per_useful.toFixed(3)}` : <span className="text-danger">无产出</span>}</td>}
                <td className="whitespace-nowrap px-3 py-2 tabular-nums"><QuotaCell r={r} x={state(r.id)} admin={admin} /></td>
                <td className="whitespace-nowrap px-3 py-2 text-fg-secondary">{SOURCE_TYPE_LABEL[r.type]}</td>
                <td className="max-w-[14rem] truncate px-3 py-2 font-mono text-xs text-fg-secondary" title={paramOf(r)}>{paramOf(r)}</td>
                {admin && <td className="whitespace-nowrap px-3 py-2"><><button type="button" className="btn-ghost btn-sm" onClick={() => setEditing({ isNew: false, draft: r })}>编辑</button><button type="button" className="btn-ghost btn-sm text-danger" onClick={() => setRows(rows.filter((y) => y.id !== r.id))}>删除</button></></td>}
              </tr>); })}
          </tbody>
        </table>
      </div>
      {admin && <SaveBar mut={mut} dirty={dirty} onSave={(reason) => mut.mutate({ value: rows, reason })} />}
      {editing && (
        <Modal title={editing.isNew ? '新增信息源' : '编辑信息源'} onClose={() => setEditing(null)}>
          <SourceEditor s={editing.draft} setS={(draft) => setEditing({ ...editing, draft })} onTest={runTest} />
          <div className="mt-4 flex gap-2"><button type="button" className="btn-filled" onClick={() => { const v = editing.draft; setRows(editing.isNew ? [...rows, v] : rows.map((r) => (r.id === v.id ? v : r))); setEditing(null); }}>确定（还需点保存）</button></div>
        </Modal>
      )}
      {test && (
        <Modal title={`试抓：${test.s.name || paramOf(test.s)}`} onClose={() => setTest(null)}>
          {test.loading ? <p className="text-sm text-fg-secondary">抓取中…付费源经 Glasser 抓取，通常几秒到一分钟。</p> : test.error ? <ErrorBox error={test.error} /> : test.items?.length ? (
            <ul className="space-y-3">{test.items.map((it, i) => <li key={i} className="rounded-lg bg-surface-l1 p-3 text-sm"><a href={it.url} target="_blank" rel="noopener noreferrer" className="font-medium hover:underline">{it.title || (it.text ?? '').slice(0, 80)}</a><p className="mt-1 text-fg-secondary line-clamp-2">{it.text}</p><p className="mt-1 text-xs text-fg-quaternary">{it.author} {it.community && `· ${it.community}`}</p></li>)}</ul>
          ) : <Empty text="没抓到内容，检查参数" />}
        </Modal>
      )}
    </div>
  );
}

// ---------- 产品 ----------
function ProductsTab({ s, admin }: { s: StrategyView; admin: boolean }) {
  const [rows, setRows] = useState(s.products);
  const [track, setTrack] = useState('');
  const mut = useSave('products');
  const dirty = JSON.stringify(rows) !== JSON.stringify(s.products);
  const upd = (name: string, patch: Partial<Product>) => setRows(rows.map((r) => (r.name === name ? { ...r, ...patch } : r)));
  // 按赛道排在一起看；筛选只影响显示，保存的仍是整份名单
  const shown = rows.filter((p) => !track || p.tracks.includes(track as Track)).sort((x, y) => TRACKS.indexOf(x.track) - TRACKS.indexOf(y.track));
  // 改主赛道时把它挪到全部赛道的第一位，其余赛道保留
  const setMain = (p: Product, t: Track) => upd(p.name, { track: t, tracks: [t, ...p.tracks.filter((x) => x !== t)] });
  return (
    <div>
      <p className="mb-3 text-sm text-fg-secondary">打标时模型按这份名单识别产品；别名用来做规则预筛和归属。一个产品可以挂几条赛道，第一条是主赛道；打标时名单内产品的赛道只会落在它挂的赛道里。名单外的产品会出现在首页的「新产品」里，反复出现的由复盘 Agent 提议加入。</p>
      <dl className="mb-3 grid gap-x-4 gap-y-1 text-sm text-fg-tertiary sm:grid-cols-2">
        {TRACKS.map((t) => <div key={t}><dt className="inline font-medium text-fg-secondary">{TRACK_LABEL[t]}：</dt> <dd className="inline">{TRACK_HINT[t]}</dd></div>)}
      </dl>
      <div className="mb-3"><Select label="赛道" value={track} onChange={setTrack} options={[{ value: '', label: `全部赛道（${rows.length}）` }, ...TRACKS.map((t) => ({ value: t, label: `${TRACK_LABEL[t]}（${rows.filter((r) => r.tracks.includes(t)).length}）` }))]} /></div>
      <div className="overflow-x-auto rounded-xl border border-border-l1">
        <table className="w-full min-w-[50rem] text-sm">
          <thead className="bg-surface-l1 text-left text-xs text-fg-tertiary"><tr>{['启用', 'slug', '名称', '档位', '主赛道', '别名（逗号分隔）', '官网', ''].map((h) => <th key={h} scope="col" className="px-3 py-2 font-medium">{h}</th>)}</tr></thead>
          <tbody>{shown.map((p) => (
            <tr key={p.name} className="border-t border-border-l1">
              <td className="px-3 py-2"><input type="checkbox" aria-label={`启用 ${p.label}`} checked={p.enabled} disabled={!admin} onChange={(e) => upd(p.name, { enabled: e.target.checked })} /></td>
              <td className="px-3 py-2 font-mono text-xs">{p.name}{p.is_own && <span className="ml-1 text-accent">Wizstar</span>}</td>
              <td className="px-3 py-2"><input className="input input-sm w-36" aria-label="名称" value={p.label} disabled={!admin} onChange={(e) => upd(p.name, { label: e.target.value })} /></td>
              <td className="px-3 py-2">
                <select className="input input-sm w-28" aria-label={`${p.label} 的档位`} value={p.tier} disabled={!admin} onChange={(e) => upd(p.name, { tier: e.target.value as ProductTier })}>
                  {PRODUCT_TIERS.map((t) => <option key={t} value={t}>{PRODUCT_TIER_LABEL[t]}</option>)}
                </select>
              </td>
              <td className="px-3 py-2">
                <select className="input input-sm w-36" aria-label={`${p.label} 的主赛道`} value={p.track} disabled={!admin} onChange={(e) => setMain(p, e.target.value as Track)}>
                  {TRACKS.map((t) => <option key={t} value={t}>{TRACK_LABEL[t]}</option>)}
                </select>
                {p.tracks.length > 1 && <div className="mt-1 text-xs text-fg-tertiary">也挂：{p.tracks.slice(1).map((t) => TRACK_LABEL[t]).join('、')}</div>}
              </td>
              <td className="px-3 py-2"><input className="input input-sm min-w-64 font-mono" aria-label="别名" value={p.aliases.join(', ')} disabled={!admin} onChange={(e) => upd(p.name, { aliases: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} /></td>
              <td className="px-3 py-2"><input className="input input-sm w-48" aria-label="官网" value={p.website} disabled={!admin} onChange={(e) => upd(p.name, { website: e.target.value })} /></td>
              <td className="px-3 py-2">{admin && !p.is_own && <button type="button" className="btn-ghost btn-sm text-danger" onClick={() => setRows(rows.filter((r) => r.name !== p.name))}>删除</button>}</td>
            </tr>))}
          </tbody>
        </table>
      </div>
      {admin && <div className="mt-3"><button type="button" className="btn-secondary btn-sm" onClick={() => { const slug = prompt('新产品 slug（小写字母数字连字符）'); if (slug && /^[a-z0-9][a-z0-9-]*$/.test(slug) && !rows.some((r) => r.name === slug)) { const t = (track || DEFAULT_TRACK) as Track; setRows([...rows, { name: slug, label: slug, is_own: false, enabled: true, tier: 'extended', track: t, tracks: [t], aliases: [], website: '', note: '' }]); } }}>+ 新增产品</button></div>}
      {admin && <SaveBar mut={mut} dirty={dirty} onSave={(reason) => mut.mutate({ value: rows, reason })} />}
    </div>
  );
}

// ---------- 提示词 ----------
function PromptsTab({ s, admin }: { s: StrategyView; admin: boolean }) {
  const [cur, setCur] = useState('enrich');
  const [texts, setTexts] = useState<Record<string, string>>(Object.fromEntries(s.prompts.map((p) => [p.name, p.text])));
  const mut = useSave('prompts');
  const p = s.prompts.find((x) => x.name === cur)!;
  const dirty = s.prompts.some((x) => texts[x.name] !== x.text);
  const LABEL: Record<string, string> = { enrich: '打标', cluster: '归并话题', consolidate: '话题去重', merge_check: '去重复核', digest: '写简报', weekly: '写周报', review: '策略复盘', audit: '热点质检' };
  return (
    <div>
      <Tabs value={cur} onChange={setCur} items={s.prompts.map((x) => ({ value: x.name, label: `${LABEL[x.name] ?? x.name}${x.customized ? ' ·已改' : ''}` }))} />
      <p className="mt-3 text-sm text-fg-secondary">{cur === 'enrich' ? '判断每条内容相关不相关、有没有用、属于哪类信号。必须保留 {{PRODUCTS}} 占位符，运行时替换成产品名单。' : cur === 'cluster' ? '把新内容归进已有话题或新建话题。{{KIND}} 会替换成话题类型。' : cur === 'consolidate' ? '每天早上把说同一件事的话题并到一起。{{KIND}} 会替换成话题类型。' : cur === 'digest' ? '写简报的要点与正文。{{PERIOD_LABEL}} 会替换成「今日」或「近 7 天」。' : cur === 'weekly' ? '每周三写上一周三到本周二的周报（HTML 正文）。改的时候保留输出格式（title / headline / body_html）和可用的标签与类名说明。' : '复盘 Agent 看每个源的效果和访客建议，提改法。输出必须是 JSON，改的时候保留格式说明。'}</p>
      <textarea className="textarea mt-3 min-h-[28rem]" value={texts[cur] ?? ''} disabled={!admin} onChange={(e) => setTexts({ ...texts, [cur]: e.target.value })} aria-label={`${cur} 提示词`} />
      {admin && (
        <div className="flex flex-wrap items-center gap-2">
          {/* 只提交改过的或本来就自定义的；没动过的发空串，继续跟随仓库里的默认提示词 */}
          <SaveBar mut={mut} dirty={dirty} onSave={(reason) => mut.mutate({ value: Object.fromEntries(s.prompts.map((x) => [x.name, texts[x.name] !== x.text ? texts[x.name] : x.customized ? x.text : ''])), reason })} />
          {p.customized && <button type="button" className="btn-ghost btn-sm mt-4" onClick={() => mut.mutate({ value: Object.fromEntries(s.prompts.map((x) => [x.name, x.name === cur ? '' : (x.customized ? texts[x.name] : '')])), reason: `恢复 ${cur} 默认提示词` })}>恢复默认</button>}
        </div>
      )}
    </div>
  );
}

// ---------- 预算 ----------
const BUDGET_LABEL: Record<string, string> = { monthly_cap_usd: '产品情报每月上限（美元）', marketing_ugc_daily_usd: '营销爆款每日预算（美元）', marketing_ugc_monthly_usd: '营销爆款每月上限（美元）', competitor_stop_usd: '停止非自家采集的线（美元）', glasser_daily_usd: 'Glasser 每日预算（美元，不含自家产品）', glasser_price_per_item: 'Glasser 估算单价（美元 / 条，只用于分额度）', glasser_low_balance_usd: 'Glasser 余额提醒线（美元）', llm_cache_in_per_1m: '模型缓存输入价 / 百万 token（非峰值，峰值按 2 倍）', llm_in_per_1m: '模型输入价 / 百万 token（非峰值，峰值按 2 倍）', llm_out_per_1m: '模型输出价 / 百万 token（非峰值，峰值按 2 倍）', reddit_comment_posts_per_day: '每天抓评论的帖子数', label_batch: '每批打标条数', label_max_batches_per_run: '每轮最多批数', label_concurrency: '打标并发批数', label_gap_ms: '打标批间隔（毫秒）' };
function BudgetTab({ s, admin }: { s: StrategyView; admin: boolean }) {
  const [b, setB] = useState(s.budget);
  const mut = useSave('budget');
  const dirty = JSON.stringify(b) !== JSON.stringify(s.budget);
  return (
    <div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {Object.keys(b).map((k) => <label key={k} className="text-sm text-fg-tertiary">{BUDGET_LABEL[k] ?? k}<input className="input mt-1" type="number" step="any" value={b[k]} disabled={!admin} onChange={(e) => setB({ ...b, [k]: Number(e.target.value) })} /></label>)}
      </div>
      <p className="mt-3 text-sm text-fg-secondary">产品情报本月已花 {fmtUsd(s.month_spend)}。付费源（X 与 Reddit，经 Glasser）每天抓多少条由系统按「Glasser 每日预算」和各源的真实新增量、单条有用内容成本来分；到「停止线」后只跑自家产品的付费源，到「产品情报每月上限」后连打标也停。营销爆款按自己的每日预算与每月上限单独计算，两边互不挤占。</p>
      {admin && <SaveBar mut={mut} dirty={dirty} onSave={(reason) => mut.mutate({ value: b, reason })} />}
    </div>
  );
}

// ---------- 版本 ----------
function VersionsTab({ s, admin }: { s: StrategyView; admin: boolean }) {
  const qc = useQueryClient();
  const rb = useMutation({ mutationFn: (v: number) => api.rollback(v, `回滚到第 ${v} 版`), onSuccess: () => qc.invalidateQueries({ queryKey: ['strategy'] }) });
  const KEY_LABEL: Record<string, string> = { products: '产品', sources: '信息源', budget: '预算', prompts: '提示词' };
  return (
    <div>
      {rb.error && <ErrorBox error={rb.error} />}
      <ul className="divide-y divide-border-l1 rounded-xl border border-border-l1">
        {s.versions.map((v, i) => (
          <li key={v.version} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
            <span className="w-14 font-mono tabular-nums">v{v.version}</span>
            <span className="flex-1 min-w-48">{v.reason || '—'}<span className="ml-2 text-xs text-fg-tertiary">改了 {v.changed_keys.map((k) => KEY_LABEL[k] ?? k).join('、')}</span></span>
            <span className="text-xs text-fg-tertiary">{v.created_by} · {fmtDateTime(v.created_at)}</span>
            {admin && i > 0 && <button type="button" className="btn-ghost btn-sm" disabled={rb.isPending} onClick={() => { if (confirm(`回滚到第 ${v.version} 版？会生成一个新版本。`)) rb.mutate(v.version); }}>回滚到这版</button>}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------- 提案 ----------
function ChangeLine({ c, s }: { c: Change; s: StrategyView }) {
  const name = c.key === 'sources' ? s.sources.find((x) => x.id === c.id)?.name : c.key === 'products' ? s.products.find((x) => x.name === c.id)?.label : c.field;
  const KEY: Record<string, string> = { sources: '信息源', products: '产品', budget: '预算', prompts: '提示词' };
  const OP: Record<string, string> = { add: '新增', update: '修改', remove: '删除', set: '整体替换' };
  return (
    <li className="rounded-lg bg-surface-l1 p-3 text-sm">
      <span className="font-medium">{OP[c.op]}{KEY[c.key]}</span>{name || c.id ? <span className="ml-1">「{name || c.id}」</span> : null}
      {c.value !== undefined && <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-xs text-fg-secondary">{typeof c.value === 'object' ? JSON.stringify(c.value, null, 1) : String(c.value)}</pre>}
    </li>
  );
}
function ProposalCard({ p, s, admin, target = false }: { p: Proposal; s: StrategyView; admin: boolean; target?: boolean }) {
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const [open, setOpen] = useState(p.status === 'pending');
  const mut = useMutation({ mutationFn: (d: 'approve' | 'reject') => api.decide(p.proposal_id, d, note), onSuccess: () => { qc.invalidateQueries({ queryKey: ['proposals'] }); qc.invalidateQueries({ queryKey: ['strategy'] }); } });
  const STATUS: Record<string, string> = { pending: '待审批', approved: '已批准', rejected: '已拒绝' };
  const auto = p.status === 'approved' && p.decided_by.startsWith('agent:');   // 收紧且可回滚的改动由复盘 Agent 自己落地
  return (
    // id 供营销「对标账号」页的「去批准跟踪」深链：/strategy/proposals#proposal-<id>
    <li id={`proposal-${p.proposal_id}`} className={`card scroll-mt-20 p-5 ${target ? 'ring-2 ring-accent/50' : ''}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`text-xs font-medium ${p.status === 'pending' ? 'text-warning' : p.status === 'approved' ? 'text-success' : 'text-fg-quaternary'}`}>{STATUS[p.status]}</span>
        <span className="text-xs text-fg-tertiary">{p.created_by === 'agent:review' ? '复盘 Agent' : p.created_by} · {fmtDateTime(p.created_at)}</span>
        {auto && <span className="rounded-full border border-border-l1 px-2 py-0.5 text-[11px] text-fg-tertiary">自动采纳</span>}
        {p.applied_version > 0 && <span className="text-xs text-fg-tertiary">→ v{p.applied_version}</span>}
        <button type="button" className="ml-auto text-xs text-fg-link" onClick={() => setOpen(!open)}>{open ? '收起' : '展开'}</button>
      </div>
      <h3 className="mt-1 text-base font-semibold">{p.title}</h3>
      <p className="mt-1 text-sm text-fg-secondary">{p.reason}</p>
      {open && (
        <div className="mt-3 space-y-3">
          {p.evidence && <div className="rounded-lg border border-border-l1 p-3 text-sm"><div className="kicker mb-1">依据</div><Markdown text={p.evidence} /></div>}
          <div><div className="kicker mb-1">改动</div><ul className="space-y-2">{p.changes.map((c, i) => <ChangeLine key={i} c={c} s={s} />)}</ul></div>
          {p.status !== 'pending' && <p className="text-sm text-fg-tertiary">{auto ? '复盘 Agent' : p.decided_by} 于 {fmtDateTime(p.updated_at)} {p.status === 'approved' ? '批准' : '拒绝'}{p.decision_note && `：${p.decision_note}`}{auto && '（可在版本列表回滚）'}</p>}
          {p.status === 'pending' && admin && (
            <div className="flex flex-wrap items-center gap-2">
              <input className="input w-full sm:w-72" placeholder="备注（拒绝时写原因，Agent 下次会看）" value={note} onChange={(e) => setNote(e.target.value)} />
              <button type="button" className="btn-filled" disabled={mut.isPending} onClick={() => mut.mutate('approve')}>批准，下一轮生效</button>
              <button type="button" className="btn-secondary" disabled={mut.isPending} onClick={() => mut.mutate('reject')}>拒绝</button>
              {mut.error && <span className="text-sm text-danger">{String((mut.error as Error).message)}</span>}
            </div>
          )}
        </div>
      )}
    </li>
  );
}
/** 质检：热点里「只读标题会误解原文」的疑似条目。采纳 = 写一条 topic 的人工修正，立即生效，模型以后也不会覆盖它。 */
function AuditSection({ a }: { a: AuditReport }) {
  const qc = useQueryClient();
  const [done, setDone] = useState<Record<string, '已采纳' | '已忽略'>>({});
  const adopt = useMutation({
    mutationFn: (x: AuditReport['suspects'][number]) => api.override({ platform: x.platform, external_id: x.external_id, field: 'topic', value: x.fix }),
    onSuccess: (_r, x) => { setDone((d) => ({ ...d, [x.id]: '已采纳' })); void qc.invalidateQueries({ queryKey: ['brief'] }); },
  });
  return (
    <Section title="标题与原文不符的疑似条目" kicker={`质检 · ${fmtDateTime(a.at)} · 抽查 ${a.checked} 条`}>
      {a.suspects.length === 0 ? <p className="text-sm text-fg-secondary">这一轮抽查没有发现问题。</p> : (
        <ul className="divide-y divide-border-subtle">
          {a.suspects.map((x) => (
            <li key={x.id} className="py-3 text-sm">
              <div className="flex flex-wrap items-center gap-2"><span className="rounded bg-danger/10 px-1.5 py-0.5 text-xs font-medium text-danger">{x.problem || '疑似有误'}</span><span className="text-fg-tertiary line-through">{x.topic}</span></div>
              <div className="mt-1 font-medium">建议改为：{x.fix}</div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {done[x.id] ? <span className="text-xs text-fg-tertiary">{done[x.id]}</span> : (
                  <>
                    <button type="button" className="btn-secondary btn-sm" disabled={adopt.isPending} onClick={() => adopt.mutate(x)}>采纳改写</button>
                    <button type="button" className="btn-ghost btn-sm" onClick={() => setDone((d) => ({ ...d, [x.id]: '已忽略' }))}>忽略</button>
                  </>
                )}
                {x.url && <a className="text-xs text-fg-link hover:underline" href={x.url} target="_blank" rel="noopener noreferrer">看原文 ↗</a>}
              </div>
            </li>
          ))}
        </ul>
      )}
      {adopt.error && <p className="mt-2 text-sm text-danger">{String((adopt.error as Error).message)}</p>}
    </Section>
  );
}

const ratePct = (x: number) => `${(x * 100).toFixed(1)}%`;
/** 变化超过 5 个百分点才提示，避免小样本抖动天天标红。 */
function DriftCell({ label, now, prev, hint }: { label: string; now: number; prev?: number; hint: string }) {
  const delta = prev === undefined ? 0 : now - prev, moved = Math.abs(delta) >= 0.05;
  return (
    <div className="min-w-0">
      <dt className="text-xs text-fg-tertiary">{label}</dt>
      <dd className="mt-1 text-xl font-semibold tabular-nums">{ratePct(now)}</dd>
      <dd className={`mt-0.5 text-xs ${moved ? 'font-medium text-danger' : 'text-fg-tertiary'}`}>{prev === undefined ? hint : `前 7 天 ${ratePct(prev)}${moved ? `，${delta > 0 ? '升' : '降'}了 ${(Math.abs(delta) * 100).toFixed(1)} 个点` : ''}`}</dd>
    </div>
  );
}
function QualitySection({ q }: { q: QualityDrift }) {
  return (
    <Section title="模型判断有没有在漂" kicker={`近 ${q.days} 天 ${q.now.labeled} 条 · 对比前 ${q.days} 天 ${q.prev.labeled} 条`}>
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <DriftCell label="相关率" now={q.now.relevant_rate} prev={q.prev.relevant_rate} hint="" />
        <DriftCell label="有用率（相关里）" now={q.now.useful_rate} prev={q.prev.useful_rate} hint="" />
        <DriftCell label="人工改过的比例" now={q.now.override_rate} prev={q.prev.override_rate} hint="" />
        <DriftCell label="需求求助与用户卡点里只有 1 条的话题" now={q.pain_singleton_rate} hint={`共 ${q.pain_topics} 个话题，越高说明归并越碎`} />
      </dl>
      <p className="mt-3 text-xs text-fg-tertiary">相关率或有用率突然变化，多半是信息源或提示词出了问题；人工改得多，说明模型判得不准。</p>
    </Section>
  );
}

function ProposalsTab({ s, admin }: { s: StrategyView; admin: boolean }) {
  const q = useQuery({ queryKey: ['proposals'], queryFn: () => api.proposals() });
  const items = q.data?.items ?? [];
  const pending = items.filter((p) => p.status === 'pending'), done = items.filter((p) => p.status !== 'pending');
  const loc = useLocation();
  const target = loc.hash.startsWith('#proposal-') ? loc.hash.slice('#proposal-'.length) : '';
  useEffect(() => {
    if (target && q.data) document.getElementById(`proposal-${target}`)?.scrollIntoView({ block: 'start' });
  }, [target, q.data]);
  return (
    <div className="space-y-5">
      {q.data?.last_review && <Section title="上一次复盘怎么说" kicker={`复盘 Agent · ${fmtDateTime(q.data.last_review.at)}`}><Markdown text={q.data.last_review.assessment} /></Section>}
      {admin && q.data?.last_audit && <AuditSection a={q.data.last_audit} />}
      {admin && q.data?.quality && <QualitySection q={q.data.quality} />}
      {q.error && <ErrorBox error={q.error} />}
      <div>
        <h3 className="mb-3 text-lg font-semibold">待审批（{pending.length}）</h3>
        {q.isLoading ? <Loading /> : pending.length ? <ul className="space-y-3">{pending.map((p) => <ProposalCard key={p.proposal_id} p={p} s={s} admin={admin} target={p.proposal_id === target} />)}</ul> : <Empty text="没有待审批的提案" hint="复盘 Agent 每天早上跑一次；也可以在任务页手动跑「策略复盘」" />}
      </div>
      {done.length > 0 && <div><h3 className="mb-3 text-lg font-semibold">历史</h3><ul className="space-y-3">{done.map((p) => <ProposalCard key={p.proposal_id} p={p} s={s} admin={admin} />)}</ul></div>}
    </div>
  );
}

// ---------- 访客建议 ----------
const FB_STATUS: Record<string, { label: string; cls: string }> = { pending: { label: '待处理', cls: 'text-warning' }, adopted: { label: '已采纳', cls: 'text-success' }, dismissed: { label: '已忽略', cls: 'text-fg-quaternary' } };
function FeedbackCard({ f }: { f: Feedback }) {
  const qc = useQueryClient();
  const [note, setNote] = useState(f.note);
  const mut = useMutation({ mutationFn: (st: 'adopted' | 'dismissed' | 'pending') => api.decideFeedback(f.feedback_id, st, note), onSuccess: () => qc.invalidateQueries({ queryKey: ['feedback'] }) });
  return (
    <li className="card p-5">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="chip chip-sm">{f.kind}</span>
        <span className={`font-medium ${FB_STATUS[f.status]?.cls ?? ''}`}>{FB_STATUS[f.status]?.label ?? f.status}</span>
        <span className="text-fg-tertiary">{fmtDateTime(f.created_at)}</span>
        {f.contact && <span className="text-fg-tertiary">· 联系方式：{f.contact}</span>}
      </div>
      <p className="mt-2 whitespace-pre-wrap break-words text-base">{f.text}</p>
      {f.url && <a href={f.url} target="_blank" rel="noopener noreferrer" className="mt-1 block break-all text-sm text-fg-link hover:underline">{f.url}</a>}
      {f.status !== 'pending' && f.note && <p className="mt-2 text-sm text-fg-tertiary">{f.handled_by}：{f.note}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {f.status === 'pending' ? (
          <>
            <input className="input w-full sm:w-80" placeholder="处理说明（例如：已加为 Reddit 社区源）" aria-label="处理说明" value={note} onChange={(e) => setNote(e.target.value)} />
            <button type="button" className="btn-filled btn-sm" disabled={mut.isPending} onClick={() => mut.mutate('adopted')}>采纳</button>
            <button type="button" className="btn-secondary btn-sm" disabled={mut.isPending} onClick={() => mut.mutate('dismissed')}>忽略</button>
            {f.kind === '信息源' && <Link to="/strategy/sources" className="btn-ghost btn-sm">去加信息源 →</Link>}
            {f.kind === '产品' && <Link to="/strategy/products" className="btn-ghost btn-sm">去改产品名单 →</Link>}
          </>
        ) : <button type="button" className="btn-ghost btn-sm" disabled={mut.isPending} onClick={() => mut.mutate('pending')}>改回待处理</button>}
        {mut.error && <span className="text-sm text-danger">{String((mut.error as Error).message)}</span>}
      </div>
    </li>
  );
}
function FeedbackTab() {
  const q = useQuery({ queryKey: ['feedback', 'all'], queryFn: () => api.feedback() });
  const items = q.data?.items ?? [];
  const pending = items.filter((f) => f.status === 'pending'), done = items.filter((f) => f.status !== 'pending');
  return (
    <div className="space-y-5">
      <p className="text-sm text-fg-secondary">访客匿名提交的「还该看什么」。每天早上的策略复盘会把近 14 天待处理的建议当线索读，靠谱的会变成提案；你也可以直接在这里采纳或忽略。</p>
      {q.error && <ErrorBox error={q.error} />}
      {q.isLoading ? <Loading /> : pending.length ? <ul className="space-y-3">{pending.map((f) => <FeedbackCard key={f.feedback_id} f={f} />)}</ul> : <Empty text="没有待处理的建议" />}
      {done.length > 0 && <div><h3 className="mb-3 text-base font-semibold text-fg-secondary">已处理</h3><ul className="space-y-3">{done.map((f) => <FeedbackCard key={f.feedback_id} f={f} />)}</ul></div>}
    </div>
  );
}

export function Strategy() {
  const { user } = useAuth();
  const admin = Boolean(user);
  const { tab: raw } = useParams();
  const nav = useNavigate();
  const [feedback, setFeedback] = useState(false);
  const tabs = TABS.filter((t) => !t.admin || admin);
  const tab = tabs.some((t) => t.value === raw) ? raw! : admin ? 'proposals' : 'sources';
  const q = useQuery({ queryKey: ['strategy'], queryFn: api.strategy });
  const pend = useQuery({ queryKey: ['proposals'], queryFn: () => api.proposals(), enabled: admin });
  const fb = useQuery({ queryKey: ['feedback', 'pending'], queryFn: () => api.feedback('pending'), enabled: admin });
  const s = q.data;
  // 只算当前策略里的源：历史导入（种子数据）和已删除的源不计入「近 7 天新入库」
  const stats = s ? s.sources.map((x) => s.source_stats[x.id]).filter(Boolean) : [];
  const pendingProposals = pend.data?.items.filter((p) => p.status === 'pending').length ?? 0;
  return (
    <Page eyebrow="白盒策略" title="策略中心" intro="雷达抓什么、怎么判断，全部公开。每天早上复盘 Agent 会看效果提改法，管理员批准后下一轮生效。"
      actions={!admin && <button type="button" className="btn-secondary" onClick={() => setFeedback(true)}><MessageSquarePlus size={16} aria-hidden="true" />提建议</button>}>
      {q.error && <ErrorBox error={q.error} />}
      {s && (
        <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="当前版本" value={`v${s.versions[0]?.version ?? 1}`} hint={s.versions[0] ? `${s.versions[0].created_by === 'system' ? '初始' : s.versions[0].created_by} · ${fmtDateTime(s.versions[0].created_at)}` : ''} />
          <Stat label="启用的信息源" value={s.sources.filter((x) => x.enabled).length} hint={`盯着 ${s.products.filter((p) => p.enabled).length} 个产品`} />
          <Stat label="近 7 天新入库" value={stats.reduce((a, x) => a + x.new_records, 0)} hint={`其中有用 ${stats.reduce((a, x) => a + x.useful, 0)} 条`} />
          {admin
            ? <Stat label="待你处理" value={pendingProposals + (fb.data?.pending ?? 0)} hint={`提案 ${pendingProposals} · 访客建议 ${fb.data?.pending ?? 0}`} accent={pendingProposals + (fb.data?.pending ?? 0) > 0} />
            : <Stat label="策略改过" value={`${Math.max(0, (s.versions[0]?.version ?? 1) - 1)} 次`} hint="每次改动都有版本记录" />}
        </div>
      )}
      {admin && Boolean(s?.pipeline_errors?.length) && (
        <div role="alert" className="mb-5 rounded-lg border border-danger/40 bg-danger/5 p-4 text-sm">
          <p className="font-medium text-danger">采集流程正在报错，这一类数据整段进不来</p>
          <ul className="mt-2 space-y-1 text-fg-secondary">
            {s!.pipeline_errors!.map((e) => <li key={e.step}><span className="font-mono text-xs">{e.step}</span>：近 7 天失败 {e.failed_runs} 次，最近 {fmtDateTime(e.last_error_at)}。{e.last_error.slice(0, 160)}</li>)}
          </ul>
        </div>
      )}
      <Tabs label="策略分区" value={tab} onChange={(v) => nav(`/strategy/${v}`)} items={tabs.map((t) => ({ ...t, count: t.value === 'proposals' ? pendingProposals : t.value === 'feedback' ? fb.data?.pending : undefined }))} />
      <div className="mt-5">
        {!s ? <Loading /> : (
          <div key={`${tab}-${s.versions[0]?.version}`}>
            {tab === 'proposals' && <ProposalsTab s={s} admin={admin} />}
            {tab === 'feedback' && <FeedbackTab />}
            {tab === 'sources' && <SourcesTab s={s} admin={admin} />}
            {tab === 'products' && <ProductsTab s={s} admin={admin} />}
            {tab === 'prompts' && <PromptsTab s={s} admin={admin} />}
            {tab === 'budget' && <BudgetTab s={s} admin={admin} />}
            {tab === 'versions' && <VersionsTab s={s} admin={admin} />}
          </div>
        )}
      </div>
      {feedback && <FeedbackDialog onClose={() => setFeedback(false)} />}
    </Page>
  );
}
