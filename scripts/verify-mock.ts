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
  role: "user" | "assistant" | "tool";
  content: string;
  toolCalls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  toolCallId?: string;
}

interface AguiEvent {
  type: string;
  content?: string;
  delta?: string;
  [key: string]: unknown;
}

const REQUEST_CHOICE_TOOL_SCHEMA = {
  name: "request_choice",
  description: "向用户展示单选卡片；choiceId 必须原样来自服务端工具结果",
  parameters: {
    type: "object",
    properties: { choiceId: { type: "string" } },
    required: ["choiceId"],
  },
};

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

async function runChat(
  origin: string,
  threadId: string,
  messages: ChatMessage[],
  options: { expectText?: boolean; tools?: unknown[] } = {},
) {
  const { expectText = true, tools = [] } = options;
  const response = await fetch(`${origin}/api/copilotkit/agent/k8s-monitor/run`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({
      threadId,
      runId: randomUUID(),
      state: {},
      messages,
      tools,
      context: [],
      forwardedProps: {},
    }),
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200, "runtime run must return HTTP 200");
  const events = parseSseEvents(await response.text());
  assert(!events.some((event) => event.type === "RUN_ERROR"), "agent run must not emit RUN_ERROR");
  assert(events.some((event) => event.type === "RUN_FINISHED"), "agent run must finish");
  if (expectText) {
    assert(events.some((event) => event.type === "TEXT_MESSAGE_CONTENT"), "tool result must have a following model answer");
  }
  const results = events.filter((event) => event.type === "TOOL_CALL_RESULT").map((event) => JSON.parse(event.content ?? "{}"));
  return { events, results };
}

function userMessage(content: string): ChatMessage {
  return { id: randomUUID(), role: "user", content };
}

function assistantToolCall(id: string, name: string, args: string): ChatMessage {
  return {
    id: randomUUID(),
    role: "assistant",
    content: "",
    toolCalls: [{ id, type: "function", function: { name, arguments: args } }],
  };
}

function toolResultMessage(toolCallId: string, content: unknown): ChatMessage {
  return { id: randomUUID(), role: "tool", content: JSON.stringify(content), toolCallId };
}

/** 从一次运行的事件流还原工具调用（名称 + 拼接后的参数 JSON）与工具结果。 */
function toolCallsFromEvents(events: AguiEvent[]): Map<string, { name: string; args: string }> {
  const calls = new Map<string, { name: string; args: string }>();
  for (const event of events) {
    if (event.type === "TOOL_CALL_START" && typeof event.toolCallId === "string") {
      calls.set(event.toolCallId, { name: String(event.toolCallName ?? ""), args: "" });
    }
    if (event.type === "TOOL_CALL_ARGS" && typeof event.toolCallId === "string") {
      const call = calls.get(event.toolCallId);
      if (call) call.args += event.delta ?? "";
    }
  }
  return calls;
}

function toolResultsFromEvents(events: AguiEvent[]): Map<string, unknown> {
  const results = new Map<string, unknown>();
  for (const event of events) {
    if (event.type === "TOOL_CALL_RESULT" && typeof event.toolCallId === "string") {
      results.set(event.toolCallId, JSON.parse(event.content ?? "{}"));
    }
  }
  return results;
}

/**
 * 用第一次运行的事件流重建 AG-UI 消息历史（含未应答的 request_choice 调用），
 * 再追加给定的应答结果，模拟前端 respond 后的续跑输入。
 */
function resumeMessages(
  firstUser: ChatMessage,
  events: AguiEvent[],
  answer: unknown,
): { messages: ChatMessage[]; hitlToolCallId: string; choiceId: string } {
  const calls = toolCallsFromEvents(events);
  const results = toolResultsFromEvents(events);
  const messages: ChatMessage[] = [firstUser];
  let hitlToolCallId = "";
  let choiceId = "";
  for (const [toolCallId, call] of calls) {
    messages.push(assistantToolCall(toolCallId, call.name, call.args));
    if (call.name === "request_choice") {
      hitlToolCallId = toolCallId;
      choiceId = String((JSON.parse(call.args) as { choiceId?: string }).choiceId ?? "");
      messages.push(toolResultMessage(toolCallId, answer));
    } else if (results.has(toolCallId)) {
      messages.push(toolResultMessage(toolCallId, results.get(toolCallId)));
    }
  }
  assert(hitlToolCallId, "first run must contain a request_choice tool call");
  return { messages, hitlToolCallId, choiceId };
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
  assert(pending.result.choiceId.startsWith("choice-"), "信封必须带服务端生成的 choiceId");
  assert.equal(pending.result.prompt, pending.result.message, "信封 prompt 与旧版 message 必须一致");
  assert.deepEqual(pending.result.options, [
    { id: "ji-di-ji-qun", label: "基地集群" },
    { id: "dian-xin-ji-qun", label: "四川电信集群" },
  ], "信封 options 必须来自可访问集群");
  assert.equal(pending.result.clusters?.length, 2, "旧版 clusters 读取必须保留");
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
    const selection = await runChat(app.origin, selectionThread, [firstMessage], { expectText: false });
    assert.equal(selection.results[0].status, "selection_required");
    assert.equal(selection.results[0].clusters.length, 2);
    assert(selection.results[0].choiceId.startsWith("choice-"), "多集群未指定时必须返回带 choiceId 的信封");
    const followupMessage = userMessage("模拟：继续已选集群");
    const followup = await runChat(app.origin, selectionThread, [
      firstMessage,
      { id: randomUUID(), role: "assistant", content: "请选择集群。" },
      followupMessage,
    ]);
    assert.equal(followup.results[0].ok, true);
    assert.equal(followup.results[0].cluster.id, "ji-di-ji-qun");
    assert.equal(followup.results[0].promql, "up");

    // 集群选择信封：查询回退触发 selection_required，选择前不得有任何数据/指标请求。
    const clickThread = randomUUID();
    const clickFirst = userMessage("模拟：未选集群趋势");
    const metricRequestsBeforeSelection = services.state.metricRequests;
    const rangesBeforeSelection = services.state.ranges.length;
    const instantBeforeSelection = services.state.instantQueries.length;
    const clickSelection = await runChat(app.origin, clickThread, [clickFirst], { expectText: false });
    assert.equal(clickSelection.results[0].status, "selection_required");
    assert.equal(clickSelection.results[0].clusters.length, 2);
    assert.equal(services.state.metricRequests, metricRequestsBeforeSelection, "确认集群前不得请求指标列表");
    assert.equal(services.state.ranges.length, rangesBeforeSelection, "确认集群前不得发起区间查询");
    assert.equal(services.state.instantQueries.length, instantBeforeSelection, "确认集群前不得发起即时查询");

    // 用户在新消息中直接给出集群 ID（无待处理选择时），必须恢复原始查询意图与时间范围并落到第二集群。
    const clickRun = await runChat(app.origin, clickThread, [
      clickFirst,
      { id: randomUUID(), role: "assistant", content: "请选择集群。" },
      userMessage("选择集群 ID：dian-xin-ji-qun"),
    ]);
    assert.equal(clickRun.results[0].ok, true);
    assert.equal(clickRun.results[0].cluster.id, "dian-xin-ji-qun", "给出第二集群 ID 必须使用 dian-xin-ji-qun");
    assert.equal(clickRun.results[0].promql, "up", "给出集群后必须恢复原始查询意图");
    const clickRange = services.state.ranges.at(-1)!;
    assert(Math.abs(clickRange.end - clickRange.start - 300) < 0.00001, "给出集群后必须保留原始时间范围");

    // 手输集群名称选择另一个集群，同样恢复原始查询。
    const typedThread = randomUUID();
    const typedFirst = userMessage("模拟：未选集群趋势");
    const typedSelection = await runChat(app.origin, typedThread, [typedFirst], { expectText: false });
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
    const requestSelection = await runChat(app.origin, requestThread, [requestFirst], { expectText: false });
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

    // HITL 集群选择：信封后链式调用 request_choice（只传 choiceId），respond selected 后续跑原查询。
    const hitlThread = randomUUID();
    const hitlFirst = userMessage("模拟：未选集群趋势");
    const hitlRangesBefore = services.state.ranges.length;
    const hitlRun1 = await runChat(app.origin, hitlThread, [hitlFirst], { expectText: false, tools: [REQUEST_CHOICE_TOOL_SCHEMA] });
    const hitlEnvelope = hitlRun1.results[0];
    assert.equal(hitlEnvelope.status, "selection_required");
    assert.deepEqual(hitlEnvelope.options.map((option: { id: string }) => option.id), ["ji-di-ji-qun", "dian-xin-ji-qun"]);
    assert.equal(services.state.ranges.length, hitlRangesBefore, "选择完成前不得发起区间查询");
    const hitlCalls = toolCallsFromEvents(hitlRun1.events);
    const hitlCall = [...hitlCalls.entries()].find(([, call]) => call.name === "request_choice");
    assert(hitlCall, "信封后必须链式调用 request_choice");
    assert.deepEqual(JSON.parse(hitlCall[1].args), { choiceId: hitlEnvelope.choiceId }, "request_choice 参数必须原样等于信封 choiceId");
    assert(!toolResultsFromEvents(hitlRun1.events).has(hitlCall[0]), "request_choice 必须挂起等待前端应答");
    const hitlResume = resumeMessages(hitlFirst, hitlRun1.events, { status: "selected", optionId: "dian-xin-ji-qun" });
    assert.equal(hitlResume.choiceId, hitlEnvelope.choiceId);
    const hitlRun2 = await runChat(app.origin, hitlThread, hitlResume.messages, { tools: [REQUEST_CHOICE_TOOL_SCHEMA] });
    assert.equal(hitlRun2.results[0].ok, true);
    assert.equal(hitlRun2.results[0].cluster.id, "dian-xin-ji-qun", "selected 的 optionId 必须作为集群继续查询");
    assert.equal(hitlRun2.results[0].promql, "up", "selected 后必须恢复原始查询意图");
    const hitlRange = services.state.ranges.at(-1)!;
    assert(Math.abs(hitlRange.end - hitlRange.start - 300) < 0.00001, "selected 后必须沿用原始时间范围");

    // HITL 取消：respond cancelled 后不得再发起任何数据查询。
    const cancelThread = randomUUID();
    const cancelFirst = userMessage("模拟：未选集群趋势");
    const cancelRun1 = await runChat(app.origin, cancelThread, [cancelFirst], { expectText: false, tools: [REQUEST_CHOICE_TOOL_SCHEMA] });
    assert.equal(cancelRun1.results[0].status, "selection_required");
    const cancelRangesBefore = services.state.ranges.length;
    const cancelInstantBefore = services.state.instantQueries.length;
    const cancelResume = resumeMessages(cancelFirst, cancelRun1.events, { status: "cancelled" });
    const cancelRun2 = await runChat(app.origin, cancelThread, cancelResume.messages, { tools: [REQUEST_CHOICE_TOOL_SCHEMA] });
    assert.equal(cancelRun2.results.length, 0, "取消后不得再调用任何服务端工具");
    assert.equal(services.state.ranges.length, cancelRangesBefore, "取消后不得发起区间查询");
    assert.equal(services.state.instantQueries.length, cancelInstantBefore, "取消后不得发起即时查询");

    // 挂起中的 request_choice 线程：connect 回放必须包含信封结果与未应答的 request_choice 调用（SDK 据此恢复待处理选择）。
    const pendingThread = randomUUID();
    const pendingFirst = userMessage("模拟：未选集群趋势");
    const pendingRun = await runChat(app.origin, pendingThread, [pendingFirst], { expectText: false, tools: [REQUEST_CHOICE_TOOL_SCHEMA] });
    const pendingHitl = [...toolCallsFromEvents(pendingRun.events).entries()].find(([, call]) => call.name === "request_choice");
    assert(pendingHitl, "挂起线程必须包含 request_choice 调用");
    const pendingConnect = await fetch(`${app.origin}/api/copilotkit/agent/k8s-monitor/connect`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({
        threadId: pendingThread,
        runId: randomUUID(),
        state: {},
        messages: [],
        tools: [],
        context: [],
        forwardedProps: {},
      }),
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(pendingConnect.status, 200, "pending HITL connect must return HTTP 200");
    const pendingConnectEvents = parseSseEvents(await pendingConnect.text());
    assert(!pendingConnectEvents.some((event) => event.type === "RUN_ERROR"), "pending HITL replay must not emit RUN_ERROR");
    const replayedHitl = [...toolCallsFromEvents(pendingConnectEvents).entries()].find(([, call]) => call.name === "request_choice");
    assert(replayedHitl, "connect 回放必须包含未应答的 request_choice 调用");
    assert.deepEqual(JSON.parse(replayedHitl[1].args), { choiceId: pendingRun.results[0].choiceId }, "回放的 request_choice 参数必须保持原 choiceId");
    assert(!toolResultsFromEvents(pendingConnectEvents).has(replayedHitl[0]), "回放的 request_choice 必须保持未应答状态");

    // 同名服务 namespace：发现查询返回证据与信封，选择后最终查询带精确 service+namespace 与相同窗口。
    const nsThread = randomUUID();
    const nsFirst = userMessage("模拟：同名服务 namespace");
    const nsRangesBefore = services.state.ranges.length;
    const nsRun1 = await runChat(app.origin, nsThread, [nsFirst], { expectText: false, tools: [REQUEST_CHOICE_TOOL_SCHEMA] });
    const nsEnvelope = nsRun1.results[0];
    assert.equal(nsEnvelope.status, "selection_required");
    assert.deepEqual(nsEnvelope.options.map((option: { id: string }) => option.id), ["prod", "staging"]);
    assert.equal(nsEnvelope.cluster.id, "ji-di-ji-qun");
    assert.equal(nsEnvelope.window.lookbackSeconds, 300, "信封必须携带归一化窗口");
    assert.equal(nsEnvelope.namespaces.length, 2, "信封必须携带 namespace 证据");
    const nsDiscovery = services.state.instantQueries.at(-1)!;
    assert(
      nsDiscovery.startsWith('count by (namespace) (count_over_time(http_requests_total{service="api",namespace!=""}['),
      "发现查询必须使用分组 count_over_time PromQL",
    );
    assert.equal(services.state.ranges.length, nsRangesBefore, "namespace 选择前不得发起最终区间查询");
    const nsCalls = toolCallsFromEvents(nsRun1.events);
    const nsHitl = [...nsCalls.values()].find((call) => call.name === "request_choice");
    assert(nsHitl, "namespace 信封后必须链式调用 request_choice");
    assert.deepEqual(JSON.parse(nsHitl.args), { choiceId: nsEnvelope.choiceId });
    const nsResume = resumeMessages(nsFirst, nsRun1.events, { status: "selected", optionId: "staging" });
    const nsRun2 = await runChat(app.origin, nsThread, nsResume.messages, { tools: [REQUEST_CHOICE_TOOL_SCHEMA] });
    assert.equal(nsRun2.results[0].ok, true);
    assert.equal(nsRun2.results[0].cluster.id, "ji-di-ji-qun");
    assert.equal(
      services.state.ranges.at(-1)!.promql,
      'http_requests_total{namespace="staging",service="api"}',
      "最终查询必须带精确 service+namespace 过滤",
    );
    const nsRange = services.state.ranges.at(-1)!;
    assert.equal(nsRange.start, Date.parse(nsEnvelope.window.start) / 1000, "最终查询必须使用发现窗口的显式 start");
    assert.equal(nsRange.end, Date.parse(nsEnvelope.window.end) / 1000, "最终查询必须使用发现窗口的显式 end");

    // 唯一 namespace：自动沿用并直接出图，不经过 request_choice。
    const autoRun = await runChat(app.origin, randomUUID(), [userMessage("模拟：namespace 唯一")], { tools: [REQUEST_CHOICE_TOOL_SCHEMA] });
    assert.equal(autoRun.results[0].status, "ok");
    assert.equal(autoRun.results[0].namespace, "prod");
    assert.equal(autoRun.results[1].ok, true, "唯一 namespace 必须自动沿用并出图");
    assert.equal(services.state.ranges.at(-1)!.promql, 'http_requests_total{namespace="prod",service="web"}');
    assert.equal(services.state.ranges.at(-1)!.start, Date.parse(autoRun.results[0].window.start) / 1000, "自动沿用也必须使用发现窗口的显式 start/end");
    assert.equal(services.state.ranges.at(-1)!.end, Date.parse(autoRun.results[0].window.end) / 1000);
    assert(
      ![...toolCallsFromEvents(autoRun.events).values()].some((call) => call.name === "request_choice"),
      "唯一 namespace 不得请求选择",
    );

    // 空/截断/无效：要求显式范围或报错，绝不猜测，也不发起最终查询。
    const nsEmptyRangesBefore = services.state.ranges.length;
    const emptyNs = await runChat(app.origin, randomUUID(), [userMessage("模拟：namespace 为空")]);
    assert.equal(emptyNs.results[0].status, "scope_required");
    assert.match(emptyNs.results[0].message, /没有找到/);
    const wideNs = await runChat(app.origin, randomUUID(), [userMessage("模拟：namespace 截断")]);
    assert.equal(wideNs.results[0].status, "scope_required");
    assert.equal(wideNs.results[0].namespaces.length, 20, "namespace 证据必须按客户端上限截断");
    assert.match(wideNs.results[0].message, /截断/);
    const badNs = await runChat(app.origin, randomUUID(), [userMessage("模拟：namespace 无效")]);
    assert.equal(badNs.results[0].ok, false);
    assert.equal(badNs.results[0].code, "INVALID_QUERY");
    assert.equal(services.state.ranges.length, nsEmptyRangesBefore, "空/截断/无效场景不得发起最终区间查询");

    // choice-resolve 识别路由：别名/部分名称命中，未知、歧义、乱答、越界弃权，故障返回通用错误。
    const clusterChoicePayload = {
      prompt: "有多个可访问集群，请先选择一个集群",
      options: [
        { id: "ji-di-ji-qun", label: "基地集群" },
        { id: "dian-xin-ji-qun", label: "四川电信集群" },
      ],
    };
    const classifyChoice = async (payload: unknown) => {
      const response = await fetch(`${app.origin}/api/choice-resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
      return { status: response.status, body: (await response.json().catch(() => undefined)) as { status?: string; optionId?: string } | undefined };
    };
    const aliasPinyin = await classifyChoice({ ...clusterChoicePayload, text: "jidijiqun" });
    assert.equal(aliasPinyin.body?.status, "matched", "拼音别名必须命中基地集群");
    assert.equal(aliasPinyin.body?.optionId, "ji-di-ji-qun");
    const aliasPart = await classifyChoice({ ...clusterChoicePayload, text: "基地" });
    assert.equal(aliasPart.body?.status, "matched", "部分名称必须命中基地集群");
    assert.equal(aliasPart.body?.optionId, "ji-di-ji-qun");
    const aliasSecond = await classifyChoice({ ...clusterChoicePayload, text: "电信" });
    assert.equal(aliasSecond.body?.optionId, "dian-xin-ji-qun", "别名必须能命中第二个候选");
    const unknownChoice = await classifyChoice({ ...clusterChoicePayload, text: "不存在的集群名称" });
    assert.equal(unknownChoice.body?.status, "abstain", "未知输入必须弃权");
    const ambiguousChoice = await classifyChoice({ ...clusterChoicePayload, text: "集群" });
    assert.equal(ambiguousChoice.body?.status, "abstain", "同时匹配多个候选必须弃权");
    const garbageChoice = await classifyChoice({ ...clusterChoicePayload, text: "模拟乱答" });
    assert.equal(garbageChoice.body?.status, "abstain", "模型乱答（非候选 id）必须被校验拦截并弃权");
    const outOfSetChoice = await classifyChoice({ ...clusterChoicePayload, text: "模拟越界" });
    assert.equal(outOfSetChoice.body?.status, "abstain", "模型输出集合外 id 必须被校验拦截并弃权");
    const failedChoice = await classifyChoice({ ...clusterChoicePayload, text: "模拟故障" });
    assert.equal(failedChoice.status, 502, "模型故障必须返回通用失败状态");
    assert.equal(failedChoice.body?.status, "error");
    assert(!JSON.stringify(failedChoice.body).includes("mock"), "失败响应不得泄露上游细节");
    const invalidChoice = await classifyChoice({ text: "", options: [] });
    assert.equal(invalidChoice.status, 400, "非法负载必须返回 400");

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

    assert.equal(services.state.ranges.length - beforeRanges, 17);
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
    console.log(`${protocol}: 40+ 端到端场景（含 HITL request_choice 集群/namespace 选择、取消、挂起回放与既有回归）、会话列表与 connect 回放通过`);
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
