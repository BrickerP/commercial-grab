# medo-radar · MeDo 雷达

MeDo 的外部公开数据底座，重点是做营销 Agent 的数据底座。统一从公开渠道采集内容，模型判断、归并后按数据集提供：产品情报（Agent 领域的需求、卡点、产品动作，写成日报、近 7 天简报和周报）、营销爆款（各平台起量的内容、对标账号、竞品广告、每日精选）、社区机会帖（Reddit 上小商家的建站求助帖）。抓什么、怎么判、花多少钱都在带版本的策略里，复盘 Agent 每天提改法。

- 网页：`https://radar.dev.medo.dev`（办公网内免登录）
- 只读数据 API：`https://radar-api.dev.medo.dev/v1`（要 Key），文档在 `/v1/docs`；接入说明见 KU「MeDo 雷达数据平台：接入与共建指南」
- 运行在 AWS EKS 上，数据存在 ClickHouse Cloud；master 合入后 iPipe 自动发版

## 目录

```
apps/api/          NestJS 后端：采集、打标、归并、简报、复盘、调度、网页 API、对外 API、命令行
apps/web/          网页：React 19 + Vite + Tailwind v4
packages/shared/   前后端共用的枚举、类型、zod schema 与纯规则函数
tools/radar-dist/  开发机上的日报与周报分发（KU、如流）
deploy/            Kubernetes 清单、Secret 模板、部署脚本
docs/              知识库：设计事实、代码档案、开发与运维规范
```

## 快速开始

```sh
pnpm install
pnpm ch:up                                  # 本地 ClickHouse（Docker）
pnpm --filter @medo-radar/shared build
pnpm test                                   # 后端测试，不联网、不花钱
pnpm lint && pnpm typecheck && pnpm build
```

本地跑服务要先导入 ClickHouse 连接与管理员账号等环境变量，命令和变量表见 `docs/reference/development.md`。

## 文档

从 `CLAUDE.md` 开始读：它是给维护者和编码 Agent 的入口，按角色列出该读哪些文档。

- 产品口径与架构：`docs/design/core/product.md`、`docs/design/core/architecture.md`
- 各功能：`docs/design/features/`
- 代码档案：`docs/design/modules/index.md`
- 开发、提示词与评测、协作、运维：`docs/reference/`

改代码、改文档都走 CR，标题以 `MIAODA-178209` 开头，细节见 `docs/reference/collaboration.md`。
