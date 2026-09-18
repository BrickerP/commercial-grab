/** 雷达标：三层弧线 + 中心橙点（MeDo 强调色），与 favicon 同源。 */
export function LogoMark({ size = 32 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" className="shrink-0">
      <rect width="32" height="32" rx="9" className="fill-button-filled" />
      <g fill="none" strokeLinecap="round" strokeWidth="2.2" className="stroke-fg-invert">
        <path d="M9 21a9.9 9.9 0 0 1 0-10" opacity=".45" />
        <path d="M12.6 18.2a5.4 5.4 0 0 1 0-4.4" opacity=".75" />
        <path d="M23 21a9.9 9.9 0 0 0 0-10" opacity=".45" />
        <path d="M19.4 18.2a5.4 5.4 0 0 0 0-4.4" opacity=".75" />
      </g>
      <circle cx="16" cy="16" r="2.6" className="fill-accent" />
    </svg>
  );
}
