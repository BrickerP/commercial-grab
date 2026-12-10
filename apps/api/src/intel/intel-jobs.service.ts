// 产品情报的重活任务：卡片（差异点、可借鉴功能、竞品叙事、新兴竞品）、产品建议、能力与政策变更建议；以及出厂能力基线与平台政策的写入。
import { Injectable } from '@nestjs/common';

@Injectable()
export class IntelJobsService {
  async cards(_opts: { runId: string; days?: number }): Promise<{ cards: number; newcomers: number; cost: number }> { return { cards: 0, newcomers: 0, cost: 0 }; }
  async suggest(_opts: { runId: string }): Promise<{ suggestions: number; cost: number }> { return { suggestions: 0, cost: 0 }; }
  async capabilityDiff(_opts: { runId: string }): Promise<{ proposals: number; cost: number }> { return { proposals: 0, cost: 0 }; }
  /** 空库首次启动写入出厂能力基线与平台政策（每个环境只写一次） */
  async seedBaseline(): Promise<{ capabilities: number; policies: number }> { return { capabilities: 0, policies: 0 }; }
}
