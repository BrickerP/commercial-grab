/** 新工作台共用的小工具。 */
export function hostOf(url: string): string {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

export function safeHttpUrl(url: string): string {
    return /^https?:\/\//i.test(url) ? url : '#';
}

export function pad2(value: number | string): string {
    return String(value).padStart(2, '0');
}
