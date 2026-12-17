import { useQuery } from '@tanstack/react-query';
import { CARD_KIND_LABEL, FEEDBACK_ACCOUNTS_LABEL, FEEDBACK_ACCOUNTS_SCOPE_NOTE, SOURCE_ROLE_LABEL, type IntelCard, type Mention, type SourceRole, type Suggestion } from '@medo-radar/shared';
import { api, type IntelEvidence } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, fmtDateTime, platformName, trackName } from '../lib/format';
import { useProductLabel } from '../lib/products';
import { ErrorBox, Loading } from './ui';
import { ExtLink, SourceLabel } from './wiz';
import '../styles/intel.css';

const readable: Record<string, string> = {
  转入固定竞品: '标记为固定竞品', 转入扩展监控: '标记为扩展观察',
};
const primary: Record<IntelCard['kind'], string[]> = {
  gap: ['具体差距', '问题'], learnable: ['可学点', '竞品功能'],
  narrative: ['推广重点', '卖点'], newcomer: ['为什么值得看', '具体早期信号'],
};

function firstText(c: IntelCard) {
  for (const key of primary[c.kind]) {
    const value = c.fields?.[key];
    if (typeof value === 'string' && value.trim() && value.trim() !== c.title.trim()) return value;
  }
  return '';
}

export function CardItem({ card, onOpen }: { card: IntelCard; onOpen: () => void }) {
  const label = useProductLabel();
  const intro = firstText(card);
  const { can } = useAuth();
  const pending = can(card.kind === 'narrative' ? 'narrative_card' : 'product_review') && ['待评估', '观察中'].includes(card.status);
  return (
    <li className="intel-entry">
      <div className="intel-text">
        <div className="intel-meta">
          <span>{CARD_KIND_LABEL[card.kind]}</span>
          {card.product && <span>{label(card.product)}</span>}
          {card.track && <span>{trackName(card.track)}</span>}
          {card.fields?.['单案例标记'] === true && <strong className="text-warning">单案例</strong>}
        </div>
        <h3>{card.title}</h3>
        {intro && <p className="line-clamp-3">{intro}</p>}
        {card.kind === 'narrative' && <p className="intel-note">竞品宣传口径，不能作为独立用户效果证据。</p>}
        <div className="intel-meta mt-2">
          <span>{readable[card.status] ?? card.status}</span>
          <time>{fmtDate(card.updated_at || card.created_at)}</time>
          <span>{card.evidence_ids.length} 条引用</span>
        </div>
      </div>
      <button type="button" className="btn-secondary" onClick={onOpen} aria-label={`查看信号 ${card.title}`}>
        {pending ? '核对与处理' : '查看详情'}
      </button>
    </li>
  );
}

export function SuggestionItem({ item, onOpen }: { item: Suggestion; onOpen: () => void }) {
  const { can } = useAuth();
  return (
    <li className="intel-entry">
      <div className="intel-text">
        <div className="intel-meta">
          <span>{item.change_type}</span>
          {item.track && <span>{trackName(item.track)}</span>}
          <span title={FEEDBACK_ACCOUNTS_SCOPE_NOTE}>{FEEDBACK_ACCOUNTS_LABEL} {item.feedback_accounts}</span>
          {item.single_case && <strong className="text-warning">单案例</strong>}
        </div>
        <h3>{item.title}</h3>
        {item.q_user_problem !== item.title && <p className="line-clamp-2">{item.q_user_problem}</p>}
        {item.q_change && item.q_change !== item.title && item.q_change !== item.q_user_problem &&
          <p className="intel-proposal line-clamp-2"><b>建议　</b>{item.q_change}</p>}
        <div className="intel-meta mt-2">
          <span>{item.status}</span><time>{fmtDate(item.updated_at || item.created_at)}</time>
          <span>Wizstar {item.verdict === '未观察到' ? '公开资料未观察到' : item.verdict}</span>
        </div>
      </div>
      <button type="button" className="btn-secondary" onClick={onOpen} aria-label={`查看建议 ${item.title}`}>
        {can('product_review') && item.status === '待评审' ? '核对与评审' : '查看详情'}
      </button>
    </li>
  );
}

export function CapabilityRefs({ ids }: { ids: string[] }) {
  const q = useQuery({ queryKey: ['capabilities'], queryFn: api.capabilities, enabled: ids.length > 0 });
  if (!ids.length) return <p className="intel-note">暂未关联可核对的能力说明。</p>;
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return <Loading lines={2} />;
  const data = q.data.items.filter((cap) => ids.includes(cap.capability_id));
  const missing = new Set(ids).size - new Set(data.map((cap) => cap.capability_id)).size;
  return (
    <div>
      {missing > 0 && <p className="intel-note">{missing} 项能力记录暂时无法核对。</p>}
      <ul className="divide-y divide-border-l1">
        {data.map((c) => <li key={`${c.capability_id}-${c.basis}`} className="py-3">
          <div className="intel-meta">
            <strong className="text-fg-primary">{c.name}</strong>
            <span>{c.status === '官方宣传' ? '仅有官方宣传' : c.status}</span>
            {c.conflict && <span className="text-danger">出处冲突，需核实</span>}
          </div>
          <p className="mt-1 text-sm">{c.statement}</p>
          {c.limits && <p className="intel-note">限制　{c.limits}</p>}
          {c.source_url && <ExtLink href={c.source_url}>{c.source_type || '原始说明'} ↗</ExtLink>}
        </li>)}
      </ul>
    </div>
  );
}

export function Originals({ evidence, unresolved }: { evidence: IntelEvidence[]; unresolved: number }) {
  return (
    <section>
      <h3 className="intel-section">原始依据</h3>
      {unresolved > 0 && <p className="intel-note">{unresolved} 条历史引用暂时无法核对。</p>}
      {!evidence.length && !unresolved && <p className="intel-note">当前没有能打开的原文。</p>}
      <ol className="divide-y divide-border-l1">
        {evidence.map((r) => <li key={r.id} className="py-3">
          <div className="intel-meta">
            <SourceLabel value={r.source_label || '出处待核实'} />
            {r.platform && <span>{platformName(r.platform)}</span>}
            <time>{r.observed_at ? fmtDateTime(r.observed_at) : '原文日期未知'}</time>
            <ExtLink href={r.url}>打开原文 ↗</ExtLink>
          </div>
          {r.title && <h4 className="mt-2 text-sm font-medium">{r.title}</h4>}
          {r.excerpt && r.excerpt !== r.title && (r.excerpt.length > 220
            ? <details><summary>{r.excerpt.slice(0, 110)}… 展开原文片段</summary><blockquote className="intel-quote">{r.excerpt}</blockquote></details>
            : <blockquote className="intel-quote">{r.excerpt}</blockquote>)}
        </li>)}
      </ol>
    </section>
  );
}

export function MentionText({ item }: { item: Mention }) {
  const role = item.source_role ? SOURCE_ROLE_LABEL[item.source_role as SourceRole] : '';
  const heading = item.summary_zh || item.title || item.topic;
  const quote = item.quote_zh || item.quote;
  return (
    <div className="intel-text">
      <div className="intel-meta">
        <SourceLabel value={role || '出处待核实'} />
        <span>{platformName(item.platform)}</span>
        {item.published_at && <time>{fmtDateTime(item.published_at)}</time>}
        {item.url && <ExtLink href={item.url}>打开原文 ↗</ExtLink>}
      </div>
      {heading && <p>{heading}</p>}
      {quote && quote !== heading && <blockquote className="intel-quote">{quote}</blockquote>}
      {item.quote_zh && item.quote && item.quote !== item.quote_zh && <p className="intel-note">{item.quote}</p>}
      {item.text && ![heading, quote, item.quote].includes(item.text) &&
        <details><summary>展开原文片段</summary><p className="whitespace-pre-wrap text-sm">{item.text}</p></details>}
    </div>
  );
}
