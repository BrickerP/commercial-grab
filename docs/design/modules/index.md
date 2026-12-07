---
title: 模块档案
scope: medo-radar
status: active
---

# 模块档案

每个目录的代码在哪、和谁连着、改它从哪下手。整体架构见 `docs/design/core/architecture.md`，产品行为见 `docs/design/features/`；档案怎么写见 `docs/CLAUDE.md`「模块档案」。

| 目录 | 是什么 | 档案 |
| --- | --- | --- |
| `apps/api` | NestJS 后端：采集、打标、归并、简报、复盘、调度、网页 API、对外 API、命令行 | `docs/design/modules/apps-api.md` |
| `apps/web` | 网页（React 19 + Vite + Tailwind v4） | 下面一段 |
| `packages/shared` | 前后端共用的枚举、类型、zod schema 与纯规则函数 | 下面一段 |
| `tools/radar-dist` | 开发机上的日报与周报分发脚本 | `tools/README.md` |
| `deploy` | Kubernetes 清单、Secret 模板、部署脚本 | `docs/reference/operations.md`「发版」 |
| `scripts` | 本地 ClickHouse 起停（`scripts/ch-local.sh`）与文档检查（`scripts/check-docs.mjs`） | 下面一段 |

## apps/web

- 入口 `apps/web/src/main.tsx` 定义路由（首页 `/` 是数据集总览 `apps/web/src/pages/Overview.tsx`，简报在 `/brief`），`apps/web/src/App.tsx` 是外框（侧栏分组 `NAV_GROUPS`、手机底栏与「更多」、主题、管理员菜单）。每个页面一个文件，在 `apps/web/src/pages/`（营销组五个页面同在 `Marketing.tsx`，共用的内容卡片是 `components/UgcCard.tsx`，发现方式与风险的中文名、复制选题的文本在 `lib/marketing.ts`）；页面与它回答的问题见 `docs/design/features/web-console.md`「页面」。
- 开放新数据集时网页相关要动四处：`NAV_GROUPS` 里对应组的条目、`apps/web/src/pages/Overview.tsx` 的 `ENTRY`（总览卡点进哪页）、后端 `apps/api/src/analytics/dataset-overview.service.ts` 的构建函数，以及 `apps/api/src/http/public.controller.ts` 里 `/api/mentions` 的数据集校验（现在只认产品情报）。其中 `ENTRY` 与构建函数按 `OpenDatasetId` 做键，漏了编译不过。
- 后端调用集中在 `apps/web/src/lib/api.ts`（类型来自 `packages/shared`），登录状态在 `apps/web/src/lib/auth.ts`，周报导出在 `apps/web/src/lib/weekly-export.ts`。
- 开发服务器与代理配置在 `apps/web/vite.config.ts`；构建产物由 API 进程托管。
- 图标统一用 Kubai Icons 的线条风格：从 `kubai-icons-react/line` 导入，`apps/web/package.json` 里写 `latest`、不锁版本（`pnpm-lock.yaml` 照常记实际版本，升级跑 `pnpm -C apps/web up kubai-icons-react`）。按名称和标签找语义相同的图标：名单以装好的包为准，看 `kubai-icons/dist/line/icons.json`（在 `node_modules` 里），官网 https://icons.kubai.design/data/index.json 备用。线条图标认 `strokeWidth`：导航与图标按钮用 1.8，底部标签栏选中项 2.2。不从包根 `kubai-icons-react` 导入分层风格（2026-12-08 定全站只用线条风格），不引入 Lucide 等其他图标库；没有完全对应的用最接近的，并在 CR 里标出。
- 改界面后在 320px 与桌面宽度下各看一次；没有前端单测，`pnpm lint` 与 `pnpm typecheck` 必过。

## packages/shared

- 五份源码：`packages/shared/src/datasets.ts`（数据集定义与各数据集的日预算项）、`packages/shared/src/marketing.ts`（营销爆款的枚举、爆款判定、UGC 分、对标账号升降级等纯规则）、`packages/shared/src/index.ts`（枚举、API 类型、zod 入参 schema、`PROMPT_FILES`、简报页门槛常量、`reachScore` / `valueScore` / `trackOf` / `autoApplyRule` 等纯函数）、`packages/shared/src/open-api.ts`（对外 API 的权限、数据集与限额默认值）、`packages/shared/src/weekly.ts`（周报版式与样式）。
- api 与 web 的类型检查引用它的 `dist`，改了先 `pnpm --filter @medo-radar/shared build`。
- 规则函数是纯函数，测试写在 `apps/api/test/` 里（例如 `apps/api/test/sources.test.ts`）。改了阈值同时改引用它的设计文档。

## scripts

- `scripts/ch-local.sh`：`pnpm ch:up` / `pnpm ch:down` 起停本地 ClickHouse（Docker，连接参数见 `docs/reference/development.md`「常用命令」），测试要它。
- `scripts/check-docs.mjs`：知识库检查（入口与软链、目录布局、Front Matter、文档登记、反引号里的仓库路径存在、常见格式的个人路径与凭据），在 `pnpm lint` 里。
