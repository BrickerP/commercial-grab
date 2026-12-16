# 开发机上的简报分发

雷达跑在 AWS 上，访问不到 KU 与如流；简报分发装在开发机 `medo-dev` 上，经雷达的只读数据 API（公网入口 `https://radar-api.dev.medo.dev/v1`）读已经生成好的日报、周报和话题，不调模型、不改雷达的数据。用一把只有 `read` 权限的 API Key（调用方名 `radar-dist`），放在开发机 `~/.config/medo-radar/api.env`（`MEDO_RADAR_API_KEY=…`，600）。

## 简报分发 `radar-dist/radar_dist.py`

每天把雷达生成好的日报写进 KU、推一条要点到如流群 12912940。每周三另推一条周报（统计上周三到本周二）：标题、一句话、雷达「周报」页链接和 HTML 下载链接。周报正文是雷达里模型写的 HTML，只存在雷达库，不写 KU；原来周一发的近 7 天 KU 周报已停。电子林师傅的群消息接口不能发文件，所以给下载链接，不发附件。

- systemd 用户定时器 `medo-radar-dist.timer`：北京时间 08:50 ～ 10:00 每 10 分钟跑一次。缺什么补什么，做过的跳过（状态在 `~/.local/state/medo-radar-dist/state.json`）。KU 写完后 09:00 起才推群；10:00 还没等到简报、或者出错时私聊通知 `ADMIN`，群里不发半成品。
- KU：「MeDo 雷达 · 最新日报」每次整篇覆盖，另在「日报归档 / YYYY-MM」下建一篇（KU 里旧的「最新周报」「周报归档」不再更新）。文档 id 写在脚本的 `DEFAULTS` 里，可用 `~/.config/medo-radar/dist.env` 覆盖。
- 如流：用电子林师傅这个如流应用的身份发 Markdown 消息，凭据读 `~/.infoflow-agent-bridge/config.yaml`。
- 话题要点在 KU 和群里链到该话题最有代表性的一条原文（雷达网页只在公司网络内能打开）。

```sh
python3 tools/radar-dist/radar_dist.py preview --day 2026-11-10   # 只打印，不写不发
python3 tools/radar-dist/radar_dist.py run --day 2026-11-10 --force   # 重写 KU（不会重复推群）
```

## 预算提醒 `radar-dist/radar_dist.py budget`

定时器 `medo-radar-budget.timer` 每 30 分钟（每小时 05、35 分）读一次 `/v1/budget`，与管理员「运行与费用」中的预算状态取自同一份记录：

- 某个数据集本月花到月上限的 80%：单聊 `ADMIN`「快到上限」，每个数据集每月一次。
- 日预算、月上限或产品情报的竞品停采线到了（付费采集已停）：单聊「已停」，每个数据集每道闸门每个 UTC 日一次（日预算北京时间早上 8 点换天）。
- 同一轮新触发的合成一条；单聊发不出去时发到群 `GROUP_ID` 并 @`ADMIN`。发出去后才记状态（同一个 `state.json`），发失败下一轮再来；检查本身出错时私聊一次。

```sh
python3 tools/radar-dist/radar_dist.py budget --dry-run   # 只打印要发的消息，不发、不记状态
python3 tools/radar-dist/radar_dist.py budget --test      # 发一条测试消息（带当前各数据集花费），检查如流通道
```

安装：`cp tools/radar-dist/systemd/* ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now medo-radar-dist.timer medo-radar-budget.timer`。

## 问雷达

只读查询雷达的技能 `medo-radar-ask` 在团队仓库 `baidu/miaoda/miaoda-dev-skills` 的 `skills/medo-radar-ask/` 维护，用 `teamai pull` 安装。它调用 `/v1` 接口：办公网内读接口不需要 Key，`sql` / `schema` 要带有 sql 权限的 Key。`/v1` 的参数或返回字段变化、`{items}` / `{topics}` 的列变化、只读账号授权调整时，同步更新该技能的 `bin/radar-ask` 与 `references/schema.md`。
