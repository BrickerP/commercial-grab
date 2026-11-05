---
name: medo-radar-ask
description: 查 MeDo 雷达的情报库：Agent 领域的用户需求、卡点、各家产品动作、可学做法、领域事件，以及雷达生成的日报和周报。用户问「最近大家对某产品抱怨什么」「某个需求有多少人在提」「某产品上周发了什么」「雷达日报 / 周报说了什么」、提到 MeDo 雷达或竞品动态时使用。只读，查不到花费。
---

# 问雷达

MeDo 雷达每天从 X、Reddit、Hacker News、Product Hunt、各产品更新页与博客抓 Agent 领域的内容，AI 判断有没有用、归并成话题，生成日报和近 7 天简报。这个技能用只读账号查它的库。

命令：`~/.claude/skills/medo-radar-ask/bin/radar-ask <子命令>`，每行输出一条 JSON。

| 想知道 | 命令 |
|---|---|
| 某类问题 / 某产品的话题排行 | `radar-ask topics --q 额度 --kind 卡点 --product lovable --days 30` |
| 一个话题的原文 | `radar-ask topic <topic_id>` |
| 按关键词找内容 | `radar-ask search "custom domain" --days 30 --signal 需求` |
| 各产品近几天的有用内容数 | `radar-ask brands --days 7` |
| 某天的日报 / 近 7 天简报 | `radar-ask report daily --day 2026-11-04`（`--day` 是统计周期的第一天） |
| 上面不够用 | `radar-ask sql "SELECT …"`（只读，表见下） |

## 怎么答

- 先用 `topics` 看话题（条数 mentions、不同人数 people、近 7 天 new_7d 对比前 7 天 prev_7d），再用 `topic` 或 `search` 取两三条原文佐证。
- 回答带数字和原文链接（`url`）。措辞跟人数走：1 人写「一位用户称」，2～4 人写「N 位用户」，5 人以上或跨产品才说「普遍」。
- 分清是谁说的：`role` 为 official 是官方，media 是报道，user 是用户自述。用户讲自己的做法，不要写成产品的官方能力。
- 产品用名单里的 slug（`lovable`、`claude-code`、`codex`、`manus` 等）；不确定 slug 时先 `brands` 看一眼。`industry` 是不属于具体产品的领域内容，`other` 是名单外的产品。
- 信号类型：需求、卡点、产品动作、领域事件、可学做法、口碑。

## 能查的表

- `mentions`：原文（platform、external_id、author、title、text、url、published_at、source_id）
- `labels`：AI 的判断，读最新版用 `labels FINAL`（relevant、useful、brand、signal_type、source_role、summary_zh、quote_zh、topic、track）
- `topics`：话题，每个 topic_id 多行，按 `argMax(…, updated_at)` 取最新；`merged_into` 非空的是已并掉的
- `topic_assignments`：内容归到哪个话题，按 `argMax(topic_id, assigned_at)` 取最新
- `reports_public`：日报（daily）和近 7 天简报（weekly），`summary_md` 是正文，`stats` 是结构化 JSON

花费、模型调用记录、策略、访客建议这些表没有授权，查了会报权限不足，直接告诉提问人查不到。凭据在 `~/.config/medo-radar/reader.env`，不要读出来或打印。
