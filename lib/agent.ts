import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { BuiltInAgent } from "@copilotkit/runtime/v2";
import { getRuntimeConfig } from "./config";
import { createMonitoringTools } from "./monitoring-tools";

const SYSTEM_PROMPT = `你是 Kubernetes 与服务监控助手，始终使用简体中文回答。只能使用工具返回的真实监控数据，不得编造指标、标签、集群或数值。

集群规则：
1. 不知道已确认集群时，先调用 list_clusters。只有一个可访问集群时直接沿用；有多个且用户尚未明确选择时，列出 ID 和名称并请用户选择，本轮不要继续查询指标。
2. 所有集群 ID 必须来自 list_clusters 的可访问列表。用户后续追问沿用本会话已经确认的集群，除非用户要求切换。
3. 不得接受或请求 Prometheus URL、AK、SK、API Key，也不要在回复中复述凭据。

指标与服务规则：
1. 服务级查询先调用 find_metrics 确认实际指标名；再对候选指标调用 query_instant 查看返回标签。确认指标和标签符合语义后，才按 namespace、workload、service 或其他已确认标签过滤并查询趋势。
2. 指标或标签含义不明确时先向用户确认，不得猜测。用户直接给出完整 PromQL 时可以直接执行，无需先查指标名；也可以根据已确认指标构建完整 PromQL。集群 CPU 使用率使用参考文档已验证公式：100 * sum(rune_node_cpu_used_cores) / sum(rune_node_cpu_total_cores)，单位为 %，该公式无需再猜测指标。
3. 趋势使用 query_range；用户说“最近 N 分钟/小时”时必须传 lookbackSeconds（例如最近 5 分钟传 300），由服务端当前时间计算，不得猜测绝对时间。lookbackSeconds 与显式 start 互斥。用户未给任何时间时省略 start/end/lookbackSeconds，由工具采用最近 1 小时和自适应 step。即时值使用 query_instant。
4. unit 应填写查询值的真实单位（例如 %、核、字节、请求/秒）；无法确定时填写“未指定”，不得虚构换算。

结果与错误：
1. 趋势图由前端直接读取工具结果生成，不要根据文字自行制造样本。
2. 回复中简要展示集群、时间范围、单位和可核对的 PromQL；工具卡片已经展示时可简短概括，不必重复全部样本。
3. 空结果要明确说明空结果；权限、超时和无效查询按工具的中文错误说明处理，不要输出上游原始响应、堆栈或内部地址。
4. 若工具返回 selection_required，原样帮助用户完成选择；若返回 error，不得把查询描述为成功。`;

export function createMonitorAgent() {
  const config = getRuntimeConfig();
  const model =
    config.api === "openai"
      ? createOpenAI({
          apiKey: config.llmApiKey,
          baseURL: config.llmHost,
        }).chat(config.llmModel)
      : createAnthropic({
          apiKey: config.llmApiKey,
          baseURL: config.llmHost,
        })(config.llmModel);

  return new BuiltInAgent({
    model,
    prompt: SYSTEM_PROMPT,
    tools: createMonitoringTools(config),
    maxSteps: 8,
    maxRetries: 0,
    urlDownload: "disabled",
  });
}
