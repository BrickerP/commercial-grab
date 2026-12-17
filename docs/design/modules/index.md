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
| `packages/shared` | 前后端共用的枚举、类型、zod schema 与纯规则函数，联系人和跟进契约在 `packages/shared/src/outreach.ts`，原始账本的平台清单与类型在 `packages/shared/src/raw-ledger.ts` | 下面一段 |
| `tools/radar-dist` | 开发机上的日报与周报分发脚本 | `tools/README.md` |
| `deploy` | Kubernetes 清单、Secret 模板、部署脚本 | `docs/reference/operations.md`「发版」 |
| `scripts` | 本地 ClickHouse 起停（`scripts/ch-local.sh`）与文档检查（`scripts/check-docs.mjs`） | 下面一段 |

## apps/web

- `apps/web/src/main.tsx` 注册路由，`apps/web/src/App.tsx` 是所有页面共用的外壳（桌面左侧栏，手机顶栏加底部标签栏）。页面骨架 `Page`、分块 `Section`、切换 `Tabs` 与详情页的上一条 / 下一条 `Pager` 在 `apps/web/src/components/ui.tsx`，设计令牌在 `apps/web/src/index.css`，页面直接用 Tailwind 工具类，不另写页面级样式表。`apps/web/src/radar/CustomerContacts.tsx` 是客户联系的列表与详情（公开触达渠道、整卡复制草稿、人工确认的进度）；`apps/web/src/radar/ProductIntel.tsx` 是产品情报的每日简报与建议详情；`apps/web/src/radar/Dossiers.tsx` 是档案与证据；三者共用的地址、平台与北京时间工具在 `apps/web/src/radar/shared.ts`。
- 原 `apps/web/src/pages/Intel.tsx` 继续承载产品信号、用户话题、竞品与广告工作区（`/intel?view=signals` 等）；`apps/web/src/pages/Leads.tsx`、`apps/web/src/pages/Evidence.tsx` 与 `apps/web/src/pages/Weekly.tsx` 属于旧版工作页，主路由不再渲染它们。管理员仍可通过原有管理接口做纠错和取证。
- `apps/web/src/pages/Config.tsx` 分别导出采集与判断、能力与政策、运行与预算、访问管理。页面与接口映射见 `docs/design/features/web-console.md`。
- 后端调用集中在 `apps/web/src/lib/api.ts`（类型来自 `packages/shared`），登录状态在 `apps/web/src/lib/auth.ts`，周报导出在 `apps/web/src/lib/weekly-export.ts`。
- 开发服务器与代理配置在 `apps/web/vite.config.ts`；构建产物由 API 进程托管。
- 图标统一用 Kubai Icons 的线条风格：从 `kubai-icons-react/line` 导入，`apps/web/package.json` 里写 `latest`、不锁版本（`pnpm-lock.yaml` 照常记实际版本，升级跑 `pnpm -C apps/web up kubai-icons-react`）。按名称和标签找语义相同的图标：名单以装好的包为准，看 `kubai-icons/dist/line/icons.json`（在 `node_modules` 里），官网 https://icons.kubai.design/data/index.json 备用。线条图标认 `strokeWidth`：导航与图标按钮用 1.8。不从包根 `kubai-icons-react` 导入分层风格（2026-12-08 定全站只用线条风格），不引入 Lucide 等其他图标库；没有完全对应的用最接近的，并在 CR 里标出。
- 改界面后在 320px 与桌面宽度下各看一次；远端 `pnpm lint` 与 `pnpm typecheck` 必过，还要核实页面交互。

## packages/shared

- 常用入口包括 `packages/shared/src/datasets.ts`（数据集定义与各数据集的日预算项）、`packages/shared/src/index.ts`（枚举、API 类型、zod 入参 schema、`PROMPT_FILES`、`reachScore` / `valueScore` / `trackOf` 等纯函数）、`packages/shared/src/open-api.ts`（对外 API 的权限、数据集与限额默认值）、`packages/shared/src/raw-ledger.ts`（原始提及账本的 18 平台清单、返回类型与标签）、`packages/shared/src/weekly.ts`（周报版式与样式）。
- `packages/shared/src/wizstar.ts` 定义成员和领域对象，`packages/shared/src/outreach.ts` 定义日报和项目进度，`packages/shared/src/discovery.ts` 定义查询与授权，`packages/shared/src/run-status.ts` 区分任务执行状态和调查余量。远端流水线先构建共享包，再检查 API 和网页。
- 规则函数是纯函数，测试写在 `apps/api/test/` 里（例如 `apps/api/test/sources.test.ts`）。改了阈值同时改引用它的设计文档。

## scripts

- `scripts/ch-local.sh`：`pnpm ch:up` / `pnpm ch:down` 起停本地 ClickHouse（Docker，连接参数见 `docs/reference/development.md`「常用命令」），测试要它。
- `scripts/check-docs.mjs`：知识库检查（入口与软链、目录布局、Front Matter、文档登记、反引号里的仓库路径存在、常见格式的个人路径与凭据），在 `pnpm lint` 里。
