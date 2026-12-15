import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DEFAULT_TRACK, PRODUCT_TIERS, PRODUCT_TIER_LABEL, TRACKS, type Product, type StrategyVersion, type Track } from '@medo-radar/shared';
import { useState } from 'react';
import { ReviewPanel } from '../components/ReviewPanel';
import { SourceList } from '../components/SourceList';
import { promptName, strategyName } from '../lib/format';
import { StrategyDiff } from '../components/StrategyDiff';
import { Empty, ErrorBox, Loading, Modal, Select } from '../components/ui';
import { useStrategyEdit } from '../components/useStrategyEdit';
import { ExtLink } from '../components/wiz';
import { api, type StrategyView } from '../lib/api';
import { fmtDateTime, trackName } from '../lib/format';

function ProductEditor({ original, version, onClose, onDone }: {
  original?: Product; version: number; onClose: () => void; onDone: (v: number) => void;
}) {
  const [p, set] = useState<Product>(() => original ?? {
    name: '', label: '', enabled: true, tier: 'extended', is_own: false, aliases: [], track: DEFAULT_TRACK,
    tracks: [DEFAULT_TRACK], website: '', note: '',
  });
  const [aliases, setAliases] = useState(p.aliases.join('、'));
  const [reason, setReason] = useState('');
  const save = useStrategyEdit('products', version, onDone);
  const next = { ...p, aliases: [...new Set(aliases.split(/[,，、]/).map((s) => s.trim()).filter(Boolean))] };
  return (
    <Modal title={original ? `编辑 ${original.label}` : '添加跟踪产品'} onClose={onClose}>
      <form className="manage-dialog manage-stack" onSubmit={(e) => {
        e.preventDefault();
        if (!save.isPending) save.mutate({ original, next, reason });
      }}>
        <div className="manage-fields">
          <label>产品名称<input className="input" value={p.label} required maxLength={60} onChange={(e) => set({ ...p, label: e.target.value })} /></label>
          {!original && <label>英文短名<input className="input" value={p.name} placeholder="小写字母、数字、连字符" required maxLength={40}
            pattern="[a-z0-9][a-z0-9\-]*" onChange={(e) => set({ ...p, name: e.target.value.toLowerCase() })} /></label>}
          {!p.is_own && <label>跟踪类别<select className="input" value={p.tier} onChange={(e) => set({ ...p, tier: e.target.value as Product['tier'] })}>
            {PRODUCT_TIERS.map((v) => <option key={v} value={v}>{PRODUCT_TIER_LABEL[v]}</option>)}
          </select></label>}
          <label>官方网站<input type="url" className="input" value={p.website} maxLength={200} onChange={(e) => set({ ...p, website: e.target.value })} /></label>
          <label>主要赛道<select className="input" value={p.track} onChange={(e) => {
            const track = e.target.value as Track;
            set({ ...p, track, tracks: [track, ...p.tracks.filter((t) => t !== track)] });
          }}>{TRACKS.map((v) => <option key={v} value={v}>{trackName(v)}</option>)}</select></label>
          <label className="sm:col-span-2">识别别名（顿号分隔）<textarea className="textarea font-sans" value={aliases} onChange={(e) => setAliases(e.target.value)} /></label>
          <label className="sm:col-span-2">跟踪重点<textarea className="textarea font-sans" value={p.note} maxLength={500} onChange={(e) => set({ ...p, note: e.target.value })} /></label>
        </div>
        <fieldset>
          <legend className="mb-2 text-sm text-fg-secondary">附加赛道</legend>
          <div className="manage-actions">
            {TRACKS.filter((t) => t !== p.track).map((t) => <label key={t} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={p.tracks.includes(t)} onChange={(e) => set({ ...p, tracks: e.target.checked ? [...p.tracks, t] : p.tracks.filter((v) => v !== t) })} />
              {trackName(t)}
            </label>)}
          </div>
        </fieldset>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={p.enabled} onChange={(e) => set({ ...p, enabled: e.target.checked })} />在后续判断中跟踪</label>
        <input className="input" value={reason} maxLength={500} placeholder="变更原因（选填）" aria-label="变更原因" onChange={(e) => setReason(e.target.value)} />
        {save.error && <p className="text-sm text-danger" role="alert">{save.error.message}</p>}
        <div className="manage-actions">
          <button className="btn-filled" type="submit" disabled={save.isPending || !p.label.trim() || JSON.stringify(original) === JSON.stringify(next)}>保存为新版本</button>
          <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
        </div>
      </form>
    </Modal>
  );
}

function Products({ s, admin }: { s: StrategyView; admin: boolean }) {
  const [track, setTrack] = useState('');
  const [term, setTerm] = useState('');
  const [edit, setEdit] = useState<Product | null | undefined>();
  const [version, setVersion] = useState(0);
  const list = s.products.filter((p) => (!track || p.tracks.includes(track as Track))
      && [p.label, p.name, ...p.aliases, p.note, p.website].join(' ').toLowerCase().includes(term.trim().toLowerCase()))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || Number(b.is_own) - Number(a.is_own) ||
      TRACKS.indexOf(a.track) - TRACKS.indexOf(b.track) || a.label.localeCompare(b.label));
  return (
    <div className="manage-stack">
      <div className="manage-tools">
        <input type="search" className="input" value={term} onChange={(e) => setTerm(e.target.value)} aria-label="搜索跟踪产品" placeholder="搜索产品、别名或跟踪重点" />
        <Select label="跟踪赛道" value={track} onChange={setTrack} options={[
          { value: '', label: '所有赛道' }, ...TRACKS.map((v) => ({ value: v, label: trackName(v) })),
        ]} />
        {admin && <button className="btn-filled" type="button" onClick={() => setEdit(null)}>添加产品</button>}
      </div>
      {version > 0 && <p role="status" className="manage-meta">跟踪名单已保存为第 {version} 版。</p>}
      {list.length ? <ul className="manage-list">
        {list.map((p) => <li className="manage-row" key={p.name}>
          <div className="manage-main">
            <div className="manage-line"><h2>{p.label}</h2>
              <span className="manage-meta">{p.is_own ? '自有产品' : PRODUCT_TIER_LABEL[p.tier]}</span>
              {!p.enabled && <span className="text-sm text-warning">已停用</span>}
            </div>
            {p.note && <p>{p.note}</p>}
            <small>{p.tracks.map(trackName).join(' · ')}{p.website && <>　<ExtLink href={p.website}>官网 ↗</ExtLink></>}</small>
            {p.aliases.length > 0 && <details><summary>识别别名</summary><p className="manage-inset">{p.aliases.join('、')}</p></details>}
          </div>
          {admin && <button type="button" className="btn-secondary" aria-label={`编辑 ${p.label}`} onClick={() => setEdit(p)}>编辑</button>}
        </li>)}
      </ul> : <Empty text="没有匹配的产品" />}
      {admin && edit !== undefined && <ProductEditor original={edit ?? undefined} version={s.version} onClose={() => setEdit(undefined)}
        onDone={(v) => { setEdit(undefined); setVersion(v); }} />}
    </div>
  );
}

type Prompt = StrategyView['prompts'][number];

function Rule({ item, admin }: { item: Prompt; admin: boolean }) {
  const qc = useQueryClient();
  const [text, setText] = useState(item.text);
  const [reason, setReason] = useState('');
  const [evidence, setEvidence] = useState('');
  const [restore, setRestore] = useState(false);
  const label = promptName[item.name] || item.name;
  const submit = useMutation({
    mutationFn: () => api.createProposal({
      title: `${restore ? '恢复默认' : '更新'}「${label}」规则`,
      reason: reason.trim(), evidence: evidence.trim(),
      changes: [{ key: 'prompts', field: item.name, op: 'set', value: restore ? '' : text }],
    }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['proposals'] }); },
  });
  const placeholders = [...new Set(item.text.match(/\{\{[A-Z_]+\}\}/g) ?? [])];
  const missing = placeholders.filter((p) => !text.includes(p));
  return (
    <details className="mt-1">
      <summary>{admin ? '查看或提议修改规则' : '查看规则'}</summary>
      <div className="manage-stack mt-3">
        <textarea rows={12} className="textarea leading-relaxed" value={text} onChange={(e) => setText(e.target.value)}
          readOnly={!admin || submit.isSuccess || restore} aria-label={label + '规则'} maxLength={20000} />
        {admin && !submit.isSuccess && <>
          {item.customized && <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={restore} onChange={(e) => setRestore(e.target.checked)} />提议恢复默认规则
          </label>}
          {!restore && missing.length > 0 && <p className="text-warning text-sm">请核对缺少的内容占位符 {missing.join('、')}</p>}
          <label className="grid gap-2 text-sm">改动原因<input className="input" value={reason} maxLength={2000} onChange={(e) => setReason(e.target.value)} /></label>
          <label className="grid gap-2 text-sm">回放结果或核查依据<textarea className="textarea font-sans" rows={2} maxLength={8000}
            value={evidence} onChange={(e) => setEvidence(e.target.value)} /></label>
          <div className="manage-actions">
            <button type="button" className="btn-filled" disabled={submit.isPending || (!restore && (text === item.text || !text.trim())) || !reason.trim()}
              onClick={() => submit.mutate()}>提交审批</button>
            <button type="button" className="btn-ghost" onClick={() => { setText(item.text); setRestore(false); setReason(''); setEvidence(''); submit.reset(); }}>撤销编辑</button>
          </div>
          {submit.error && <p role="alert" className="text-sm text-danger">{submit.error.message}</p>}
        </>}
        {submit.isSuccess && <p role="status" className="manage-inset">已提交审批。当前规则保持不变，批准后才生效。</p>}
      </div>
    </details>
  );
}

const groups = [
  { title: '发现与核验商机', keys: ['search_plan', 'buyer_scan', 'buyer_action', 'buyer_review', 'discovery_review'] },
  { title: '产品分析', keys: ['enrich', 'cluster', 'consolidate', 'merge_check', 'cards', 'suggest', 'capability_diff'] },
  { title: '报告与复核', keys: ['digest', 'weekly', 'audit', 'review', 'lessons', 'lead_judge'] },
];

function Rules({ s, admin }: { s: StrategyView; admin: boolean }) {
  const [term, setTerm] = useState('');
  const matches = s.prompts.filter((p) => [promptName[p.name], p.name, p.text].join(' ').toLowerCase().includes(term.trim().toLowerCase()));
  return (
    <div className="manage-stack">
      <div className="manage-tools">
        <input className="input" type="search" value={term} onChange={(e) => setTerm(e.target.value)}
          placeholder="搜索判断环节或规则正文" aria-label="搜索判断规则" />
        <span className="manage-meta">{admin ? '只提交修改的这一条，审批前不改变现行规则。' : '你可以查阅当前生效的规则。'}</span>
      </div>
      {!matches.length && <Empty text="没有匹配的判断规则" />}
      {groups.map((group) => {
        const entries = matches.filter((p) => group.keys.includes(p.name)).sort((a, b) => group.keys.indexOf(a.name) - group.keys.indexOf(b.name));
        return entries.length > 0 && <section key={group.title}>
          <h2 className="mb-3 text-lg font-semibold">{group.title}</h2>
          <ul className="manage-list">
            {entries.map((p) => <li key={p.name}>
              <div className="manage-line">
                <h3>{promptName[p.name]}</h3>
                <span className="manage-meta">{p.customized ? '已调整' : '默认规则'}</span>
              </div>
              <Rule item={p} admin={admin} />
            </li>)}
          </ul>
        </section>;
      })}
    </div>
  );
}

function VersionDetails({ entry, current, admin }: { entry: StrategyVersion; current: number; admin: boolean }) {
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const qc = useQueryClient();
  const target = entry.version;
  const compare = target === current ? target - 1 : current;
  const snap = useQuery({ queryKey: ['strategy-version', target], queryFn: () => api.strategyVersion(target),
    enabled: admin && open, staleTime: Infinity });
  const other = useQuery({ queryKey: ['strategy-version', compare], queryFn: () => api.strategyVersion(compare),
    enabled: admin && open && compare > 0, staleTime: Infinity });
  const restore = useMutation({
    mutationFn: () => api.rollback(target, `恢复第 ${target} 版`),
    onSuccess: () => {
      for (const key of ['strategy', 'usage', 'budget-status', 'meta', 'competitors', 'proposals', 'annotation-stats']) {
        void qc.invalidateQueries({ queryKey: [key] });
      }
      setConfirm(false);
    },
  });
  const currentEntry = target === current;
  return (
    <li>
      <div className="manage-row">
        <div className="manage-main">
          <div className="manage-line">
            <h3>第 {target} 版{currentEntry && ' · 现行'}</h3>
            <span className="manage-meta">{entry.changed_keys.map((k) => strategyName[k] ?? k).join('、')}</span>
          </div>
          <p>{entry.reason || '未填写变更说明'}</p>
          <small>{entry.created_by} · {fmtDateTime(entry.created_at)}</small>
        </div>
        {admin && compare > 0 && <button type="button" className="btn-secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? '收起' : currentEntry ? '与上一版比较' : '与现行版比较'}
        </button>}
      </div>
      {admin && open && <div className="manage-inset mt-3">
        {snap.error || other.error ? <ErrorBox error={snap.error || other.error} /> : snap.data && other.data
          ? <>
            <p>比较第 {compare} 版与第 {target} 版</p>
            <StrategyDiff before={other.data} after={snap.data} />
            {!currentEntry && <button type="button" className="btn-secondary mt-3" onClick={() => setConfirm(true)}>恢复第 {target} 版</button>}
          </> : <Loading />}
      </div>}
      {restore.isSuccess && <p className="mt-2 text-sm text-success" role="status">已恢复到新版本 {restore.data.version}。</p>}
      {confirm && <Modal title={`确认恢复第 ${target} 版？`} onClose={() => setConfirm(false)}>
        <p className="text-sm text-fg-secondary">信息源、判断规则和预算等设置将一起恢复，并生成新版本。历史记录保留，撤销过的探索权限不会自动恢复。</p>
        {restore.error && <p className="mt-3 text-sm text-danger" role="alert">{restore.error.message}</p>}
        <div className="manage-actions mt-4">
          <button type="button" className="btn-filled" disabled={restore.isPending} onClick={() => restore.mutate()}>确认恢复</button>
          <button type="button" className="btn-ghost" onClick={() => setConfirm(false)}>取消</button>
        </div>
      </Modal>}
    </li>
  );
}

function History({ s, admin }: { s: StrategyView; admin: boolean }) {
  const [scope, setScope] = useState('');
  const versions = s.versions.filter((v) => !scope || v.changed_keys.includes(scope));
  return (
    <div className="manage-stack">
      <div className="manage-tools">
        <Select label="变更范围" value={scope} onChange={setScope} options={[
          { value: '', label: '全部变更' }, ...Object.entries(strategyName).map(([value, label]) => ({ value, label })),
        ]} />
        <p className="manage-meta">最近 {s.versions.length} 个版本。{admin && '先确认差异，再选择是否恢复。'}</p>
      </div>
      {versions.length ? <ul className="manage-list">
        {versions.map((v) => <VersionDetails key={v.version} entry={v} current={s.versions[0].version} admin={admin} />)}
      </ul> : <Empty text="未找到匹配的变更记录" />}
    </div>
  );
}

export function StrategyPanel({ view, admin }: { view: string; admin: boolean }) {
  const q = useQuery({ queryKey: ['strategy'], queryFn: api.strategy });
  if (q.error) return <ErrorBox error={q.error} />;
  const s = q.data;
  if (!s) return <Loading />;
  if (view === 'sources') return <SourceList s={s} admin={admin} />;
  if (view === 'products') return <Products s={s} admin={admin} />;
  if (view === 'rules') return <Rules key={s.versions[0]?.version} s={s} admin={admin} />;
  if (admin && view === 'review') return <ReviewPanel s={s} />;
  return <History s={s} admin={admin} />;
}
