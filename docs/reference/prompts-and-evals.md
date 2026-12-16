---
title: 提示词与评测
scope: medo-radar
status: active
---

# 提示词与评测

## 提示词放在哪

- 默认文件在 `apps/api/prompts/`，文件名带版本号（`enrich_v5.md`）。当前生效的版本只在一处登记：`PROMPT_FILES`（`packages/shared/src/index.ts`）。
- 管理员可在「采集与判断」提交规则变更，经预演与审批后写入策略版本。未覆盖的段落跟随默认文件。
- 占位符：打标提示词必须含 `{{PRODUCTS}}`，归并与去重必须含 `{{KIND}}`，保存时会校验。

## 改提示词的规矩

- **改内容就出新版本**：复制成 `<名字>_v<N+1>.md` 再改，`PROMPT_FILES` 指过去；旧文件保留，方便评测对比和回滚。
- **换 `weekly`、`digest` 版本**：不重打任何标签，只影响之后生成的周报与简报；已存的周报不会自动重写，要重写某周用 `weekly_report` 任务带 `{week_start, force: true}`。周报没有黄金集，改版的 PR 附一份以远端产物在隔离环境生成的样稿说明变化。
- **换 `enrich` 版本会触发重新打标**：标签上的 `prompt_version` 是重打游标，近 7 天（`RELABEL_DAYS`）发布的内容会按新版本重判。所以：
  - 名单（产品、信息源）要在换版前补齐，否则新产品的内容按旧名单落成「其他」且不再重打；
  - 重打完要跑一次 `recluster`，把不再有用的内容从话题里放掉；
  - 重打与重新清洗都花钱、耗时长，避开发版。
- 改提示词的 CR 附改前改后的评测数字。
- 写法上：措辞按人数定、主语忠于来源、只引用输入里存在的 id 与链接，这些口径在 `docs/design/core/product.md` 与 `docs/design/features/reports.md`，提示词里的规则与代码兜底保持一致。

## 评测

商机检索和调查评测从获准的空白隔离库开始。已知帖子、历史客户与人工回归材料只能用于排重和离线回放，不得出现在自主检索词、可见目标或评审结论中。对照实际回执、首次入库、判读覆盖、独立主体、跨来源互证和费用。试验期间发生过人工干预时须单列。正式意愿评估见 `docs/design/core/wizstar-discovery.md`「评审与验收」。

打标评测默认读取当前策略的批量和打标主模型的思考档位。传入 `--batch`、`--effort` 或 `--model` 可以覆盖相应参数。为保证结果可归因，评测不切换到打标备用模型。

- 命令、黄金集的来历与历次对比数字在 `apps/api/evals/README.md`。黄金集（`apps/api/evals/golden/`）只存键与期望结果，正文运行时从库里取，生产内容不进仓库；建议连本地镜像库跑（`docs/reference/operations.md`「查库」）。
- 评测调真模型、要花钱（一次约 $0.02～0.05），不进 CI。和线上用同一个模型服务（Key 放本机文件，不进仓库）；`--model` 可以换别的模型当标注员或裁判。
- 改去重逻辑或去重提示词，除了 `eval pairs` / `eval merge`，还要在本地镜像上连跑两轮去重看成员（`docs/design/features/labeling-and-topics.md`「话题去重」）。
- 命令行 `cli run` 起的任务在另一个进程里，看不见服务进程的在途占位，花费闸门只按 `usage` 里已记账的花费判（`apps/api/src/sources/purse.service.ts`）：一次只跑一个、单次花费在美分以下，最坏多花一两次调用的钱。
- 管理员在网页上改过的标签（`label_overrides`）是黄金集的增长来源，定期补进 `apps/api/evals/golden/labels.jsonl`。
