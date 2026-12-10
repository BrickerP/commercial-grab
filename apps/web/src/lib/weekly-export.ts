// 周报导出：长图（PNG）与单文件 HTML。长图在浏览器里渲染，不依赖服务端。
import { toPng } from 'html-to-image';
import { weeklyDocument, type WeeklyDoc } from '@medo-radar/shared';

/** 长图固定按桌面版式的宽度渲染，手机上导出的也是同一张图 */
const IMAGE_WIDTH = 760;
/** 浏览器画布的高度有上限（常见 16384）：整图像素超过这个值就降低倍率 */
const MAX_PIXELS = 16000;

export const exportName = (doc: Pick<WeeklyDoc, 'kind' | 'period_start' | 'period_end'>, ext: 'png' | 'html') =>
  `Wizstar雷达${doc.kind === 'summary' ? '汇总' : '周报'}-${doc.period_start}_${doc.period_end}.${ext}`;

/** 倍率：默认 2 倍；整图太高时往下降，最低 1 倍 */
export function pixelRatioFor(height: number): number {
  return Math.max(1, Math.min(2, Math.floor((MAX_PIXELS / Math.max(1, height)) * 100) / 100));
}

export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export const downloadWeeklyHtml = (doc: WeeklyDoc) => saveBlob(new Blob([weeklyDocument(doc)], { type: 'text/html;charset=utf-8' }), exportName(doc, 'html'));

/** 把整篇周报渲染成一张 PNG 并下载。放进宽 760 的隐藏 iframe 里渲染：手机上的窗口宽度不会让手机版式混进长图，样式也不依赖页面。 */
export async function downloadWeeklyPng(doc: WeeklyDoc): Promise<void> {
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText = `position:fixed;left:-20000px;top:0;width:${IMAGE_WIDTH}px;height:800px;border:0;pointer-events:none`;
  frame.srcdoc = weeklyDocument(doc);
  const loaded = new Promise<void>((resolve, reject) => {
    frame.onload = () => resolve();
    setTimeout(() => reject(new Error('页面渲染超时')), 15_000);
  });
  document.body.appendChild(frame);
  try {
    await loaded;
    const win = frame.contentWindow!;
    await win.document.fonts?.ready;
    const node = win.document.querySelector<HTMLElement>('article.wk')!;
    const height = Math.ceil(node.getBoundingClientRect().height);
    frame.style.height = `${height + 80}px`;
    const dataUrl = await toPng(node, { pixelRatio: pixelRatioFor(height), backgroundColor: '#ffffff', width: IMAGE_WIDTH, height, skipFonts: true });
    saveBlob(await (await fetch(dataUrl)).blob(), exportName(doc, 'png'));
  } finally {
    frame.remove();
  }
}
