# 数字员工工作流（内网侧）

AWS 上的平台抓数据、存数据、出网页；打标、日报、周报这三件事需要公司内网的大模型和 KU / 如流，
所以放在数字员工平台（`https://bep.baidu-int.com/ai/store/home`，工作流即托管 n8n）里做。
工作流通过办公网到 AWS 的 NLB 访问平台 API：`https://radar.dev.medo.dev/api/internal/*`，
Header `X-Internal-Token: <MEDO_RADAR_INTERNAL_TOKEN>`（与 K8s Secret 里同名键一致）。

三条工作流都是「定时触发 → HTTP 请求 → 大模型 → HTTP 回写 → 通知」的直线，节点数都在 10 个以内。

## 0. 前置

| 事项 | 说明 |
| --- | --- |
| 平台出口 IP 是否在 NLB 白名单 | 先建一条只有「定时触发 + HTTP 请求 `GET /api/health`」的探测工作流；返回 200 即可，超时则把平台出口 IP 加白（安全组变更需人工授权） |
| 大模型节点 | 用平台「官方大模型」或「千帆」节点，选 DeepSeek 系列或同级模型；温度 0.1 |
| 如流机器人 | 建应用「MeDo 雷达 通知」，加入通知群；工作流里用「如流-消息管理」节点发群消息 |
| KU | 目录「MeDo 雷达日报」（`LIPeh4v3LRZbr8`）已建；固定文档「MeDo 雷达 · 最新日报」（`98ZhEg3m9c2QHF`）、「MeDo 雷达 · 最新周报」（`MbhdA4I0sqJtDd`）已建占位，工作流用平台的知识库 / KU 节点或 KU OpenAPI 覆盖它们并在目录下新建归档 |

## 1. 打标（每小时）

目的：把新抓到、还没判定的帖子交给大模型，写回结构化标签。

| # | 节点 | 配置 |
| --- | --- | --- |
| 1 | 定时触发 | 每小时第 20 分（AWS 侧采集在第 7 分跑，留 10 分钟余量） |
| 2 | HTTP 请求 | `GET /api/internal/prompt` → 取 `system`（提示词，随版本变化，不要在工作流里写死） |
| 3 | HTTP 请求 | `GET /api/internal/unlabeled?limit=40` → `items[]`（已做规则预筛，返回的都是要模型判断的） |
| 4 | IF | `items` 为空 → 结束（Loop Over Items 遇到空输出会中断，所以先判空） |
| 5 | Code | 把 `items` 压成模型输入：每条保留 `id, platform, kind, hint_brand, community, engagement, title(≤200), text(≤1200)`，输出一个 JSON 数组字符串 |
| 6 | 大模型 | system = 步骤 2 的 `system`；user = 步骤 5 的数组字符串；max_tokens ≥ 220 × 条数 + 400（推理模型给小了会返回空） |
| 7 | HTTP 请求 | `POST /api/internal/labels`，body `{"model": "<模型名>", "prompt_version": "<步骤 2 的 version>", "raw": "<模型原文>", "ids": ["platform:id", ...]}` → 服务端解析、校验枚举、落库；返回 `written` |
| 8 | HTTP 请求 | `GET /api/internal/push-candidates?hours=1` → 近 1 小时判定为「相关且 brand=medo」的条目 |
| 9 | IF + 如流-消息管理 | 有条目就发到通知群（AWS 侧也会推，二选一：默认由 AWS 的 `push` 任务推送，这两步可省略） |

一次处理 40 条约 16k token、30 秒。AWS 侧每天 00:00（北京时间）做竞品与 Reddit 采集，一天入量约 300~600 条，
所以这条工作流每次要循环 3 次（每次重新取 40 条，取空即停），到 09:00 日报前 9 轮能消化完；不要一次取 200。

## 2. 日报（每天 09:00）

| # | 节点 | 配置 |
| --- | --- | --- |
| 1 | 定时触发 | 每天 09:00（北京时间） |
| 2 | HTTP 请求 | `GET /api/internal/report-input?report_type=daily` → 昨天的 `overview`、`top_by_signal`（按六类信号各取前 8 条）、`top_demands` |
| 3 | 大模型 | system：见下方「日报提示词」；user：步骤 2 的 JSON |
| 4 | KU 写入 | 两步：先把固定文档「MeDo 雷达 · 最新日报」（doc `98ZhEg3m9c2QHF`）整篇覆盖成当天内容（关注这篇的人靠 KU 的更新提醒收到），再在「MeDo 雷达日报」目录下新建归档文档 `YYYY-MM-DD 产品洞察日报`（用于回看和知识库检索）。正文都是步骤 3 输出的 Markdown，顶部加一行「订阅方式：关注本文档」 |
| 5 | HTTP 请求 | `POST /api/internal/reports`，body `{"report_type":"daily","period_start":"<period_start>","period_end":"<period_end>","summary_md":"<Markdown>","stats":<overview>,"ku_doc_url":"<KU 链接>","sent":true}`；服务端会顺带重建需求池 |
| 6 | 如流-消息管理 | 群发：标题 + 三句结论 + KU 链接 + 网页链接 `https://radar.dev.medo.dev/reports` |

日报提示词（system）：

```
你是 MeDo 产品团队的分析员，根据给你的结构化数据写一份中文日报，Markdown 格式，读者是产品经理和管理层。
结构固定：
## 今日三句话      —— 最重要的三件事，每句不超过 40 字，带 emoji 标记利多/利空
## 提到 MeDo 的     —— 条数、情绪比例、值得回应的原帖（给链接）
## 竞品今天做了什么  —— 只写「竞品动作」和「赛道事件」，每条一行：品牌 · 一句话 · 影响分 · 链接
## 用户在要什么 / 卡在哪  —— 用户诉求 + 使用受阻 + 定价与额度，按诉求归并，写清哪家产品、多少人提
## 建议动作         —— 1~3 条，谁该做什么
只用给你的数据，不要编；没有数据的段落写「今日无」。链接原样保留。总长度不超过 800 字。
```

## 3. 周报（每周一 09:30）

与日报同形，差异：

- `GET /api/internal/report-input?report_type=weekly`（上一个自然周）；
- 提示词把「今日」改「本周」，增加一段 `## 本周需求池变化`：`top_demands` 里 `mention_count` 最高的 10 条，带状态；再增加 `## 竞品动作时间线`：按日期列竞品动作；
- `POST /api/internal/reports` 的 `report_type` 传 `weekly`；
- KU 同样两步：覆盖固定文档「MeDo 雷达 · 最新周报」（doc `MbhdA4I0sqJtDd`）+ 新建归档 `YYYY-MM-DD 产品洞察周报`；
- 如流消息发到同一个群，标题带「周报」。

## 4. 订阅方式（团队外的人）

不建订阅群，也不给个人发单聊（如流机器人单聊主动推送要另走审批）。统一走 KU 自带的文档关注：
想收日报的人关注「MeDo 雷达 · 最新日报」，想收周报的人关注「MeDo 雷达 · 最新周报」，工作流每天 / 每周覆盖这两篇，KU 会按各人的通知设置提醒。
归档目录只用于回看，不要求关注。日报和网页首页都放一句「订阅方式：在 KU 关注《MeDo 雷达 · 最新日报》」。
第一次工作流跑完后要验证一次：关注者是否真的收到了「文档更新」提醒；如果 KU 只提醒新建不提醒更新，就把两步反过来（关注归档目录）。

## 5. 问答智能体（可选，第二阶段）

平台「智能体」绑定 KU 目录「MeDo 雷达 日报」为知识库（自动同步），发布到如流 @ 模式，
就能回答「上周 Lovable 发了什么」「最近用户抱怨最多的是什么」这类问题。
需要实时查询时给智能体加一个自定义插件：HTTP API 指向 `GET /api/mentions?...`（读接口不需要 token）。

## API 契约速查

| 接口 | 用途 | 鉴权 |
| --- | --- | --- |
| `GET /api/internal/prompt` | 当前提示词与版本 | 内部 token |
| `GET /api/internal/unlabeled?limit=40` | 待打标（已规则预筛） | 内部 token |
| `POST /api/internal/labels` | 写回标签（`raw`+`ids` 或 `labels[]`） | 内部 token |
| `GET /api/internal/report-input?report_type=daily|weekly[&day=YYYY-MM-DD]` | 报告输入 | 内部 token |
| `POST /api/internal/reports` | 存报告（日报触发需求池重建） | 内部 token |
| `GET /api/internal/push-candidates?hours=1` | 待推送的 MeDo 提及 | 内部 token |
| `GET /api/overview`、`/api/mentions`、`/api/demands`、`/api/reports`、`/api/usage`、`/api/config` | 网页读接口 | 无 |
| `POST /api/admin/login` 及 `/api/admin/*` | 管理员写操作 | 会话 cookie |

所有内部接口 60 秒内返回；`unlabeled` 最多 200 条，`report-input` 的返回体控制在 32K 字符以内，与平台插件限制一致。
