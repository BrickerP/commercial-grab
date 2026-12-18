// 运行包版本：CI 打包时把提交写进运行包根目录的 COMMIT（.github/workflows/ci.yml）。本地开发和测试没有这个文件，返回空串。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 从 apps/api/dist/common/ 往上四层是运行包根目录。Node 按真实目录加载模块，app 链接换到新版本后读到的仍是本进程的运行包。 */
export function releaseVersion(): string {
  try {
    return readFileSync(join(__dirname, '..', '..', '..', '..', 'COMMIT'), 'utf8').trim();
  } catch {
    return '';
  }
}
