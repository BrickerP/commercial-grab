// 周报正文清理：模型写的 HTML 只许用 shared 里列出的标签和 wk- 类名，其余一律去掉；链接只许 http(s)，并且必须是输入数据里出现过的地址。
// 周报页面直接把这段 HTML 放进页面里渲染，所以脚本、事件属性、内联样式、外链资源都不能留。
import * as cheerio from 'cheerio';
import { WEEKLY_CLASSES, WEEKLY_TAGS } from '@medo-radar/shared';

const TAGS = new Set<string>(WEEKLY_TAGS);
const CLASSES = new Set<string>(WEEKLY_CLASSES);
/** 整个节点连同内容一起删掉的标签（其余不在白名单的标签只去掉标签本身、留下文字）。 */
const DROP = new Set(['script', 'style', 'iframe', 'object', 'embed', 'link', 'meta', 'img', 'svg', 'form', 'input', 'button', 'textarea', 'select', 'video', 'audio', 'canvas', 'noscript', 'template', 'base', 'head', 'title']);
export const MAX_BODY_CHARS = 120_000;

export type SanitizeResult = { html: string; removed_links: string[]; removed_quotes: number };

const norm = (s: string) => s.replace(/[\s　"'“”‘’「」『』.,，。:：;；!！?？、…—\-()（）[\]【】]+/g, '').toLowerCase();

/** 一段引用能不能在输入的原话里找到出处：连续 8 个字（去掉空白与标点后）命中就算；太短的引用要整句命中。 */
export function quoteSupported(text: string, corpus: string[]): boolean {
  const t = norm(text);
  if (!t) return false;
  const window = Math.min(8, t.length);
  const hay = corpus.map(norm);
  for (let i = 0; i + window <= t.length; i += 2) {
    const piece = t.slice(i, i + window);
    if (hay.some((h) => h.includes(piece))) return true;
  }
  return false;
}

/**
 * allowedUrls：输入数据里出现过的链接。不在里面的链接（模型编的、拼错的）去掉链接、留下文字；undefined = 不检查（人改稿时用，改稿人可以加链接）。
 * quoteCorpus：输入数据里的原话。wk-quote 里的话找不到出处的整块删掉；undefined = 不检查。
 */
export function sanitizeWeeklyHtml(raw: string, opts: { allowedUrls?: Set<string>; quoteCorpus?: string[] } = {}): SanitizeResult {
  const $ = cheerio.load(`<div id="root">${String(raw ?? '').slice(0, MAX_BODY_CHARS * 2)}</div>`, null, false);
  const removedLinks: string[] = [];
  let removedQuotes = 0;
  const root = $('#root');
  root.find('*').each((_, el) => {
    if (el.type !== 'tag' && el.type !== 'script' && el.type !== 'style') return;   // script / style 在解析树里是单独的节点类型
    const $el = $(el);
    const name = el.tagName.toLowerCase();
    if (DROP.has(name)) { $el.remove(); return; }
    if (!TAGS.has(name)) { $el.replaceWith($el.contents()); return; }
    const attrs = { ...el.attribs };
    for (const k of Object.keys(attrs)) $el.removeAttr(k);
    const classes = (attrs.class ?? '').split(/\s+/).filter((c) => CLASSES.has(c));
    if (classes.length) $el.attr('class', classes.join(' '));
    if ((name === 'td' || name === 'th')) {
      for (const k of ['colspan', 'rowspan'] as const) if (/^\d{1,2}$/.test(attrs[k] ?? '')) $el.attr(k, attrs[k]);
    }
    if (name === 'a') {
      const href = (attrs.href ?? '').trim();
      const ok = /^https?:\/\//i.test(href) && href.length <= 2000 && (!opts.allowedUrls || opts.allowedUrls.has(href));
      if (!ok) { if (href) removedLinks.push(href.slice(0, 200)); $el.replaceWith($el.contents()); return; }
      $el.attr('href', href).attr('target', '_blank').attr('rel', 'noopener noreferrer');
    }
  });
  if (opts.quoteCorpus) {
    root.find('.wk-quote').each((_, el) => {
      const $el = $(el);
      const body = $el.find('p').not('.wk-who').map((__, p) => $(p).text()).get().join(' ') || $el.clone().children('footer, .wk-who').remove().end().text();
      if (!quoteSupported(body, opts.quoteCorpus!)) { $el.remove(); removedQuotes++; }
    });
  }
  // 注释节点也不留
  root.find('*').addBack().contents().filter((_, n) => n.type === 'comment').remove();
  const html = (root.html() ?? '').trim();
  return { html: html.slice(0, MAX_BODY_CHARS), removed_links: removedLinks, removed_quotes: removedQuotes };
}

/** 去掉 Markdown 里不在 allowed 中的链接：[文字](链接) 留文字，裸链接直接删。 */
export function sanitizeMarkdownLinks(md: string, allowed: Set<string>): { markdown: string; removed: number } {
  let removed = 0;
  const kept: string[] = [];
  let out = md.replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_m, text: string, url: string) => {
    if (allowed.has(url)) { kept.push(`[${text}](${url})`); return `\uE000${kept.length - 1}\uE000`; }
    removed++; return text;
  });
  out = out.replace(/<?(https?:\/\/[^\s<>)\]]+)>?/g, (m, url: string) => {
    if (allowed.has(url)) return m;
    removed++; return '';
  });
  return { markdown: out.replace(/\uE000(\d+)\uE000/g, (_m, i: string) => kept[Number(i)]), removed };
}
