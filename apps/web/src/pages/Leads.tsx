import { useInfiniteQuery } from '@tanstack/react-query';
import { LEAD_INVALID, LEVELS, ORG_TYPES, TRACKS, type Profile as Lead } from '@medo-radar/shared';
import { Users } from 'kubai-icons-react/line';
import { EntityDrawer } from '../components/Drawer';
import { useDrawer } from '../lib/views';
import { RecordFilters } from '../components/RecordFilters';
import { useRecordFilters } from '../lib/views';
import { Empty, ErrorBox, Loading, Page, Select } from '../components/ui';
import { api, type LeadFilters } from '../lib/api';
import { timeAgo, trackName } from '../lib/format';

const SIZE = 30;
const groups = [
  { value: '', label: '全部档案' }, { value: 'b2b', label: '企业与团队' },
  { value: 'individual', label: '个人用户' }, { value: 'undetermined', label: '待归类' },
];
const fields = ['q', 'track', 'country', 'platform', 'org_type', 'fit', 'intent', 'reachability', 'status'] as const;

function ProfileRow({ profile: l, open }: { profile: Lead; open: () => void }) {
  const name = l.name || l.domain || (l.kind === 'person' ? '未署名用户' : '主体待确认');
  const reason = l.reason.replace(/\s*\[[a-f0-9]{16}\]/gi, '').trim();
  const invalid = l.status === LEAD_INVALID;
  const reviewed = l.locked_fields.some((field) => field !== 'status');
  const project = l.citations?.[0];
  const signal = invalid ? [l.invalid_reason, l.invalid_note].filter(Boolean).join(' · ') :
    project?.headline || reason || l.scene || l.pain_points[0] || l.target_role;
  const label = [l.org_type, l.country, l.track && trackName(l.track)].filter(Boolean).join(' · ');
  return (
    <li className="record-copy">
      <button type="button" onClick={open} aria-label={'核查 ' + name}
        className="group grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-2 px-4 py-5 text-left transition-colors hover:bg-surface-l1 sm:px-6 lg:grid-cols-[minmax(11rem,1fr)_minmax(0,2fr)_auto] lg:gap-x-8">
        <span className="min-w-0">
          <span className="block font-semibold leading-snug group-hover:text-fg-link">{name}</span>
          {l.domain && l.domain !== name && <span className="mt-1 block text-sm text-fg-secondary">{l.domain}</span>}
        </span>
        <span className="col-span-2 min-w-0 lg:col-span-1">
          {signal && <span className="line-clamp-2 text-sm leading-relaxed text-fg-primary">{signal}</span>}
          <span className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs leading-relaxed text-fg-secondary">
            {project && <span className="text-fg-link">日报引用</span>}
            {label && <span>{label}</span>}
            {l.last_signal_at && <span>最近信号 {timeAgo(l.last_signal_at)}</span>}
          </span>
        </span>
        <span className="col-start-2 row-start-1 grid justify-items-end gap-1 text-right text-sm font-medium text-fg-link lg:col-start-auto lg:row-start-auto">
          核查依据 <span className="sr-only">和主体归属</span>
          {invalid ? <span className="text-xs font-normal text-danger">已标无效</span> :
            reviewed ? <span className="text-xs font-normal text-fg-secondary">有人工修正</span> :
              l.user_type === 'undetermined' && <span className="text-xs font-normal text-warning">类型待确认</span>}
        </span>
      </button>
    </li>
  );
}

export function Leads() {
  const { params, set, clear } = useRecordFilters();
  const { open, show } = useDrawer();
  const selected = groups.find((v) => v.value === params.get('type'))?.value ?? '';
  const f: LeadFilters = Object.fromEntries(fields.map((key) => [key, params.get(key) || '']));
  const query = useInfiniteQuery({
    queryKey: ['leads', selected, f],
    queryFn: ({ pageParam }) => api.leads({ ...f, user_type: selected || undefined, limit: SIZE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => pages.length * SIZE < last.total ? pages.length * SIZE : undefined,
  });
  const rows = query.data?.pages.flatMap((page) => page.items) ?? [];
  const total = query.data?.pages[0]?.total ?? 0;
  const facets: Record<string,{value:string;count:number}[]> = query.data?.pages[0]?.facets ?? {};
  const values = (field: string, other: readonly string[] = []) => {
    const present = facets[field]?.map(({ value }) => value).filter(Boolean) ?? [];
    const selectedValue = params.get(field);
    return [...new Set([...(present.length ? present : other), ...(selectedValue ? [selectedValue] : [])])];
  };
  const filters = [
    { key: 'track', label: '赛道', values: values('track',TRACKS) },
    { key: 'country', label: '国家或地区', values: values('country') },
    { key: 'platform', label: '平台', values: values('platform') },
    { key: 'org_type', label: '组织类型', values: values('org_type',ORG_TYPES) },
    { key: 'fit', label: '匹配度', values: LEVELS },
    { key: 'intent', label: '意向', values: LEVELS },
    { key: 'reachability', label: '可触达性', values: LEVELS },
    { key: 'status', label: '有效性', values: [LEAD_INVALID] },
  ].filter((v) => v.values.length);
  const display = (k: string, v: string) => k === 'track' ? trackName(v) : v;
  const active = filters.flatMap(({ key,label }) => {
    const value = params.get(key);
    return value ? [{ label: label + ' · ' + display(key,value), clear: () => set(key,'') }] : [];
  });
  return (
    <Page title="档案核查" intro="核实主体与业务归属，纠正判断，合并重复档案。">
      <RecordFilters label="主体类型" choices={groups} scope={selected} changeScope={(v) => set('type',v)}
        query={f.q || ''} search={(v) => set('q',v)} placeholder="搜索名称、域名或业务场景" filters={active} clear={clear}>
        {filters.map(({ key,label,values: options }) =>
          <Select key={key} label={label} value={params.get(key) || ''} onChange={(v) => set(key,v)}
            options={[{ value:'', label:'全部' + label }, ...options.map((v) => ({value:v, label:label + ' · ' + display(key,v)}))]} />)}
      </RecordFilters>
      {query.data && <p className="mb-3 text-sm text-fg-secondary" aria-live="polite">{total.toLocaleString('zh-CN')} 份档案 · 最近信号在前</p>}
      {query.error && <ErrorBox error={query.error} />}
      {query.isLoading ? <Loading lines={6} /> : rows.length ?
        <ul className="card divide-y divide-border-l1 overflow-hidden">
          {rows.map((l) => <ProfileRow key={l.lead_id} profile={l} open={() => show('lead', l.lead_id)} />)}
        </ul> : !query.error && <Empty icon={<Users size={20} />} text="没有符合条件的档案"
          hint={<button className="btn-ghost btn-sm" type="button" onClick={clear}>查看全部档案</button>} />}
      {query.hasNextPage && <div className="mt-5 text-center">
        <button type="button" className="btn-secondary" onClick={() => query.fetchNextPage()} disabled={query.isFetchingNextPage}>
          {query.isFetchingNextPage ? '加载中…' : '查看更多档案'}
        </button>
      </div>}
      {open?.kind === 'lead' && <EntityDrawer />}
    </Page>
  );
}
