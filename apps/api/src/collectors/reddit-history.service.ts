import { Injectable } from '@nestjs/common';
import type { Source } from '@medo-radar/shared';
import { sha1 } from '../common/util';
import { bjDate } from '../tasks/schedule';
import { StoreService } from '../mentions/store.service';
import { fromRedditPost, REDDIT_CLOSED, redditPostsFrom } from '../mentions/normalize';
import { isEndpointCooling, type MonidApi, type MonidRun, runOk, unwrap } from './monid-client';
import { PurseService } from '../sources/purse.service';
import { StrategyService } from '../strategy/strategy.service';

const DAY = 86_400_000;
const LIMIT = 0.00085;
type Position = {
  id: string; source: string; lower: string; upper: string; page: number; cursor: string; seen: string[];
  oldest: string; hits: number; valid: number; added: number; undated: number; stop: string; gap: boolean;
};
export type HistoryReport = Omit<Position, 'cursor' | 'seen'> & { nextCursor: boolean; thisRun: number; cost: number };
export const HISTORY_PAGES = 4;

/** 按发布日期取窗。短页、置顶及乱序不能单独证明已覆盖左边界。 */
export function boundary(times: number[], since: number, unknown: number): boolean {
  if (!times.length || unknown) return false;
  return times.every((t, i) => !i || t <= times[i - 1]) && times[times.length - 1] < since;
}

@Injectable()
export class RedditHistory {
  constructor(private readonly store: StoreService, private readonly purse: PurseService, private readonly strategy: StrategyService) {}

  async read(source: Source, api: MonidApi, now: Date, days: number, task: string, startInput: Record<string, unknown>): Promise<HistoryReport> {
    const board = source.type === 'reddit_subreddit';
    const endpoint = board ? '/reddit.subreddit_posts' : '/reddit.search';
    const id = sha1(JSON.stringify([source.id, endpoint, source.dataset, days, startInput]));
    const previous = await this.store.getState<Position | null>('history_position', id, null);
    let pos: Position = previous && ((previous.gap && ['budget','unreconciled','page_cap'].includes(previous.stop)) || bjDate(new Date(previous.upper)) === bjDate(now)) ? previous : {
      id, source: source.id, lower: new Date(now.getTime() - days * DAY).toISOString(), upper: now.toISOString(),
      cursor: '', seen: [], oldest: '', page: 0, hits: 0, valid: 0, added: 0, undated: 0, stop: '', gap: true,
    };
    let thisRun = 0, cost = 0;
    const lower = Date.parse(pos.lower), upper = Date.parse(pos.upper);
    if (!previous || previous.upper !== pos.upper) await this.store.setState('history_position', id, pos);
    for (let i = 0; i < HISTORY_PAGES && pos.gap; i++) {
      if (['no_more_pages','repeated_cursor','no_new_ids','unordered_end','boundary','upstream_error'].includes(pos.stop)) break;
      const current = (await this.strategy.sources(source.dataset, false)).find((r) => r.id === source.id);
      if (!current?.enabled || JSON.stringify(current.params) !== JSON.stringify(source.params)) { pos.stop = 'source_changed'; break; }
      const key = sha1(JSON.stringify([id, pos.upper, pos.page, pos.cursor]));
      const completed = await this.store.getState<Position | null>('history_page', key, null);
      if (completed) { pos = completed; continue; }
      const opened = await this.store.getState<{ at: string; task: string } | null>('history_intent', key, null);
      const got = await this.store.getState('history_run', key, '');
      if (opened && (!got || !api.receipt)) { pos.stop = 'unreconciled'; break; }
      const release = got ? () => {} : await this.purse.reserve(source.dataset, LIMIT).catch(() => null);
      if (!release) { pos.stop = 'budget'; break; }
      try {
        let run: MonidRun;
        if (got) run = await api.receipt!(got);
        else {
          await this.store.setState('history_intent', key, { source: source.id, task, position: pos.page, upper: pos.upper, at: now.toISOString() });
          run = await api.run('anyapi', endpoint, { ...startInput, ...(pos.cursor ? { cursor: pos.cursor } : {}), max_cost_usd: LIMIT },
            { idempotencyKey: key, onAccepted: (nr) => this.store.setState('history_run', key, nr) });
          if (run.id) await this.store.setState('history_run', key, run.id);
        }
        if (!run.id || run.provider !== 'anyapi' || run.endpoint !== endpoint || (got && run.id !== got) || run.billing === 'pending' ||
          !Number.isFinite(run.charge) || !['COMPLETED','FAILED'].includes(run.status)) { pos.stop = 'unreconciled'; break; }
        const data = unwrap(run.output);
        const posts = runOk(run) ? redditPostsFrom(data) : [];
        const keyword = board ? 'r/' + source.params.subreddit : source.params.keyword;
        const pinned = new Set<string>((Array.isArray(data.posts) ? data.posts : []).filter((r: any) => r?.stickied || r?.isPinned)
          .map((r: any) => String(r.id ?? '').replace(/^t3_/, '')));
        const times = posts.filter((p) => p.createdAt && !pinned.has(p.id)).map((p) => p.createdAt!.getTime());
        const missing = posts.filter((p) => !p.createdAt).length;
        const closed = posts.filter((p) => p.locked || p.archived || p.removed);
        if (closed.length) await this.store.db.insert('state', closed.map((p) => ({
          scope: REDDIT_CLOSED, key: p.id, value: JSON.stringify({ run: run.id, source: source.id, locked: p.locked, archived: p.archived, removed: p.removed }), updated_at: now,
        })));
        const hits = posts.map((p, j) => ({ post: fromRedditPost(p, source.product, keyword, run.id, source.id), rank: j + 1 }));
        await this.store.recordHits(hits, key);
        const valid = hits.filter((x, j) => {
          const p = posts[j];
          return p.createdAt && p.createdAt.getTime() >= lower && p.createdAt.getTime() < upper && !p.removed && !p.locked && !p.archived;
        });
        const [, added] = await this.store.upsertMentions(valid.map((q) => q.post), false);
        await this.store.recordUsage({ provider: 'glasser', source: 'reddit_posts', brand: source.product, dataset: source.dataset,
          sourceId: source.id, runId: `${opened?.task ?? task}:${source.id}:${run.id}`, occurredAt: opened ? new Date(opened.at) : now, records: posts.length, newRecords: added, costUsd: run.charge });
        cost += run.charge; thisRun++;
        const next = String(data.nextCursor ?? data.after ?? '');
        const digest = sha1(posts.map((v) => v.id).sort().join('|'));
        const duplicate = pos.seen.includes(digest);
        const crossed = boundary(times, lower, missing);
        let stop = !runOk(run) ? 'upstream_error' : crossed ? 'boundary' : duplicate ? 'no_new_ids' :
          !next ? 'no_more_pages' : next === pos.cursor ? 'repeated_cursor' : 'page_cap';
        if (!crossed && times.some((t) => t < lower) && !next) stop = 'unordered_end';
        const oldest = times.length ? new Date(Math.min(...times)).toISOString() : '';
        pos = { ...pos, stop, gap: !crossed || pos.undated + missing > 0, cursor: next, seen: [...pos.seen, digest],
          page: pos.page + 1, hits: pos.hits + posts.length, added: pos.added + added, valid: pos.valid + valid.length,
          undated: pos.undated + missing, oldest: !pos.oldest || oldest && oldest < pos.oldest ? oldest : pos.oldest };
        await this.store.setState('history_page', key, { ...pos, run: run.id, amount: run.charge, request: key, task });
        await this.store.setState('history_position', id, pos);
        if (pos.stop !== 'page_cap') break;
      } catch (e) {
        pos.stop = isEndpointCooling(e) ? 'upstream_error' : 'unreconciled'; break;
      } finally { release(); }
    }
    await this.store.setState('history_position', id, pos);
    const { cursor, seen: _seen, ...status } = pos;
    return { ...status, nextCursor: Boolean(cursor), thisRun, cost };
  }
}
