import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function WEB_DIST(): string | null {
  const p = process.env.MEDO_RADAR_WEB_DIST || join(__dirname, '..', '..', '..', 'web', 'dist');
  const abs = resolve(p);
  return existsSync(join(abs, 'index.html')) ? abs : null;
}
