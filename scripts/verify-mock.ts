import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { inspectConfig, type ApiProtocol } from "../lib/config";
import { buildChartRows, MAX_CHART_ROWS } from "../lib/chart-data";
import type { RangeToolResult } from "../lib/monitoring-types";
import { CPU_PROMQL, startMockServices } from "./mock-services";
import { freePort, startMockNext, stopProcess } from "./mock-runtime";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
}

interface AguiEvent {
  type: string;
  content?: string;
  delta?: string;
  [key: string]: unknown;
}

async function runChat(origin: string, threadId: string, messages: ChatMessage[]) {
  const response = await fetch(`${origin}/api/copilotkit/agent/k8s-monitor/run`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({
      threadId,
      runId: randomUUID(),
      state: {},
      messages,
      tools: [],
      context: [],
      forwardedProps: {},
    }),
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200, "runtime run must return HTTP 200");
  const text = await response.text();
  const events: AguiEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    events.push(JSON.parse(data) as AguiEvent);
  }
  assert(!events.some((event) => event.type === "RUN_ERROR"), "agent run must not emit RUN_ERROR");
  assert(events.some((event) => event.type === "RUN_FINISHED"), "agent run must finish");
  assert(events.some((event) => event.type === "TEXT_MESSAGE_CONTENT"), "tool result must have a following model answer");
  const results = events.filter((event) => event.type === "TOOL_CALL_RESULT").map((event) => JSON.parse(event.content ?? "{}"));
  return { events, results };
}

function userMessage(content: string): ChatMessage {
  return { id: randomUUID(), role: "user", content };
}

function chartChecks() {
  const start = Date.parse("2026-01-01T00:00:00Z") / 1000;
  const base: RangeToolResult = {
    ok: true,
    status: "ok",
    cluster: { id: "mock", name: "模拟" },
    promql: "up",
    range: { start: "2026-01-01T00:00:00Z", end: "2026-01-01T00:05:00Z" },
    step: "60s",
    stepSeconds: 60,
    unit: "状态",
    series: [{ labels: {}, points: [{ timestamp: start + 120, value: 1 }, { timestamp: start + 180, value: null }] }],
    truncated: false,
    visualization: { type: "line", intent: "trend" },
  };
  const chart = buildChartRows(base);
  assert.equal(chart.rows.length, 6, "range chart should use the full step grid");
  assert(chart.rows[0].series_0 === null && chart.rows[1].series_0 === null, "globally missing timestamps must remain gaps");
  assert.equal(chart.rows[2].series_0, 1);
  assert.equal(chart.rows[3].series_0, null);
  const dense = buildChartRows({
    ...base,
    range: { start: base.range.start, end: "2026-01-02T00:00:00Z" },
    series: [{ labels: {}, points: Array.from({ length: 300 }, (_, index) => ({ timestamp: start + index * 60, value: index })) }],
  });
  assert.equal(dense.rows.length, MAX_CHART_ROWS, "chart rows must be capped");
  assert.equal(dense.truncated, true);

  const missingModel = inspectConfig({
    NODE_ENV: "test",
    access_key: "mock-ak", secret_key: "mock-sk", api: "openai", llm_host: "http://127.0.0.1/v1", llm_apikey: "mock-key",
  });
  assert.deepEqual(missingModel.missing, ["llm_model"], "llm_model must be required");
}

const services = await startMockServices();
let child: Awaited<ReturnType<typeof startMockNext>>["child"] | undefined;

try {
  chartChecks();
  for (const protocol of ["openai", "anthropic"] as ApiProtocol[]) {
    const port = await freePort();
    const app = await startMockNext(protocol, port, services);
    child = app.child;
    const beforeRanges = services.state.ranges.length;

    const cpu = await runChat(app.origin, randomUUID(), [userMessage("请查询 ji-di-ji-qun 最近 5 分钟的 CPU 使用率")]);
    assert.equal(cpu.results[0].ok, true);
    assert.equal(cpu.results[0].promql, CPU_PROMQL);
    assert.equal(cpu.results[0].series.length, 2);
    assert.equal(cpu.results[0].visualization.type, "line");
    const cpuRequest = services.state.ranges.at(-1)!;
    assert.equal(cpuRequest.promql, CPU_PROMQL);
    assert(Math.abs(cpuRequest.end - cpuRequest.start - 300) < 0.00001, "lookbackSeconds must use server now");

    const selectionThread = randomUUID();
    const firstMessage = userMessage("模拟：未选集群趋势");
    const selection = await runChat(app.origin, selectionThread, [firstMessage]);
    assert.equal(selection.results[0].status, "selection_required");
    assert.equal(selection.results[0].clusters.length, 2);
    const followupMessage = userMessage("模拟：继续已选集群");
    const followup = await runChat(app.origin, selectionThread, [
      firstMessage,
      { id: randomUUID(), role: "assistant", content: "请选择集群。" },
      followupMessage,
    ]);
    assert.equal(followup.results[0].ok, true);
    assert.equal(followup.results[0].cluster.id, "ji-di-ji-qun");
    assert.equal(followup.results[0].promql, "up");

    const metrics = await runChat(app.origin, randomUUID(), [userMessage("模拟：查找 cpu 指标")]);
    assert(metrics.results[0].metrics.includes("rune_node_cpu_used_cores"), "array metric response must be parsed");
    assert.equal(metrics.results[0].matchedCount >= 2, true);

    const scalar = await runChat(app.origin, randomUUID(), [userMessage("模拟：scalar")]);
    assert.equal(scalar.results[0].samples[0].point.value, 42, "scalar tuple must be parsed as one sample");

    const empty = await runChat(app.origin, randomUUID(), [userMessage("模拟：空结果")]);
    assert.equal(empty.results[0].series.length, 0);
    assert.match(empty.results[0].message, /没有数据/);

    const permission = await runChat(app.origin, randomUUID(), [userMessage("模拟：权限错误")]);
    assert.equal(permission.results[0].ok, false);
    assert.equal(permission.results[0].code, "PERMISSION");
    assert(!JSON.stringify(permission.results).includes("mock-sk"), "errors must not expose credentials");

    const timeout = await runChat(app.origin, randomUUID(), [userMessage("模拟：超时")]);
    assert.equal(timeout.results[0].code, "TIMEOUT");
    const bodyTimeout = await runChat(app.origin, randomUUID(), [userMessage("模拟：响应体超时")]);
    assert.equal(bodyTimeout.results[0].code, "TIMEOUT");

    const invalid = await runChat(app.origin, randomUUID(), [userMessage("模拟：非法集群")]);
    assert.equal(invalid.results[0].code, "CLUSTER_NOT_FOUND");

    const mutuallyExclusive = await runChat(app.origin, randomUUID(), [userMessage("模拟：互斥时间")]);
    assert.equal(mutuallyExclusive.results[0].code, "INVALID_TIME");

    const gaps = await runChat(app.origin, randomUUID(), [userMessage("模拟：断点")]);
    assert(gaps.results[0].series.some((series: RangeToolResult["series"][number]) => series.points.some((point) => point.value === null)));
    assert(gaps.results[0].series.some((series: RangeToolResult["series"][number]) => series.points.length < 61), "missing samples must not be zero-filled");

    const allNull = await runChat(app.origin, randomUUID(), [userMessage("模拟：全空样本")]);
    assert(allNull.results[0].series.every((series: RangeToolResult["series"][number]) => series.points.every((point) => point.value === null)));

    const truncated = await runChat(app.origin, randomUUID(), [userMessage("模拟：截断")]);
    assert.equal(truncated.results[0].series.length, 12);
    assert.equal(truncated.results[0].truncated, true);
    assert.match(truncated.results[0].message, /截断/);

    const visualCases = [
      { prompt: "模拟：服务平均请求速率", type: "bar", values: [2, 4, 6], reason: undefined, statistic: /过去 1 小时/ },
      { prompt: "模拟：组成饼图", type: "pie", values: [1, 3, 6], reason: undefined, statistic: /完整集群/ },
      { prompt: "模拟：显式组成饼图", type: "pie", values: [1, 3, 6], reason: undefined, statistic: /完整集群/ },
      { prompt: "模拟：错误率饼图", type: "bar", values: [0.5, 1.5, 3], reason: /独立错误率/, statistic: /5xx/ },
      { prompt: "模拟：零总量组成", type: "bar", values: [0, 0], reason: /总量大于零/, statistic: undefined },
      { prompt: "模拟：负值组成", type: "bar", values: [-1, 2, 3], reason: /负值/, statistic: undefined },
      { prompt: "模拟：溢出组成", type: "bar", values: [1e308, 1e308], reason: /溢出/, statistic: undefined },
      { prompt: "模拟：截断组成", type: "bar", values: Array.from({ length: 20 }, (_, index) => index + 1), reason: /截断/, statistic: undefined },
      { prompt: "模拟：缺失组成", type: "bar", values: [1, null, 3], reason: /缺失/, statistic: undefined },
      { prompt: "模拟：单值图表", type: "number", values: [7], reason: undefined, statistic: undefined },
      { prompt: "模拟：无有效即时图", type: "empty", values: [null, null], reason: /没有/, statistic: undefined },
      { prompt: "模拟：即时折线回退", type: "bar", values: [2, 4, 6], reason: /不是时间趋势/, statistic: /过去 1 小时/ },
    ];
    for (const testCase of visualCases) {
      const visual = await runChat(app.origin, randomUUID(), [userMessage(testCase.prompt)]);
      const result = visual.results[0];
      assert.equal(result.visualization.type, testCase.type, `${testCase.prompt} chart type`);
      assert.deepEqual(result.samples.map((sample: { point: { value: number | null } }) => sample.point.value), testCase.values, `${testCase.prompt} raw values`);
      if (testCase.reason) assert.match(result.visualization.reason, testCase.reason, `${testCase.prompt} fallback reason`);
      else assert.equal(result.visualization.reason, undefined, `${testCase.prompt} should not fallback`);
      if (testCase.statistic) assert.match(result.visualization.statistic, testCase.statistic);
    }

    const rangePie = await runChat(app.origin, randomUUID(), [userMessage("模拟：趋势饼图回退")]);
    assert.equal(rangePie.results[0].visualization.type, "line");
    assert.match(rangePie.results[0].visualization.reason, /时间序列/);
    const singleRange = await runChat(app.origin, randomUUID(), [userMessage("模拟：单点趋势")]);
    assert.equal(singleRange.results[0].visualization.type, "number");
    assert.equal(singleRange.results[0].series[0].points[0].value, 9);

    assert.equal(services.state.ranges.length - beforeRanges, 11);
    assert(protocol === "openai" ? services.state.openaiRequests > 0 : services.state.anthropicRequests > 0);
    await stopProcess(child);
    child = undefined;
    console.log(`${protocol}: 27 个端到端场景及后续模型回答通过`);
  }
  console.log("line/bar/pie/number 选择、图形回退、溢出与全部数值边界检查通过");
} finally {
  if (child) await stopProcess(child);
  await services.close();
}
