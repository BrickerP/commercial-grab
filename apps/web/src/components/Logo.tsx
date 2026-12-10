export const BRAND = 'Wizstar 雷达';

/** 雷达标：拱形身体 + 头顶小环天线 + 招牌表情，天线上方橙点是雷达信号。与 favicon 同源，品牌色不随主题变。 */
export function LogoMark({ size = 32 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" className="shrink-0">
      <circle cx="16" cy="2.6" r="2" fill="#FF6A13" />
      <path fill="#2F6BFF" fillRule="evenodd" d="M13 8.2a3 3 0 1 0 6 0a3 3 0 1 0-6 0ZM14.9 8.2a1.1 1.1 0 1 0 2.2 0a1.1 1.1 0 1 0-2.2 0Z" />
      <path fill="#2F6BFF" d="M5 21A11 11 0 0 1 27 21V27A2 2 0 0 1 25 29H20.8A2 2 0 0 1 18.8 27V22.5A2.8 2.8 0 0 0 13.2 22.5V27A2 2 0 0 1 11.2 29H7A2 2 0 0 1 5 27Z" />
      <path fill="none" stroke="#1F1B16" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.25" d="M13.9 15.5L14.7 13.9M15.9 15.5L16.7 13.9M15.2 17.5q1.9.3 2.9-1.3l.7.4" />
    </svg>
  );
}
