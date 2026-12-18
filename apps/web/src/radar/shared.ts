/** 工作台共用的小工具：地址、平台、北京时间。 */

/** 产品情报里仍由旧版情报工作区承载的视图（`/intel?view=…`）。 */
export const LEGACY_INTEL_VIEWS = ['signals', 'topics', 'timeline', 'competitors', 'newcomers', 'ads'];

export function hostOf(url: string): string {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

export function safeHttpUrl(url: string): string {
    return /^https?:\/\//i.test(url) ? url : '#';
}

export function pad2(value: number | string): string {
    return String(value).padStart(2, '0');
}

/** 把有值的参数拼成「?a=1&b=2」，都没有值时返回空串（回到不带参数的地址）。 */
export function queryString(params: Record<string, string | null | undefined>): string {
    const next = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value) next.set(key, value);
    const text = next.toString();
    return text ? '?' + text : '';
}

/** 原文链接按域名归组：同一来源的几条只写一次域名，后面按 1、2、3 编号。 */
export function sourceGroups(urls: string[]): { host: string; urls: string[] }[] {
    const groups = new Map<string, string[]>();
    for (const url of new Set(urls)) {
        if (safeHttpUrl(url) === '#') continue;
        const host = hostOf(url) || '原文';
        groups.set(host, [...(groups.get(host) ?? []), url]);
    }
    return [...groups].map(([host, list]) => ({ host, urls: list }));
}

/** 公开原文所在的平台名；认不出的显示域名。 */
export function platformOf(url: string): string {
    const h = hostOf(url);
    if (h.includes('linkedin.')) return 'LinkedIn';
    if (h.includes('reddit.')) return 'Reddit';
    if (h === 'x.com' || h.includes('twitter.')) return 'X';
    if (h.includes('facebook.')) return 'Facebook';
    if (h.includes('instagram.')) return 'Instagram';
    if (h.includes('youtube.')) return 'YouTube';
    return h || '公开网页';
}

const BJ = 'Asia/Shanghai';
const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 接口里的时间有两种写法：带时区的 ISO，和 ClickHouse 不带时区的 UTC「YYYY-MM-DD HH:MM:SS」。 */
export function parseTime(value: string | null | undefined): Date | null {
    if (!value) return null;
    const iso = /[zZ]$|[+-]\d\d:?\d\d$/.test(value) ? value : value.replace(' ', 'T') + 'Z';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : d;
}

/** 北京日期 YYYY-MM-DD。 */
export function bjDay(at: Date | number): string {
    return new Date(at).toLocaleDateString('sv-SE', { timeZone: BJ });
}

/** 「12 月 17 日」，参数是 YYYY-MM-DD。 */
export function monthDay(day: string): string {
    return day ? Number(day.slice(5, 7)) + ' 月 ' + Number(day.slice(8, 10)) + ' 日' : '';
}

export function weekday(day: string): string {
    return day ? WEEKDAY[new Date(day + 'T00:00:00Z').getUTCDay()] : '';
}

/** 「12 月 17 日」或「今天」。 */
export function dayOf(value: string | null | undefined): string {
    const d = parseTime(value);
    if (!d) return '';
    const day = bjDay(d);
    return day === bjDay(Date.now()) ? '今天' : monthDay(day);
}

/** 「今天 15:26」或「12 月 16 日 09:03」。 */
export function stamp(value: string | null | undefined): string {
    const d = parseTime(value);
    if (!d) return '';
    const time = d.toLocaleTimeString('zh-CN', { timeZone: BJ, hour: '2-digit', minute: '2-digit', hour12: false });
    return dayOf(value) + ' ' + time;
}

/** 「2027 年 1 月 16 日」：有效期这类跨年的日期写全。 */
export function fullDay(value: string | null | undefined): string {
    const d = parseTime(value);
    if (!d) return '';
    const day = bjDay(d);
    return day.slice(0, 4) + ' 年 ' + monthDay(day);
}
