import { useId } from 'react';

export const BRAND = 'Wizstar 雷达';

/** Wizstar 品牌标：青蓝紫渐变双翼 + 顶部星芒。与 favicon 同源，品牌色不随主题变。 */
export function LogoMark({ size = 32 }: { size?: number }) {
  const uid = useId();
  const wingId = `wizstar-wing-${uid}`;
  const starId = `wizstar-star-${uid}`;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" className="shrink-0">
      <defs>
        <linearGradient id={wingId} x1="1" y1="16" x2="31" y2="16" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0EDEEF" />
          <stop offset="48%" stopColor="#047EFF" />
          <stop offset="100%" stopColor="#AC78FF" />
        </linearGradient>
        <linearGradient id={starId} x1="12" y1="9.4" x2="20" y2="9.4" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0CE0F0" />
          <stop offset="50%" stopColor="#047EFF" />
          <stop offset="100%" stopColor="#9A7BFF" />
        </linearGradient>
      </defs>
      <path fill={`url(#${starId})`} d="M16 5.6Q16.9 8.5 19.8 9.4Q16.9 10.3 16 13.2Q15.1 10.3 12.2 9.4Q15.1 8.5 16 5.6Z" />
      <path fill={`url(#${wingId})`} d="M1 7.2C8.6 9.8 14.9 12.4 14.9 17.1C14.9 21.1 12.7 23.7 9.9 26.2C7.8 19.6 4.7 13.1 1 7.2Z" />
      <path fill={`url(#${wingId})`} d="M31 7.2C23.4 9.8 17.1 12.4 17.1 17.1C17.1 21.1 19.3 23.7 22.1 26.2C24.2 19.6 27.3 13.1 31 7.2Z" />
    </svg>
  );
}
