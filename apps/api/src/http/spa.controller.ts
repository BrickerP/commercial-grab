// 静态站点：web 构建产物由同一进程托管，未知路径回退 index.html；/assets 由 ServeStatic 处理。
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
    const dist = WEB_DIST();
    if (!dist) throw new NotFoundException('web dist not built');
    const rel = normalize(req.path).replace(/^(\.\.[/\\])+/, '');
    const f = join(dist, rel);
    if (rel !== '/' && f.startsWith(dist) && existsSync(f) && statSync(f).isFile()) return res.sendFile(f);
    return res.sendFile(join(dist, 'index.html'));
  }
}
