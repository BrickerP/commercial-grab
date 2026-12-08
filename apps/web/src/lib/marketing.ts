// 营销页面共用的文案与小工具：发现方式、风险的中文名，互动数怎么读，账号主页地址，复制选题的文本。
import { UGC_PLATFORM_LABEL, type UgcItemView } from './api';

export const DISCOVERY_LABEL: Record<string, string> = { theme_search: '主题搜索', event_burst: '新模型突击', quote_chain: '引用链', creator_track: '对标账号', creator_repost: '对标账号转发' };
export const RISK_LABEL: Record<string, string> = { ip: '用了游戏或影视 IP', real_person: '用了真人肖像', brand: '冒用别家品牌' };
/** 对标账号分类：候选表里用的英文短名换成中文；名单里写的是中文或别的值时照原样显示 */
const CATEGORY_LABEL: Record<string, string> = { competitor: '竞品官号与创始人', ai_tools: 'AI 工具博主', zh_ai: '中文 AI 博主', interactive: '互动作品与小游戏', vibe_build: 'Vibe coding 实践', indie_growth: '独立开发与增长' };
export const categoryLabel = (c: string) => (c ? CATEGORY_LABEL[c] ?? c : '自动发现');
export const platformLabel = (p: string) => (UGC_PLATFORM_LABEL as Record<string, string>)[p] ?? p;

/** 中文读数：1.2 万、3.4 亿；一万以下照写 */
export function cnNum(n: number): string {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1e8) return `${(v / 1e8).toFixed(1).replace(/\.0$/, '')} 亿`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(1).replace(/\.0$/, '')} 万`;
  return String(Math.round(v));
}

const METRIC_ORDER: [string, string][] = [['views', '播放'], ['likes', '赞'], ['comments', '评论'], ['reposts', '转发'], ['quotes', '引用'], ['shares', '分享'], ['saves', '收藏'], ['bookmarks', '书签']];
/** 互动数按固定顺序读出来，平台没给的不显示 */
export function metricParts(m: Record<string, number>): string[] {
  return METRIC_ORDER.filter(([k]) => (m[k] ?? 0) > 0).map(([k, label]) => `${cnNum(m[k])} ${label}`);
}

/** 账号主页（只用公开主页地址，不带任何参数） */
export function profileUrl(platform: string, handle: string): string {
  const h = encodeURIComponent(handle.replace(/^@/, ''));
  switch (platform) {
    case 'x': return `https://x.com/${h}`;
    case 'tiktok': return `https://www.tiktok.com/@${h}`;
    case 'youtube': return `https://www.youtube.com/@${h}`;
    case 'instagram': return `https://www.instagram.com/${h}`;
    case 'threads': return `https://www.threads.net/@${h}`;
    case 'linkedin': return `https://www.linkedin.com/in/${h}`;
    default: return '';
  }
}

/** 「复制选题」：贴进选题卡的一段文字。只用标签和原文里已有的信息，不补数字。 */
export function topicText(it: UgcItemView): string {
  const l = it.label;
  const title = l?.hook_zh || l?.summary_zh || it.title || it.text.slice(0, 60);
  const lines = [`选题：${title.replace(/\s+/g, ' ').trim()}`];
  if (l?.replicate_how) lines.push(`${l.replicable ? '做成什么' : '做不了同款的原因'}：${l.replicate_how}`);
  if (l?.hook) lines.push(`原帖开头：${l.hook}`);
  const meta = [l?.format && `形式：${l.format}`, l?.theme && `主题：${l.theme}`, l?.fit_platforms?.length ? `适合发：${l.fit_platforms.map(platformLabel).join('、')}` : ''].filter(Boolean);
  if (meta.length) lines.push(meta.join('；'));
  if (l && l.risk !== 'none' && RISK_LABEL[l.risk]) lines.push(`注意：${RISK_LABEL[l.risk]}`);
  const who = it.author ? `@${it.author}` : it.author_name;
  lines.push(`参考：${platformLabel(it.platform)} ${who}，${metricParts(it.metrics).slice(0, 3).join('、') || `互动 ${cnNum(it.engagement)}`}`);
  if (safeHttps(it.url)) lines.push(it.url);
  return lines.join('\n');
}

/** 写剪贴板：优先 Clipboard API，不可用时退回隐藏文本框 + execCommand */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* 权限被拒时走下面的办法 */ }
  const ta = document.createElement('textarea');
  ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

/** 两个时间相差多久，给「上升最快」的前后对比用：不足 1 小时写分钟 */
export function spanText(a: string, b: string): string {
  const min = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 60_000));
  return min < 60 ? `${min} 分钟` : `${Math.round(min / 60)} 小时`;
}

/** 只放行 https 地址（原帖、素材图、落地页都来自第三方返回）；别的协议一律不渲染成链接或图片 */
export function safeHttps(u: string | undefined): string {
  if (!u) return '';
  try { return new URL(u).protocol === 'https:' ? u : ''; } catch { return ''; }
}

/** 地址里的 #锚点解码；写坏了（孤立的 %）就原样用，不让页面报错 */
export function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}
