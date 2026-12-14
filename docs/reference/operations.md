---
title: 发版与运维
scope: medo-radar
status: active
---

# 发版与运维

目录：发版 · 回滚 · 改清单与 Secret · 线上跑任务 · 查库 · 改线上数据 · 排障 · 新环境一次性准备

线上是 EKS `eks-sandbox-md-001` 命名空间 `metabase` 的 Deployment `medo-radar`。下面要先批准的操作见根 `CLAUDE.md`「硬边界」。凭据一律用脚本读进内存，不打印。

## Wizstar 本机联系人工作台

本节适用于 GitHub `BrickerP/commercial-grab` 的 Wizstar 实例。运行包由 GitHub Actions 生成，使用本机 ClickHouse。下方 EKS 运维命令属于 MeDo，勿用于 Wizstar。

- 管理员在「内部工作台 → 任务与费用」运行 `outreach`。指定范围用 `POST /api/admin/tasks/run` 提交 `{"kind":"outreach","params":{"days":30,"limit":100}}`。`days` 最大 30 天，`limit` 单次最多 500 个预筛候选。该任务只调查已入库的原文，不会发送消息。需要单条重判时在 `params` 中传入 `origin`（`platform:external_id`），只对命中的原文重新付费核验，仍执行联系许可和时效校验。
- 在任务明细核对 `inspected`、`screened`、`researched`、`qualified`、`errors`、`remaining`。最后一项指仍待处理的预筛候选。每轮等任务结束再续跑，失败的原文留给下轮，成功项目按原文和证据指纹去重。`qualified` 是该批核验通过次数，首页还会合并重复、执行屏蔽和时效规则。
- 登录后从 `GET /api/outreach` 取项目 ID。`GET /api/outreach/:id/proof` 返回原话和出处。管理员核查用 `GET /api/outreach/:id/trace` 对照 `runId`、`scanSeq`、`reviewSeq` 与 `llm_calls` 的 `run_id`、`seq`。只在内部查看记录，避免在日志或外部渠道输出原文、账号或凭据。
- 发布后核对登录首页、手机窄屏、复制原文、过期拦截和跟进回读。人工操作测试只使用隔离项目，线上检查保持只读。

## 发版

master 合入后 iPipe 流水线 `aws-ecr`（空间 `baidu/miaoda/medo-radar`）自动跑四步：

1. 云端编译：按 `ci.yml` 执行 `build.sh`，在厂内 npm registry 装依赖、lint（含文档检查）、类型检查、构建三个包并组装 `output/`。
2. 镜像构建：`Dockerfile` 把 `output/` 装进内网 Node 基础镜像，推到 iregistry。
3. 推镜像到 AWS：共享 Agent 把镜像同步到 ECR `miaoda-public/extension/medo-radar:<同一时间戳>`。
4. 部署到 EKS：同一台 Agent `kubectl set image`，等滚动完成，把 tag、commit、构建号写进 Deployment 注解 `medo.dev/*`。

- **线上版本以注解为准**（只有流水线第四步会写注解；用 `deploy/apply.sh` 部署或回滚后注解不会更新，这时以镜像 tag 为准：`kubectl -n metabase get deployment/medo-radar -o jsonpath='{.spec.template.spec.containers[0].image}'`）：`kubectl -n metabase get deployment/medo-radar -o jsonpath='{.metadata.annotations}'` 里的 `medo.dev/revision` 是提交，`medo.dev/image-tag` 是镜像，`medo.dev/ipipe-build` 是构建号。`deploy/kubernetes.yaml` 里的镜像是占位符 `__IMAGE__`，仓库不记录具体 tag。
- 第四步的脚本副本在 `deploy/ipipe-deploy-task.sh`。改它必须同步粘进 iPipe「部署到 EKS」任务的 shell 脚本框并回读核对：流水线跑的是任务配置里那一份，不是仓库里的。
- **发版会打断正在跑的任务**（Deployment 是 `Recreate`）。合入前先看「任务与费用」页或 `GET /api/admin/tasks` 有没有在跑的长任务（Reddit 一轮、重新清洗）；连着合多个 CR 时每次都看。
- 不改业务代码的 CR（只改文档）同样会触发发版。

## 回滚

- 首选在流水线构建列表找到旧构建，只重跑「部署到 EKS」阶段，注解会跟着更新；也可以 `deploy/apply.sh <旧 tag>`，但注解不会变（见上）。
- 数据不随回滚退回：DDL 只增不删，旧版本代码能读新表结构。

## 改清单与 Secret

- 清单（Service、Ingress、Deployment 的结构、环境变量、资源配额）变更不随流水线生效，用 `deploy/apply.sh` 手工 apply：不传参数时沿用线上当前 tag，不会把版本退回去；`RENDER_ONLY=1 deploy/apply.sh` 只输出渲染结果，先看再 apply。
- Secret `medo-radar-runtime` 的键名见 `deploy/secret.example.yaml`。改值用脚本从受控位置读新值、`kubectl patch` 写入，只比对哈希前几位确认，不回显明文；改完 `kubectl -n metabase rollout restart deployment/medo-radar` 才生效。
- 两者都属于要先批准的操作。

## 线上跑任务

- 优先在网页「任务与费用」手动运行，结果在同一页看。
- 没有浏览器时从 Pod 里调管理接口：`kubectl -n metabase exec -i deploy/medo-radar -- node -`，脚本从 Pod 的环境变量取管理员账号，`POST http://127.0.0.1:8080/api/admin/login` 拿会话 cookie，再 `POST /api/admin/tasks/run`（`{"kind": "…", "params": {…}}`，后台运行、立即返回 `run_id`），用 `GET /api/admin/tasks/<run_id>` 看结果。脚本里不打印账号口令。
- 会花钱的任务（采集、重打标、重新清洗）先估量；长任务避开发版。
- 定向重抓用 `collect_daily` 或 `collect_community`，传各自轮次的 `{"source_ids":["<信源 ID>"]}`。任务略过这些源的健康降频，仍遵守额度，末尾跑 `source_state` 回读。
- 修复存量线索时，`lead_enrich` 传 `{"repair_contacts":true}` 清理联系方式，传 `{"drafts_only":true,"limit":25}` 给缺草稿的活跃优先档案补写。分别核对两条任务的 `remaining`，并在「线索与建联」抽查草稿、证据和渠道。

## 查库

- 只读查询：用有 `sql` 权限的个人 Key 调 `/v1/sql`（问雷达 Skill 的 `radar-ask sql`），或用团队 Skill `medo-infra-connect` 的 ClickHouse 入口。
- 应用账号只授权 `medo_radar.*`，没有 DROP；删表、改授权要用 ClickHouse 的管理员账号，属于要先批准的操作。
- **本地镜像验收**：要拿线上数据在本地跑真模型或验证改动时，用 `SELECT * FROM medo_radar.<表> FORMAT Native` 从 Cloud 拉，`INSERT INTO medo_radar_mirror.<表> FORMAT Native` 灌进本地 ClickHouse，本地 API 设 `MEDO_RADAR_DB_DATABASE=medo_radar_mirror`。大表直接用 HTTP 接口拉，不经有超时的工具。镜像只在本机，不提交、不外传。

## 改线上数据

- 不删数据：错误或重复的内容写规则标签折叠，话题归属写一行新归属覆盖。
- 回填用 `INSERT … SELECT`。**`SELECT * REPLACE (x AS col) … WHERE col …` 里 WHERE 引用的是 REPLACE 之后的新值**，会选出 0 行却不报错；改用 `WHERE (key) IN (SELECT key … WHERE col …)`。
- 写完必须回读核对条数和样本，`exit 0` 不代表写进去了。
- 拆错并的话题：从发版前拉的本地镜像取成员原归属，写一行新归属、把 `merged_into` 清空，再跑 `topics-refresh`。
- 先给出确切 SQL 取得同意再执行。

## 排障

| 现象 | 先看哪里 |
| --- | --- |
| 某轮任务失败或很慢 | 「任务与费用」页该轮的输出；`tasks` 表 |
| 模型输出为空、截断、超时 | `llm_calls`（档位、尝试次数、结果、思考 token） |
| 某个源没数据 | 策略中心信息源表的健康与报错；`source_stats`；手动跑采集并指定这个源（不受健康状态跳过） |
| 策略中心顶部标红 | 步骤级报错（`pipelineErrors`） |
| 采集资金偏低 | 策略中心预算页的 Monid 余额；`/v1/status` 的 `collection_funds_low` |
| 话题越并越宽 | 去重任务输出的 `checked`（`docs/design/features/labeling-and-topics.md`「话题去重」） |
| 费用对不上 | 被打断的任务不入账；以服务商后台为准 |
| 进程日志 | `kubectl -n metabase logs deploy/medo-radar` |

- `radar.dev.medo.dev` 的 DNS 由 `*.dev.medo.dev` 通配指向 office 入口，按出口 IP 白名单放行；不在公司网络的机器（包括开发机）访问不到，用公网入口加 Key。
- 集群里另有一条同主机名、挂在 nginx-public 上、经 OAuth 门禁（公司账号）的 Ingress `medo-radar-public`，不在仓库清单里，目前没有 DNS 指向它。经它进来的请求在应用看来也是办公网入口。

## 新环境一次性准备

1. ClickHouse Cloud：应用账号只授 `medo_radar.*` 的 SELECT / INSERT / CREATE / ALTER / OPTIMIZE 和 `system.columns`、`system.tables` 的 SELECT。Cloud 的密码策略要求含大小写字母、数字和特殊字符。
2. Secret：`cp deploy/secret.example.yaml deploy/secret.yaml`，填值后 `kubectl -n metabase apply -f deploy/secret.yaml`（`deploy/secret.yaml` 已在 `.gitignore`）。只读账号的两项先留空，SQL 接口会返回 503，其余正常。
3. 域名：`radar.dev.medo.dev` 由已有的 `*.dev.medo.dev` 通配别名覆盖；公网 `radar-api.dev.medo.dev` 是单独一条 A 别名记录指向 nginx-public 的 NLB。
4. 首次部署：`deploy/apply.sh <tag>`。应用启动时执行 `apps/api/ddl/` 建库建表，确认表都建好再往下做。
5. 视图 `reports_public`（去掉花费的日报，只读账号查它）不在 `apps/api/ddl/` 里，表建好后用 ClickHouse 管理员账号建一次：

   ```sql
   CREATE VIEW medo_radar.reports_public AS
   SELECT report_type, period_start, period_end, summary_md,
          replaceRegexpAll(stats, '"cost_usd":\\s*-?[0-9.eE+-]+', '"cost_usd":0') AS stats, built_at
   FROM medo_radar.reports
   ```

6. 只读账号：建账号并授权（`docs/design/features/open-api.md`「只读 SQL」），授权完再把账号写进 Secret、重启 Deployment。
