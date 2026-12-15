// 周报：前后端共用的类型、版式样式和「整页 HTML」拼装。
// 周报正文由模型写成 HTML 片段（只许用下面这套标签和 wk- 开头的类名，后端入库前会清理），
// 版式（标题栏、页脚、全部样式）由这里统一给，所以每周风格一致，下载的文件也是单个自包含的 HTML。

import type { Task } from './index';

export const WEEKLY_KINDS = ['weekly', 'summary'] as const;
export type WeeklyKind = (typeof WEEKLY_KINDS)[number];

/** 周报列表里的一行。doc_id：周报 `w-<周一日期>`（北京时间），旧的汇总 `s-<截止日期>`；同一个 doc_id 重新生成会追加一个版本，列表只给最新版。 */
export type WeeklyMeta = {
  doc_id: string;
  kind: WeeklyKind;
  period_start: string;   // YYYY-MM-DD，含
  period_end: string;     // YYYY-MM-DD，含
  title: string;
  headline: string;       // 一句话，推送和列表里用
  version: number;
  built_at: string;
  built_by: string;       // system = 定时生成；其余是操作人
  note: string;           // 本版说明，如「重写博主观点」
};
export type WeeklyDoc = WeeklyMeta & { body_html: string };

/** 正文允许的标签与属性（后端清理、提示词说明共用）。 */
export const WEEKLY_TAGS = ['section', 'article', 'div', 'header', 'footer', 'h2', 'h3', 'h4', 'p', 'ul', 'ol', 'li', 'blockquote', 'strong', 'em', 'b', 'i', 'span', 'small',
  'a', 'br', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'code'] as const;
/** 正文里可以用的类名（都以 wk- 开头；不在表里的类名会被去掉）。 */
export const WEEKLY_CLASSES = ['wk-lead', 'wk-headline', 'wk-sec', 'wk-sec-title', 'wk-item', 'wk-meta', 'wk-tag', 'wk-quote', 'wk-who', 'wk-callout', 'wk-grid', 'wk-card', 'wk-list', 'wk-table',
  'wk-num', 'wk-muted', 'wk-good', 'wk-bad', 'wk-src'] as const;

export const WEEKLY_CSS = `
.wk { --wk-fg: #17181c; --wk-sub: #5b6070; --wk-line: #e4e6ec; --wk-soft: #f5f6f9; --wk-accent: #3b5bdb; --wk-accent-soft: #edf1ff; --wk-good: #1f7a4d; --wk-bad: #c2410c;
  color: var(--wk-fg); background: #fff; font: 15px/1.75 -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Segoe UI", sans-serif;
  max-width: 760px; margin: 0 auto; padding: 40px 44px 32px; box-sizing: border-box; word-break: break-word; }
.wk *, .wk *::before, .wk *::after { box-sizing: border-box; }
.wk-head { padding-bottom: 20px; border-bottom: 2px solid var(--wk-fg); margin-bottom: 8px; }
.wk-brand { display: flex; justify-content: space-between; align-items: baseline; font-size: 13px; color: var(--wk-sub); letter-spacing: .04em; }
.wk-brand b { color: var(--wk-accent); font-weight: 700; }
.wk-title { margin: 10px 0 4px; font-size: 28px; line-height: 1.3; font-weight: 800; letter-spacing: -.01em; }
.wk-period { margin: 0; font-size: 14px; color: var(--wk-sub); }
.wk h2 { margin: 36px 0 14px; font-size: 20px; line-height: 1.4; font-weight: 800; padding-top: 18px; border-top: 1px solid var(--wk-line); }
.wk h3 { margin: 22px 0 6px; font-size: 16.5px; line-height: 1.5; font-weight: 700; }
.wk h4 { margin: 14px 0 4px; font-size: 15px; font-weight: 700; }
.wk p { margin: 8px 0; }
.wk a { color: var(--wk-accent); text-decoration: none; border-bottom: 1px solid rgba(59, 91, 219, .35); }
.wk ul, .wk ol { margin: 8px 0; padding-left: 1.4em; }
.wk ul { list-style: disc; }
.wk ol { list-style: decimal; }
.wk li { margin: 4px 0; }
.wk hr { border: 0; border-top: 1px solid var(--wk-line); margin: 24px 0; }
.wk code { font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--wk-soft); padding: 1px 5px; border-radius: 4px; }
.wk-lead { margin: 22px 0 6px; padding: 18px 20px; background: var(--wk-accent-soft); border-radius: 12px; }
.wk-headline { margin: 0 0 8px; font-size: 19px; line-height: 1.55; font-weight: 800; }
.wk-lead p:last-child { margin-bottom: 0; }
.wk-item { margin: 0 0 18px; }
.wk-item h3:first-child { margin-top: 0; }
.wk-meta, .wk-src { font-size: 13px; color: var(--wk-sub); margin: 4px 0 0; }
.wk-muted { color: var(--wk-sub); }
.wk-good { color: var(--wk-good); }
.wk-bad { color: var(--wk-bad); }
.wk-tag { display: inline-block; margin-right: 6px; padding: 0 8px; font-size: 12px; line-height: 20px; font-weight: 600; color: var(--wk-accent); background: var(--wk-accent-soft); border-radius: 10px; vertical-align: 1px; }
.wk-quote { margin: 10px 0; padding: 12px 16px; background: var(--wk-soft); border-radius: 10px; border: 1px solid var(--wk-line); }
.wk-quote p { margin: 0; }
.wk-who { margin-top: 6px !important; font-size: 13px; color: var(--wk-sub); }
.wk-callout { margin: 14px 0; padding: 14px 18px; border: 1.5px solid var(--wk-accent); border-radius: 12px; }
.wk-callout p:first-child { margin-top: 0; }
.wk-callout p:last-child { margin-bottom: 0; }
.wk-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin: 12px 0; }
.wk-card { padding: 12px 14px; border: 1px solid var(--wk-line); border-radius: 10px; }
.wk-card h3, .wk-card h4 { margin-top: 0; }
.wk-card p:last-child { margin-bottom: 0; }
.wk-list li::marker { color: var(--wk-accent); }
.wk-table { width: 100%; border-collapse: collapse; margin: 12px 0; font-size: 14px; }
.wk-table th, .wk-table td { padding: 8px 10px; border-bottom: 1px solid var(--wk-line); text-align: left; vertical-align: top; }
.wk-table th { font-weight: 700; color: var(--wk-sub); background: var(--wk-soft); }
.wk-num { font-variant-numeric: tabular-nums; font-weight: 700; }
.wk-foot { margin-top: 36px; padding-top: 14px; border-top: 1px solid var(--wk-line); font-size: 12.5px; color: var(--wk-sub); }
@media (max-width: 640px) {
  .wk { padding: 24px 18px 20px; font-size: 14.5px; }
  .wk-title { font-size: 23px; }
  .wk-grid { grid-template-columns: 1fr; }
}
`;

const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 页面里直接用的周报块：标题栏 + 正文 + 页脚（不含 <style>，样式由页面或下载文件另外提供）。 */
export function weeklyArticle(doc: Pick<WeeklyMeta, 'title' | 'period_start' | 'period_end' | 'kind'> & { body_html: string }): string {
  const range = `${doc.period_start} ～ ${doc.period_end}`;
  const label = doc.kind === 'summary' ? '汇总' : '周报';
  return `<article class="wk">
<header class="wk-head"><div class="wk-brand"><span><b>Wizstar 雷达</b> · ${label}</span><span>${escHtml(range)}</span></div>
<h1 class="wk-title">${escHtml(doc.title)}</h1><p class="wk-period">统计范围：${escHtml(range)}</p></header>
${doc.body_html}
<footer class="wk-foot">报告按所示统计周期生成，原文出处见各节链接。</footer>
</article>`;
}

/** 下载用的完整 HTML：单个文件，样式内联，没有任何外链，离线可看。 */
export function weeklyDocument(doc: Parameters<typeof weeklyArticle>[0]): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(doc.title)} · Wizstar 雷达</title>
<style>html { background: #eef0f4; } body { margin: 0; padding: 24px 12px; } ${WEEKLY_CSS}</style></head>
<body>${weeklyArticle(doc)}</body></html>`;
}

/** 只承认本次任务回执里的目标周报和新版本。其他操作产生的新版本不能替本次任务报成功。 */
export function weeklyReceipt(task: Pick<Task, 'run_id' | 'kind' | 'status' | 'output'>,
  request: { runId: string; docId: string; previous: number }) {
  if (task.run_id !== request.runId || task.kind !== 'weekly_report') return { status:'invalid' } as const;
  if (task.status === 'running') return { status:'running' } as const;
  if (task.status === 'failed') return { status:'failed' } as const;
  if (task.status !== 'done') return { status:'invalid' } as const;
  try {
    const result = JSON.parse(task.output);
    if (result?.doc_id !== request.docId) return { status:'invalid' } as const;
    if (result.skipped) return { status:'skipped' } as const;
    if (Number.isSafeInteger(result.version) && result.version > request.previous) {
      return { status:'done', version:Number(result.version) } as const;
    }
  } catch { /* 旧回执可能被截断，保留当前周报，不把截断当成功。 */ }
  return { status:'invalid' } as const;
}
