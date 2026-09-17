import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Distribution, Empty, ErrorBox, Loading, Page, Section, Stat } from '../components/ui';
import { api, type Brand } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtUsd } from '../lib/format';

function Login() {
  const { refresh } = useAuth();
  const [u, setU] = useState('');
  const [p, setP] = useState('');
  const mut = useMutation({ mutationFn: () => api.login(u, p), onSuccess: () => refresh() });
  return (
    <form className="card grid max-w-sm gap-2 p-4" onSubmit={(e) => { e.preventDefault(); mut.mutate(); }}>
      <p className="text-sm text-fg-secondary">改配置、改标签、处理需求需要管理员登录。看数据不需要。</p>
      <input className="input" placeholder="用户名（记录是谁改的）" aria-label="用户名" value={u} onChange={(e) => setU(e.target.value)} autoComplete="username" required />
      <input className="input" placeholder="管理员口令" aria-label="口令" type="password" value={p} onChange={(e) => setP(e.target.value)} autoComplete="current-password" required />
      <button className="btn-filled" type="submit" disabled={mut.isPending}>登录</button>
      {mut.error && <p className="text-xs text-danger">登录失败：口令不对</p>}
    </form>
  );
}

function BrandTable({ brands, admin }: { brands: Brand[]; admin: boolean }) {
  const qc = useQueryClient();
  const [rows, setRows] = useState(brands);
  const save = useMutation({ mutationFn: () => api.putConfig('brands', rows), onSuccess: () => qc.invalidateQueries({ queryKey: ['config'] }) });
  const upd = (i: number, patch: Partial<Brand>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const listField = (v: string[]) => v.join(', ');
  const parseList = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
  return (
    <div>
      <div className="overflow-x-auto rounded-xl border border-border-l1">
        <table className="w-full min-w-[56rem] text-xs">
          <thead className="bg-surface-l1 text-left text-fg-tertiary"><tr>{['启用', '品牌', 'X 查询串', 'X 每日上限', '官号', 'Reddit 社区', 'Reddit 关键词', '更新日志地址'].map((h) => <th key={h} scope="col" className="px-3 py-2 font-medium">{h}</th>)}</tr></thead>
          <tbody>
            {rows.map((b, i) => (
              <tr key={b.name} className="border-t border-border-l1 align-top">
                <td className="px-3 py-2"><input type="checkbox" aria-label={`启用 ${b.label}`} checked={b.enabled} disabled={!admin} onChange={(e) => upd(i, { enabled: e.target.checked })} /></td>
                <td className="px-3 py-2 font-medium">{b.label}{b.is_own && <span className="ml-1 text-accent">我们</span>}</td>
                <td className="px-3 py-2"><input className="input h-7 min-w-56 font-mono" aria-label={`${b.label} X 查询串`} value={b.x_query} disabled={!admin} onChange={(e) => upd(i, { x_query: e.target.value })} /></td>
                <td className="px-3 py-2"><input className="input h-7 w-16" type="number" aria-label={`${b.label} X 每日上限`} value={b.x_daily_cap} disabled={!admin} onChange={(e) => upd(i, { x_daily_cap: Number(e.target.value) })} /></td>
                <td className="px-3 py-2"><input className="input h-7 w-28" aria-label={`${b.label} 官号`} value={listField(b.x_official)} disabled={!admin} onChange={(e) => upd(i, { x_official: parseList(e.target.value) })} /></td>
                <td className="px-3 py-2"><input className="input h-7 w-32" aria-label={`${b.label} Reddit 社区`} value={listField(b.reddit_subreddits ?? [])} disabled={!admin} onChange={(e) => upd(i, { reddit_subreddits: parseList(e.target.value) })} /></td>
                <td className="px-3 py-2"><input className="input h-7 w-36" aria-label={`${b.label} Reddit 关键词`} value={listField(b.reddit_keywords)} disabled={!admin} onChange={(e) => upd(i, { reddit_keywords: parseList(e.target.value) })} /></td>
                <td className="px-3 py-2"><input className="input h-7 min-w-48" aria-label={`${b.label} 更新日志地址`} value={listField(b.changelog_urls)} disabled={!admin} onChange={(e) => upd(i, { changelog_urls: parseList(e.target.value) })} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {admin && <div className="mt-3 flex items-center gap-3"><button type="button" className="btn-filled" onClick={() => save.mutate()} disabled={save.isPending}>保存品牌配置</button>{save.isSuccess && <span className="text-xs text-success">已保存，下一次采集生效</span>}{save.error && <span className="text-xs text-danger">{String((save.error as Error).message)}</span>}</div>}
    </div>
  );
}

function BudgetForm({ budget, industry, admin }: { budget: Record<string, number>; industry: string[]; admin: boolean }) {
  const qc = useQueryClient();
  const [b, setB] = useState(budget);
  const [subs, setSubs] = useState(industry.join(', '));
  const save = useMutation({ mutationFn: async () => { await api.putConfig('budget', b); await api.putConfig('industry_subreddits', subs.split(',').map((s) => s.trim()).filter(Boolean)); }, onSuccess: () => qc.invalidateQueries({ queryKey: ['config'] }) });
  const F: [string, string][] = [['monthly_cap_usd', '每月总预算（美元）'], ['competitor_stop_usd', '竞品采集停止线（美元）'], ['x_competitor_daily_cap', '竞品 X 每天每家上限'], ['reddit_posts_per_subreddit', 'Reddit 每个社区每天'], ['reddit_posts_per_keyword', 'Reddit 每个关键词每天'], ['reddit_comment_posts_per_day', '每天抓评论的帖子数']];
  return (
    <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      {F.map(([k, label]) => <label key={k} className="text-xs text-fg-tertiary">{label}<input className="input mt-1" type="number" step="any" value={b[k] ?? ''} disabled={!admin} onChange={(e) => setB({ ...b, [k]: Number(e.target.value) })} /></label>)}
      <label className="text-xs text-fg-tertiary sm:col-span-2">赛道社区（不属于某个品牌，逗号分隔）<input className="input mt-1" value={subs} disabled={!admin} onChange={(e) => setSubs(e.target.value)} /></label>
      {admin && <div className="flex items-center gap-3 sm:col-span-2"><button className="btn-filled" type="submit" disabled={save.isPending}>保存预算</button>{save.isSuccess && <span className="text-xs text-success">已保存</span>}</div>}
    </form>
  );
}

export function Settings() {
  const { user, loading } = useAuth();
  const cfg = useQuery({ queryKey: ['config'], queryFn: api.config });
  const usage = useQuery({ queryKey: ['usage'], queryFn: api.usage });
  const admin = Boolean(user);
  const u = usage.data;
  return (
    <Page title="配置" intro="花了多少钱、抓哪些品牌、每天抓多少。">
      {!loading && !admin && <div className="mb-4"><Login /></div>}
      {usage.error && <ErrorBox error={usage.error} />}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label={`${u?.month ?? ''} 已花`} value={u ? fmtUsd(u.total_cost) : '—'} hint={u ? `预算 ${fmtUsd(u.budget.monthly_cap_usd)}` : ''} />
        <Stat label="竞品采集" value={u ? (u.competitors_stopped ? '已停' : '进行中') : '—'} hint={u ? `到 ${fmtUsd(u.budget.competitor_stop_usd)} 停` : ''} />
        <Stat label="本月抓取条数" value={u ? u.by_source.reduce((a, r) => a + Number(r.records), 0) : '—'} hint={u ? `新入库 ${u.by_source.reduce((a, r) => a + Number(r.new_records), 0)}` : ''} />
        <Stat label="提示词版本" value={cfg.data?.prompt_version ?? '—'} />
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Section title="本月花费按来源">{u ? (u.by_source.length ? <Distribution data={Object.fromEntries(u.by_source.map((r) => [`${r.provider} · ${r.source}`, Math.round(Number(r.cost) * 100) / 100]))} wide /> : <Empty text="本月还没有付费采集" />) : <Loading />}</Section>
        <Section title="预算与采集量">{cfg.data ? <BudgetForm key={cfg.dataUpdatedAt} budget={cfg.data.budget} industry={cfg.data.industry_subreddits} admin={admin} /> : <Loading />}</Section>
      </div>
      <div className="mt-4"><Section title="品牌与采集规则">{cfg.data ? <BrandTable key={cfg.dataUpdatedAt} brands={cfg.data.brands} admin={admin} /> : <Loading />}</Section></div>
    </Page>
  );
}
