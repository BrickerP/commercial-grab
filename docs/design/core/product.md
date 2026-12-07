---
title: 产品口径
scope: medo-radar
status: active
---

# 产品口径

雷达给谁用、收什么、怎么算「有用」。页面长什么样见 `docs/design/features/web-console.md`，对外接口见 `docs/design/features/open-api.md`。

## 定位

- 会自己变聪明的领域情报采集器：每天从社区、官方渠道与媒体把「这个领域的用户想要什么、哪里卡住、各家产品在做什么、有什么值得学」拉回来，模型判断有没有用、归并成话题、写成一屏读完的简报；同时每天审视自己的抓取策略，免费的改动自己落地，花钱的额度自己分配，其余提给管理员批（`docs/design/features/strategy.md`）。
- 衡量标准是单位成本拿到的有用情报数。
- 也是团队的外部数据基建：其他业务通过只读 API 用这些数据，新的抓取需求由雷达统一接入，不各自买数据、各自写爬虫。数据按数据集划分，本文讲的口径是产品情报（`product_intel`）；营销爆款内容（`marketing_ugc`）已开放，口径见 `docs/design/features/marketing-ugc.md`；社区机会帖（`opportunities`）已开放，口径见 `docs/design/features/opportunities.md`（`docs/design/core/architecture.md`「数据集」）。

## 读者

- **团队成员与访客**：看简报、话题、内容流和白盒策略，不用登录。
- **管理员**：另外能看花费、预算、打标积压、任务、提案收件箱、访客建议，能改策略、批提案、改标签、跑任务、发 API Key。
- **其他业务**：经 `/v1` 读数据，按 Key 授权（`docs/design/features/open-api.md`）。

## 领域与赛道

领域是 Agent 产品，分五条赛道，各赛道平权（常量 `TRACKS`，在 `packages/shared/src/index.ts`）：

| 赛道 | 指什么 |
| --- | --- |
| 应用生成 `app_builder` | 一句话或对话生成应用、网站、小程序；含无代码建站。MeDo 自己在这条赛道 |
| 通用 Agent `general_agent` | 按任务工作：给一个任务，自己规划、调工具、交付结果，做完即止 |
| Coding Agent `coding_agent` | 面向开发者的编码 Agent、IDE、CLI |
| Personal Agent `personal_agent` | 常驻型：长期在线、有名字，有记忆、自己的云端电脑和连接的应用，按计划或事件主动干活，关键动作先问人 |
| Agent 底层 `infra` | 模型发布、MCP 与 Skill 等协议、Agent 框架、记忆、computer use、沙箱 |

- 每个产品属于一条赛道（`Product.track`），按主要形态定。同一家公司的不同产品分开归：Manus 是通用 Agent，Manus Cue 是 Personal Agent。产品名单在 `apps/api/src/strategy/defaults.ts`，线上以策略中心为准。
- 一条内容的赛道：涉及名单内产品时取名单上的赛道；否则取模型打标时判的（`labels.track`）；都没有归到应用生成。赛道标签从 2026-10-02 起才有。
- 简报里话题、产品动态、可学做法先给每条赛道留保底名额，再按排序补满（`TRACK_SLOTS`），任何一条赛道不能占满版面。价值分不按赛道加权，只有自家产品加分。

## 「有用」与信号类型

- **有用**：对做 Agent 产品的人有信息量。安装配置教程、推广、晒作品不算。
- **信号类型**：需求、卡点、产品动作、领域事件、可学做法、口碑、其他（常量 `SIGNAL_TYPES`）。
- **来源角色**（`source_role`）：`official` 官方（由抓取方式决定：官号与官方更新页，不靠模型猜）、`media` 报道、`user` 用户自述、`promo` 推广与晒作品（一律不算情报）。
- **说法要忠于来源**：话题短句与话题标题的主语跟着来源走，用户自述写「有用户用 X 做了 Y」，不写成「X 支持 Y」。简报措辞按人数定：1 人写个例，2～4 人写「N 位用户」，5 人以上或跨产品才说「普遍」。
- 产品、信号类型、话题归属由模型判断，会有错；管理员改过的标签存在 `label_overrides`，优先于模型。

## 不收什么

- MeDo 自己的用户、订单、应用等业务数据。
- 音视频转写（播客与 YouTube 只取标题与简介）。
- 灰色来源：微信公众号转 RSS、第三方 X 转 RSS、即刻、Telegram。

## 决策记录

- 2026-10-09：范围从「AI 做应用，编码工具只作参考」扩到 Agent 全赛道，产品的 `tier`（竞品 / 相邻 / 参考）换成 `track`，各赛道平权。原分层是为压住编码工具内容加的，范围扩大后会把新赛道挡在外面。
- 2026-10-09：DuMate（国内通用 Agent，海外未上线）只作团队背景，不进名单、不抓取。
- 2026-12-02：雷达作为数据基建开放只读 API，新的抓取需求由雷达统一接入。
