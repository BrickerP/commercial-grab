# Wizstar 雷达

登录后先看日报。每条推荐围绕一个可核实的项目展开，给出联系对象、近期业务事实、值得确认的问题、原文和合适的公开联系入口。成员自行决定是否联系，系统只记录人工确认的进度。

- **工作**　日报、产品情报、档案核查和原文证据分别负责项目跟进、产品评审、主体纠错和材料核对。
- **管理**　按成员角色开放采集与判断、能力与政策、运行与费用、访问管理。每项能力在本页完成核对、操作和结果回读。
- **发现**　Astra 在已授权的公开渠道、数据集预算及单次调查上限内提出查询与取证动作。商业偏好只影响合格项目的展示顺序。短期隔离试验和调用成功都不能代替持续获客验收。

本仓库是 GitHub `BrickerP/commercial-grab` 的 Wizstar 实现。以下文档说明本分支行为，实际部署版本和启用的策略需另行核对。Wizstar 实例使用本机 ClickHouse，与原 MeDo 云服务分开运行。成员日报、客户、联系记录和产品建议不进入公共数据接口。

## 目录

| 路径 | 职责 |
| --- | --- |
| `apps/api` | NestJS 服务、定时任务、命令行与只读数据 API |
| `apps/web` | React 网页、成员会话、权限对应的操作入口 |
| `packages/shared` | 前后端契约、校验规则和展示口径 |
| `docs` | 产品、架构、模块与运维说明 |
| `tools/radar-dist`、`deploy` | 原 MeDo 的分发工具和集群清单，独立于 Wizstar 实例 |

## 开发与核验

先读 [仓库约定](CLAUDE.md)、[产品规格](docs/design/core/wizstar-radar-prd.md) 和 [自主调查架构](docs/design/core/wizstar-discovery.md)。开发分支通过 GitHub 草稿 PR 评审，构建和测试使用 GitHub Actions。交付前按 [开发说明](docs/reference/development.md) 核对远端结果与移动端页面。

[运维规程](docs/reference/operations.md) 说明如何核对运行包、隔离验证、回读备份和保护历史数据。合并、发布、正式数据变更和连续观察分别受授权约束。
