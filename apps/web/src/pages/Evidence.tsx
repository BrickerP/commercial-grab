import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { SOURCE_LABELS } from '@medo-radar/shared';
import { Database, Plus } from 'kubai-icons-react/line';
import { useState } from 'react';
import { MentionCard } from '../components/MentionCard';
import { RecordFilters } from '../components/RecordFilters';
import { useRecordFilters } from '../lib/views';
import { Empty, ErrorBox, Loading, Modal, Page, Select } from '../components/ui';
import { AddEvidenceForm } from '../components/wiz';
import { api, PLATFORM_LABEL, SIGNAL_TYPES } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useProducts } from '../lib/products';

const SIZE = 30;
const platforms: Record<string,string> = {
  ...PLATFORM_LABEL, web:'独立网站', jobs:'招聘信息', linkedin:'LinkedIn', meta_ad:'Meta 广告',
  facebook:'Facebook', tiktok:'TikTok', youtube:'YouTube', instagram:'Instagram',
};
function siteName(platform:string, url:string) {
  if (platform !== 'web' && platforms[platform]) return platforms[platform];
  try { return new URL(url).hostname.replace(/^www\./,'') || '公开网页'; } catch { return '公开网页'; }
}
const scopes = [
  {value:'featured',label:'重点依据'}, {value:'projects',label:'日报引用'}, {value:'profile',label:'档案证据'},
  {value:'useful',label:'有用原文'}, {value:'relevant',label:'相关原文'},
  {value:'manual',label:'人工补充'}, {value:'all',label:'全部抓取'},
];

function AddSourceDialog({ onClose }: { onClose:() => void }) {
  const [query, change] = useState('');
  const [lead, select] = useState<{ id:string; name:string } | null>(null);
  const found = useQuery({
    queryKey:['leads','pick',query.trim()], queryFn:() => api.leads({q:query.trim(),limit:12}),
    enabled:!lead && query.trim().length > 0,
  });
  const available = found.data?.items.filter((l) => !l.merged_into && !l.suppressed && l.status !== '无效');
  return (
    <Modal title="补充公开来源" description="先选择归属档案，再提交公开页面。只有取得正文后才会保存并重新核查。" onClose={onClose}>
      {!lead ? <div className="grid gap-2">
        <label className="grid gap-1.5 text-sm font-medium">归属档案
          <input className="input" type="search" placeholder="搜索名称或官网域名" autoFocus
            value={query} onChange={(e) => change(e.target.value)} maxLength={150} />
        </label>
        {found.isFetching && <Loading lines={2} />}
        {found.error && <ErrorBox error={found.error} />}
        <ul className="record-copy max-h-72 overflow-y-auto">
          {available?.map((l) => <li key={l.lead_id}>
            <button type="button" className="link-row w-full px-2 py-2 text-left text-sm"
              onClick={() => select({id:l.lead_id,name:l.name || l.domain || '未署名主体'})}>
              <span className="font-medium">{l.name || l.domain || '未署名主体'}</span>
              <span className="ml-2 text-xs text-fg-secondary">{[l.country,l.org_type,l.domain].filter(Boolean).join(' · ')}</span>
            </button>
          </li>)}
        </ul>
        {available && !available.length && <p role="status" className="text-sm text-fg-secondary">未找到有效档案，试试名称或域名中的一部分。</p>}
      </div> : <div className="grid gap-3">
        <p className="record-copy flex items-center gap-2 text-sm">
          <span>归入 <strong>{lead.name}</strong></span>
          <button type="button" className="shrink-0 text-fg-link" onClick={() => select(null)}>更换</button>
        </p>
        <AddEvidenceForm leadId={lead.id} disabled={false} />
      </div>}
    </Modal>
  );
}

export function Evidence() {
  const { params, set, clear } = useRecordFilters();
  const { can } = useAuth();
  const { products } = useProducts();
  const [adding, add] = useState(false);
  const f = {
    mode:scopes.find((v) => v.value === params.get('mode'))?.value ?? 'featured',
    q:params.get('q') || '', days:params.get('days') || '30', platform:params.get('platform') || '',
    source_label:params.get('label') || '', lead_id:params.get('profile') || '',
    signal_type:params.get('signal') || '', product:params.get('product') || '',
  };
  const query = useInfiniteQuery({
    queryKey:['evidence',f], initialPageParam:0,
    queryFn:({pageParam}) => api.evidence({...f,limit:SIZE+1,offset:pageParam}),
    getNextPageParam:(last,pages) => last.items.length > SIZE ? pages.length * SIZE : undefined,
  });
  const rows = query.data?.pages.flatMap((p) => p.items.slice(0,SIZE)) ?? [];
  const fields = [
    { key:'days',label:'时间', initial:'30', values:[
      {value:'1',label:'近 24 小时'}, {value:'7',label:'近 7 天'}, {value:'30',label:'近 30 天'},
      {value:'365',label:'近一年'}, {value:'all',label:'全部时间'},
    ] },
    { key:'platform',label:'平台',values:[{value:'',label:'全部平台'},...Object.entries(platforms).map(([value,label]) => ({value,label}))] },
    { key:'label',label:'出处',values:[{value:'',label:'全部出处'},...SOURCE_LABELS.map((label) => ({value:label,label}))] },
    { key:'signal',label:'信号',values:[{value:'',label:'全部信号'},...SIGNAL_TYPES.map((label) => ({value:label,label}))] },
    { key:'product',label:'产品',values:[{value:'',label:'全部产品'},...products.map((p) => ({value:p.name,label:p.label})),{value:'industry',label:'领域整体'}] },
  ];
  const active = fields.flatMap(({key,values,initial,label}) => {
    const value = params.get(key);
    if (!value || value === initial) return [];
    return [{label:label + ' · ' + (values.find((o) => o.value === value)?.label || value),clear:() => set(key,'')}];
  });
  const profile = rows[0]?.profiles.find((v) => v.id === f.lead_id);
  if (f.lead_id) active.push({label:profile?.name || '指定档案',clear:() => set('profile','')});
  const date = fields[0].values.find((v) => v.value === f.days)?.label ?? '近 30 天';
  return (
    <Page title="原文证据" intro="核对原文与出处，修正信号判断或档案归属。"
      actions={can('evidence_add') && <button type="button" className="btn-filled" onClick={() => add(true)}>
        <Plus size={16} aria-hidden="true" />补充来源
      </button>}>
      <RecordFilters label="资料范围" scope={f.mode} choices={scopes} changeScope={(v) => set('mode',v === 'featured' ? '' : v)}
        query={f.q} search={(v) => set('q',v)} placeholder="搜索推荐对象、标题、原话或网址" filters={active} clear={clear}>
        {fields.map(({ key,label,initial,values }) =>
          <Select key={key} label={label} value={params.get(key) || initial || ''} options={values}
            onChange={(v) => set(key,v === initial ? '' : v)} />)}
      </RecordFilters>
      <p className="mb-3 text-sm text-fg-secondary">{date} · {f.mode === 'featured'
        ? '先看日报引用，再看档案依据和有用的产品信息'
        : '最近在前，未标发布日期的资料按收录时间排列'}</p>
      {query.error && <ErrorBox error={query.error} />}
      {query.isLoading ? <Loading lines={6} /> : rows.length ?
        <ul className="card divide-y divide-border-l1 overflow-hidden">
          {rows.map((item) => <li key={item.origin+':'+item.id}>
            <MentionCard item={item} source={siteName(item.platform,item.url)} filter={f.lead_id ? undefined : (id) => set('profile',id)} />
          </li>)}
        </ul> : !query.error && <Empty icon={<Database size={20} />} text="没有符合条件的证据"
          hint={f.mode === 'all' ? <button type="button" className="btn-ghost btn-sm" onClick={clear}>清除筛选</button> :
            <button type="button" className="btn-ghost btn-sm" onClick={() => set('mode','all')}>在全部抓取中查看</button>} />}
      {query.hasNextPage && <div className="mt-5 text-center">
        <button type="button" className="btn-secondary" onClick={() => query.fetchNextPage()} disabled={query.isFetchingNextPage}>
          {query.isFetchingNextPage ? '加载中…' : '查看更多来源'}
        </button>
      </div>}
      {adding && <AddSourceDialog onClose={() => add(false)} />}
    </Page>
  );
}
