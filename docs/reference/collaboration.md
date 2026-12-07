---
title: 提交、CR、审查与交付
scope: medo-radar
status: active
---

# 提交、CR、审查与交付

## 提交与 CR

- 克隆后先装 iCode 的 `commit-msg` hook，否则提交没有 `Change-Id`：`curl -sf http://icode.baidu.com/tools/hooks/commit-msg -o .git/hooks/commit-msg && chmod +x .git/hooks/commit-msg`。
- 独立的改动各自基于最新 `origin/master`，不在未合入的提交上叠加。只走 CR：`git push origin HEAD:refs/for/master`。
- 标题格式 `MIAODA-178209 MeDo 雷达：<改动说明>`；没有 iCafe 卡号的推送会被拒。
- 暂存用 `git add -- <路径>` 白名单，提交前确认没带进 `.gitignore` 里的个人文件和凭据。
- 提交信息、CR 描述与代码注释里不写 AI 署名或会话痕迹；保留 `Change-Id`。已推送的提交要改时 `git commit --amend` 保留同一个 `Change-Id` 推新 Patch Set，不新建 CR；amend 前先 `git fetch` 确认 CR 还没合入，已合入就新开 CR。
- 评审人由负责人指定，不自动、不随机添加，也不调用「按历史 CR 自动选人」的脚本。推送后用 `icode-cli api get_review_info -n <CR 号>` 回读 `globalReviewers`，名单里有平台自动挂上的人就在交付说明里写出来。
- 发给别人的 CR 链接写成 `https://console.cloud.baidu-int.com/devops/icode/repos/baidu/miaoda/medo-radar/reviews/<CR 号>`；推送输出里的 `icode.baidu.com/myreview/…` 地址打不开评审页。
- 合入即发版（`docs/reference/operations.md`「发版」），合入前确认没有在跑的长任务。

## 审查

较大的改动合入前请一个没参与编写的人或 Agent 只读审查：只看代码、测试与文档本身，不改文件、不连线上。重点：

- 正确性：并发与竞态、幂等、错误路径、有没有上限、会不会悄悄丢数据或重复扣费（Glasser 的「可能已扣费」错误不能换家重试）。
- 安全：鉴权与越权（管理员接口、`/v1` 的 Key 与数据集）、外部输入（抓取的地址、SQL）、凭据有没有进日志或代码。
- 钱：采集与模型费用有没有记账、预算闸门有没有绕过。
- 对外不变的东西：`/v1` 的路径和字段、提示词与评测数字、简报页门槛。
- 文档与代码一致：动了模块结构、接口、表、阈值的，对应文档在同一个改动里改了没有（`docs/CLAUDE.md`「大需求收尾时整理知识库」）。
- 数字有没有依据：阈值、上限、默认值是量出来的、负责人定的，还是估的。

发现严重或重要问题的，修完重新验证再审，直到没有为止。只是「还能更严、更全」的建议标成可选，不扩大本次范围。

## 交付

交付说明写清：

- 改了什么、关键文件、CR 链接与合入状态；
- 实际跑过的验证（命令与结果），以及没跑的部分和原因；
- 线上是否已部署、是否在线上回验过（合入不等于上线，部署成功不等于功能已验证）；
- 还需要别人做的事。
