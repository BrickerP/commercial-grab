import { useMutation } from '@tanstack/react-query';
import { CircleCheck } from 'kubai-icons-react/line';
import { useState } from 'react';
import { api, FEEDBACK_KINDS, type FeedbackKind } from '../lib/api';
import { Modal } from './ui';

const HINT: Record<FeedbackKind, { placeholder: string; url: string }> = {
  信息源: { placeholder: '例如：r/nocode 里常有人对比各家 AI 建站工具，值得每天看', url: '社区、账号或订阅源的链接（选填）' },
  领域方向: { placeholder: '例如：AI Agent 平台（Dify、Coze）也在抢同一批用户，可以一起看', url: '一篇能说明这个方向的文章（选填）' },
  产品: { placeholder: '例如：某个应用生成产品最近增长很快，建议加入竞品名单', url: '产品官网（选填）' },
  其他: { placeholder: '想让雷达多看什么、少看什么，或者哪里不好用', url: '相关链接（选填）' },
};

/** 访客建议：想让雷达多看什么。匿名，复盘 Agent 会当线索读，管理员决定采不采纳。 */
export function FeedbackDialog({ onClose }: { onClose: () => void }) {
  const [kind, setKind] = useState<FeedbackKind>('信息源');
  const [text, setText] = useState('');
  const [url, setUrl] = useState('');
  const [contact, setContact] = useState('');
  const [trap, setTrap] = useState('');
  const mut = useMutation({ mutationFn: () => api.submitFeedback({ kind, text, url: url.trim(), contact: contact.trim(), website: trap }) });
  if (mut.isSuccess) {
    return (
      <Modal title="收到了，谢谢" onClose={onClose}>
        <div className="flex flex-col items-center py-4 text-center">
          <CircleCheck size={40} className="text-success" aria-hidden="true" />
          <p className="mt-3 max-w-sm text-sm text-fg-secondary">每天早上的策略复盘会读到这条建议；靠谱的会变成一条策略提案，批准后下一轮就开始抓。</p>
          <div className="mt-5 flex gap-2">
            <button type="button" className="btn-secondary" onClick={() => { mut.reset(); setText(''); setUrl(''); }}>再提一条</button>
            <button type="button" className="btn-filled" onClick={onClose}>好的</button>
          </div>
        </div>
      </Modal>
    );
  }
  return (
    <Modal title="告诉雷达还该看什么" description="发现值得关注的社区、账号、产品或新方向？写下来，雷达会自己评估要不要加进来。" onClose={onClose}>
      <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); mut.mutate(); }}>
        <fieldset>
          <legend className="mb-2 text-sm text-fg-tertiary">建议类型</legend>
          <div className="flex flex-wrap gap-2">
            {FEEDBACK_KINDS.map((k) => (
              <label key={k} className={`chip h-9 cursor-pointer px-3.5 text-sm transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${kind === k ? 'border-fg-primary bg-button-filled text-fg-invert' : 'hover:border-border-l3'}`}>
                <input type="radio" name="kind" value={k} checked={kind === k} onChange={() => setKind(k)} className="sr-only" />{k}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="grid gap-1.5">
          <label htmlFor="fb-text" className="text-sm text-fg-tertiary">说说看</label>
          <textarea id="fb-text" className="textarea min-h-28 font-sans text-base" autoFocus required minLength={4} maxLength={1000} placeholder={HINT[kind].placeholder} value={text} onChange={(e) => setText(e.target.value)} aria-describedby="fb-count" />
          <span id="fb-count" className="text-right text-xs tabular-nums text-fg-quaternary">{text.length} / 1000</span>
        </div>
        <label className="grid gap-1.5 text-sm text-fg-tertiary">
          链接
          <input className="input" type="url" inputMode="url" placeholder={HINT[kind].url} value={url} onChange={(e) => setUrl(e.target.value)} maxLength={500} />
        </label>
        <label className="grid gap-1.5 text-sm text-fg-tertiary">
          怎么联系你
          <input className="input" placeholder="如流 / 邮箱（选填，只有管理员看得到）" value={contact} onChange={(e) => setContact(e.target.value)} maxLength={100} autoComplete="email" />
        </label>
        {/* 给机器人的陷阱：真人看不到也不会填 */}
        <label className="hidden" aria-hidden="true">网站<input tabIndex={-1} autoComplete="off" value={trap} onChange={(e) => setTrap(e.target.value)} /></label>
        {mut.error && <p role="alert" className="text-sm text-danger">{String((mut.error as Error).message)}</p>}
        <div className="flex items-center justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
          <button type="submit" className="btn-filled" disabled={mut.isPending || text.trim().length < 4}>{mut.isPending ? '提交中…' : '提交建议'}</button>
        </div>
      </form>
    </Modal>
  );
}
