import { z } from 'zod';

// 授权的是操作合同。每条路径只能选择合同允许的参数，不能指定 URL、凭据或价格。
export const SEARCH_CHANNELS = [
  'reddit', 'subreddit', 'comments', 'thread', 'sft_reddit', 'sft_x', 'x', 'x_groups', 'x_community',
  'linkedin_groups', 'linkedin', 'jobs', 'projects', 'forums', 'semantic', 'web', 'ads',
] as const;
export type SearchChannel = typeof SEARCH_CHANNELS[number];
export const SearchTerm = z.string().trim().min(2).max(160)
  .refine((s) => ![...s].some((ch) => ch.charCodeAt(0) < 32) && !/@|:\/\/|\b(?:site|from|subreddit|author|since|until):|\d{9}/i.test(s), '查询不能带账号、地址或执行参数');
export const SearchSpec = z.object({
  channel: z.enum(SEARCH_CHANNELS), term: SearchTerm,
  target: z.string().regex(/^[A-Za-z0-9_.-]{0,160}$/).default(''),
  language: z.string().regex(/^[a-z]{2,3}(-[a-zA-Z]{2,4})?$/),
  market: z.string().regex(/^[A-Z]{2}$/), sort: z.enum(['new', 'relevance']),
  days: z.union([z.literal(1), z.literal(7), z.literal(30)]),
  pages: z.number().int().min(1).max(5), exact: z.boolean().default(false),
  question: z.string().min(3).max(240), stop: z.string().min(3).max(200),
  parent: z.string().max(100).default(''),
}).strict();
export type SearchSpec = z.infer<typeof SearchSpec>;
export const DiscoveryPolicy = z.object({
  channels: z.array(z.enum(SEARCH_CHANNELS)).max(SEARCH_CHANNELS.length).default([]),
  disabled: z.array(z.string().min(1).max(100)).max(10000).default([]),
  dailyCalls: z.number().int().min(0).max(500).default(0),
  dailyUsd: z.union([z.literal(-1), z.number().finite().min(0).max(100)]).default(0),
  perCompany: z.number().int().min(0).max(8).default(3),
  maxActions: z.number().int().min(1).max(8).default(4),
  maxSeconds: z.number().int().min(10).max(900).default(180),
  maxInvestigations: z.number().int().min(1).max(200).default(15),
  exploratoryCalls: z.number().int().min(0).max(500).default(0),
  promoteAfter: z.number().int().min(2).max(30).default(2),
  retryDays: z.number().int().min(1).max(90).default(7),
}).strict();
export type DiscoveryPolicy = z.infer<typeof DiscoveryPolicy>;
export type SearchPath = SearchSpec & {
  id: string; status: 'candidate' | 'trial' | 'active' | 'cooldown' | 'paused' | 'probe';
  successes: number; misses: number; next: string; last?: string; reason: string;
};
