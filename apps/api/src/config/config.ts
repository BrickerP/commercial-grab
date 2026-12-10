// 运行配置：全部来自环境变量，本地开发用 ~/.config/medo-radar/credentials.env（不进仓库）。前缀 MEDO_RADAR_ 是本服务自己的配置，MEDO_CH_ / MEDO_GLASSER_ 是共享凭据。
import { z } from 'zod';

const bool = (d: boolean) => z.string().optional().transform((v) => (v === undefined || v === '' ? d : !['0', 'false', 'no'].includes(v.toLowerCase())));
const num = (d: number) => z.string().optional().transform((v) => (v === undefined || v === '' ? d : Number(v)));

export const ConfigSchema = z.object({
  MEDO_RADAR_DB_DATABASE: z.string().default('medo_radar'),
  MEDO_CH_HOST: z.string().default(''),
  MEDO_CH_PORT: num(8443),
  MEDO_CH_USER: z.string().default(''),
  MEDO_CH_PASS: z.string().default(''),
  MEDO_CH_SECURE: bool(true),               // 本地 Docker 测试关 TLS
  // Monid 数据 API：X、Reddit、营销、机会帖等付费采集都经它走
  MEDO_MONID_API_KEY: z.string().default(''),
  // 快速模型：DeepSeek V4.1 Flash 的 OpenAI 兼容端点（带 /v1；公司 OneAPI 或企业模型平台），不设兜底。Key 或端点为空时调用模型会直接报错
  MEDO_RADAR_LLM_API_KEY: z.string().default(''),
  MEDO_RADAR_LLM_ENDPOINT: z.string().default(''),
  MEDO_RADAR_LLM_MODEL: z.string().default('system.ai.deepseek-v4-1-flash-1017'),
  // 重活模型：公司 OneAPI 的 Anthropic 协议端点（带 /v1）。没配时重活档的任务直接失败，不降到快速模型
  MEDO_RADAR_LLM_HEAVY_API_KEY: z.string().default(''),
  MEDO_RADAR_LLM_HEAVY_ENDPOINT: z.string().default(''),
  MEDO_RADAR_LLM_HEAVY_MODEL: z.string().default('Opus 5.5'),
  // 简报只读接口（/api/digest/*）的令牌：不配就只放行本机回环
  MEDO_RADAR_DIGEST_TOKEN: z.string().default(''),
  // 备份：ClickHouse 配置里允许做备份的磁盘名；第二位置是本机目录（外接盘或网盘的同步目录），空 = 不复制
  MEDO_RADAR_BACKUP_DISK: z.string().default('backups'),
  MEDO_RADAR_BACKUP_COPY_DIR: z.string().default(''),
  MEDO_RADAR_ADMIN_USER: z.string().trim().default(''),      // 管理员账号（邮箱）；空 = 只校验口令
  MEDO_RADAR_ADMIN_PASSWORD: z.string().default(''),
  MEDO_RADAR_SESSION_SECRET: z.string().default(''),
  MEDO_RADAR_WEB_DIST: z.string().default(''),
  MEDO_RADAR_DDL_DIR: z.string().default(''),
  MEDO_RADAR_PROMPT_DIR: z.string().default(''),
  MEDO_RADAR_EVAL_DIR: z.string().default(''),
  // 对外 API：办公网入口的主机名（逗号分隔），从这里进来的读请求可以不带 Key；公网入口的完整地址（文档与示例里用）
  MEDO_RADAR_OFFICE_HOSTS: z.string().default('radar.dev.medo.dev'),
  MEDO_RADAR_PUBLIC_API_URL: z.string().default('https://radar-api.dev.medo.dev'),
  // SQL 接口用的只读账号：只授权了内容、标签、话题与去掉花费的报告，写不了库，也看不到花费与模型调用记录。不配就关掉 SQL 接口
  MEDO_RADAR_READER_USER: z.string().default(''),
  MEDO_RADAR_READER_PASS: z.string().default(''),
  MEDO_RADAR_SCHEDULER: bool(true),        // 进程内定时任务；本地开发 / 测试设 0
  MEDO_RADAR_AUTO_DDL: bool(true),         // 启动时执行幂等 DDL
  PORT: num(8080),
});
export type AppConfig = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const r = ConfigSchema.safeParse(env);
  if (!r.success) throw new Error('配置非法: ' + r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return r.data;
}

export const APP_CONFIG = 'APP_CONFIG';
