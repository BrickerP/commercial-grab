// 运行配置：全部来自环境变量，本地开发用 ~/.config/medo-radar/credentials.env（不进仓库）。前缀 MEDO_RADAR_ 是本服务自己的配置，MEDO_CH_ / MEDO_MONID_ 是共享凭据。
import { z } from 'zod';

const bool = (d: boolean) => z.string().optional().transform((v) => (v === undefined || v === '' ? d : !['0', 'false', 'no'].includes(v.toLowerCase())));
const num = (d: number) => z.string().optional().transform((v) => (v === undefined || v === '' ? d : Number(v)));
const optionalCount = () => z.string().trim().optional().transform((v) => (v === undefined || v === '' ? null : Number(v)));

export const ConfigSchema = z.object({
  MEDO_RADAR_DB_DATABASE: z.string().default('medo_radar'),
  MEDO_CH_HOST: z.string().default(''),
  MEDO_CH_PORT: num(8443),
  MEDO_CH_USER: z.string().default(''),
  MEDO_CH_PASS: z.string().default(''),
  MEDO_CH_SECURE: bool(true),               // 本地 Docker 测试关 TLS
  // Monid 数据 API：X、Reddit、竞品广告等付费采集都经它走
  MEDO_MONID_API_KEY: z.string().default(''),
  // 快速模型：DeepSeek V4.1 Flash 的 OpenAI 兼容端点（带 /v1；公司 OneAPI 或企业模型平台）。Key 或端点为空时调用模型会直接报错。
  // Key 可以写多个（逗号分隔），按请求轮流使用，额度用完的 Key 暂停一段时间（apps/api/src/llm/gateway.ts）
  MEDO_RADAR_LLM_API_KEY: z.string().default(''),
  MEDO_RADAR_LLM_ENDPOINT: z.string().default(''),
  // 只给 Stream 打标使用。备用模型复用快速档的端点和凭据，按逗号分隔的顺序调用。
  MEDO_RADAR_LLM_LABEL_FALLBACK_MODELS: z.string().default('MiniMax-M4'),
  MEDO_RADAR_LLM_MODEL: z.string().default('DeepSeek-V4.1-Flash-1214'),
  // 重活模型：默认 DeepSeek-V4.1-Flash-1214 → MiniMax-M4 的 OpenAI 兼容降级链。
  // 留空 MEDO_RADAR_LLM_HEAVY_API_KEY / ENDPOINT 时复用快速档的 Key 池；单独配置时同样可写多个 Key。显式配置 MEDO_RADAR_LLM_HEAVY_MODELS 可自定义链。
  MEDO_RADAR_LLM_HEAVY_API_KEY: z.string().default(''),
  MEDO_RADAR_LLM_HEAVY_ENDPOINT: z.string().default(''),
  // 显式指定单个重活模型（Opus/Claude 走 Anthropic 适配）；默认留空，使用上面的默认降级链。
  MEDO_RADAR_LLM_HEAVY_MODEL: z.string().default(''),
  MEDO_RADAR_LLM_HEAVY_MODELS: z.string().default(''),
  // 简报只读接口（/api/digest/*）的令牌：不配就只放行本机回环
  MEDO_RADAR_DIGEST_TOKEN: z.string().default(''),
  // 备份：ClickHouse 配置里允许做备份的磁盘名；第二位置是本机目录（外接盘或网盘的同步目录），空 = 不复制
  MEDO_RADAR_BACKUP_DISK: z.string().default('backups'),
  MEDO_RADAR_BACKUP_DIR: z.string().default(''),
  MEDO_RADAR_BACKUP_COPY_DIR: z.string().default(''),
  // 首个管理员（邮箱与密码）：members 表里没有启用的管理员时启动建号，之后改密码在页面上做，不再读这两项
  MEDO_RADAR_ADMIN_USER: z.string().trim().default(''),
  MEDO_RADAR_ADMIN_PASSWORD: z.string().default(''),
  MEDO_RADAR_SESSION_SECRET: z.string().default(''),
  MEDO_RADAR_COOKIE_SECURE: bool(false),   // 会话 cookie 带 Secure：经 https 隧道对外时开
  // 网络：前面没有反向代理时 trust proxy 必须关，否则伪造 X-Forwarded-For 就能绕过按 IP 的登录锁定
  MEDO_RADAR_TRUST_PROXY: bool(false),
  // 隧道（如 cloudflared）写入的客户端地址头，如 cf-connecting-ip；只在连接来自本机回环时采信。空 = 只认连接地址
  MEDO_RADAR_CLIENT_IP_HEADER: z.string().trim().toLowerCase().default(''),
  MEDO_RADAR_HOST: z.string().trim().default('0.0.0.0'),   // 监听地址；只让本机隧道进来时设 127.0.0.1
  MEDO_RADAR_WEB_DIST: z.string().default(''),
  MEDO_RADAR_DDL_DIR: z.string().default(''),
  MEDO_RADAR_PROMPT_DIR: z.string().default(''),
  MEDO_RADAR_EVAL_DIR: z.string().default(''),
  // 对外 API：办公网入口的主机名（逗号分隔），从这里进来的读请求可以不带 Key，默认空 = 一律要 Key；公网入口的完整地址（文档与示例里用）
  MEDO_RADAR_OFFICE_HOSTS: z.string().default(''),
  MEDO_RADAR_PUBLIC_API_URL: z.string().default('https://wizstar.oakrelay.dpdns.org'),
  // SQL 接口用的只读账号：只授权了内容、标签、话题与去掉花费的报告，写不了库，也看不到花费与模型调用记录。不配就关掉 SQL 接口
  MEDO_RADAR_READER_USER: z.string().default(''),
  MEDO_RADAR_READER_PASS: z.string().default(''),
  MEDO_RADAR_SCHEDULER: bool(true),        // worker 的定时任务，API 进程不读；设 0 时 worker 只执行排队任务（本地开发 / 测试）
  MEDO_RADAR_AUTO_DDL: bool(true),         // 启动时执行幂等 DDL
  // 定时历史复核：默认关闭；开启时须显式给出本次授权的天数与条数，使用现有模型和付费额度，不新增预算。
  MEDO_RADAR_OUTREACH_HISTORY_AUTO: bool(false),
  MEDO_RADAR_OUTREACH_HISTORY_DAYS: optionalCount(),
  MEDO_RADAR_OUTREACH_HISTORY_LIMIT: optionalCount(),
  PORT: num(8080),
}).superRefine((cfg, ctx) => {
  const enabled = cfg.MEDO_RADAR_OUTREACH_HISTORY_AUTO;
  const check = (key: 'MEDO_RADAR_OUTREACH_HISTORY_DAYS' | 'MEDO_RADAR_OUTREACH_HISTORY_LIMIT', min: number, max: number) => {
    const value = cfg[key];
    if (value === null) {
      if (enabled) ctx.addIssue({ code: 'custom', path: [key], message: '开启定时历史复核时必须显式设置' });
      return;
    }
    if (!Number.isInteger(value) || value < min || value > max) {
      ctx.addIssue({ code: 'custom', path: [key], message: `须为 ${min} 至 ${max} 的整数` });
    }
  };
  check('MEDO_RADAR_OUTREACH_HISTORY_DAYS', 1, 30);
  check('MEDO_RADAR_OUTREACH_HISTORY_LIMIT', 1, 500);
});
export type AppConfig = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const r = ConfigSchema.safeParse(env);
  if (!r.success) throw new Error('配置非法: ' + r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return r.data;
}

export const APP_CONFIG = 'APP_CONFIG';
