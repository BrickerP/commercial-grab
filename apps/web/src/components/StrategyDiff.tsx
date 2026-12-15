import { useState } from 'react';
import { PRODUCT_TIER_LABEL, SOURCE_TYPE_LABEL, TRACK_LABEL, type Strategy } from '@medo-radar/shared';

export const promptName: Record<string, string> = {
  enrich: '产品信息分类', cluster: '话题归并', consolidate: '重复话题合并', merge_check: '合并复核',
  digest: '日报撰写', weekly: '周报撰写', review: '策略复盘', audit: '标题质检', lead_judge: '历史档案草稿',
  cards: '产品卡片', suggest: '产品建议', capability_diff: '能力与政策变更', lessons: '经验整理',
  buyer_scan: '商业事实提取', buyer_review: '商机最终核验', search_plan: '自主检索规划', buyer_action: '商业调查', discovery_review: '每日检索复盘',
};
export const strategyName: Record<string, string> = {
  products: '跟踪产品', sources: '信息源', prompts: '判断规则', budget: '费用与处理能力', lessons: '经验条目', discovery: '自主检索',
};
const param: Record<string, string> = {
  ...promptName, ...TRACK_LABEL, ...PRODUCT_TIER_LABEL, ...SOURCE_TYPE_LABEL,
  name: '名称', label: '显示名', aliases: '别名', enabled: '启用', is_own: '自有产品', website: '官网', track: '主要赛道', tracks: '全部赛道',
  tier: '类别', note: '备注', type: '类型', dataset: '归属', params: '检索条件', language: '语言', product: '关联产品', cap: '条数上限',
  schedule: '频率', daily: '每日', community: '随社区采集', provider: '服务商', endpoint: '接口', input: '检索参数', query: '搜索词',
  prompt: '适用规则', body: '判断经验', triggers: '触发词', scope: '适用范围', status: '状态', active: '正常使用', paused: '暂停', candidate: '候选',
  trial: '试抓', cooldown: '降低频率', probe: '重新探测', retired: '已退役', annotator_count: '标注人数', used_count: '引用次数',
  successes: '有效次数', misses: '未达标次数', last: '最近使用', next: '预计下次', reason: '原因', term: '检索内容', channel: '渠道', market: '市场',
  target: '限定对象', sort: '排序', days: '检索天数', pages: '页数', exact: '精确匹配', question: '核验目标', stop: '停止条件',
  dailyCalls: '每日请求上限', dailyUsd: '调查日预算', channels: '授权渠道', disabled: '已禁用路径', perCompany: '单主体上限',
  maxActions: '单次调查动作数', maxSeconds: '调查时长上限', maxInvestigations: '调查数上限', exploratoryCalls: '试抓上限',
  promoteAfter: '转入常规采集的次数', retryDays: '重试间隔天数', product_intel: '产品情报', leads: '商机线索', product_suggestions: '产品建议',
  monthly_cap_usd: '产品情报月上限', competitor_stop_usd: '竞品停采线', glasser_daily_usd: '产品情报日预算',
  leads_monthly_usd: '线索月上限', leads_daily_usd: '线索日预算', product_suggestions_daily_usd: '产品建议日预算',
  product_suggestions_monthly_usd: '产品建议月上限', glasser_low_balance_usd: 'Monid 余额提醒线', glasser_price_per_item: 'Monid 单条估价',
  label_batch: '每批分类条数', label_concurrency: '分类并发数', label_gap_ms: '批次间隔', label_max_batches_per_run: '每轮最多分类批数',
  llm_fast_concurrency: '快速模型并发数', llm_heavy_concurrency: '深度调查模型并发数', reddit_comment_posts_per_day: '每日评论帖子数',
};

function show(v: unknown, field: string): string {
  if (v === null || v === undefined || v === '') return '未设置';
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (Array.isArray(v)) return v.map((item) => show(item, field)).join('、') || '无';
  if (typeof v === 'object') return Object.entries(v).map(([k, val]) => `${param[k] ?? k}　${show(val, k)}`).join('\n');
  return ['type', 'track', 'tracks', 'tier', 'status', 'schedule', 'dataset', 'prompt'].includes(field) && typeof v === 'string' && Object.hasOwn(param, v) ? param[v] : String(v);
}

type Item = { title: string; value: string; raw: string };

function rows(snapshot: Strategy) {
  const map = new Map<string, Item>();
  function add(group: string, id: string, name: string, fields: object) {
    for (const [k, v] of Object.entries(fields)) {
      if (['id', 'lesson_id', 'added_by', 'added_at', 'updated_at', 'annotation_keys', 'parent'].includes(k)) continue;
      const key = [group, id, k].join('/');
      const status = group === 'prompts' && !v ? '跟随默认规则' : show(v, k);
      const field = param[k] ?? k;
      const title = [strategyName[group] ?? group, name, field].filter(Boolean).join(' · ');
      map.set(key, { title, value: status, raw: JSON.stringify(v) });
    }
  }
  for (const x of snapshot.sources ?? []) add('sources', x.id, x.name, x);
  for (const x of snapshot.products ?? []) add('products', x.name, x.label, x);
  for (const x of snapshot.paths ?? []) add('discovery', x.id, x.term, x);
  for (const entry of snapshot.lessons ?? []) {
    if (entry && typeof entry === 'object' && 'lesson_id' in entry) {
      add('lessons', String(entry.lesson_id), 'body' in entry ? String(entry.body).slice(0, 42) : '', entry);
    }
  }
  for (const k of ['prompts', 'budget', 'discovery'] as const) add(k, '', '', snapshot[k] ?? {});
  return map;
}

export function StrategyDiff({ before, after }: { before: Strategy; after: Strategy }) {
  const [take, setTake] = useState(10);
  const prev = rows(before);
  const next = rows(after);
  const changes = [...new Set([...prev.keys(), ...next.keys()])].filter((key) => prev.get(key)?.raw !== next.get(key)?.raw);
  if (!changes.length) return <p className="manage-meta">未发现内容变化。</p>;
  return (
    <div>
      <ol className="divide-y divide-border-l1">
        {changes.slice(0, take).map((key) => {
          const a = prev.get(key), b = next.get(key);
          return (
            <li key={key} className="py-3">
              <h4 className="mb-2 text-sm font-medium">{b?.title ?? a?.title}</h4>
              <div className="manage-diff text-sm">
                <div className="max-h-64 overflow-y-auto"><span className="manage-meta">变更前</span><p>{a?.value ?? '此前未配置'}</p></div>
                <div className="max-h-64 overflow-y-auto"><span className="manage-meta">变更后</span><p>{b?.value ?? '移出当前配置'}</p></div>
              </div>
            </li>
          );
        })}
      </ol>
      {changes.length > take && <button type="button" className="btn-secondary btn-sm" onClick={() => setTake(take + 20)}>
        查看更多差异（尚余 {changes.length - take} 项）
      </button>}
    </div>
  );
}
