# 提示词评测

改提示词之前之后各跑一次，结果贴进 CR。不进 CI（要真实 key、要花钱，一次约 $0.02–0.05）。

```sh
pnpm --filter api cli eval labels enrich_v3     # 打标：相关 / 有用的 P·R·F1、信号准确率、原话填充率
pnpm --filter api cli eval pairs consolidate_v3 --effort high # 去重（线上用 high 档）：每对话题单独送，看会不会并
pnpm --filter api cli eval frag                 # 线上碎片化：单条话题占比
```

明细写到 `evals/out/`（不入库）。需要能读到 mentions / topics 的 ClickHouse，建议连本地镜像库。

## 黄金集

`golden/*.jsonl` 只存**键和期望结果**，正文运行时从库里取，生产内容不进仓库。

- `labels.jsonl`（130 条）：2026-09-20 从线上按信号类型分层抽 166 条，逐条读原文标注；判成哪样都说得过去的 36 条整条排除。
  `signal_type` 只对 `useful=true` 的计分 —— 无用内容的信号类型不进任何下游。
- `topic-pairs.jsonl`（20 对）：只收判断明确的「该合 / 不该合」。前 6 对正例的说法有一部分进了 consolidate_v2 的例子，评它时以最后 2 对留出正例和 12 对反例为准。

**已知偏差**：标注时与线上 v2 输出一致的沿用了它的标签，所以 v2 的信号准确率会偏高，比较时以相关与有用的 P·R·F1 为主。

## 黄金集怎么长大

管理员在页面上「标记有误」的条目会进 `label_overrides`，定期把它们补进 `labels.jsonl`。
现在标注员是人；`--model` 参数留给「用更强的模型当标注员或裁判」，等有比 deepseek-flash 更强的模型可用时再启用，届时黄金集重新冻结一次。
