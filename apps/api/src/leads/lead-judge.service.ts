// 线索判定：快模型首判，需要草稿的由重活模型复核并生成建联草稿；之后合并去重。
import { Injectable } from '@nestjs/common';

export type LeadJudgeResult = { candidates: number; judged: number; rechecked: number; merged: number; cost: number };

@Injectable()
export class LeadJudgeService {
  /** days：只看最近几天打过标的内容；回灌时给大一些 */
  async run(_opts: { runId: string; days?: number; limit?: number }): Promise<LeadJudgeResult> {
    return { candidates: 0, judged: 0, rechecked: 0, merged: 0, cost: 0 };
  }
}
