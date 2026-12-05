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

## 查询行为

- `list_clusters`：读取当前 AK/SK 可访问集群；多个集群且未选择时先让用户选择，单个直接沿用，追问保留当前会话的已确认集群。
- `find_metrics`：通过 `/label/__name__/values` 查找真实指标名。
- `query_instant`：执行即时查询并返回标签和样本。
- `query_range`：执行趋势查询。用户说“最近 5 分钟”时使用 `lookbackSeconds: 300`，由服务端当前时间计算；它与显式 `start` 互斥。未提供时间时默认最近 1 小时并自适应步长。
- 可直接执行完整 PromQL。集群 CPU 使用率公式为 `100 * sum(rune_node_cpu_used_cores) / sum(rune_node_cpu_total_cores)`，单位 `%`。
- 服务级查询先确认指标与即时样本标签，再按 `namespace`、`workload`、`service` 或已确认标签过滤。

趋势工具结果包含集群、PromQL、时间范围、step、单位、带标签序列和时间戳样本。图表直接读取工具结果，不从文字生成数据；缺失、`NaN`、无穷值显示为断点，不补零。全空样本显示无有效数据。最多返回 12 条序列、每条 240 点，截断时有明确提示；图表网格也最多 240 行。

Prometheus 生产 origin 固定为 `https://zspt.myzsjd.com`，请求使用服务端 Basic Auth、GET、禁止跳转、超时和 2 MiB 响应上限。AK/SK 只发往该平台，LLM 密钥只发往所选 LLM 上游；不会进入浏览器 bundle、模型 Prompt 或诊断日志。会话不使用浏览器持久存储，刷新页面重新开始。

## 可复现模拟验证

模拟验证只访问本机，不需要真实凭据，也不会读取真实上游。

一键运行自动化验收：

```bash
npm run test:mock
```

脚本分别启动 OpenAI 和 Anthropic 协议的真实 Next.js Runtime HTTP/SSE 链路，验证 13 个场景及工具后的下一轮回答：CPU 相对时间查询、集群选择与续问、数组型指标列表、scalar、空结果、权限、响应头/响应体超时、非法集群、互斥时间、断点、全空样本和超过 12 序列的截断。另验证图表时间网格、240 行上限和 `llm_model` 必填。进程和随机端口在结束时自动清理。

需要在浏览器实际检查图表时：

```bash
npm run mock
# 打开 http://127.0.0.1:3210
```

默认模拟 OpenAI，输入以下文本即可触发确定性工具调用：

- `请查询 ji-di-ji-qun 最近 5 分钟的 CPU 使用率`：双序列 CPU 公式图。
- `模拟：未选集群趋势`，然后 `模拟：继续已选集群`：候选集群与续问。
- `模拟：断点`：NaN 和缺失时间点，不跨断点连线。
- `模拟：全空样本`：全部非有限值时显示无有效数据。
- `模拟：截断`：上游 15 条序列，工具与图仅显示 12 条并提示截断。
- `模拟：空结果`、`模拟：权限错误`、`模拟：超时`、`模拟：响应体超时`：中文空状态与脱敏错误，覆盖响应头和响应体读取两种超时。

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
