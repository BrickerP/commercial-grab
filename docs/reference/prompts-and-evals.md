---
title: 提示词与评测
scope: medo-radar
status: active
---

# 提示词与评测

## 提示词放在哪

- 默认文件在 `apps/api/prompts/`，文件名带版本号（`enrich_v5.md`）。当前生效的版本只在一处登记：`PROMPT_FILES`（`packages/shared/src/index.ts`）。
- 线上可以在策略中心覆盖某一段提示词，覆盖的内容存进策略版本；没被覆盖的段跟随仓库默认文件。
- 占位符：打标提示词必须含 `{{PRODUCTS}}`，归并与去重必须含 `{{KIND}}`，保存时会校验。

## 改提示词的规矩

- **改内容就出新版本**：复制成 `<名字>_v<N+1>.md` 再改，`PROMPT_FILES` 指过去；旧文件保留，方便评测对比和回滚。
- **换 `ugc_label` 版本**：近 7 天的营销爆款按新版重打营销标签（`docs/design/features/marketing-ugc.md`「爆款与营销标签」），量小，不影响产品情报。
- **换 `opp_judge` 版本**：近 7 天的机会帖按新版重判（`docs/design/features/opportunities.md`「判定」）。
- **换 `weekly`、`digest` 版本**：不重打任何标签，只影响之后生成的周报与简报；已存的周报不会自动重写，要重写某周用 `weekly_report` 任务带 `{week_start, force: true}`。周报没有黄金集，改版的 CR 附一份按新版本地生成的样稿说明变化。
- **换 `enrich` 版本会触发重新打标**：标签上的 `prompt_version` 是重打游标，近 7 天（`RELABEL_DAYS`）发布的内容会按新版本重判。所以：
  - 名单（产品、信息源）要在换版前补齐，否则新产品的内容按旧名单落成「其他」且不再重打；
  - 重打完要跑一次 `recluster`，把不再有用的内容从话题里放掉；
  - 重打与重新清洗都花钱、耗时长，避开发版。
- 改提示词的 CR 附改前改后的评测数字。
- 写法上：措辞按人数定、主语忠于来源、只引用输入里存在的 id 与链接，这些口径在 `docs/design/core/product.md` 与 `docs/design/features/reports.md`，提示词里的规则与代码兜底保持一致。

## 评测

- 命令、黄金集的来历与历次对比数字在 `apps/api/evals/README.md`。黄金集（`apps/api/evals/golden/`）只存键与期望结果，正文运行时从库里取，生产内容不进仓库；建议连本地镜像库跑（`docs/reference/operations.md`「查库」）。
- 评测调真模型、要花钱（一次约 $0.02～0.05），不进 CI。本机评测用 `--provider magpie` 钉在 magpie 上，不调 ZenMux：本机和线上共用同一把 ZenMux Key，本机调用会在服务商后台显示成线上在调。magpie 本机用单独的网关 Key（本机文件，不进仓库），和线上那把分开，额度与并发上限各自计。
- 改去重逻辑或去重提示词，除了 `eval pairs` / `eval merge`，还要在本地镜像上连跑两轮去重看成员（`docs/design/features/labeling-and-topics.md`「话题去重」）。
- 营销标签用 `eval ugc ugc_label_v3`（相关性、能否做同款、风险、形式一起评）：黄金集 `apps/api/evals/golden/ugc-labels.jsonl` 存键与公开地址，库里没有的条目加 `--fetch` 经 Glasser 单条回抓正文（只在内存里用，不入库，每条约 $0.0002～0.0005，原 27 条一遍约 $0.0065，相关性的 125 条都在库里、不用回抓；费用记一行 `usage`，数据集营销、`source = eval`，不挂信息源）。
- 机会帖判定用 `eval opps opp_judge_v2`：黄金集 `apps/api/evals/golden/opp-judge.jsonl` 存帖子 id 与公开地址，库里没有的帖子用 `--posts` 指本地 JSON 取正文，不回抓、不花 Glasser 的钱（`docs/design/features/opportunities.md`「判定」）。
- 评测的 `--fetch` 回抓与命令行 `cli run` 起的任务在另一个进程里，看不见服务进程的在途占位，花费闸门只按 `usage` 里已记账的花费判（`apps/api/src/sources/purse.service.ts`）：一次只跑一个、单次花费在美分以下，最坏多花一两次调用的钱。
- 管理员在网页上改过的标签（`label_overrides`）是黄金集的增长来源，定期补进 `apps/api/evals/golden/labels.jsonl`。
