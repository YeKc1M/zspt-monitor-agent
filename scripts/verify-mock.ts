import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentRunner } from "@copilotkit/runtime/v2";
import { getSessionStore, inspectConfig, type ApiProtocol } from "../lib/config";
import { buildChartRows, MAX_CHART_ROWS } from "../lib/chart-data";
import type { RangeToolResult } from "../lib/monitoring-types";
import { resolveCluster } from "../lib/monitoring-tools";
import type { PlatformClient } from "../lib/prometheus-client";
import { createSessionBackend, SQLITE_DB_PATH } from "../lib/session-store";
import { CPU_PROMQL, startMockServices } from "./mock-services";
import { freePort, resolveSessionStoreEnv, startMockNext, stopProcess } from "./mock-runtime";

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

function parseSseEvents(text: string): AguiEvent[] {
  const events: AguiEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    events.push(JSON.parse(data) as AguiEvent);
  }
  return events;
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
  const events = parseSseEvents(await response.text());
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

async function clusterResolutionChecks() {
  const singleClient = { listClusters: async () => [{ id: "only-cluster", name: "唯一集群" }] } as PlatformClient;
  const single = await resolveCluster(singleClient, undefined);
  assert(single.ready && single.cluster.id === "only-cluster", "只有一个可访问集群且未指定目标时必须自动沿用");

  const multiClient = {
    listClusters: async () => [
      { id: "ji-di-ji-qun", name: "基地集群" },
      { id: "dian-xin-ji-qun", name: "四川电信集群" },
    ],
  } as PlatformClient;
  const pending = await resolveCluster(multiClient, undefined);
  assert(!pending.ready && pending.result.status === "selection_required", "多集群未指定时必须返回 selection_required");
  assert.equal(pending.result.clusters.length, 2);
  const picked = await resolveCluster(multiClient, "dian-xin-ji-qun");
  assert(picked.ready && picked.cluster.id === "dian-xin-ji-qun", "可访问列表中的 ID 必须直接确认");
  await assert.rejects(() => resolveCluster(multiClient, "not-accessible"), /不在当前账号的可访问列表/, "服务端必须保留可访问 ID 校验");
}

function sessionStoreConfigChecks() {
  const baseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    access_key: "mock-ak", secret_key: "mock-sk", api: "openai",
    llm_host: "http://127.0.0.1/v1", llm_apikey: "mock-key", llm_model: "mock-model",
  };
  const defaulted = inspectConfig({ ...baseEnv });
  assert.equal(defaulted.sessionStore, "in_memory", "SESSION_STORE 缺省必须为 in_memory");
  assert.equal(defaulted.ready, true);
  const blank = inspectConfig({ ...baseEnv, SESSION_STORE: "   " });
  assert.equal(blank.sessionStore, "in_memory", "空白 SESSION_STORE 视为缺省");
  const sqlite = inspectConfig({ ...baseEnv, SESSION_STORE: " SQLite " });
  assert.equal(sqlite.sessionStore, "sqlite", "SESSION_STORE 应 trim 并忽略大小写");
  assert.equal(sqlite.ready, true);
  const upperMemory = inspectConfig({ ...baseEnv, SESSION_STORE: "IN_MEMORY" });
  assert.equal(upperMemory.sessionStore, "in_memory");
  const invalid = inspectConfig({ ...baseEnv, SESSION_STORE: "postgres" });
  assert.equal(invalid.ready, false, "非法 SESSION_STORE 必须让配置不就绪");
  assert(invalid.issues.some((issue) => issue.includes("SESSION_STORE")), "非法 SESSION_STORE 必须给出中文配置问题");
  assert.equal(invalid.sessionStore, "in_memory", "非法值解析回退为内存");
  assert.equal(getSessionStore({ ...baseEnv }), "in_memory");
  assert.equal(getSessionStore({ ...baseEnv, SESSION_STORE: "sqlite" }), "sqlite");
}

function mockLauncherEnvChecks() {
  assert.equal(resolveSessionStoreEnv({ sessionStore: "sqlite" }, {}), "sqlite", "显式 sqlite 选项必须生效");
  assert.equal(resolveSessionStoreEnv({ sessionStore: "in_memory" }, { SESSION_STORE: "sqlite" }), "in_memory", "显式选项必须优先于外层环境");
  assert.equal(resolveSessionStoreEnv({ sessionStore: "sqlite" }, { SESSION_STORE: "in_memory" }), "sqlite", "显式 sqlite 不得被外层环境覆盖（历史回归）");
  assert.equal(resolveSessionStoreEnv({}, { SESSION_STORE: "sqlite" }), "sqlite", "必须继承调用进程的 SESSION_STORE（npm run mock 场景）");
  assert.equal(resolveSessionStoreEnv({}, { SESSION_STORE: " sqlite " }), "sqlite", "继承值应 trim");
  assert.equal(resolveSessionStoreEnv({}, {}), "in_memory", "无选项无环境时缺省 in_memory");
  assert.equal(resolveSessionStoreEnv({}, { SESSION_STORE: "   " }), "in_memory", "空白环境变量视为缺省");
}

type RunnerAgent = Parameters<AgentRunner["run"]>[0]["agent"];

function stubAgent(reply: string): RunnerAgent {
  return {
    async runAgent(
      input: { threadId: string; runId: string },
      subscriber: { onEvent: (params: { event: unknown }) => void },
    ) {
      const emit = (event: Record<string, unknown>) => subscriber.onEvent({ event });
      const messageId = `msg-${input.runId}`;
      const toolCallId = `tool-${input.runId}`;
      emit({ type: "RUN_STARTED", threadId: input.threadId, runId: input.runId });
      emit({ type: "TEXT_MESSAGE_START", messageId, role: "assistant" });
      emit({ type: "TEXT_MESSAGE_CONTENT", messageId, delta: reply });
      emit({ type: "TEXT_MESSAGE_END", messageId });
      emit({ type: "TOOL_CALL_START", toolCallId, toolCallName: "query_range" });
      emit({ type: "TOOL_CALL_ARGS", toolCallId, delta: "{}" });
      emit({ type: "TOOL_CALL_END", toolCallId });
      emit({ type: "TOOL_CALL_RESULT", messageId: `${messageId}-tool`, toolCallId, content: "{\"ok\":true}" });
      emit({ type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId });
    },
  } as unknown as RunnerAgent;
}

async function runStoredThread(runner: AgentRunner, agent: RunnerAgent, threadId: string, userText: string) {
  const request = {
    threadId,
    agent,
    input: {
      threadId,
      runId: randomUUID(),
      state: {},
      messages: [{ id: randomUUID(), role: "user", content: userText }],
      tools: [],
      context: [],
      forwardedProps: {},
    },
  } as unknown as Parameters<AgentRunner["run"]>[0];
  await new Promise<void>((resolve, reject) => {
    try {
      runner.run(request).subscribe({ complete: resolve, error: reject });
    } catch (error) {
      reject(error);
    }
  });
}

function collectConnectEvents(runner: AgentRunner, threadId: string) {
  return new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
    const events: Array<Record<string, unknown>> = [];
    try {
      runner.connect({ threadId }).subscribe({
        next: (event) => events.push(event as unknown as Record<string, unknown>),
        error: reject,
        complete: () => resolve(events),
      });
    } catch (error) {
      reject(error);
    }
  });
}

async function sqlitePersistenceChecks() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "copilotkit-sqlite-test-"));
  // 多一级不存在的目录，验证 backend 会自动创建父目录。
  const dbPath = path.join(dir, "nested", "threads.db");
  const threadA = randomUUID();
  const threadB = randomUUID();
  const threadC = randomUUID();
  const longTitle = `请分析 ${"超长标题".repeat(20)}`;
  const expectedLongTitle = `${longTitle.replace(/\s+/g, " ").trim().slice(0, 40)}…`;
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const first = createSessionBackend({ store: "sqlite", dbPath });
    assert.equal(first.store, "sqlite");
    assert.equal(first.listSessions().length, 0, "新建数据库不应有会话");
    await runStoredThread(first.runner, stubAgent("会话A回复"), threadA, "第一个会话的标题");
    await pause(20);
    await runStoredThread(first.runner, stubAgent("会话B回复"), threadB, longTitle);
    await pause(20);
    await runStoredThread(first.runner, stubAgent("会话C回复"), threadC, "");
    first.close();

    // 模拟服务重启：关闭后重建 Runner，会话摘要与消息必须仍在。
    const reopened = createSessionBackend({ store: "sqlite", dbPath });
    try {
      const sessions = reopened.listSessions();
      assert.equal(sessions.length, 3, "重启后会话必须全部保留");
      assert.deepEqual(sessions.map((session) => session.id), [threadC, threadB, threadA], "会话应按最近活动倒序");
      assert.equal(sessions[0].title, "新会话", "没有用户文本时必须回退默认标题");
      assert.equal(sessions[1].title, expectedLongTitle, "超长标题必须按 40 字截断");
      assert.equal(sessions[2].title, "第一个会话的标题");
      for (const session of sessions) {
        assert(!Number.isNaN(Date.parse(session.createdAt)), "createdAt 必须是有效时间");
        assert(!Number.isNaN(Date.parse(session.updatedAt)), "updatedAt 必须是有效时间");
      }

      const events = await collectConnectEvents(reopened.runner, threadA);
      assert(events.some((event) => event.type === "TEXT_MESSAGE_CONTENT" && event.delta === "会话A回复"), "重启后 connect 必须回放历史消息");
      const toolResult = events.find((event) => event.type === "TOOL_CALL_RESULT");
      assert.equal(toolResult?.content, "{\"ok\":true}", "重启后 connect 必须回放历史工具结果");
    } finally {
      reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function inheritedSqliteLauncherChecks(services: Awaited<ReturnType<typeof startMockServices>>) {
  const existedBefore = existsSync(SQLITE_DB_PATH);
  const previous = process.env.SESSION_STORE;
  process.env.SESSION_STORE = "sqlite";
  let child: Awaited<ReturnType<typeof startMockNext>>["child"] | undefined;
  try {
    const port = await freePort();
    // 不传 options，复现 `SESSION_STORE=sqlite npm run mock` 的真实启动路径。
    const app = await startMockNext("openai", port, services);
    child = app.child;
    const response = await fetch(`${app.origin}/api/sessions`, { signal: AbortSignal.timeout(15_000) });
    assert.equal(response.status, 200, "/api/sessions must return HTTP 200");
    const body = await response.json() as { store: string };
    assert.equal(body.store, "sqlite", "外层 SESSION_STORE=sqlite 必须传到 mock Next（回归：启动器曾写死 in_memory）");
    await stopProcess(child);
    child = undefined;
  } finally {
    if (child) await stopProcess(child);
    if (previous === undefined) delete process.env.SESSION_STORE;
    else process.env.SESSION_STORE = previous;
    if (!existedBefore) {
      // 只清理本次测试创建的数据库，不碰用户已有的开发数据库。
      for (const suffix of ["", "-journal", "-wal", "-shm"]) {
        await rm(`${SQLITE_DB_PATH}${suffix}`, { force: true });
      }
    }
  }
}

const services = await startMockServices();
let child: Awaited<ReturnType<typeof startMockNext>>["child"] | undefined;

try {
  chartChecks();
  await clusterResolutionChecks();
  sessionStoreConfigChecks();
  mockLauncherEnvChecks();
  for (const protocol of ["openai", "anthropic"] as ApiProtocol[]) {
    const port = await freePort();
    // 显式固定 in_memory：verify-mock 的默认断言不随外层 SESSION_STORE 变化。
    const app = await startMockNext(protocol, port, services, { sessionStore: "in_memory" });
    child = app.child;
    const beforeRanges = services.state.ranges.length;

    const cpuThread = randomUUID();
    const cpu = await runChat(app.origin, cpuThread, [userMessage("请查询 ji-di-ji-qun 最近 5 分钟的 CPU 使用率")]);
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

    // 集群选择卡片：查询回退触发 selection_required，选择前不得有任何数据/指标请求。
    const clickThread = randomUUID();
    const clickFirst = userMessage("模拟：未选集群趋势");
    const metricRequestsBeforeSelection = services.state.metricRequests;
    const rangesBeforeSelection = services.state.ranges.length;
    const instantBeforeSelection = services.state.instantQueries.length;
    const clickSelection = await runChat(app.origin, clickThread, [clickFirst]);
    assert.equal(clickSelection.results[0].status, "selection_required");
    assert.equal(clickSelection.results[0].clusters.length, 2);
    assert.equal(services.state.metricRequests, metricRequestsBeforeSelection, "确认集群前不得请求指标列表");
    assert.equal(services.state.ranges.length, rangesBeforeSelection, "确认集群前不得发起区间查询");
    assert.equal(services.state.instantQueries.length, instantBeforeSelection, "确认集群前不得发起即时查询");

    // 点击第二张卡片按钮提交精确文案，必须恢复原始查询意图与时间范围并落到第二集群。
    const clickRun = await runChat(app.origin, clickThread, [
      clickFirst,
      { id: randomUUID(), role: "assistant", content: "请选择集群。" },
      userMessage("选择集群 ID：dian-xin-ji-qun"),
    ]);
    assert.equal(clickRun.results[0].ok, true);
    assert.equal(clickRun.results[0].cluster.id, "dian-xin-ji-qun", "点击第二集群按钮必须使用 dian-xin-ji-qun");
    assert.equal(clickRun.results[0].promql, "up", "点击后必须恢复原始查询意图");
    const clickRange = services.state.ranges.at(-1)!;
    assert(Math.abs(clickRange.end - clickRange.start - 300) < 0.00001, "点击后必须保留原始时间范围");

    // 手输集群名称选择另一个集群，同样恢复原始查询。
    const typedThread = randomUUID();
    const typedFirst = userMessage("模拟：未选集群趋势");
    const typedSelection = await runChat(app.origin, typedThread, [typedFirst]);
    assert.equal(typedSelection.results[0].status, "selection_required");
    const typedRun = await runChat(app.origin, typedThread, [
      typedFirst,
      { id: randomUUID(), role: "assistant", content: "请选择集群。" },
      userMessage("基地集群"),
    ]);
    assert.equal(typedRun.results[0].ok, true);
    assert.equal(typedRun.results[0].cluster.id, "ji-di-ji-qun", "手输名称必须解析为对应集群 ID");
    assert.equal(typedRun.results[0].promql, "up", "手输名称后必须恢复原始查询意图");

    // list_clusters requestSelection=true 的实际工具路径，选择后恢复原始查询。
    const requestThread = randomUUID();
    const requestFirst = userMessage("模拟：请求选择集群");
    const requestMetricsBefore = services.state.metricRequests;
    const requestSelection = await runChat(app.origin, requestThread, [requestFirst]);
    assert.equal(requestSelection.results[0].status, "selection_required");
    assert.equal(requestSelection.results[0].clusters.length, 2);
    assert.equal(services.state.metricRequests, requestMetricsBefore, "requestSelection 路径不得请求指标");
    const requestResume = await runChat(app.origin, requestThread, [
      requestFirst,
      { id: randomUUID(), role: "assistant", content: "请选择集群。" },
      userMessage("选择集群 ID：dian-xin-ji-qun"),
    ]);
    assert.equal(requestResume.results[0].cluster.id, "dian-xin-ji-qun");
    assert.equal(requestResume.results[0].promql, "up");

    // 普通列举保持被动：即使多个集群也不触发 selection_required。
    const passiveList = await runChat(app.origin, randomUUID(), [userMessage("模拟：列出集群")]);
    assert.equal(passiveList.results[0].ok, true);
    assert.equal(passiveList.results[0].status, "ok", "普通列举不得触发 selection_required");
    assert.equal(passiveList.results[0].clusters.length, 2);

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

    assert.equal(services.state.ranges.length - beforeRanges, 14);
    assert(protocol === "openai" ? services.state.openaiRequests > 0 : services.state.anthropicRequests > 0);

    const sessionsResponse = await fetch(`${app.origin}/api/sessions`, { signal: AbortSignal.timeout(15_000) });
    assert.equal(sessionsResponse.status, 200, "/api/sessions must return HTTP 200");
    assert.equal(sessionsResponse.headers.get("cache-control"), "no-store", "/api/sessions must not be cached");
    const sessionsPayload = await sessionsResponse.json() as {
      store: string;
      sessions: Array<{ id: string; title: string; createdAt: string; updatedAt: string }>;
    };
    assert.equal(sessionsPayload.store, "in_memory", "mock 默认必须使用内存会话存储");
    assert(sessionsPayload.sessions.length >= 2, "运行过的会话必须出现在列表中");
    const sortedIds = [...sessionsPayload.sessions]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map((session) => session.id);
    assert.deepEqual(sessionsPayload.sessions.map((session) => session.id), sortedIds, "会话列表必须按最近活动倒序");
    for (const session of sessionsPayload.sessions) {
      assert(session.id && session.title, "每个会话必须有 id 和标题");
      assert(!Number.isNaN(Date.parse(session.createdAt)), "createdAt 必须是有效时间");
      assert(!Number.isNaN(Date.parse(session.updatedAt)), "updatedAt 必须是有效时间");
    }
    const cpuSession = sessionsPayload.sessions.find((session) => session.id === cpuThread);
    assert.equal(cpuSession?.title, "请查询 ji-di-ji-qun 最近 5 分钟的 CPU 使用率", "标题必须来自首条用户消息");
    const selectionSessions = sessionsPayload.sessions.filter((session) => session.id === selectionThread);
    assert.equal(selectionSessions.length, 1, "同一会话多轮运行只能出现一次");
    assert.equal(selectionSessions[0].title, "模拟：未选集群趋势");

    const connectResponse = await fetch(`${app.origin}/api/copilotkit/agent/k8s-monitor/connect`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({
        threadId: selectionThread,
        runId: randomUUID(),
        state: {},
        messages: [],
        tools: [],
        context: [],
        forwardedProps: {},
      }),
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(connectResponse.status, 200, "connect must return HTTP 200");
    const connectEvents = parseSseEvents(await connectResponse.text());
    assert(!connectEvents.some((event) => event.type === "RUN_ERROR"), "connect replay must not emit RUN_ERROR");
    assert(connectEvents.some((event) => event.type === "TOOL_CALL_RESULT"), "connect must replay historic tool results");
    assert(connectEvents.some((event) => event.type === "TEXT_MESSAGE_CONTENT"), "connect must replay historic messages");

    await stopProcess(child);
    child = undefined;
    console.log(`${protocol}: 34 个端到端场景（含集群选择卡片点击/手输/requestSelection/被动列举）、会话列表与 connect 回放通过`);
  }
  await sqlitePersistenceChecks();
  console.log("SQLite 会话持久化：临时库创建、重启重建、倒序列表、标题截断与 connect 回放通过");
  await inheritedSqliteLauncherChecks(services);
  console.log("启动器回归：SESSION_STORE=sqlite 经环境继承到 mock Next，/api/sessions 返回 sqlite");
  console.log("line/bar/pie/number 选择、图形回退、溢出与全部数值边界检查通过");
} finally {
  if (child) await stopProcess(child);
  await services.close();
}
