import type { WizBriefItem } from './wizstar';
import { z } from 'zod';

/** 联系动作由成员确认；点开链接或复制文本不会改变进度。 */
export const OUTREACH_STAGES = ['new', 'contacted', 'replied', 'demo', 'won', 'skipped'] as const;
export type OutreachStage = (typeof OUTREACH_STAGES)[number];
export const STAGE_LABEL: Record<OutreachStage, string> = {
  new: '值得联系', contacted: '已联系', replied: '有回复', demo: '约了 Demo', won: '已成交', skipped: '已跳过',
};
/** 直接需求的强度由程序按原文请求语气复核，不把模型给出的 direct 布尔值直接当作销售优先级。 */
export const REQUEST_STRENGTHS = ['explicit', 'pain', 'exploratory'] as const;
export type RequestStrength = (typeof REQUEST_STRENGTHS)[number];
export const REQUEST_STRENGTH_LABEL: Record<RequestStrength, string> = {
  explicit: '直接需求', pain: '痛点反馈', exploratory: '观望信号',
};
export const OutreachUpdate = z.object({
  stage: z.enum(OUTREACH_STAGES),
  revision: z.string().min(1).max(80),
}).strict();

export type ContactRoute = {
  kind: 'reply' | 'email' | 'form' | 'account' | 'project';
  url: string;
  source: string;
  verifiedAt: string;
};
export const CONTACT_LABEL: Record<ContactRoute['kind'], string> = {
  reply: '去原帖回复', email: '写邮件', form: '打开合作表单', account: '打开企业账号', project: '查看项目',
};

export type ContactProof = {
  fact: string;
  quote: string;
  url: string;
  publishedAt: string | null;
  fetchedAt: string;
};

export type ContactOpportunity = {
  id: string;
  revision: string;
  who: string;
  region: string;
  headline: string;
  context: string;
  angle: string;
  direct: boolean;
  hypothesis: string;
  opening: string;
  openingZh: string;
  route: ContactRoute | null;
  postedAt: string | null;
  collectedAt: string;
  expiresAt: string;
  stage: OutreachStage;
  updatedAt: string;
  mine: boolean;
  next: OutreachStage[];
  /** 仅直接渠道项目有值；旧快照或非直接项目为空。 */
  requestStrength?: RequestStrength | null;
};
export type ContactExplanation = {
  evidence: ContactProof[];
  experiment: string;
  exit: string;
  verifiedAt: string;
  history: { at: string; stage: OutreachStage }[];
};
export type ContactInbox = { items: ContactOpportunity[] };

/** 日报的联系人是实时授权结果。当天的其他重点独立生成，旧快照不恢复失效入口。 */
export type DailyEdition = ContactInbox & {
  date: string;
  generatedAt: string | null;
  news: WizBriefItem[];
  newsUnavailable: boolean;
};
