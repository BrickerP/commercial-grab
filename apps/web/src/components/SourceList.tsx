import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { COLLECT_DATASETS, DATASETS, SOURCE_HEALTH_LABEL, SOURCE_PROVIDER, SOURCE_TYPES, SOURCE_TYPE_LABEL, TRACKS, isTaskPending, type Source, type SourceHealth } from '@medo-radar/shared';
import { useState } from 'react';
import { api, type Mention, type StrategyView } from '../lib/api';
import { fmtDateTime, pct, platformName, trackName } from '../lib/format';
import { Empty, ErrorBox, Loading, Modal, Select } from './ui';
import { ExtLink } from './wiz';
import { useStrategyEdit } from './useStrategyEdit';
import { DiscoveryAccess } from './DiscoveryAccess';

const singleField: Partial<Record<Source['type'], [string, string]>> = {
  x_search: ['query', '搜索表达'], x_account: ['handle', '账号（不含 @）'], reddit_subreddit: ['subreddit', '社区名（不含 r/）'],
  reddit_keyword: ['keyword', '关键词'], hn_query: ['query', '搜索词'], feed: ['url', '订阅地址'], changelog: ['url', '页面地址'],
};
const sourceLabel = (r: Source) => r.type === 'monid' ? platformName(r.params.platform || '公开平台') : SOURCE_TYPE_LABEL[r.type];
const healthLabel: Record<SourceHealth, string> = { ...SOURCE_HEALTH_LABEL, unknown: '待评估' };
const title = (r: Source) => {
  const key = singleField[r.type]?.[0];
  if (key) return r.params[key];
  if (r.type === 'ugc_ads') return r.params.advertiser || r.params.domain;
  if (r.type === 'monid') {
    try {
      const p = JSON.parse(r.params.input || '{}');
      return String(p.query ?? p.q ?? p.keyword ?? p.searchTerm ?? p.url ?? p.term ?? '');
    } catch { return ''; }
  }
  return '';
};
const sourceHealth = (s: StrategyView, row: Source) => {
  const state = s.source_states?.[row.id];
  const stats = s.source_stats[row.id];
  const lateError = Boolean(stats?.last_error_at && (!stats.last_run || stats.last_error_at > stats.last_run));
  const health = lateError && state?.health !== 'failed' ? 'degraded' : state?.health ?? 'unknown';
  return { state, stats, health, lateError, issue: row.enabled && (lateError || health === 'failed' || health === 'degraded') };
};

/** 试抓任务的输出是 { costUsd, items }；输出被截断或格式不对时返回 null。 */
function previewItems(raw: string): Partial<Mention>[] | null {
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value?.items) ? value.items : null;
  } catch { return null; }
}

function Preview({ items }: { items: Partial<Mention>[] }) {
  if (!items.length) return <p className="manage-meta">没有找到可展示的原文。</p>;
  return (
    <ol className="divide-y divide-border-l1">
      {items.map((item, i) => <li key={item.external_id || i} className="py-2">
        <p className="text-sm leading-relaxed">{item.title || item.summary_zh || item.text?.slice(0, 200) || '公开原文'}</p>
        {item.title && item.text && <p className="manage-meta mt-1">{item.text.slice(0, 180)}</p>}
        <p className="manage-meta">{item.published_at && fmtDateTime(item.published_at)}　{item.url && <ExtLink href={item.url}>查看原文 ↗</ExtLink>}</p>
      </li>)}
    </ol>
  );
}

function Recent({ source }: { source: Source }) {
  const q = useQuery({
    queryKey: ['source-preview', source.id],
    queryFn: async () => {
      if (source.type !== 'ugc_ads') {
        const result = await api.mentions({ days: 30, source_id: source.id, relevant_only: 0, limit: 5 });
        return result.items;
      }
      const ads = await api.ads({ product: source.product, days: 30 });
      return ads.items.filter((ad) => ad.network === source.params.network &&
        (ad.network === 'meta' ? ad.page_id === source.params.page_id : ad.domain === source.params.domain))
        .slice(0, 5).map((ad) => ({ external_id: ad.ad_id, title: ad.title, text: ad.text, url: ad.landing_url, published_at: ad.started_at }));
    },
  });
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return <Loading lines={2} />;
  return <Preview items={q.data} />;
}

function SourceEditor({ original, strategy, onClose, onDone }: {
  original?: Source; strategy: StrategyView; onClose: () => void; onDone: (version: number) => void;
}) {
  const [r, set] = useState<Source>(() => original ?? {
    id: 'src-' + Date.now().toString(36), type: 'changelog', dataset: 'product_intel', params: {}, name: '',
    enabled: true, product: '', cap: 10, schedule: 'daily', note: '', added_by: '', added_at: new Date().toISOString().slice(0, 10),
  });
  const [reason, setReason] = useState('');
  const mut = useStrategyEdit('sources', strategy.version, onDone);
  const qc = useQueryClient();
  const param = (key: string, value: string) => set({ ...r, params: { ...r.params, [key]: value } });
  const entry = singleField[r.type];
  // 试抓排进队列由任务进程执行：先拿任务编号，再轮询这条任务直到结束
  const submit = useMutation({
    mutationFn: (draft: Source) => api.sourceTest({
      type: draft.type, dataset: draft.dataset, params: draft.params, cap: draft.cap, product: draft.product, language: draft.language,
    }),
  });
  const runId = submit.data?.run_id;
  const run = useQuery({
    queryKey: ['source-test', runId],
    enabled: Boolean(runId),
    queryFn: async () => {
      const task = await api.task(runId!);
      if (!isTaskPending(task.status)) void qc.invalidateQueries({ queryKey: ['budget-status'] });
      return task;
    },
    refetchInterval: (q) => !q.state.error && (!q.state.data || isTaskPending(q.state.data.status)) ? 1_500 : false,
  });
  const task = run.data;
  const result = task?.status === 'done' ? previewItems(task.output) : null;
  const testPending = submit.isPending || Boolean(runId && (!task || isTaskPending(task.status)) && !run.error);
  const testing = testPending || mut.isPending;
  const resetTest = () => { if (!testPending && (submit.data || submit.error)) submit.reset(); };
  const blocked = !COLLECT_DATASETS.some((key) => key === r.dataset) ||
    r.type === 'monid' && (!r.params.provider || !r.params.endpoint || !r.params.platform);
  const paid = SOURCE_PROVIDER[r.type] === 'glasser' || (r.type === 'changelog' && r.params.role === 'wizstar_official');
  const platform = r.params.network;
  return (
    <Modal title={original ? '编辑信息源' : '新增信息源'} onClose={onClose}>
      <form className="manage-dialog manage-stack" onSubmit={(e) => {
        e.preventDefault();
        if (!testing) mut.mutate({ original, next: r, reason });
      }} onChange={resetTest}>
        <fieldset className="manage-fields" disabled={testing}>
          <label className="sm:col-span-2">名称<input required maxLength={120} className="input" value={r.name} onChange={(e) => set({ ...r, name: e.target.value })} /></label>
          <label>来源类型
            <select className="input" value={r.type} onChange={(e) => {
              const type = e.target.value as Source['type'];
              set({ ...r, type, params: type === 'ugc_ads' ? { network: 'meta' } : {}, dataset: type === 'ugc_ads' ? 'product_intel' : r.dataset });
            }}>
              {SOURCE_TYPES.map((v) => <option key={v} value={v}>{v === 'monid' ? 'Monid 公开检索' : SOURCE_TYPE_LABEL[v]}</option>)}
            </select>
          </label>
          <label>归属
            <select className="input" value={r.dataset} disabled={r.type === 'ugc_ads'} onChange={(e) => set({ ...r, dataset: e.target.value as Source['dataset'] })}>
              {!COLLECT_DATASETS.some((key) => key === r.dataset) && <option disabled value={r.dataset}>请选择采集归属</option>}
              {DATASETS.filter((d) => COLLECT_DATASETS.some((key) => key === d.id)).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </label>
          {entry && <label className="sm:col-span-2">{entry[1]}<input type={entry[0] === 'url' ? 'url' : 'text'} required className="input" value={r.params[entry[0]] ?? ''}
            onChange={(e) => param(entry[0], e.target.value)} /></label>}
          {r.type === 'ugc_ads' && <>
            <label>广告渠道<select className="input" value={platform} onChange={(e) => set({ ...r, params: { network: e.target.value, advertiser: r.params.advertiser || '' } })}>
              <option value="meta">Meta</option><option value="google">Google</option>
            </select></label>
            <label>广告主<input className="input" value={r.params.advertiser ?? ''} onChange={(e) => param('advertiser', e.target.value)} /></label>
            {platform === 'meta'
              ? <label>主页编号<input required className="input" pattern="[0-9]{5,20}" value={r.params.page_id ?? ''} onChange={(e) => param('page_id', e.target.value)} /></label>
              : <label>官网域名<input required className="input" value={r.params.domain ?? ''} onChange={(e) => param('domain', e.target.value)} /></label>}
          </>}
          {r.type === 'monid' && <>
            <label>服务商<input required className="input" value={r.params.provider ?? ''} onChange={(e) => param('provider', e.target.value)} /></label>
            <label>已授权接口<input required className="input" value={r.params.endpoint ?? ''} onChange={(e) => param('endpoint', e.target.value)} /></label>
            <label>内容平台<input required className="input" pattern="[a-z0-9_]{2,30}" value={r.params.platform ?? ''} onChange={(e) => param('platform', e.target.value)} /></label>
            <label>内容种类<input className="input" value={r.params.kind ?? ''} onChange={(e) => param('kind', e.target.value)} /></label>
            <label className="sm:col-span-2">公开检索参数（JSON 对象）
              <textarea rows={3} className="textarea" value={r.params.input ?? '{}'} onChange={(e) => param('input', e.target.value)} />
            </label>
          </>}
          <label>关联产品<select className="input" required={r.type === 'ugc_ads'} value={r.product} onChange={(e) => set({ ...r, product: e.target.value })}>
            <option value="">不限定产品</option>
            {r.product && !strategy.products.some((p) => p.name === r.product) && <option value={r.product}>{r.product}</option>}
            {strategy.products.map((p) => <option key={p.name} value={p.name}>{p.label}</option>)}
          </select></label>
          <label>赛道<select className="input" value={r.track ?? ''} onChange={(e) => set({ ...r, track: e.target.value })}>
            <option value="">不限赛道</option>{TRACKS.map((v) => <option key={v} value={v}>{trackName(v)}</option>)}
          </select></label>
          <label>采集语言<input className="input" maxLength={16} placeholder="留空不限语言" value={r.language ?? ''} onChange={(e) => set({ ...r, language: e.target.value })} /></label>
          <label>采集时段<select className="input" value={r.schedule} onChange={(e) => set({ ...r, schedule: e.target.value as Source['schedule'] })}>
            <option value="daily">每日采集</option><option value="community">随社区采集</option>
          </select></label>
          <label>条数上限（0 表示不设）
            <input required className="input" type="number" min={0} max={1000} value={r.cap} onChange={(e) => set({ ...r, cap: Number(e.target.value) })} />
          </label>
          <label>备注<input className="input" maxLength={500} value={r.note} onChange={(e) => set({ ...r, note: e.target.value })} /></label>
          <label className="sm:col-span-2"><span className="flex items-center gap-2">
            <input type="checkbox" checked={r.enabled} onChange={(e) => set({ ...r, enabled: e.target.checked })} />
            启用采集，停用后保留已有内容
          </span></label>
        </fieldset>
        {r.type !== 'ugc_ads' && <div>
          <button type="button" disabled={testing || blocked || Boolean(entry && !r.params[entry[0]])} className="btn-secondary btn-sm" onClick={() => submit.mutate(r)}>
            {submit.isPending ? '正在提交…' : task?.status === 'queued' ? '排队中…' : testPending ? '正在试抓…' : '试抓预览'}
          </button>
          <p className="manage-meta mt-1">只预览一页，最多展示 {Math.min(10, r.cap || 10)} 条。结果只留在这次试抓的任务记录里，不进内容库，也不推进采集进度。
            {paid && '付费渠道按实际请求收费，查不到费用上限时不发起试抓。'}</p>
          {task?.status === 'queued' && <p className="manage-meta">等任务进程认领。它在等换版时，排队的任务要换版后才执行，状态见任务页。</p>}
          {(submit.error || run.error) && <p className="text-sm text-danger" role="alert">{(submit.error ?? run.error)?.message}</p>}
          {task?.status === 'failed' && <p className="text-sm text-danger" role="alert">{task.error.replace(/^\w*Error: /, '') || '试抓失败'}</p>}
          {result && <Preview items={result} />}
          {task?.status === 'done' && !result && <p className="text-sm text-warning">没有读到这次试抓的结果。</p>}
        </div>}
        <input className="input" aria-label="变更原因" placeholder="变更原因（选填）" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
        {mut.error && <p role="alert" className="text-sm text-danger">{mut.error.message}</p>}
        <div className="manage-actions">
          <button type="submit" className="btn-filled" disabled={testing || blocked || !r.name.trim() || JSON.stringify(r) === JSON.stringify(original)}>保存为新版本</button>
          <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
        </div>
      </form>
    </Modal>
  );
}

function SourceLine({ row, s, edit, admin }: { row: Source; s: StrategyView; edit: () => void; admin: boolean }) {
  const [open, setOpen] = useState(false);
  const { state, stats, health, lateError, issue } = sourceHealth(s, row);
  const status = !row.enabled ? '已停用' : lateError ? '最近采集失败' : healthLabel[health];
  const query = title(row);
  const last = [state?.last_ok_at, stats?.last_run].filter(Boolean).sort().at(-1);
  const product = s.products.find((p) => p.name === row.product);
  const tags = [sourceLabel(row), product?.label, row.track && trackName(row.track), row.language].filter(Boolean).join(' · ');
  const why = state?.consecutive_failures ? `连续 ${state.consecutive_failures} 轮失败`
    : state?.last_item_at ? '最近一条内容来自 ' + fmtDateTime(state.last_item_at) : '暂时没有可确认的新增内容';
  return (
    <li>
      <div className="manage-row">
        <div className="manage-main">
          <div className="manage-line">
            <h3>{row.name}</h3>
            <span className={`text-sm ${issue ? 'text-danger' : health === 'healthy' && row.enabled ? 'text-success' : 'text-fg-secondary'}`}>{status}</span>
          </div>
          <p>{tags}</p>
          <small>
            {issue && <span className="text-warning">{why} · </span>}
            {stats ? `近 7 天新增 ${stats.new_records} 条${stats.labeled ? '，判为有用 ' + stats.useful + ' 条' : ''}` : '近 7 天无采集统计'}
          </small>
        </div>
        {admin && <button type="button" className="btn-secondary" aria-label={`编辑 ${row.name}`} onClick={edit}>编辑</button>}
      </div>
      <details onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>采集情况与最近原文</summary>
        <div className="manage-inset">
          {query && <p>检索内容　{query}</p>}
          {row.note && <p>{row.note}</p>}
          {row.enabled && <p>{row.schedule === 'daily' ? '每日采集' : '随社区采集'}
            {last && ' · 最近成功 ' + fmtDateTime(last)}
            {admin && row.cap > 0 && ` · 上限 ${row.cap} 条`}
            {admin && SOURCE_PROVIDER[row.type] !== 'free' && state && state.quota >= 0 && ` · 今日额度 ${state.quota} 条`}</p>}
          {stats && <p>近 7 天采集 {stats.records} 条，新增 {stats.new_records} 条。
            {stats.labeled > 0 && `标注了 ${stats.labeled} 条，相关率 ${pct(stats.relevant, stats.labeled)}，有用率 ${pct(stats.useful, stats.labeled)}。`}</p>}
          {admin && state?.note && <p>{state.note}</p>}
          {admin && issue && (stats?.last_error || state?.last_error) &&
            <p className="text-danger">最近异常　{stats?.last_error || state?.last_error}</p>}
          <h4 className="mt-3 font-medium">近 30 天原文</h4>
          {open && <Recent source={row} />}
        </div>
      </details>
    </li>
  );
}

export function SourceList({ s, admin }: { s: StrategyView; admin: boolean }) {
  const [edit, setEdit] = useState<Source | null | undefined>();
  const [version, setVersion] = useState(0);
  const [term, setTerm] = useState('');
  const [track, setTrack] = useState('');
  const [type, setType] = useState('');
  const [health, setHealth] = useState('');
  const [take, setTake] = useState(20);
  const enabled = s.sources.filter((r) => r.enabled);
  const broken = enabled.filter((r) => sourceHealth(s, r).issue);
  const waiting = enabled.filter((r) => sourceHealth(s, r).health === 'unknown');
  const headline = !enabled.length ? '暂无启用的固定信源'
    : broken.length ? `${broken.length} 个已启用信源需核查`
    : waiting.length ? `${waiting.length} 个已启用信源仍待评估` : '已启用信源暂未报告异常';
  const list = s.sources.filter((r) => {
    const h = sourceHealth(s, r);
    if (health === 'issue' ? !h.issue : health === 'off' ? r.enabled : health && (!r.enabled || h.health !== health)) return false;
    if (type && r.type !== type) return false;
    const p = s.products.find((p) => p.name === r.product);
    if (track && ![r.track, ...(p?.tracks ?? [])].includes(track)) return false;
    return !term.trim() || [r.name, r.note, title(r), sourceLabel(r), p?.label, r.language, r.params.endpoint, r.params.input]
      .join(' ').toLowerCase().includes(term.trim().toLowerCase());
  }).sort((a, b) => Number(b.enabled) - Number(a.enabled)
    || Number(sourceHealth(s, b).issue) - Number(sourceHealth(s, a).issue)
    || (s.source_states?.[b.id]?.consecutive_failures ?? 0) - (s.source_states?.[a.id]?.consecutive_failures ?? 0)
    || a.name.localeCompare(b.name));
  const faults = s.pipeline_errors ?? [];
  function reset() { setTerm(''); setTrack(''); setHealth(''); setType(''); setTake(20); }
  return (
    <div className="manage-stack">
      <div className="manage-focus manage-row">
        <div className="manage-main">
          <h2>{headline}</h2>
          {enabled.length > 0 ? <p>优先列出采集失败或停更的来源。{admin ? '可核对原文、调整采集条件或暂停。' : '可展开核对最近采集的原文。'}</p>
            : <p>{admin ? '可新增固定信源或核对自主检索的授权范围。' : '固定信源启用并完成采集后，可在这里核对原文。'}</p>}
          {broken.length > 0 && <button type="button" className="mt-2 text-sm font-medium text-fg-link" onClick={() => { reset(); setHealth('issue'); }}>只看需要核查的信源</button>}
          {!broken.length && waiting.length > 0 && <button type="button" className="mt-2 text-sm font-medium text-fg-link" onClick={() => { reset(); setHealth('unknown'); }}>只看待评估的信源</button>}
        </div>
        {admin && <button type="button" className="btn-filled" onClick={() => setEdit(null)}>新增信息源</button>}
      </div>
      {admin && <DiscoveryAccess strategy={s} />}
      {admin && faults.length > 0 && <details className="manage-inset">
        <summary>另有 {faults.length} 类采集流程异常</summary>
        {faults.map((e) => <p key={e.step}>{e.step} · 近 7 天失败 {e.failed_runs} 次，最近一次 {fmtDateTime(e.last_error_at)} · {e.last_error}</p>)}
      </details>}
      <div className="manage-tools">
        <input className="input" type="search" value={term} onChange={(e) => { setTerm(e.target.value); setTake(20); }}
          aria-label="搜索信息源" placeholder="搜索平台、产品或检索词" />
        <Select label="运行状态" value={health} onChange={(v) => { setHealth(v); setTake(20); }} options={[
          { value: '', label: '全部状态' }, { value: 'issue', label: '需要核查' }, { value: 'off', label: '已停用' },
          ...Object.entries(healthLabel).map(([value, label]) => ({ value, label })),
        ]} />
        <Select label="采集类型" value={type} onChange={(v) => { setType(v); setTake(20); }} options={[
          { value: '', label: '所有类型' }, ...SOURCE_TYPES.map((v) => ({ value: v, label: v === 'monid' ? 'Monid 公开检索' : SOURCE_TYPE_LABEL[v] })),
        ]} />
        <Select label="赛道" value={track} onChange={(v) => { setTrack(v); setTake(20); }} options={[
          { value: '', label: '所有赛道' }, ...TRACKS.map((v) => ({ value: v, label: trackName(v) })),
        ]} />
        <span className="manage-meta">匹配 {list.length} 个</span>
        {(health || track || type || term) && <button type="button" className="btn-ghost btn-sm" onClick={reset}>重置</button>}
      </div>
      {version > 0 && <p className="manage-meta" role="status">信息源已保存为第 {version} 版，下一轮使用。</p>}
      {list.length ? <ul className="manage-list">
        {list.slice(0, take).map((row) => <SourceLine key={row.id} row={row} s={s} admin={admin} edit={() => setEdit(row)} />)}
      </ul> : <Empty text={s.sources.length ? '没有匹配的信息源' : '尚未添加固定信源'} />}
      {list.length > take && <button className="btn-secondary justify-self-center" type="button" onClick={() => setTake(take + 20)}>继续查看</button>}
      {admin && edit !== undefined && <SourceEditor original={edit ?? undefined} strategy={s} onClose={() => setEdit(undefined)}
        onDone={(v) => { setEdit(undefined); setVersion(v); }} />}
    </div>
  );
}
