import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DiscoveryPolicy, SEARCH_CHANNELS, type SearchChannel } from '@medo-radar/shared';
import { useState } from 'react';
import { api, ApiError, type StrategyView } from '../lib/api';
import { Modal } from './ui';

const channels: Record<SearchChannel, string> = {
  reddit: 'Reddit 主帖', subreddit: 'Reddit 版内', comments: 'Reddit 评论', thread: 'Reddit 原帖核查',
  sft_reddit: 'SFT Reddit', sft_x: 'SFT X', x: 'X 动态', x_groups: 'X 社区目录', x_community: 'X 社区动态',
  linkedin_groups: 'LinkedIn 群目录', linkedin: 'LinkedIn 动态', jobs: 'LinkedIn 招聘', projects: 'Upwork 项目',
  forums: 'Google 论坛', semantic: 'Keenable 语义搜索', web: 'Google 网页', ads: 'Meta 广告',
};
const limits = [
  ['dailyCalls', '每日总请求数', 0, 500], ['exploratoryCalls', '其中试抓次数', 0, 500],
  ['perCompany', '单个主体读取上限', 0, 8], ['maxInvestigations', '每轮深入调查数', 1, 200],
  ['dailyUsd', '每日采集金额（美元）', 0, 100],
] as const;
type Prices = Record<SearchChannel, number>;
type Snapshot = { policy: DiscoveryPolicy; version: number; prices: Prices };
const names = (values: SearchChannel[]) => values.map((v) => channels[v]).join('、') || '无';
const money = (value: number) => value === -1 ? '不限金额' : `$${value}`;

function authorization(p: DiscoveryPolicy, prices: Prices) {
  const permitted = p.channels.filter((c) => !p.disabled.includes(c));
  const usable = permitted.filter((c) => p.dailyUsd === -1 || prices[c] <= p.dailyUsd);
  if (!permitted.length) return '暂无可用渠道授权';
  if (!p.dailyCalls) return '每日总请求数为 0';
  if (!usable.length) return '金额上限低于所有已选渠道的单次费用上限';
  if (!p.exploratoryCalls) return '新路径试抓次数为 0';
  return p.dailyUsd === 0 ? '仅允许免费试抓' : `已授权 ${permitted.length} 个渠道`;
}

function Editor({ snapshot, close, saved }: { snapshot: Snapshot; close: () => void; saved: (v: number) => void }) {
  const { policy, prices, version } = snapshot;
  const [selected, setSelected] = useState(policy.channels);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(limits.map(([k]) =>
    [k, k === 'dailyUsd' && policy.dailyUsd === -1 ? '' : String(policy[k])])));
  const [unlimited, setUnlimited] = useState(policy.dailyUsd === -1);
  const [review, setReview] = useState(false);
  const [approved, setApproved] = useState(false);
  const [acceptedLimit, setAcceptedLimit] = useState(false);
  const [savedError, setSavedError] = useState('');
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (value: DiscoveryPolicy) => api.putStrategy({key:'discovery',value,reason:'调整自主检索渠道与额度',expectedVersion:version}),
    onSuccess: (r) => saved(r.version),
  });
  const conflict = save.error instanceof ApiError && save.error.status === 409;

  // 仅改动面板拥有的字段，禁用清单、调查时限与降频策略始终取打开编辑框时的同一份快照。
  const added = selected.filter((ch) => !policy.channels.includes(ch));
  const removed = policy.channels.filter((ch) => !selected.includes(ch));
  // 取消再勾选不应改变原有渠道顺序。只把明确新增的权限追加到原集合。
  const change = { ...policy, channels: [...policy.channels.filter((ch) => !removed.includes(ch)), ...added] };
  for (const [k] of limits) {
    change[k] = k === 'dailyUsd' && unlimited ? -1 : values[k].trim() ? Number(values[k]) : NaN;
  }
  const valid = DiscoveryPolicy.safeParse(change).success && (unlimited || change.dailyUsd >= 0);
  const differences = limits.filter(([k]) => policy[k] !== change[k]);
  const expanded = added.length > 0 || differences.some(([k]) =>
    k === 'dailyUsd' ? policy[k] !== -1 && (unlimited || change[k] > policy[k]) : change[k] > policy[k]);
  const unchanged = !added.length && !removed.length && !differences.length;
  const canSave = valid && !unchanged && (!expanded || approved) && (!unlimited || acceptedLimit) && !save.isPending && !conflict;
  const back = () => { setReview(false); setApproved(false); setAcceptedLimit(false); save.reset(); };
  return (
    <Modal title={review ? '确认自主检索授权' : '调整自主检索授权'} onClose={() => { if (!save.isPending) close(); }}>
      <div className="manage-stack">
        {review ? <>
          <div className="manage-inset">
            <h3 className="font-semibold">第 {version} 版 · 本次改动</h3>
            {added.length > 0 && <p>新增渠道　{names(added)}</p>}
            {removed.length > 0 && <p>撤销渠道　{names(removed)}</p>}
            {differences.map(([k, label]) => <p key={k}>{label}　{k === 'dailyUsd' ? money(policy[k]) : policy[k]} → {k === 'dailyUsd' ? money(change[k]) : change[k]}</p>)}
            <p className="mt-2">保存后　{authorization(change, prices)}</p>
          </div>
          <p className="text-sm">新增授权用于后续调度，保存不会立即采集。撤销渠道后，后续请求会重新核对权限。原有信源、历史路径和禁用清单保留。</p>
          {expanded && <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={approved} disabled={save.isPending} onChange={(e) => setApproved(e.target.checked)} />
            我确认以上新增渠道或提高的额度已获批准，使用时可能产生采集与模型费用。
          </label>}
          {unlimited && <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={acceptedLimit} disabled={save.isPending} onChange={(e) => setAcceptedLimit(e.target.checked)} />
            我确认不设自主检索的每日采集金额上限。若线索预算也不限，实际采集费用仅受次数、单次价格等限制。
          </label>}
          {conflict ? <p role="alert" className="text-sm text-warning">当前策略已更新，未保存这次修改。请重新读取并核对授权。</p>
            : save.error && <p role="alert" className="text-sm text-danger">{save.error.message}</p>}
          {savedError && <p role="alert" className="text-sm text-danger">{savedError}</p>}
          {conflict ? <button type="button" className="btn-secondary" onClick={async () => {
            try { await qc.refetchQueries({ queryKey: ['strategy'], type: 'active' }, { throwOnError: true }); close(); }
            catch { setSavedError('暂时无法读取最新授权，请稍后重试。'); }
          }}>读取最新授权</button> :
            <div className="manage-actions">
              <button type="button" className="btn-filled" disabled={!canSave} onClick={() => save.mutate(change)}>{save.isPending ? '保存中…' : '确认并保存'}</button>
              <button type="button" className="btn-ghost" disabled={save.isPending} onClick={back}>返回修改</button>
            </div>}
        </> : <>
          <fieldset className="manage-fields">
            <legend className="text-sm font-semibold mb-2">允许读取的公开渠道 · 每次最高采集费</legend>
            {SEARCH_CHANNELS.map((ch) => {
              const blocked = policy.disabled.includes(ch);
              return <label key={ch}><span className="flex items-start gap-2">
                <input type="checkbox" className="mt-1 shrink-0" checked={selected.includes(ch)} disabled={blocked && !policy.channels.includes(ch)}
                  onChange={(e) => setSelected(e.target.checked ? [...selected, ch] : selected.filter((v) => v !== ch))} />
                <span>{channels[ch]} <span className="manage-meta">{blocked ? '已禁用' : prices[ch] === 0 ? '免费' : money(prices[ch])}</span></span>
              </span></label>;
            })}
          </fieldset>
          <fieldset className="manage-fields">
            <legend className="text-sm font-semibold mb-2">请求与调查额度</legend>
            {limits.map(([k, label, min, max]) => (k !== 'dailyUsd' || !unlimited) &&
              <label key={k}>{label}
                <input type="number" min={min} max={max} step={k === 'dailyUsd' ? 'any' : 1} className="input"
                  value={values[k]} onChange={(e) => setValues({ ...values, [k]: e.target.value })} />
                <small>{min} 至 {max}</small>
              </label>)}
          </fieldset>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={unlimited} onChange={(e) => setUnlimited(e.target.checked)} />
            不设自主检索的每日采集金额上限（−1）
          </label>
          <p className="manage-meta">试抓包含在总请求中。金额填 0 只允许免费渠道。模型另计，线索预算仍有效。</p>
          {!valid && <p className="text-sm text-danger" role="alert">请核对各项取值范围，次数须为整数。</p>}
          <div className="manage-actions">
            <button type="button" className="btn-filled" disabled={!valid || unchanged} onClick={() => setReview(true)}>核对改动</button>
            <button type="button" className="btn-ghost" onClick={close}>取消</button>
          </div>
        </>}
      </div>
    </Modal>
  );
}

export function DiscoveryAccess({ strategy }: { strategy: StrategyView }) {
  const [open, setOpen] = useState(false);
  const [edit, setEdit] = useState<Snapshot | null>(null);
  const [version, setVersion] = useState(0);
  const qc = useQueryClient();
  const budget = useQuery({ queryKey: ['budget-status'], queryFn: api.budgetStatus, enabled: open });
  const dataset = budget.data?.items.find((b) => b.dataset === 'leads');
  const { discovery: policy, discoverySummary: stats, discoveryMaxUsd: prices } = strategy;
  if (!policy || !prices || !stats || !strategy.version) return <p className="manage-meta">暂时无法核对当前自主检索授权。</p>;
  const active = policy.channels.filter((ch) => !policy.disabled.includes(ch));
  const limited = active.filter((ch) => policy.dailyUsd !== -1 && prices[ch] > policy.dailyUsd);
  return (
    <details className="manage-inset" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>自主检索授权 · {authorization(policy, prices)}</summary>
      <div className="space-y-2">
        <p>已授权　{names(active)}</p>
        <p>每日最多 {policy.dailyCalls} 次请求，其中试抓最多 {Math.min(policy.dailyCalls, policy.exploratoryCalls)} 次。每日采集金额上限为 {money(policy.dailyUsd)}，模型费用另计。</p>
        <p>每个主体的检索额度为 {policy.perCompany} 次，每轮最多深入调查 {policy.maxInvestigations} 项。</p>
        <p>检索路径　活跃 {stats.active} · 候选 {stats.candidate} · 试抓 {stats.trial} · 降频 {stats.cooldown} · 暂停 {stats.paused} · 再探测 {stats.probe} · 未获准 {stats.blocked}</p>
        {limited.length > 0 && <p className="text-warning">单次费用上限超过日额度　{names(limited)}</p>}
        {policy.perCompany === 0 && <p className="text-warning">单主体额度为 0，不能主动补查企业资料。</p>}
        <p className="manage-meta">以上为授权上限和路径状态，不代表今日实际用量。自主检索另受线索预算约束。
          {budget.error ? '暂时无法读取线索预算。' : dataset?.level === 'stopped' ?
            <span className="text-warning">线索{dataset.stops.includes('month') ? '月度' : '每日'}额度已用尽或未开启，当前受限。</span> : null}
        </p>
        <div className="manage-actions">
          <button type="button" className="btn-secondary btn-sm" disabled={strategy.version < version} onClick={() => setEdit({ policy, version: strategy.version, prices })}>调整授权</button>
          {version > 0 && <span role="status" className="text-sm text-success">已保存为第 {version} 版。{strategy.version < version && '正在读取新设置。'}</span>}
        </div>
      </div>
      {edit && <Editor snapshot={edit} close={() => setEdit(null)} saved={(v) => {
        setVersion(v);
        setEdit(null);
        void qc.invalidateQueries({ queryKey: ['strategy'] });
      }} />}
    </details>
  );
}
