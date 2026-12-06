import http from "node:http";
import { once } from "node:events";

export const CPU_PROMQL = "100 * sum(rune_node_cpu_used_cores) / sum(rune_node_cpu_total_cores)";

interface PlannedTool {
  name: string;
  arguments: Record<string, unknown>;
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
      const input = await body(request) as { model?: string; messages?: Array<Record<string, unknown>> };
      if (input.model !== "mock-model" || !input.messages) return json(response, 400, { error: "invalid mock model request" });
      const isOpenAI = request.url === "/v1/chat/completions";
      const isAnthropic = request.url === "/v1/messages";
      if (!isOpenAI && !isAnthropic) return json(response, 404, { error: "not found" });
      if (isOpenAI && request.headers.authorization !== "Bearer mock-llm-key") return json(response, 401, { error: "unauthorized" });
      if (isAnthropic && request.headers["x-api-key"] !== "mock-llm-key") return json(response, 401, { error: "unauthorized" });
      if (isOpenAI) state.openaiRequests += 1;
      else state.anthropicRequests += 1;
      const user = latestUser(input.messages);
      const id = `call_mock_${++callSequence}`;
      if (user.hasToolResult) {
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
