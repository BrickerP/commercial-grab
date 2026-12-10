// 管理员发放、查看、吊销对外 API 的 Key（/api/admin/api-keys）。明文 Key 只在创建的响应里出现一次。
import { Body, Controller, Get, HttpCode, NotFoundException, Param, Post, UseGuards } from '@nestjs/common';
import { ApiKeyCreateSchema, type ApiKeyCreate } from '@medo-radar/shared';
import { CurrentMember, MemberGuard, RequirePermission, type MemberCtx } from '../http/roles';
import { ZodPipe } from '../http/zod.pipe';
import { ApiKeysService } from './keys.service';

@Controller('api/admin/api-keys')
@UseGuards(MemberGuard) @RequirePermission('admin')
export class AdminApiKeysController {
  constructor(private readonly keys: ApiKeysService) {}

  @Get()
  async list() { return { data: await this.keys.list() }; }

  @Post() @HttpCode(201)
  async create(@Body(new ZodPipe(ApiKeyCreateSchema)) body: ApiKeyCreate, @CurrentMember() m: MemberCtx) {
    const { key, view } = await this.keys.create(body, m.email);
    return { key, data: view };
  }

  @Post(':id/revoke') @HttpCode(200)
  async revoke(@Param('id') id: string, @CurrentMember() m: MemberCtx) {
    if (!/^k-[0-9a-f]{12}$/.test(id)) throw new NotFoundException('没有这把 Key');
    const v = await this.keys.revoke(id, m.email);
    if (!v) throw new NotFoundException('没有这把 Key');
    return { data: v };
  }
}
