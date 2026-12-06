# 集群监控助手

本地单用户的中文 Kubernetes / Prometheus 查询页面。使用 Next.js App Router、TypeScript、CopilotKit v2 OSS `BuiltInAgent` / `CopilotChat` 和 Recharts。Runtime 与页面同源，agent ID 为 `k8s-monitor`。

## 真实上游启动

要求 Node.js 20.9.0 或更高版本（与锁定的 Next.js 一致），优先使用 npm：

```bash
npm ci
test -f .env.local || cp .env.example .env.local
```

已有 `.env.local` 会直接沿用，不会被模板覆盖。首次创建后编辑 `.env.local`，填写以下服务端变量：

- `access_key`、`secret_key`：平台 IAM AK/SK。
- `api`：`openai` 或 `anthropic`。
- `llm_host`：以 `/v1` 结尾的基础 URL，不包含凭据或具体接口路径。
- `llm_apikey`：对应 LLM 上游的密钥。
- `llm_model`：必填，填写上游实际支持的模型 ID；项目不会猜测或提供真实默认模型。
- `SESSION_STORE`：可选，会话存储方式，只允许 `in_memory`（缺省）或 `sqlite`，见下文「会话存储与历史会话」。

OpenAI 使用兼容 Chat Completions（`createOpenAI(...).chat(model)`），Anthropic 使用 Messages（`createAnthropic(...)(model)`）。缺少或写错变量时，页面用中文列出变量名或配置问题。

```bash
npm run dev
# 打开 http://127.0.0.1:3000
```

需要其他端口时：

```bash
npm run dev -- --port 3127
```

生产方式：

```bash
npm run build
npm start
```

`dev` 和 `start` 默认只绑定 `127.0.0.1`。这是本地单用户实现，没有公网认证、限流或多用户隔离，不应直接暴露到公网。

## 本地 debug 日志

开发环境默认输出 `[monitor]` 日志，同一次 Runtime 请求使用相同的短请求 ID，可串联查看 HTTP 请求、Agent 创建、工具调用和 Prometheus 上游请求。日志包含工具参数、结果数量、HTTP 状态、错误堆栈和耗时，不输出 AK/SK、LLM Key、请求正文或完整上游响应。

```bash
# 关闭本地日志
MONITOR_DEBUG=false npm run dev
```

生产环境默认关闭；确需临时排查时可显式设置 `MONITOR_DEBUG=true`。

## 查询行为

- `list_clusters`：读取当前 AK/SK 可访问集群；多个集群且未选择时返回选择信封并请用户选择，单个直接沿用，追问保留当前会话的已确认集群。
- `find_metrics`：通过 `/label/__name__/values` 查找真实指标名。
- `query_instant`：执行即时查询并返回标签和样本；也用于类别比较、排名和组成。只探索指标或标签时不传图形参数，保留原结果卡。
- `query_range`：执行趋势查询。用户说“最近 5 分钟”时使用 `lookbackSeconds: 300`，由服务端当前时间计算；它与显式 `start` 互斥。未提供时间时默认最近 1 小时并自适应步长。
- `find_service_namespaces`：服务请求未指明 namespace 且同名服务可能存在于多个 namespace 时使用。用已确认指标和精确 `service` 标签值执行 `count by (namespace) (count_over_time(metric{service="...",namespace!=""}[<秒>s]))`，在与最终查询相同的时间窗口末端评估，返回集群、归一化窗口和 namespace 证据。唯一 namespace 自动沿用；多个返回选择信封；为空、标签缺失或结果被截断时要求用户明确范围，绝不猜测。
- 可直接执行完整 PromQL。集群 CPU 使用率公式为 `100 * sum(rune_node_cpu_used_cores) / sum(rune_node_cpu_total_cores)`，单位 `%`。
- 服务级查询先确认指标与即时样本标签，再按 `namespace`、`workload`、`service` 或已确认标签过滤；确认 namespace 后的最终查询沿用与发现阶段完全相同的时间范围。

### 交互式单选（request_choice）

集群和 namespace 选择共用一个前端 `request_choice` 工具（CopilotKit v2 `useHumanInTheLoop`）：

- 服务端工具需要用户选择时返回通用信封 `{ choiceId, prompt, options: [{ id, label }], status: "selection_required" }`（`choiceId` 由服务端生成，`message`/`clusters` 字段为旧版读取保留）。Agent 只把 `choiceId` 原样传给 `request_choice`，候选列表由前端从同一用户回合的服务端工具结果中解析，模型无法编造候选。
- 每个线程同一时刻只有一个待处理选择。点击卡片选项，或直接在输入框输入完整选项名称 / ID，都会通过同一次 `respond` 返回 `{"status":"selected","optionId"}`；点“取消查询”按钮或输入“取消”返回 `{"status":"cancelled"}`，本次查询随即停止，不再发起数据查询。选择不产生额外的用户消息。
- 精确名称 / ID 与“取消”走本地快速路径；其他输入（如拼音别名 `jidijiqun`、部分名称“基地”）会发送到本地 `POST /api/choice-resolve`：路由用有界 Zod 负载（输入文本 + 当前候选 id/label + 可选问题文案）调用服务端配置的模型（与主 Agent 共用 `lib/agent.ts` 的模型工厂），系统提示要求把 JSON 当作数据、只在唯一指向某个候选时回复其 id，歧义、未知、集合外或请求类输入一律弃权。输出经严格校验——只有精确等于某个候选 id 才被采纳，乱答或集合外输出按弃权处理；8 秒超时、不重试，故障返回通用错误，不泄露上游细节。识别期间卡片显示“正在识别你的输入…”，点击、取消、重新输入或切换线程都会让在途结果失效；未命中或失败时卡片保留并给出提示，候选与历史不会作为消息发给主 Agent。
- 输入会先去除首尾空白；快速路径匹配到多个选项时只在卡片上给出内联提示，不会派发消息。应答一次性生效，重复点击和过期提交会被忽略；已完成的选择在历史中被动展示，旧版（无 `choiceId`）的 `selection_required` 历史结果仍保留原有展示。无效（找不到候选信封）或被更新选择取代的挂起选择会显示为被动卡片，可点“取消此次选择”真正结束该请求，不会一直挂起。
- 待处理选择期间输入框保持可发送（默认输入框在执行中会切换成停止按钮，这里仅在该窗口恢复发送行为，其余场景不变）。切换到其他线程再切回时，SDK 会恢复挂起的选择卡片。

### 选图与统计口径

工具接受可选 `chartIntent`、用户显式要求时的 `chartType`、可选 `statistic` 和组成完整性确认 `compositionComplete`。Agent 提供语义，服务端返回最终 `visualization.type` 和回退原因：

- 时间趋势使用折线图；类别比较、排名、各服务独立错误率使用柱状图；一个有效值使用数值卡。
- 饼图只用于同一总体中互斥、可相加、同单位且完整的组成。必须有限、非负、类别唯一、至少两个正值类别、总量有限且大于零，并且结果未截断、无缺失。零值保留在明细。
- 显式图形适合时尊重；不适合时自动改为折线图、柱状图或数值卡，并在结果卡说明。排序和独立错误率即使请求饼图也改柱状图。
- 负值、缺失、非有限值、截断、总量为零或求和溢出时不生成全量占比；有多个可画值则改柱状图，单个有效值显示数值卡，无有效值显示空态。缺失不补零。
- 窗口统计通过 PromQL 在 Prometheus 当前评估时间计算。过去 1 小时各服务平均总请求速率使用 `sum by (service) (rate(http_requests_total[1h]))`；只有每副本平均才使用 `avg by`。namespace CPU 核数组成使用 `sum by (namespace) (rate(container_cpu_usage_seconds_total[5m]))`。百分比错误率需在 PromQL 中乘 `100`。

图卡展示集群、北京时间、单位、可核对 PromQL 和统计口径（如有）。悬停显示原值，饼图同时显示百分比，柱图值轴以 0 为基线。旧工具消息没有 `visualization` 时仍可按旧探索卡、折线图或空态渲染。

趋势工具结果包含集群、PromQL、时间范围、step、单位、带标签序列和时间戳样本。图表直接读取工具结果，不从模型文字生成数据；缺失、`NaN`、无穷值显示为断点。最多返回 12 条区间序列、每条 240 点，截断时有明确提示；图表网格也最多 240 行。

Prometheus 生产 origin 固定为 `https://zspt.myzsjd.com`，请求使用服务端 Basic Auth、GET、禁止跳转、超时和 2 MiB 响应上限。AK/SK 只发往该平台，LLM 密钥只发往所选 LLM 上游；不会进入浏览器 bundle、模型 Prompt 或诊断日志。

## 会话存储与历史会话

`SESSION_STORE` 决定会话保存在哪里，缺省（或留空）为 `in_memory`：

- `in_memory`：会话由 Runtime 进程保存在内存中。刷新页面后可以从左侧历史列表选择并恢复进程内会话，但重启 Next.js 进程后列表与消息全部清空。
- `sqlite`：会话通过 `@copilotkit/sqlite-runner` 持久化到 `local/copilotkit-threads.db`（目录自动创建，已被 `.gitignore` 忽略），重启进程后历史会话仍可列出并回放消息、工具结果与图表。

页面左侧的历史会话列表支持新建、切换和手动刷新（并有轻量轮询），点击历史项即可恢复该会话的完整消息与图表。会话内容由 CopilotKit Runner 保存和回放，列表摘要来自项目自有的 `GET /api/sessions` 只读接口；不使用浏览器 localStorage 充当会话数据库。

两种模式都是本地单用户实现：没有多用户隔离、鉴权、重命名、归档或删除，SQLite 模式也只面向单实例，不应把数据库文件放到多进程共享环境。

## 可复现模拟验证

模拟验证只访问本机，不需要真实凭据，也不会读取真实上游。

一键运行自动化验收：

```bash
npm run test:mock
```

脚本分别启动 OpenAI 和 Anthropic 协议的真实 Next.js Runtime HTTP/SSE 链路，每个协议验证 40 余个场景及工具后的下一轮回答。除原有集群、权限、超时和断点场景外，还覆盖自动 line/bar/pie、显式饼图、图形不适用回退、零总量、负值、有限值求和溢出、截断、缺失、单值和无有效值，并断言原始样本与统计口径。交互选择部分通过 SSE 事件断言：多集群/多 namespace 时服务端信封先返回且选择前零数据查询、Agent 链式调用 `request_choice` 时参数原样等于信封 `choiceId`、应答 `selected` 后沿用原始意图与相同时间窗口出图、`cancelled` 后不再调用任何服务端工具、挂起线程经 `connect` 回放时 `request_choice` 保持未应答（供前端恢复选择卡片），以及 `find_service_namespaces` 的唯一自动沿用、为空、截断和无效指标路径。另验证图表时间网格、240 行上限和 `llm_model` 必填。会话部分覆盖 `SESSION_STORE` 缺省/显式/非法值解析、`GET /api/sessions` 的标题与倒序排序、同一 `threadId` 的 `connect` 历史回放，以及用临时 SQLite 文件关闭并重建 Runner 后的持久化（列表、消息与工具结果）。进程、随机端口和临时数据库在结束时自动清理。

需要在浏览器实际检查图表时：

```bash
npm run mock
# 打开 http://127.0.0.1:3210
```

默认模拟 OpenAI，输入以下文本即可触发确定性工具调用。主 Agent 可使用“预期图形 / 原值”和选择器独立检查：

| 确定性提示 | 预期图形 / 原值 | 主要测试选择器 |
| --- | --- | --- |
| `请查询 ji-di-ji-qun 最近 5 分钟的 CPU 使用率` | 双序列折线图 | `[data-testid="query-range-chart"][data-chart-type="line"]` |
| `模拟：服务平均请求速率` | 柱状图；服务总速率 `2 / 4 / 6 请求/秒`，显示过去 1 小时口径 | `[data-testid="instant-bar"]` |
| `模拟：组成饼图` | 自动饼图；`1 / 3 / 6 核`，占比 `10% / 30% / 60%` | `[data-testid="instant-pie"]` |
| `模拟：显式组成饼图` | 尊重显式饼图；同上 | `[data-testid="instant-chart"][data-chart-type="pie"]` |
| `模拟：错误率饼图` | 回退柱状图；`0.5 / 1.5 / 3%`，提示独立错误率不可相加 | `[data-testid="instant-chart"][data-chart-type="bar"]` |
| `模拟：零总量组成` | 回退柱状图；两个零值仍保留明细 | `[data-testid="instant-bar"]` |
| `模拟：负值组成` | 回退柱状图；`-1 / 2 / 3 核` | `[data-testid="chart-fallback-reason"]` |
| `模拟：溢出组成` | 两个 `1e308` 求和溢出，回退柱状图，不算占比 | `[data-testid="chart-fallback-reason"]` |
| `模拟：截断组成` | 21 条截为 20 条，回退柱状图，不算全量占比 | `[data-testid="instant-bar"]` |
| `模拟：缺失组成` | 回退柱状图；`1 / 缺失 / 3`，不补零 | `[data-testid="chart-detail-row"]` |
| `模拟：单值图表` | 数值卡 `7 个` | `[data-testid="instant-number"][data-value="7"]` |
| `模拟：无有效即时图` | 两个非有限值，显示空态 | `[data-testid="instant-empty"]` |
| `模拟：即时折线回退` | 即时类别请求折线，改柱状图并说明 | `[data-testid="chart-fallback-reason"]` |
| `模拟：趋势饼图回退` | 时间趋势请求饼图，改折线图并说明 | `[data-testid="query-range-chart"][data-chart-type="line"]` |
| `模拟：单点趋势` | 单个区间样本，数值卡 `9 个` | `[data-testid="range-number"][data-value="9"]` |

通用断言选择器：根节点 `[data-testid="instant-chart"]` / `[data-testid="query-range-chart"]` 的 `data-chart-type`，回退原因 `[data-testid="chart-fallback-reason"]`，统计口径 `[data-testid="chart-statistic"]`，原始类别明细 `[data-testid="chart-detail-row"]`（含 `data-category`、`data-value`）。饼图明细与悬停均显示原值和百分比。

交互式选择（在浏览器中验证卡片点击、输入框应答与取消）：

| 确定性提示 | 预期行为 | 主要测试选择器 |
| --- | --- | --- |
| `模拟：未选集群趋势` | 出现集群选择卡片（基地集群 / 四川电信集群）；点击选项或在输入框输入集群名称 / ID 后按原时间范围出折线图；输入“取消”或点“取消查询”停止 | `[data-testid="choice-card"]` |
| `模拟：同名服务 namespace` | 先出现 namespace 发现证据与选择卡片（prod / staging）；选择后按相同 5 分钟窗口出 `http_requests_total{namespace="...",service="api"}` 趋势图 | `[data-testid="choice-card"]`、`[data-testid="query-range-chart"]` |
| `模拟：namespace 唯一` | 唯一 namespace 自动沿用，直接出图，不出现选择卡片 | `[data-testid="query-range-chart"]` |
| `模拟：namespace 为空` / `模拟：namespace 截断` | 不猜测，回复要求明确 namespace 范围 | 工具卡消息 |
| `模拟：namespace 无效` | 指标名格式无效的中文错误 | 错误工具卡 |

选择卡片待处理期间，输入框保持可发送：输入完整选项名称或 ID 等同于点击，“取消”等同于取消按钮；其他文字只会得到卡片上的内联提示，不会发送。切换到其他会话再切回，未应答的选择卡片会恢复。

原有验收提示仍可用：

- `模拟：继续已选集群`：沿用会话中已确认的集群出图。
- `模拟：请求选择集群`：经 `list_clusters requestSelection=true` 返回选择信封并出现选择卡片；`模拟：列出集群` 为普通被动列表。
- `模拟：断点`、`模拟：全空样本`、`模拟：截断`：断点、空态、12 条区间序列截断。
- `模拟：scalar`、`模拟：查找 cpu 指标`：原探索结果卡。
- `模拟：空结果`、`模拟：权限错误`、`模拟：超时`、`模拟：响应体超时`：中文空状态与脱敏错误。

按 `Ctrl+C` 会同时停止模拟 LLM、模拟 Prometheus 和 Next.js。可用 `MOCK_APP_PORT=3211 npm run mock` 更换页面端口。模拟平台覆盖仅允许非生产、本机 HTTP origin，生产配置不会采用它。

## 检查命令

```bash
npm run typecheck
npm run build
```

真实服务启动后可运行 OSS 接线验证（`--round-trip` 会调用真实模型）：

```bash
npx copilotkit@latest verify --expect-runtime oss --round-trip --agent k8s-monitor \
  --runtime-url http://127.0.0.1:3000/api/copilotkit \
  --frontend-url http://127.0.0.1:3000 --json --via skill:copilotkit-cli
```

参考文档：[Tool Rendering](https://docs.copilotkit.ai/generative-ui/tool-rendering)、[CopilotChat](https://docs.copilotkit.ai/prebuilt-components/chat)、[Built-in Agent 工具示例](https://docs.copilotkit.ai/cookbook/arcade)、[Prometheus HTTP API](https://prometheus.io/docs/prometheus/latest/querying/api/)。
