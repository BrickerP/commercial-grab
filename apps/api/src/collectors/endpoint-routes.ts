// 把策略里的付费源映射到它实际会请求的 provider/endpoint，给 source_state 的采集计划查端点退避用。
// 直接复用各采集器构造候选步骤的纯函数，避免另外抄一份端点名导致漂移。
import type { Source } from '@medo-radar/shared';
import { adSteps, isAdNetwork } from '../ads/normalize';
import { endpointKey } from '../sources/endpoint-health';
import type { Step } from './monid-client';
import { postSteps } from './reddit.service';
import { accountSteps, searchSteps } from './x.service';

export function sourceEndpoints(s: Source): string[] {
  let steps: Step[] = [];
  try {
    if (s.type === 'x_search') steps = searchSteps(String(s.params.query ?? ''));
    else if (s.type === 'x_account') steps = accountSteps(String(s.params.handle ?? ''));
    else if (s.type === 'reddit_subreddit' || s.type === 'reddit_keyword') steps = postSteps(s);
    else if (s.type === 'ugc_ads' && isAdNetwork(s.params.network)) steps = adSteps(s.params.network, s.params);
    else if (s.type === 'monid') {
      const provider = String(s.params.provider ?? '').trim().toLowerCase();
      const endpoint = String(s.params.endpoint ?? '').trim();
      if (provider && endpoint) steps = [{ provider, endpoint, input: {} }];
    }
  } catch { return []; }
  return [...new Set(steps.map((step) => endpointKey(step.provider, step.endpoint)))];
}
