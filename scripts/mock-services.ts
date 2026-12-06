import http from "node:http";
import { once } from "node:events";

export const CPU_PROMQL = "100 * sum(rune_node_cpu_used_cores) / sum(rune_node_cpu_total_cores)";

interface PlannedTool {
  name: string;
  arguments: Record<string, unknown>;
}

interface RecordedToolCall {
  name?: string;
  args?: unknown;
}

function safeJson(value: unknown): unknown {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/** 汇总请求中已经出现过的工具调用（OpenAI tool_calls 与 Anthropic tool_use 两种形态）。 */
function toolCallsById(messages: Array<Record<string, unknown>>): Map<string, RecordedToolCall> {
  const calls = new Map<string, RecordedToolCall>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls as Array<Record<string, any>>) {
        if (call && typeof call.id === "string") {
          calls.set(call.id, { name: call.function?.name, args: safeJson(call.function?.arguments) });
        }
      }
    }
    if (Array.isArray(message.content)) {
      for (const part of message.content as Array<Record<string, any>>) {
        if (part?.type === "tool_use" && typeof part.id === "string") {
          calls.set(part.id, { name: part.name, args: part.input });
        }
      }
    }
  }
  return calls;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part === "string") return part;
    if (part && typeof part === "object" && "text" in part && typeof part.text === "string") return part.text;
    return "";
  }).join("");
}

/** 最后一条消息若是工具结果（OpenAI role=tool 或 Anthropic tool_result 块），返回其工具名与解析后的内容。 */
function lastToolResult(
  messages: Array<Record<string, unknown>>,
): { name?: string; result: unknown } | undefined {
  const last = messages.at(-1);
  if (!last) return undefined;
  const calls = toolCallsById(messages);
  if (last.role === "tool" && typeof last.tool_call_id === "string") {
    return { name: calls.get(last.tool_call_id)?.name, result: safeJson(last.content) };
  }
  if (Array.isArray(last.content)) {
    const results = (last.content as Array<Record<string, any>>).filter((part) => part?.type === "tool_result");
    if (results.length > 0) {
      const part = results[results.length - 1];
      return { name: calls.get(part.tool_use_id)?.name, result: safeJson(toolResultText(part.content)) };
    }
  }
  return undefined;
}

interface MockState {
  openaiRequests: number;
  anthropicRequests: number;
  platformRequests: number;
  ranges: Array<{ promql: string; start: number; end: number; step: string }>;
  instantQueries: string[];
  metricRequests: number;
}

function json(response: http.ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function body(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error("mock request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part === "string") return part;
    if (part && typeof part === "object" && "text" in part && typeof part.text === "string") return part.text;
    return "";
  }).join("");
}

function latestUser(messages: Array<Record<string, unknown>>): { text: string; hasToolResult: boolean } {
  const last = messages.at(-1) ?? {};
  const content = last.content;
  const hasToolResult = last.role === "tool" || (Array.isArray(content) && content.some((part) => part?.type === "tool_result"));
  if (hasToolResult) return { text: "", hasToolResult: true };
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") return { text: textContent(messages[index].content), hasToolResult: false };
  }
  return { text: "", hasToolResult: false };
}

function userHistory(messages: Array<Record<string, unknown>>): string[] {
  const texts: string[] = [];
  for (const message of messages) {
    if (message.role !== "user") continue;
    const content = message.content;
    if (Array.isArray(content) && content.some((part) => part?.type === "tool_result")) continue;
    const text = textContent(content);
    if (text) texts.push(text);
  }
  return texts;
}

export const REQUEST_RATE_PROMQL = "sum by (service) (rate(http_requests_total[1h]))";
export const NAMESPACE_CPU_PROMQL = "sum by (namespace) (rate(container_cpu_usage_seconds_total[5m]))";
export const ERROR_RATE_PROMQL = "100 * sum by (service) (rate(http_requests_total{status=~\"5..\"}[5m])) / sum by (service) (rate(http_requests_total[5m]))";

export const MOCK_CLUSTERS = [
  { id: "ji-di-ji-qun", name: "基地集群" },
  { id: "dian-xin-ji-qun", name: "四川电信集群" },
];

const CLUSTER_IDS_BY_NAME: Record<string, string> = Object.fromEntries(
  MOCK_CLUSTERS.map((cluster) => [cluster.name, cluster.id]),
);

/**
 * 用户通过卡片点击（“选择集群 ID：<id>”）或手输名称确认集群后，
 * 恢复本轮之前最近一次待选查询的原始意图与时间范围。
 */
function resumeSelectionPlan(clusterId: string, history: string[]): PlannedTool {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const text = history[index];
    if (text.includes("未选集群趋势") || text.includes("请求选择集群")) {
      return { name: "query_range", arguments: { clusterId, promql: "up", lookbackSeconds: 300, unit: "状态" } };
    }
  }
  return { name: "list_clusters", arguments: {} };
}

/** 取消息历史中最近一次指定服务端工具的结果（用于把发现阶段的窗口带入最终查询）。 */
function lastToolResultByName(messages: Array<Record<string, unknown>>, toolName: string): unknown {
  const calls = toolCallsById(messages);
  let found: unknown;
  for (const message of messages) {
    if (message.role === "tool" && typeof message.tool_call_id === "string") {
      if (calls.get(message.tool_call_id)?.name === toolName) found = safeJson(message.content);
    }
    if (Array.isArray(message.content)) {
      for (const part of message.content as Array<Record<string, any>>) {
        if (part?.type === "tool_result" && calls.get(part.tool_use_id)?.name === toolName) {
          found = safeJson(toolResultText(part.content));
        }
      }
    }
  }
  return found;
}

/**
 * request_choice 返回 selected 后，按本轮原始意图恢复查询：
 * 集群选择用 optionId 作为 clusterId，namespace 选择保留原始 service/metric，
 * 时间范围使用发现结果 window 的显式 start/end（原始相对请求只用于发现阶段）。
 */
function resumeChoicePlan(
  optionId: string,
  history: string[],
  discoveryWindow?: { start: string; end: string },
): PlannedTool {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const text = history[index];
    if (text.includes("未选集群趋势") || text.includes("请求选择集群")) {
      return { name: "query_range", arguments: { clusterId: optionId, promql: "up", lookbackSeconds: 300, unit: "状态" } };
    }
    if (text.includes("同名服务 namespace")) {
      return {
        name: "query_range",
        arguments: {
          clusterId: "ji-di-ji-qun",
          metric: "http_requests_total",
          service: "api",
          namespace: optionId,
          ...(discoveryWindow
            ? { start: discoveryWindow.start, end: discoveryWindow.end }
            : { lookbackSeconds: 300 }),
          unit: "请求/秒",
        },
      };
    }
  }
  return { name: "list_clusters", arguments: {} };
}

/**
 * 工具结果驱动的链式编排：选择信封 → request_choice；request_choice 应答 → 恢复原始查询；
 * find_service_namespaces 唯一 namespace → 直接沿用其证据发起最终趋势查询。
 * 返回 undefined 表示本轮用文字收尾（含取消、scope_required 与常规结果）。
 * 仅在客户端注册了 request_choice（模型可见该工具）时才链式调用，否则退回文字。
 */
function planAfterToolResult(
  name: string | undefined,
  result: unknown,
  history: string[],
  advertisedTools: ReadonlySet<string>,
  messages: Array<Record<string, unknown>>,
): PlannedTool | undefined {
  if (!result || typeof result !== "object") return undefined;
  const record = result as Record<string, any>;
  if (name === "request_choice") {
    if (record.status === "selected" && typeof record.optionId === "string") {
      const discovery = lastToolResultByName(messages, "find_service_namespaces") as Record<string, any> | undefined;
      const window = discovery?.window;
      const discoveryWindow =
        window && typeof window.start === "string" && typeof window.end === "string"
          ? { start: window.start, end: window.end }
          : undefined;
      return resumeChoicePlan(record.optionId, history, discoveryWindow);
    }
    return undefined;
  }
  if (record.status === "selection_required" && typeof record.choiceId === "string") {
    if (!advertisedTools.has("request_choice")) return undefined;
    return { name: "request_choice", arguments: { choiceId: record.choiceId } };
  }
  if (name === "find_service_namespaces" && record.status === "ok" && typeof record.namespace === "string") {
    return {
      name: "query_range",
      arguments: {
        clusterId: record.cluster?.id,
        metric: record.metric,
        service: record.service,
        namespace: record.namespace,
        ...(typeof record.window?.start === "string" && typeof record.window?.end === "string"
          ? { start: record.window.start, end: record.window.end }
          : { lookbackSeconds: record.window?.lookbackSeconds ?? 300 }),
        unit: "请求/秒",
      },
    };
  }
  return undefined;
}

function instantPlan(promql: string, chartIntent: string, unit: string, extra: Record<string, unknown> = {}): PlannedTool {
  return {
    name: "query_instant",
    arguments: { clusterId: "ji-di-ji-qun", promql, chartIntent, unit, ...extra },
  };
}

function planTool(text: string, history: string[]): PlannedTool {
  const clickMatch = text.match(/^选择集群 ID：(\S+)$/);
  if (clickMatch) return resumeSelectionPlan(clickMatch[1], history);
  const namedCluster = CLUSTER_IDS_BY_NAME[text.trim()];
  if (namedCluster) return resumeSelectionPlan(namedCluster, history);
  if (MOCK_CLUSTERS.some((cluster) => cluster.id === text.trim())) {
    return resumeSelectionPlan(text.trim(), history);
  }
  if (text.includes("请求选择集群")) {
    return { name: "list_clusters", arguments: { requestSelection: true } };
  }
  if (text.includes("列出集群")) {
    return { name: "list_clusters", arguments: {} };
  }
  if (text.includes("同名服务 namespace")) {
    return {
      name: "find_service_namespaces",
      arguments: { clusterId: "ji-di-ji-qun", metric: "http_requests_total", service: "api", lookbackSeconds: 300 },
    };
  }
  if (text.includes("namespace 唯一")) {
    return {
      name: "find_service_namespaces",
      arguments: { clusterId: "ji-di-ji-qun", metric: "http_requests_total", service: "web", lookbackSeconds: 300 },
    };
  }
  if (text.includes("namespace 为空")) {
    return {
      name: "find_service_namespaces",
      arguments: { clusterId: "ji-di-ji-qun", metric: "http_requests_total", service: "ghost", lookbackSeconds: 300 },
    };
  }
  if (text.includes("namespace 截断")) {
    return {
      name: "find_service_namespaces",
      arguments: { clusterId: "ji-di-ji-qun", metric: "http_requests_total", service: "wide", lookbackSeconds: 300 },
    };
  }
  if (text.includes("namespace 无效")) {
    return {
      name: "find_service_namespaces",
      arguments: { clusterId: "ji-di-ji-qun", metric: "bad metric!", service: "api", lookbackSeconds: 300 },
    };
  }
  if (text.includes("服务平均请求速率")) {
    return instantPlan(REQUEST_RATE_PROMQL, "comparison", "请求/秒", { statistic: "过去 1 小时各服务平均请求速率，由 Prometheus 当前评估时间计算" });
  }
  if (text.includes("显式组成饼图")) {
    return instantPlan(NAMESPACE_CPU_PROMQL, "composition", "核", { chartType: "pie", compositionComplete: true, statistic: "当前各 namespace CPU 使用核数占完整集群总核数的组成" });
  }
  if (text.includes("组成饼图")) {
    return instantPlan(NAMESPACE_CPU_PROMQL, "composition", "核", { compositionComplete: true, statistic: "当前各 namespace CPU 使用核数占完整集群总核数的组成" });
  }
  if (text.includes("错误率饼图")) {
    return instantPlan(ERROR_RATE_PROMQL, "independent_rates", "%", { chartType: "pie", compositionComplete: true, statistic: "过去 5 分钟各服务独立 5xx 错误率" });
  }
  if (text.includes("零总量组成")) {
    return instantPlan("zero_composition", "composition", "核", { compositionComplete: true });
  }
  if (text.includes("负值组成")) {
    return instantPlan("negative_composition", "composition", "核", { compositionComplete: true });
  }
  if (text.includes("溢出组成")) {
    return instantPlan("overflow_composition", "composition", "核", { compositionComplete: true });
  }
  if (text.includes("截断组成")) {
    return instantPlan("truncated_composition", "composition", "核", { compositionComplete: true });
  }
  if (text.includes("缺失组成")) {
    return instantPlan("missing_composition", "composition", "核", { compositionComplete: true });
  }
  if (text.includes("单值图表")) {
    return instantPlan("single_chart_value", "comparison", "个");
  }
  if (text.includes("无有效即时图")) {
    return instantPlan("all_null_instant", "comparison", "个");
  }
  if (text.includes("即时折线回退")) {
    return instantPlan(REQUEST_RATE_PROMQL, "comparison", "请求/秒", { chartType: "line", statistic: "过去 1 小时各服务平均请求速率" });
  }
  if (text.includes("趋势饼图回退")) {
    return { name: "query_range", arguments: { clusterId: "ji-di-ji-qun", promql: "up", lookbackSeconds: 300, chartIntent: "trend", chartType: "pie", unit: "状态" } };
  }
  if (text.includes("单点趋势")) {
    return { name: "query_range", arguments: { clusterId: "ji-di-ji-qun", promql: "single_point_metric", lookbackSeconds: 300, chartIntent: "trend", unit: "个" } };
  }
  if (text.includes("未选集群趋势")) {
    return { name: "query_range", arguments: { promql: "up", lookbackSeconds: 300, unit: "状态" } };
  }
  if (text.includes("继续已选集群") || text.includes("选择 ji-di-ji-qun")) {
    return { name: "query_range", arguments: { clusterId: "ji-di-ji-qun", promql: "up", lookbackSeconds: 300, unit: "状态" } };
  }
  if (text.includes("查找 cpu 指标")) {
    return { name: "find_metrics", arguments: { clusterId: "ji-di-ji-qun", search: "cpu" } };
  }
  if (text.includes("scalar")) {
    return { name: "query_instant", arguments: { clusterId: "ji-di-ji-qun", promql: "scalar(1)", unit: "个" } };
  }
  if (text.includes("权限错误")) {
    return { name: "query_range", arguments: { clusterId: "ji-di-ji-qun", promql: "permission_metric", lookbackSeconds: 300 } };
  }
  if (text.includes("响应体超时")) {
    return { name: "query_range", arguments: { clusterId: "ji-di-ji-qun", promql: "body_timeout_metric", lookbackSeconds: 300 } };
  }
  if (text.includes("超时")) {
    return { name: "query_range", arguments: { clusterId: "ji-di-ji-qun", promql: "timeout_metric", lookbackSeconds: 300 } };
  }
  if (text.includes("空结果")) {
    return { name: "query_range", arguments: { clusterId: "ji-di-ji-qun", promql: "empty_metric", lookbackSeconds: 300 } };
  }
  if (text.includes("全空样本")) {
    return { name: "query_range", arguments: { clusterId: "ji-di-ji-qun", promql: "all_null_metric", lookbackSeconds: 300 } };
  }
  if (text.includes("截断")) {
    return { name: "query_range", arguments: { clusterId: "ji-di-ji-qun", promql: "truncated_metric", lookbackSeconds: 300 } };
  }
  if (text.includes("断点")) {
    return { name: "query_range", arguments: { clusterId: "ji-di-ji-qun", promql: "gap_metric", lookbackSeconds: 300 } };
  }
  if (text.includes("非法集群")) {
    return { name: "query_range", arguments: { clusterId: "not-accessible", promql: "up", lookbackSeconds: 300 } };
  }
  if (text.includes("互斥时间")) {
    return { name: "query_range", arguments: { clusterId: "ji-di-ji-qun", promql: "up", start: "2026-01-01T00:00:00Z", lookbackSeconds: 300 } };
  }
  if (/CPU|cpu 使用率/.test(text)) {
    return {
      name: "query_range",
      arguments: { clusterId: "ji-di-ji-qun", promql: CPU_PROMQL, lookbackSeconds: 300, unit: "%" },
    };
  }
  return { name: "list_clusters", arguments: {} };
}

function writeOpenAITool(response: http.ServerResponse, tool: PlannedTool, id: string) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  response.write(`data: ${JSON.stringify({
    id: "chatcmpl-mock", object: "chat.completion.chunk", created: 1, model: "mock-model",
    choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] }, finish_reason: null }],
  })}\n\n`);
  response.write(`data: ${JSON.stringify({
    id: "chatcmpl-mock", object: "chat.completion.chunk", created: 1, model: "mock-model",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
  })}\n\ndata: [DONE]\n\n`);
  response.end();
}

function writeOpenAIText(response: http.ServerResponse) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const [index, content] of ["模拟工具往返已完成。", "请查看工具卡片。"].entries()) {
    response.write(`data: ${JSON.stringify({
      id: "chatcmpl-mock", object: "chat.completion.chunk", created: 1, model: "mock-model",
      choices: [{ index: 0, delta: index === 0 ? { role: "assistant", content } : { content }, finish_reason: null }],
    })}\n\n`);
  }
  response.write(`data: ${JSON.stringify({
    id: "chatcmpl-mock", object: "chat.completion.chunk", created: 1, model: "mock-model",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  })}\n\ndata: [DONE]\n\n`);
  response.end();
}

function writeAnthropicTool(response: http.ServerResponse, tool: PlannedTool, id: string) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  response.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_mock", type: "message", role: "assistant", model: "mock-model", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
  response.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: tool.name, input: {} } })}\n\n`);
  response.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.arguments) } })}\n\n`);
  response.write("event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n");
  response.write("event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\",\"stop_sequence\":null},\"usage\":{\"output_tokens\":1}}\n\n");
  response.write("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n");
  response.end();
}

function writeAnthropicText(response: http.ServerResponse) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  response.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_mock", type: "message", role: "assistant", model: "mock-model", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
  response.write("event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n");
  response.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "模拟工具往返已完成，请查看工具卡片。" } })}\n\n`);
  response.write("event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n");
  response.write("event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\",\"stop_sequence\":null},\"usage\":{\"output_tokens\":1}}\n\n");
  response.write("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n");
  response.end();
}

function normalizeAlias(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * 非流式分类器替身（choice-resolve 路由）：规范化后互相包含视为命中，
 * 唯一命中返回候选 id，否则 ABSTAIN；特殊输入触发乱答/越界/故障以验证路由校验。
 */
function classifyChoiceAnswer(messages: Array<Record<string, unknown>>): { status: number; content: string } {
  const last = messages.at(-1);
  const parsed = safeJson(textContent(last?.content));
  const record = parsed && typeof parsed === "object" ? (parsed as Record<string, any>) : undefined;
  const typedText = typeof record?.typedText === "string" ? record.typedText : "";
  const candidates = Array.isArray(record?.candidates)
    ? (record.candidates as Array<Record<string, any>>).filter(
        (item) => typeof item?.id === "string" && typeof item?.label === "string",
      )
    : [];
  if (typedText.includes("模拟故障")) return { status: 500, content: "" };
  if (typedText.includes("模拟乱答")) return { status: 200, content: "我无法确定，请你自行点击卡片选择。" };
  if (typedText.includes("模拟越界")) return { status: 200, content: "not-a-candidate" };
  const needle = normalizeAlias(typedText);
  if (!needle) return { status: 200, content: "ABSTAIN" };
  const matches = candidates.filter((item) => {
    const id = normalizeAlias(item.id);
    const label = normalizeAlias(item.label);
    return (id !== "" && (id.includes(needle) || needle.includes(id))) ||
      (label !== "" && (label.includes(needle) || needle.includes(label)));
  });
  return { status: 200, content: matches.length === 1 ? matches[0].id : "ABSTAIN" };
}

function writeOpenAIJson(response: http.ServerResponse, status: number, content: string) {
  if (status !== 200) return json(response, status, { error: "mock classifier failure" });
  json(response, 200, {
    id: "chatcmpl-mock",
    object: "chat.completion",
    created: 1,
    model: "mock-model",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

function writeAnthropicJson(response: http.ServerResponse, status: number, content: string) {
  if (status !== 200) return json(response, status, { type: "error", error: { type: "api_error", message: "mock classifier failure" } });
  json(response, 200, {
    id: "msg_mock",
    type: "message",
    role: "assistant",
    model: "mock-model",
    content: [{ type: "text", text: content }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

function instantVector(query: string) {
  const timestamp = 1700000000;
  const rows = (label: string, values: Array<number | string>) => values.map((value, index) => ({
    metric: { [label]: `${label}-${index + 1}` },
    value: [timestamp, String(value)],
  }));
  if (query === REQUEST_RATE_PROMQL) return rows("service", [2, 4, 6]);
  if (query === NAMESPACE_CPU_PROMQL) return rows("namespace", [1, 3, 6]);
  if (query === ERROR_RATE_PROMQL) return rows("service", [0.5, 1.5, 3]);
  if (query === "zero_composition") return rows("namespace", [0, 0]);
  if (query === "negative_composition") return rows("namespace", [-1, 2, 3]);
  if (query === "overflow_composition") return rows("namespace", [1e308, 1e308]);
  if (query === "truncated_composition") return rows("namespace", Array.from({ length: 21 }, (_, index) => index + 1));
  if (query === "missing_composition") return rows("namespace", [1, "NaN", 3]);
  if (query === "single_chart_value") return [{ metric: { pod: "api-0" }, value: [timestamp, "7"] }];
  if (query === "all_null_instant") return rows("pod", ["NaN", "NaN"]);
  return null;
}

function matrix(query: string, start: number, end: number, step: number) {
  if (query === "empty_metric") return [];
  if (query === "single_point_metric") {
    return [{ metric: { pod: "api-0" }, values: [[start, "9"]] }];
  }
  const count = Math.min(240, Math.floor((end - start) / step) + 1);
  const makeValues = (offset: number, allNull = false, gaps = false) =>
    Array.from({ length: count }, (_, index) => {
      if (gaps && index === 2) return null;
      const value = allNull || (gaps && index === 1) ? "NaN" : String(index + 1 + offset);
      return [start + index * step, value];
    }).filter((value): value is [number, string] => value !== null);
  if (query === "truncated_metric") {
    return Array.from({ length: 15 }, (_, index) => ({
      metric: { namespace: "prod", service: `service-${index + 1}` },
      values: makeValues(index),
    }));
  }
  return [
    { metric: { namespace: "prod", workload: "api", service: "api" }, values: makeValues(0, query === "all_null_metric", query === "gap_metric") },
    { metric: { namespace: "prod", workload: "web", service: "web" }, values: makeValues(2, query === "all_null_metric", query === "gap_metric") },
  ];
}

async function listen(server: http.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server has no port");
  return address.port;
}

export async function startMockServices() {
  const state: MockState = { openaiRequests: 0, anthropicRequests: 0, platformRequests: 0, ranges: [], instantQueries: [], metricRequests: 0 };
  let callSequence = 0;

  const llm = http.createServer(async (request, response) => {
    try {
      const input = await body(request) as {
        model?: string;
        messages?: Array<Record<string, unknown>>;
        tools?: Array<Record<string, any>>;
        stream?: boolean;
      };
      if (input.model !== "mock-model" || !input.messages) return json(response, 400, { error: "invalid mock model request" });
      const advertisedTools = new Set<string>();
      for (const tool of input.tools ?? []) {
        const name = tool?.function?.name ?? tool?.name;
        if (typeof name === "string") advertisedTools.add(name);
      }
      const isOpenAI = request.url === "/v1/chat/completions";
      const isAnthropic = request.url === "/v1/messages";
      if (!isOpenAI && !isAnthropic) return json(response, 404, { error: "not found" });
      if (isOpenAI && request.headers.authorization !== "Bearer mock-llm-key") return json(response, 401, { error: "unauthorized" });
      if (isAnthropic && request.headers["x-api-key"] !== "mock-llm-key") return json(response, 401, { error: "unauthorized" });
      if (isOpenAI) state.openaiRequests += 1;
      else state.anthropicRequests += 1;
      // 非流式请求来自 choice-resolve 识别路由，返回确定性的分类文本。
      if (input.stream !== true) {
        const classified = classifyChoiceAnswer(input.messages);
        if (isOpenAI) writeOpenAIJson(response, classified.status, classified.content);
        else writeAnthropicJson(response, classified.status, classified.content);
        return;
      }
      const user = latestUser(input.messages);
      const id = `call_mock_${++callSequence}`;
      const toolResult = user.hasToolResult ? lastToolResult(input.messages) : undefined;
      const followup = toolResult
        ? planAfterToolResult(toolResult.name, toolResult.result, userHistory(input.messages), advertisedTools, input.messages)
        : undefined;
      if (followup) {
        if (isOpenAI) writeOpenAITool(response, followup, id);
        else writeAnthropicTool(response, followup, id);
      } else if (user.hasToolResult) {
        if (isOpenAI) writeOpenAIText(response);
        else writeAnthropicText(response);
      } else {
        const tool = planTool(user.text, userHistory(input.messages));
        if (isOpenAI) writeOpenAITool(response, tool, id);
        else writeAnthropicTool(response, tool, id);
      }
    } catch {
      json(response, 400, { error: "invalid mock request" });
    }
  });

  const platform = http.createServer(async (request, response) => {
    const expected = `Basic ${Buffer.from("mock-ak:mock-sk").toString("base64")}`;
    if (request.headers.authorization !== expected) return json(response, 401, { error: "unauthorized" });
    state.platformRequests += 1;
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/cloud/clusters") {
      // MOCK_SINGLE_CLUSTER=true 时只暴露一个集群，用于验证单集群自动沿用路径。
      const items = process.env.MOCK_SINGLE_CLUSTER === "true" ? MOCK_CLUSTERS.slice(0, 1) : MOCK_CLUSTERS;
      return json(response, 200, { items });
    }
    if (url.pathname.endsWith("/label/__name__/values")) {
      state.metricRequests += 1;
      const names = ["rune_node_cpu_used_cores", "rune_node_cpu_total_cores", "http_requests_total", "up"];
      while (names.length < 2467) names.push(`mock_metric_${names.length}`);
      return json(response, 200, { status: "success", data: names });
    }
    if (url.pathname.endsWith("/query")) {
      const query = url.searchParams.get("query") ?? "";
      state.instantQueries.push(query);
      if (query === "scalar(1)") return json(response, 200, { status: "success", data: { resultType: "scalar", result: [1700000000, "42"] } });
      if (query.startsWith("count by (namespace) (count_over_time(")) {
        // find_service_namespaces 的发现查询：按 service 标签值返回确定的 namespace 证据。
        const service = /service="([^"]*)"/.exec(query)?.[1] ?? "";
        const rows = (entries: Array<[string, number]>) => entries.map(([namespace, series]) => ({
          metric: { namespace },
          value: [1700000000, String(series)],
        }));
        let result: ReturnType<typeof rows> = [];
        if (service === "api") result = rows([["prod", 3], ["staging", 2]]);
        else if (service === "web") result = rows([["prod", 4]]);
        else if (service === "wide") result = rows(Array.from({ length: 21 }, (_, index) => [`ns-${index + 1}`, index + 1] as [string, number]));
        // ghost 与未知 service 返回空向量，验证“找不到 namespace 时要求显式范围”。
        return json(response, 200, { status: "success", data: { resultType: "vector", result } });
      }
      const vector = instantVector(query);
      if (vector) return json(response, 200, { status: "success", data: { resultType: "vector", result: vector } });
      return json(response, 200, { status: "success", data: { resultType: "vector", result: [{ metric: { namespace: "prod", workload: "api", service: "api" }, value: [1700000000, "1"] }] } });
    }
    if (url.pathname.endsWith("/query_range")) {
      const promql = url.searchParams.get("query") ?? "";
      const start = Number(url.searchParams.get("start"));
      const end = Number(url.searchParams.get("end"));
      const stepText = url.searchParams.get("step") ?? "30s";
      const step = Number(stepText.replace(/s$/, ""));
      state.ranges.push({ promql, start, end, step: stepText });
      if (promql === "permission_metric") return json(response, 403, { error: "forbidden" });
      if (promql === "timeout_metric") {
        await new Promise((resolve) => setTimeout(resolve, 750));
        return json(response, 503, { error: "timeout" });
      }
      if (promql === "body_timeout_metric") {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"status":"success","data":');
        setTimeout(() => response.end('{"resultType":"matrix","result":[]}}'), 750);
        return;
      }
      return json(response, 200, { status: "success", data: { resultType: "matrix", result: matrix(promql, start, end, step) } });
    }
    return json(response, 404, { error: "not found" });
  });

  const llmPort = await listen(llm);
  const platformPort = await listen(platform);
  return {
    llmOrigin: `http://127.0.0.1:${llmPort}`,
    platformOrigin: `http://127.0.0.1:${platformPort}`,
    state,
    async close() {
      const closeServer = (server: http.Server) => new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
      await Promise.all([closeServer(llm), closeServer(platform)]);
    },
  };
}
