---
title: 发版与运维
scope: medo-radar
status: active
---

# 发版与运维

目录：Wizstar 本机运行与隔离观察 · MeDo 云服务发版 · 回滚 · 改清单与 Secret · 线上跑任务 · 查库 · 改线上数据 · 排障 · 新环境一次性准备

本仓库的 Wizstar 实例在本机运行。原 MeDo 云服务的 EKS 操作仅供对应部署使用。两者的部署、授权和数据不可混用。操作前核对根 `CLAUDE.md`「硬边界」，凭据只用脚本读进内存。

## Wizstar 本机运行与隔离观察

本节适用于 GitHub `BrickerP/commercial-grab` 的 Wizstar 实例。运行包由 GitHub Actions 生成，使用本机 ClickHouse。下方 EKS 运维命令属于 MeDo，勿用于 Wizstar。

- 在「运行与预算」展开任务，核对状态、调查量、错误和回执。管理员经 `POST /api/admin/tasks/run` 提交 `outreach` 时，`days` 最长 30 天，显式 `limit` 限制该次选入的候选，最多 500。自动调度没有默认取前 100 条的限制。单条 `origin` 使用 `platform:external_id`，只适合单项核查，不算无人试验。
- 新调查首次启用时，在实际收集前用 `state.outreach_activation` 记录起点。同秒已在库的原文另存键摘要。常规轮按收录时间区分存量和增量，早前发布但新采到的原文仍可进入。正在调查的断点及已交付项目保留，未过期项目仍按规则核验原帖。不要把启用前的整库材料默认为已处理。
- 「运行与预算」分开显示当前增量队列与近 30 天历史待复核。要重新调查存量，管理员须单独确认本次 `outreach` 的 `scope: "history"`、天数和条数。普通调查即使带天数或条数也不会取得批量历史复核权限。另可显式配置 `MEDO_RADAR_OUTREACH_HISTORY_AUTO`、`MEDO_RADAR_OUTREACH_HISTORY_DAYS` 和 `MEDO_RADAR_OUTREACH_HISTORY_LIMIT` 开启每日 04:00 的有限自动批次：始终 `order: "expiry"`，当天 04:00 后只要已有任何 `outreach` 运行（含人工、增量和失败记录）就跳过；不新增模型或预算，仍受既有策略调查名额、单案时限、模型并发配置与付费闸门约束；定时入口不新增美元上限，也不新增付费来源。手动和定时历史复核都使用现有额度，可能发生模型和查证费用；它们不能证明已经抓齐历史发布的原文，也不计入自动获客验收。
- `outreach` 从已入库的材料中核对事实，可能产生外部检索与模型费用。该任务不会发送消息。历史采集须另看真实的请求时间窗、最早发布日期和游标。只检查已入库候选无法证明历史覆盖。
- 增量调查按 `queue.primary`、`queue.supplemental` 核对期初、期间新入、已判、仅作佐证、未选入、报错及期末余量。口径见 [调查吞吐、断点和复用](../design/core/wizstar-discovery.md#调查吞吐断点和复用)。窗口回查或单条任务不能覆盖增量余量。出现异常先核对子任务及原始费用，不能以外层任务完成充当结案。
- 登录后从 `GET /api/brief` 取当前项目与修订号。成员查 `GET /api/brief/contacts/:id/proof`，管理员按 `GET /api/brief/contacts/:id/trace` 中的模型、调用编号和证据核对 `llm_calls`。完整材料不写入日志或外部消息。
- 隔离验证覆盖登录后的日报、手机与桌面、复制原文、过期拦截和人工进度回读。正式实例仅按获准范围核对，不能为了测试写入跟进事件。

### 本机部署

正式实例运行在一台 Mac 的当前用户下，下面的路径都在 `$HOME` 里。`deploy/wizstar/` 存放两个 launchd 作业、启动脚本和 ClickHouse 备份盘配置的模板，以及下面发版、回滚、预览用的脚本。这四个模板装在本机的副本不随合并更新，改了模板要手动同步，目前没有检查；脚本直接在仓库检出目录里运行。两个进程各做什么见 `docs/design/core/architecture.md`「运行拓扑」。

| 组成 | 现状 |
| --- | --- |
| API 进程 | launchd 作业 `com.wizstar.radar.api`（模板 `deploy/wizstar/com.wizstar.radar.api.plist`）执行 `~/.config/wizstar-radar/run.sh api`，监听 `127.0.0.1:8792`，启动时建表，不跑任务。输出追加到 `~/.local/share/wizstar-radar/logs/api.log`，不轮转 |
| worker 进程 | launchd 作业 `com.wizstar.radar.worker`（模板 `deploy/wizstar/com.wizstar.radar.worker.plist`）执行 `~/.config/wizstar-radar/run.sh worker`，跑定时任务和网页排进队列的任务，不监听端口。输出追加到 `~/.local/share/wizstar-radar/logs/worker.log`，不轮转 |
| 作业与启动脚本 | 两个作业装在 `~/Library/LaunchAgents/`，登录后启动，退出后重新拉起，两次启动至少间隔 15 秒。启动脚本 `~/.config/wizstar-radar/run.sh`（模板 `deploy/wizstar/run.sh`）按启动那一刻 `app` 链接指向的版本运行；进程起来之后再切换链接，它仍用原来版本的文件 |
| 文件锁 | 策略版本、提案裁决和商机事件写之前要拿的锁在 `~/.local/state/medo-radar/locks/`，按 ClickHouse 地址和库名分文件。持锁的进程退出或被杀时由系统释放，不用手动清理 |
| 运行包 | `~/.local/share/wizstar-radar/releases/<提交>` 是解压后的 CI 运行包，`~/.local/share/wizstar-radar/app` 是指向当前版本的软链接 |
| 凭据与模型 | 启动脚本把 `~/.config/medo-radar/local.env`（Monid 与模型的 Key、端点）和 `~/.config/wizstar-radar/prod.env`（ClickHouse 连接、会话签名、首个管理员、日报令牌）读进进程环境，变量含义见 `docs/reference/development.md`「环境变量」。本机副本另从模型网关的配置文件取重活档的 Key（端点与快速档相同），并在脚本里写定模型：2026-12-17 核对时快速档与重活档的主模型都是 DeepSeek-V4.1-Flash-1214，重活档和打标的备用模型是 MiniMax-M4 |
| ClickHouse | Colima 虚拟机里的 Docker 容器 `wizstar-ch`，`--restart unless-stopped`，只映射 `127.0.0.1:18125`（容器内 HTTP 8123）。`~/.local/share/wizstar-radar/` 下的 `ch-data`、`ch-logs`、`backups` 分别挂成数据、日志和 `/backups` 目录，`ch-backup.xml`（模板 `deploy/wizstar/ch-backup.xml`）声明备份盘。镜像用 `latest` 标签，2026-12-17 运行的是 26.11.15.10 版 |
| 备份 | 每天 03:00 备份到 `backups`，再复制一份到 `backups-copy`，两份在同一块盘上 |
| 公网入口 | 本机 cloudflared 隧道（由它自己的 LaunchAgent 常驻）里有一条 ingress 指向 `http://127.0.0.1:8792`。隧道配置和凭据在 `~/.cloudflared`，不进仓库 |

2026-12-17 核对时，和 `docs/design/core/wizstar-radar-prd.md`「部署」的要求还差两处：Colima 不随登录自启，Mac 重启后要先手动 `colima start`，在这之前 API 和 worker 都连不上库；`pmset -g` 显示 `sleep 30`，要求是 `sleep 0`。

重建 `wizstar-ch` 时把镜像固定到正式在用的版本：恢复演练要求版本一致，`latest` 会拉到新版本。账号用 `prod.env` 里 API 连库的那一组：

```sh
( set -a; . "$HOME/.config/wizstar-radar/prod.env"; set +a
  D="$HOME/.local/share/wizstar-radar"
  cp deploy/wizstar/ch-backup.xml "$D/ch-backup.xml"
  docker run -d --name wizstar-ch --restart unless-stopped --ulimit nofile=262144:262144 \
    -p 127.0.0.1:18125:8123 \
    -e CLICKHOUSE_USER="$MEDO_CH_USER" -e CLICKHOUSE_PASSWORD="$MEDO_CH_PASS" -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 \
    -v "$D/ch-data:/var/lib/clickhouse" -v "$D/ch-logs:/var/log/clickhouse-server" \
    -v "$D/backups:/backups" -v "$D/ch-backup.xml:/etc/clickhouse-server/config.d/backup.xml" \
    clickhouse/clickhouse-server:<正式在用的版本> )
```

在新机器上首次安装：建好 `~/.local/share/wizstar-radar/` 下的 `releases` 与 `logs`，把 `deploy/wizstar/run.sh` 复制到 `~/.config/wizstar-radar/`，把两个模板 plist 里的 `__HOME__` 换成实际路径后放进 `~/Library/LaunchAgents/`，对两个文件各执行一次 `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<文件名>`，再用 `deploy/wizstar/deploy.sh <提交> <运行包>` 装第一个版本。装好版本之前两个作业都起不来，launchd 每 15 秒重试一次，日志里这段时间的启动错误不用管。

### 本机发版与回滚

合入 `master` 不会自动发布。push 触发的 `Wizstar Radar CI`（`.github/workflows/ci.yml`）通过后产出 `wizstar-radar` 运行包，由维护者在这台 Mac 上切换版本。只改文档或运维脚本的合入不需要发版。命令在仓库检出目录执行，需要已登录的 `gh`。

1. `deploy/wizstar/fetch-artifact.sh <运行编号>`：确认运行成功，用签名地址分段下载运行包，按 GitHub 记录的 SHA-256 校验后解压，打印 `wizstar-radar.tar.gz` 的路径和包内 `COMMIT`。`gh run download` 在这台机器的网络下会卡住，所以不用它。
2. `deploy/wizstar/deploy.sh <提交> <wizstar-radar.tar.gz>`：确认 worker 作业已装、提交在 `master` 上、包内 `COMMIT` 一致、包里有 API、worker 和网页的产物，然后解压到 `releases/<提交>`，原子替换 `app` 软链接。接着 `launchctl kickstart -k` 重启 API 作业（新版本的 DDL 在这时执行），等新进程的 `/api/health` 返回 200 并核对首页引用的脚本来自新版本，最后给 worker 发 SIGHUP。
3. 登录网页看一眼日报，查看 `~/.local/share/wizstar-radar/logs/api.log` 末尾有没有启动错误。worker 换到新版本后，「运行与预算」的「任务进程」一行显示新版本；迟迟没换过来时看 `~/.local/share/wizstar-radar/logs/worker.log`。

- 发版不打断任务，不用避开定时任务的时段。worker 收到 SIGHUP 后不再认领排队的任务，定时任务照常跑，手上没有任务时退出，由 launchd 按新版本拉起。等待期间新 API 和旧 worker 同时运行，网页上新提交的任务留在排队中，「任务进程」一行显示在等换版；碰上每日流水线时要等十几个小时（`docs/design/core/api-worker-split-prd.md`「代价」）。
- 急着让任务代码生效时可以 `launchctl kickstart -k gui/$(id -u)/com.wizstar.radar.worker` 强制重启 worker，代价是在跑的任务被打断：新进程启动时把它们记为失败（`apps/api/src/tasks/tasks.service.ts` 的 `sweepInterrupted`），被打断的流水线从第一步重跑。
- 改了本机启动脚本或配置要重启时，同样用 `deploy/wizstar/deploy.sh <当前版本>`，`<当前版本>` 是 `app` 链接指向的 `releases/` 子目录名。目录已在，脚本只切换链接、重启 API，并让 worker 空闲时重启。改了作业的 plist 要对那个作业先 `launchctl bootout` 再 `launchctl bootstrap`，`kickstart` 不会重新读取 plist。
- 回滚：`deploy/wizstar/deploy.sh <上一版提交>`，发版成功时脚本会打印这条命令。版本目录还在时不需要运行包，只切换链接并重启，worker 同样等空闲时换回。DDL 只增不删，旧版本能读新表结构，数据不随回滚退回；只有新版本才有的任务种类留在排队中，旧版本的 worker 不执行。
- `releases/` 不自动清理，清理时至少保留当前和上一个版本，以及「任务进程」一行显示的 worker 正在用的版本。
- 网页上提交的任务一直排队中：看「任务进程」一行。提示 worker 不在运行时，查 `worker.log` 和 `launchctl print gui/$(id -u)/com.wizstar.radar.worker`；显示在等换版时，排队的任务等换版后执行；同类任务正在运行时，排队的等它结束。

### 本机预览候选版本

网页改动在合入前可以用 PR 的运行包对着正式数据看效果：

1. `deploy/wizstar/fetch-artifact.sh <PR 的运行编号>`。PR 运行的 `COMMIT` 是 GitHub 生成的预合并提交，不是分支上的提交。
2. `deploy/wizstar/preview.sh start <解压目录>`：用 `deploy/wizstar/run.sh api` 在 `127.0.0.1:8794` 起一个 API 进程，关闭启动建表，Cookie 不加 Secure（本机走 http）。预览不起 worker。
3. 打开 `http://127.0.0.1:8794`，用正式账号登录；看完执行 `deploy/wizstar/preview.sh stop`。

- 预览进程和正式实例用同一个库，只能用来读：不记跟进进度、不改策略和预算、不手动跑任务（预览上提交的任务会由正式实例的 worker 执行）。目前没有技术限制，靠操作的人遵守；要验证写入或新 DDL，用下面的「隔离观察」。
- API 进程启动时不改动任务状态，预览随时可以起，不用等正式实例空闲。

### 商机主链和只读核对

北京时间每日采集轮调用 `PipelineService.discover`。检索任务读取策略快照。首次获准启用时，Astra 以官方确认的能力和公开目录为起点提交初始范围，采集进程读取新版本再执行。之后每日复盘依据实际回执和独立调查结果生成下一轮的路径。社区轮续查未决项并补齐失败的日任务。复盘结束后若当日还有正常社区时段，只在下一个时段读取新版、对 Astra 选取且有父证据的新路径试一页。每条路径仍受原有额度和即时撤权限制。试抓结果留给下次日复盘按实际发生日期评估，不重复运行已完成的搜索或当日复盘。单条补证、合并与修复历史草稿仍走明确的人工入口。常规任务不会再对同一输入执行第二次档案分级。

管理员可以在「采集与判断」的信息源页展开自主检索授权。`PUT /api/admin/strategy` 保存预算或自主检索授权、单条信源或产品时均须提供编辑时所读快照的 `expectedVersion`，版本不一致返回 409，需重新核对。编辑名单时 `op` 只接受 `add` 或 `update`，`value` 只传当前对象。服务端加锁后比对版本，合并并核验完整快照，不再回传整份名单。规则与经验仍经提案审批。也可通过 `POST /api/admin/proposals/decide` 批准已登记的渠道提案。批准渠道不自动增加额度。回滚取当前和旧版本较严格的渠道、金额、次数、每主体读取、调查数量、单次动作和时限约束。`channels` 限定已登记的只读合同，`disabled` 支持渠道、路径编号或目标。默认没有获准渠道，`dailyCalls`、`dailyUsd` 和 `exploratoryCalls` 均为零。只有明确授权才可将采集金额上限设为 `-1`。该取值不改变数据集预算、供应商限额、站点权限、单次付费合同、每主体取证次数和等待时限。新合同、额外权限或扩大预算必须独立审批。不得将一次隔离试验的权限复制到生产。

遇到 HTTP 429 或网关明确说明并发容量耗尽的 5xx，同进程的同模型共享退避。遵守供应商返回的等待时间，先串行探测，连续两次成功后恢复策略并发。多个本地进程可能使用同一模型池，不能把每个隔离库的并发上限相加当作上游容量。跨版本观察优先顺序运行，分别记录系统拒绝、模型缺失用量与采集回执。

管理员从 `GET /api/admin/discovery?day=YYYY-MM-DD` 查看检索轮。`discovery_intent`、`discovery_run`、`discovery_page` 分别记请求意图、供应商编号和结果，同一请求复用原回执。只查原编号，缺金额或回执时禁止重新付费。`source_hit` 保留各次命中的原始位置。`discovery_candidate` 和 `discovery_result` 记录提议及执行状态。`llm_calls` 按任务和序号追加。调用没有返回用量时保留 `usage_not_reported`，已知费用合计不能代替全部实收。`llm_calls.transport` 只保存安全提取并截断的 `status` / `code` / `type` / `requestId`，用于定位上游拒绝，不存原始请求、凭据或响应正文。`discovery_extract`、`discovery_action`、`discovery_decision` 记录事实、动作与决策，按 `attempt` 和步骤序号回查。`discovery_incomplete` 标明未完成项。`outreach_events` 的旧版项目、核验和跟进仍按原编号回放。旧库中未记录的第二出处不可补造。

### 隔离观察

使用 GitHub Actions 的 `wizstar-radar` 产物，核对归档摘要、`COMMIT`、预合并提交的父提交及文件树。准备独立的本机 ClickHouse，绑定回环地址并验证容器 ID、端口、凭据和挂载。库名使用 `autonomy_` 前缀，不对它起开着调度的 worker（`MEDO_RADAR_SCHEDULER=0`）。仅在新库应用 DDL、初始化官方基线及用户批准的采集合同。隔离验证不启用原有采集任务，正式服务的既有来源原样保留。

在试验前从历史库、已见过的试验、人工校准样本和回归记录生成本地 JSON。`keys` 存原始 ID 和规范化链接，`hosts` 存原主体域名，`actors` 存账号，`names` 存规范化组织名，`subjects` 存历史主体键，`texts` 存规范化正文的前 450 个字符，`communities` 存已知社区。各项只存原值的 SHA-256 小写十六进制摘要。摘要只用于验收排重，不用作检索或资格筛选。不得上传基线、私密配置、原文详情或客户清单。

从已解压的 `apps/api` 进入。下面的短观察只用于查验实际调用链。

```sh
node dist/cli.js observe "$BASELINE" --days 2
```

仅在一至两个业务日的短诊断中，允许事先通过 `--until` 指定带时区的 ISO 日期时间，作为最后一个业务日的派发截止时刻。此时刻写入初始封存，不能在看到结果后修改。调度仍按真实业务时段，超过截止的时段不提前执行，未完成的调查保留余额和费用。正式观察不接受这一参数。

隔离 ClickHouse 应独占固定的本机回环端口，容器停止后保留原卷。观察过程中遇到该端口连接中断时，程序只等待同一库恢复。恢复前重新核对封存、授权和基线，按原回执收尾中断任务并继续原业务时段。连接恢复在 `observation_recovery` 中单列，不算作进程重启。原端口变化、版本不符或等候耗尽时进程会以非零状态退出，保留失败和费用，不自动改连别的库。进程退出码不能替代 `closed` 记录。

观察命令复用北京时间日采和社区时段、失败退避、`discovery_search`、`outreach` 和 `discovery_review`。`--days 1` 可以核对本业务日与其下一次正常社区时段的试抓，不能替代跨日观察。个别调查超时有一次按键续跑，未解决项保留恢复编号，观察按部分完成处理。不指定检索词、企业、社区或原帖。中途服务重启只能用相同版本、相同策略、相同基线和相同观察期恢复。`observation` 的 `seal` 保存开跑版本与随机种子，`closed` 保存收尾指标、分轮积压、跨轮请求链、首次入库归因和费用明细。`drained` 与 `ledger.settled` 分别检查调查是否消化以及检索是否可对账。两者都通过也不能代替用户真实的盲评。不得用短观察替代连续七个完整自然日的验收。正式观察排除启动日和最后一个未满日，需要足够时间覆盖真实再激活与重启。版本或授权改变的观察批次单列。

按可联系主体去重，再对全量新增主体随机盲评。没有评阅记录时意愿为未知。来源独有贡献仅指本轮同时观测到的检索范围，未做等成本对照时不能外推为超过原系统。直接求助、间接商机、独立企业、互证率和新路径独有贡献分列。禁止以发帖量、搜索成功或模型意向代替真实联系意愿。

### Wizstar 商机版本的数据保护与隔离恢复规程

适用范围为本机 ClickHouse 与 GitHub Actions 产物。以下是切换前的操作要求，提交代码不代表执行了备份、恢复、回填或切换。使用运维角色在本机操作，备份、校验清单及恢复库不上传到仓库或外部模型。

1. **先封存。** 记录发布提交、策略版本、业务日、调度开关与在途任务。记录所有用户表的引擎、列结构、排序键、逻辑行数和按主键分桶的行内容摘要。ReplacingMergeTree 用 FINAL 读现值，只追加的事件表逐行读，保留重复次数。基线另列无主证据、断链、合并、屏蔽、人工改判、领取人和当前跟进。已有异常单独留档，不能把未采集过的二次命中补写为历史事实。
2. **保留恢复点。** 首先检查最近完整备份时间和实际表清单，必须晚于最近的结构变化。若存在新表、对象或人工动作，先在获准的维护窗口内等待写入完成，记录关闭写入口前后的差量。核对剩余磁盘空间，使用唯一名称备份，禁止同日覆盖或删除旧副本。读取 system.backups 确认 BACKUP_CREATED 和大小，保留原文件、第二份受控副本及两份 SHA-256。双副本在同一物理盘时单独标识风险。不能因复制失败清理任一恢复点。
3. **隔离实恢复。** 使用独立容器、独立空数据目录、与正式相同的 ClickHouse 版本，限定本机访问，只挂载备份副本。禁止挂载正式数据目录、复用正式连接参数、向正式库执行 RESTORE 或启用定时。恢复前检查目标库不存在。见到 RESTORED 后，先对照原版结构和数据，再启动候选版本。先禁用自动建表，以免新建空表掩盖缺表。
4. **验证数据。** 每张表先核对结构与逻辑记录，再核对主键和分桶摘要。对 mentions 和 ads 核原始键、正文、时间和第一出处。对 leads、lead_evidence 和 lead_events 核主体、证据、归并、锁、领取、拒联和状态回放。对 annotations、label_overrides、outreach_events 核人工动作、项目 ID、引用、撤回和修订链。对 strategy_versions、state、tasks、usage、llm_calls 和 source_stats 核历次策略、禁用、游标、查询、费用、模型和请求记录。其余表也必须纳入全库比对。禁止只比较压缩包、行数或两份副本。
5. **先回放再切换。** 隔离库只运行远端流水线产物，先复用已有响应，另记真实外查。验证中断续跑、人工锁、相同项目、晚到证据、重复请求、偏好隔离和权限撤销。只有旧版读回一致、候选无新增断链和重复投递、原始字段及人工动作完整，才可申请单次切换。切换前重新核对基线后新增和变更的键。任一差异无法解释就停在旧版。只保留一个正式写入者，禁止将实验数据导回。
6. **退回。** 冻结新增自动动作，记下新版产生的项目、调用、费用和策略版本。切回能读现有历史的上一版应用，按版本校验追加恢复后的有效策略。保留切换后所有原文与人工进度。对受影响派生结果按项目追加撤回、纠正或待查记录。严禁用旧快照覆盖整库，也不清空在途请求账本。

下面给出操作模板。生成唯一备份名和隔离库名后，核对实际数据库、备份磁盘、执行目标与授权。示例备份名不参与每日清理。两个 SQL 分别在不同实例执行。

```sql
-- 正式实例，仅在备份获准后
BACKUP DATABASE medo_radar TO Disk('backups', 'wizstar-before-<UTC>-<unique>.zip') ASYNC;
-- 独立隔离实例，仅挂载已校验的备份副本
RESTORE DATABASE medo_radar AS wizstar_restore_<unique> FROM Disk('backups', 'wizstar-before-<UTC>-<unique>.zip') ASYNC;
-- 在各自实例按上一步返回的 id 核对状态
SELECT id, status, total_size, error FROM system.backups WHERE id = '<operation-id>';
```

验证清单仅保留摘要和必要定位键。前后使用相同的数据库版本与列序，按表显式选取逻辑主键。对每桶按行排序后计算摘要，保留空表的结构与零计数。恢复演练期间暂停对该备份的轮转，验收完成后按受控保留期管理。

## 发版

**以下各节属于原 MeDo 云端部署。** Wizstar 用上文「本机发版与回滚」，不能把本仓库的合并当作云端或本机已发布。本仓库的 `Dockerfile` 和 `deploy/kubernetes.yaml` 只起 API 进程（`dist/main.js`），没有 worker，用它们部署本分支时任务不会执行。

MeDo 的 master 合入后 iPipe 流水线 `aws-ecr`（空间 `baidu/miaoda/medo-radar`）自动跑四步：

1. 云端编译：按 `ci.yml` 执行 `build.sh`，在厂内 npm registry 装依赖、lint（含文档检查）、类型检查、构建三个包并组装 `output/`。
2. 镜像构建：`Dockerfile` 把 `output/` 装进内网 Node 基础镜像，推到 iregistry。
3. 推镜像到 AWS：共享 Agent 把镜像同步到 ECR `miaoda-public/extension/medo-radar:<同一时间戳>`。
4. 部署到 EKS：同一台 Agent `kubectl set image`，等滚动完成，把 tag、commit、构建号写进 Deployment 注解 `medo.dev/*`。

- **线上版本以注解为准**（只有流水线第四步会写注解；用 `deploy/apply.sh` 部署或回滚后注解不会更新，这时以镜像 tag 为准：`kubectl -n metabase get deployment/medo-radar -o jsonpath='{.spec.template.spec.containers[0].image}'`）：`kubectl -n metabase get deployment/medo-radar -o jsonpath='{.metadata.annotations}'` 里的 `medo.dev/revision` 是提交，`medo.dev/image-tag` 是镜像，`medo.dev/ipipe-build` 是构建号。`deploy/kubernetes.yaml` 里的镜像是占位符 `__IMAGE__`，仓库不记录具体 tag。
- 第四步的脚本副本在 `deploy/ipipe-deploy-task.sh`。改它必须同步粘进 iPipe「部署到 EKS」任务的 shell 脚本框并回读核对：流水线跑的是任务配置里那一份，不是仓库里的。
- **发版会打断正在跑的任务**（Deployment 是 `Recreate`）。合入前先看「运行与预算」页或 `GET /api/admin/tasks` 有没有在跑的长任务（Reddit 一轮、重新清洗）；连着合多个 CR 时每次都看。
- 不改业务代码的 CR（只改文档）同样会触发发版。

## 回滚

- 首选在流水线构建列表找到旧构建，只重跑「部署到 EKS」阶段，注解会跟着更新；也可以 `deploy/apply.sh <旧 tag>`，但注解不会变（见上）。
- 数据不随回滚退回：DDL 只增不删，旧版本代码能读新表结构。

## 改清单与 Secret

- 清单（Service、Ingress、Deployment 的结构、环境变量、资源配额）变更不随流水线生效，用 `deploy/apply.sh` 手工 apply：不传参数时沿用线上当前 tag，不会把版本退回去；`RENDER_ONLY=1 deploy/apply.sh` 只输出渲染结果，先看再 apply。
- Secret `medo-radar-runtime` 的键名见 `deploy/secret.example.yaml`。改值用脚本从受控位置读新值、`kubectl patch` 写入，只比对哈希前几位确认，不回显明文；改完 `kubectl -n metabase rollout restart deployment/medo-radar` 才生效。
- 两者都属于要先批准的操作。

## 线上跑任务

- 优先在网页「运行与预算」的任务视图手动运行，结果在同一页看。
- 没有浏览器时从 Pod 里调管理接口：`kubectl -n metabase exec -i deploy/medo-radar -- node -`，脚本从 Pod 的环境变量取管理员账号，`POST http://127.0.0.1:8080/api/admin/login` 拿会话 cookie，再 `POST /api/admin/tasks/run`（`{"kind": "…", "params": {…}}`，后台运行、立即返回 `run_id`），用 `GET /api/admin/tasks/<run_id>` 看结果。脚本里不打印账号口令。
- 会花钱的任务（采集、重打标、重新清洗）先估量；长任务避开发版。
- 定向重抓用 `collect_daily` 或 `collect_community`，传各自轮次的 `{"source_ids":["<信源 ID>"]}`。任务略过这些源的健康降频，仍遵守额度，末尾跑 `source_state` 回读。
- 修复存量线索时，`lead_enrich` 传 `{"repair_contacts":true}` 清理联系方式，传 `{"drafts_only":true,"limit":25}` 给缺草稿的活跃优先档案补写。分别核对两条任务的 `remaining`，并在「线索与建联」抽查草稿、证据和渠道。
- 补齐历史 Web 提及时，在 API 包目录显式运行 `node dist/cli.js hydrate-web --limit <n>`（`n` 为 1～500，必须指定，不接定时任务）。它只读公开 HTML、不调用模型，成功会向 `mentions` 追加版本行，每次尝试都写 `state` 的 `raw_hydration` scope（含累计 `attempts`、`first_at`、`last_at`）。默认只处理尚无 `raw_hydration` 状态的新候选并跳过所有已尝试记录；要恢复临时失败时显式加 `--retry-transient`：只重试 `timeout`、`fetch_failed` 与 HTTP 408/429/5xx，单条累计最多 3 次（旧状态缺 `attempts` 按已尝试 1 次），本轮重试到成功或耗尽，保留最后一次诊断；`hydrated`、确定性失败与 `too_large` 不重试。先小批量执行，回读 `mentions FINAL` 与 `state FINAL WHERE scope = 'raw_hydration'` 核对成功、失败分类、`attempts` 和回收量，再按需分批扩大；输出里的 `candidates` 是当前本轮可处理候选总数，`retried` 是本轮重试的旧记录数，`remaining` 是本批后剩余候选。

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
| 某轮任务失败或很慢 | 「运行与预算」页该轮的输出；`tasks` 表 |
| 模型输出为空、截断、超时 | `llm_calls`（档位、尝试次数、结果、思考 token） |
| 模型调用报 HTTP 403 `insufficient_user_quota` | Key 所属账号的额度用完。进程日志出现「模型网关第 N 个 Key 的额度已用完」表示 Key 池已暂停它、其余 Key 继续用；`llm_calls` 出现这个错误表示池里所有 Key 都用完了 |
| 某个源没数据 | 策略中心信息源表的健康与报错；`source_stats`；手动跑采集并指定这个源（不受健康状态跳过） |
| 某付费端点集中失败，或源被“端点退避中”跳过 | 任务输出里看该源的 `failure_kind`、`charge`、`next_retry`；端点台账在现有 `state` 表：`SELECT key, JSONExtractString(value,'health') AS health, JSONExtractString(value,'failure_kind') AS kind, JSONExtractString(value,'last_success') AS last_success, JSONExtractString(value,'next_retry') AS next_retry FROM medo_radar.state FINAL WHERE scope='endpoint_health' ORDER BY key`。只有明确未扣费的瞬态会进入冷却（`open`）；到 `next_retry` 后自动半开探测，成功恢复 `healthy` 并清空失败字段。`local_preflight`/`local_unicode` 是本地问题，不冷却端点；`balance`(402)、`billing_uncertain`、`upstream_billed` 不会自动重发 POST。读回执 GET 自带有限重试；不要用重发付费 POST 或手工删状态行“修复”。 |
| 策略中心顶部标红 | 步骤级报错（`pipelineErrors`） |
| 采集资金偏低 | `/v1/status` 的 `collection_funds_low`；提醒线为预算里的 `glasser_low_balance_usd` |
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
