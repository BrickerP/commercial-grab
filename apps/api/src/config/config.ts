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
  // Glasser 数据 API：X、Reddit 等付费采集都经它走
  MEDO_GLASSER_API_KEY: z.string().default(''),
  // LLM 主服务商：magpie 模型网关（订阅制）；端点要带 /v1。key 或端点为空就不用它，只走下面的 ZenMux
  MEDO_RADAR_MAGPIE_API_KEY: z.string().default(''),
  MEDO_RADAR_MAGPIE_ENDPOINT: z.string().default(''),
  MEDO_RADAR_MAGPIE_MODEL: z.string().default('group/deepseek-v4-1-flash'),
  // LLM 兜底服务商：线上是 ZenMux（DeepSeek 官方端点也行）
  MEDO_RADAR_LLM_API_KEY: z.string().default(''),
  MEDO_RADAR_LLM_ENDPOINT: z.string().default('https://api.deepseek.com/v1'),
  MEDO_RADAR_LLM_MODEL: z.string().default('deepseek-flash'),
  MEDO_RADAR_LLM_FALLBACK_MODEL: z.string().default(''),   // 空 = 重试仍用主模型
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
