import { WORKSPACE_PATHS } from '@medo-radar/shared';
// 静态站点：web 构建产物由同一进程托管，只有在用的路由可以取得入口页；/assets 由 ServeStatic 处理。
import { Controller, Get, NotFoundException, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { existsSync, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { WEB_DIST } from './web-dist';

@Controller()
export class SpaController {
  @Get()
  root(@Req() req: Request, @Res() res: Response) { return this.serve(req, res); }

  @Get('*path')
  serve(@Req() req: Request, @Res() res: Response) {
    if (req.path.startsWith('/api/')) throw new NotFoundException();
    // /v1 是对外 API：未知路径按 API 的错误格式回 404，不回退成网页
    if (req.path === '/v1' || req.path.startsWith('/v1/')) return res.status(404).type('application/problem+json').json({ type: '/v1/docs#errors', title: 'Not Found', status: 404, code: 'not_found', detail: '没有这个接口，见 /v1/docs' });
    const dist = WEB_DIST();
    if (!dist) throw new NotFoundException('web dist not built');
    const rel = normalize(req.path).replace(/^(\.\.[/\\])+/, '');
    const f = join(dist, rel);
    if (rel !== '/' && f.startsWith(dist) && existsSync(f) && statSync(f).isFile()) {
      // 带内容哈希的构建产物可以永久缓存；其余静态文件名不随内容变，每次按 ETag 校验，发版后立即换新
      res.setHeader('Cache-Control', rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
      return res.sendFile(f, { dotfiles: 'allow' });
    }
    // 发版后旧页面还会请求上一版的分块文件：直接 404，别回退成 index.html（nosniff 下会被当成坏脚本），前端收到加载失败会自动刷新一次
    if (!WORKSPACE_PATHS.some((p) => p === (rel.replace(/\/+$/, '') || '/'))) throw new NotFoundException('页面不存在');
    res.setHeader('Cache-Control', 'no-cache'); // 入口页每次校验，发版后立即拿到新资源清单
    return res.sendFile(join(dist, 'index.html'), { dotfiles: 'allow' });
  }
}
