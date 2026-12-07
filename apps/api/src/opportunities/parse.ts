// 机会帖的取数与清洗：Reddit 版块内搜索（Glasser /reddit.subreddit_search），返回解析成统一结构；入库前抹掉邮箱和电话。
import { oppAnchorScenarios, oppMustHit } from '@medo-radar/shared';
import { unwrap, type Step } from '../collectors/glasser';

export type OppPost = {
  external_id: string; community: string; url: string; title: string; text: string; author: string;
  published_at: Date; comments: number; locked: boolean; archived: boolean;
};

/** 版块内搜索：按新排序。timeframe 平时 week，上线第一次回补用 month。 */
export function oppSearchSteps(subreddit: string, query: string, timeframe: 'week' | 'month'): Step[] {
  return [{ provider: 'anyapi', endpoint: '/reddit.subreddit_search', input: { subreddit, query, sort: 'new', timeframe } }];
}

/** 搜索返回 → 帖子。别的版块的帖子（搜索偶尔会串版块）、没有 id 或发布时间的丢掉。 */
export function parseOppPosts(output: unknown, subreddit: string): OppPost[] {
  const posts = unwrap(output).posts;
  if (!Array.isArray(posts)) return [];
  const want = subreddit.toLowerCase().replace(/^\/?r\//, '');
  return posts.flatMap((p: Record<string, any>) => {
    const id = String(p?.id ?? '').replace(/^t3_/, '');
    const sub = String(p?.subreddit ?? want).toLowerCase();
    const at = Number(p?.createdUtc ?? p?.created_utc);
    if (!/^[a-z0-9]{3,16}$/i.test(id) || sub !== want || !Number.isFinite(at) || at <= 0) return [];
    const community = String(p?.subreddit ?? want);
    // 链接只留 /r/<版块>/comments/<id>/：去掉标题 slug（标题里可能有联系方式或改过的标题），版块名已和源上配置的核对过
    const url = `https://www.reddit.com/r/${community}/comments/${id}/`;
    return [{
      external_id: id, community, url, title: String(p?.title ?? ''), text: String(p?.selftext ?? p?.text ?? ''), author: String(p?.author ?? ''),
      published_at: new Date(at * 1000), comments: Math.max(0, Math.trunc(Number(p?.numComments ?? p?.num_comments ?? 0)) || 0),
      locked: Boolean(p?.isLocked ?? p?.locked), archived: Boolean(p?.isArchived ?? p?.archived),
    }];
  });
}

/**
 * 本地粗筛：标题和正文里至少有一个场景锚点（版块内搜索按词匹配，一半以上的结果只是碰巧含有搜索词），
 * 源上配了 must 的还要含 must 里的一个词。返回 null 表示通过，否则是丢掉的原因。
 */
export function oppPrefilter(p: Pick<OppPost, 'title' | 'text'>, must?: string): 'no_anchor' | 'no_must' | null {
  if (!oppAnchorScenarios(p.title, p.text).length) return 'no_anchor';
  if (!oppMustHit(p.title, p.text, must)) return 'no_must';
  return null;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE = /\+?\d[\d ().-]{7,}\d/g;
/** 像电话、其实不是的：日期（可带时刻）、IP、一个连字符隔开的两个等长数字（金额或数量区间） */
const NOT_PHONE = [/^\d{4}[-./]\d{1,2}[-./]\d{1,2}\b/, /^\d{1,2}[-./]\d{1,2}[-./]\d{2,4}\b/, /^\d{1,3}(\.\d{1,3}){3}$/];
/** 前面紧挨着这些词或符号的数字串是订单号、发票号、金额，不是电话 */
const NOT_PHONE_BEFORE = /(#|\$|€|£|\b(order|invoice|inv|ref|reference|tracking|ticket|case|id|no\.?|number|account|acct)\s*[:#]?)\s*$/i;
/**
 * 抹掉邮箱和电话：机会帖只存公开帖子的内容，联系方式不入库。电话按 9～15 位数字认；日期时刻、IP、金额与数量区间、订单号这类不动。
 * 只认标准写法的邮箱，「name at gmail dot com」这类变形写法不认（设计文档「隐私」）。
 */
export function scrubContacts(s: string): string {
  return s.replace(EMAIL, '[邮箱已隐去]').replace(PHONE, (m, at: number, all: string) => {
    const digits = m.replace(/\D/g, '').length;
    if (digits < 9 || digits > 15) return m;
    const t = m.trim();
    if (NOT_PHONE.some((re) => re.test(t)) || NOT_PHONE_BEFORE.test(all.slice(Math.max(0, at - 24), at))) return m;
    const range = /^(\d+)\s?-\s?(\d+)$/.exec(t);
    if (range && Math.abs(range[1].length - range[2].length) <= 1 && Number(range[1]) < Number(range[2])) return m;
    return '[电话已隐去]';
  });
}
