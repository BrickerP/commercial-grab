// 如流开放平台客户端：给 AWS 侧直接推送 MeDo 提及用（EKS 已验证可达 api.im.baidu.com）。日报 / 周报走数字员工工作流，不经过这里。
import { Inject, Injectable } from '@nestjs/common';
import { md5 } from '../common/util';
import { APP_CONFIG, type AppConfig } from '../config/config';

const BASE = 'https://api.im.baidu.com';

@Injectable()
export class InfoflowService {
  private token = '';
  private exp = 0;
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig) {}

  enabled(): boolean { return Boolean(this.cfg.MEDO_INFOFLOW_APP_KEY && this.cfg.MEDO_INFOFLOW_APP_SECRET); }

  async getToken(): Promise<string> {
    if (this.token && Date.now() / 1000 < this.exp - 60) return this.token;
    const r = await fetch(`${BASE}/api/v1/auth/app_access_token`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_key: this.cfg.MEDO_INFOFLOW_APP_KEY, app_secret: md5(this.cfg.MEDO_INFOFLOW_APP_SECRET) }), signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`如流 token HTTP ${r.status}`);
    const d: any = await r.json();
    const tok = d.access_token ?? d.data?.access_token;
    if (!tok) throw new Error(`如流 token 获取失败: code=${d.code} msg=${d.msg ?? d.message}`);
    this.token = tok;
    this.exp = Date.now() / 1000 + Number(d.expires_in ?? d.data?.expires_in ?? 7200);
    return tok;
  }

  async sendGroup(groupId: number, body: { type: string; content: string }[], msgtype = 'TEXT'): Promise<unknown> {
    const payload = { message: { header: { toid: groupId, totype: 'GROUP', msgtype, clientmsgid: Date.now(), role: 'robot' }, body } };
    const r = await fetch(`${BASE}/api/v1/robot/msg/groupmsgsend`, { method: 'POST',
      headers: { Authorization: await this.getToken(), 'X-OP-ACCESS-CHANNEL': 'medo-radar', 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`如流发送 HTTP ${r.status}`);
    return r.json();
  }
  sendMarkdown(groupId: number, md: string) { return this.sendGroup(groupId, [{ type: 'MD', content: md }], 'MD'); }
}

export function formatMentionMd(m: Record<string, any>): string {
  const face = ({ positive: '😊', negative: '😟', mixed: '😐', neutral: '😶' } as Record<string, string>)[m.sentiment ?? ''] ?? '😶';
  return `${face} **${m.signal_type || '提及'}** · ${m.platform} · 影响 ${m.impact}/10\n${m.summary_zh ?? ''}\n作者 ${m.author ?? ''} · [原文](${m.url ?? ''})`;
}
