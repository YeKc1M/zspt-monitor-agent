import type {
  ChoiceEnvelope,
  ChoiceOption,
  ClusterInfo,
  InstantToolResult,
  RangeToolResult,
} from "./monitoring-types";

export interface ChatToolCallLike {
  id: string;
  function?: { name?: string; arguments?: string };
}

export interface ChatMessageLike {
  role: string;
  content?: unknown;
  toolCalls?: ChatToolCallLike[];
  toolCallId?: string;
}

export type ChoiceAnswer = { status: "selected"; optionId: string } | { status: "cancelled" };

export function parseToolJson(value: unknown): unknown {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/** 解析新版通用选择信封；缺少 choiceId/options 的旧版结果返回 undefined。 */
export function choiceEnvelopeOf(value: unknown): ChoiceEnvelope | undefined {
  const record = parseToolJson(value);
  if (!record || typeof record !== "object") return undefined;
  const candidate = record as Record<string, unknown>;
  if (
    candidate.ok !== true ||
    candidate.status !== "selection_required" ||
    typeof candidate.choiceId !== "string" ||
    candidate.choiceId === "" ||
    !Array.isArray(candidate.options)
  ) {
    return undefined;
  }
  const options = candidate.options.filter(
    (item): item is ChoiceOption =>
      Boolean(item) && typeof item === "object" &&
      typeof (item as ChoiceOption).id === "string" && (item as ChoiceOption).id !== "" &&
      typeof (item as ChoiceOption).label === "string",
  );
  if (options.length === 0) return undefined;
  return {
    ok: true,
    status: "selection_required",
    choiceId: candidate.choiceId,
    prompt: typeof candidate.prompt === "string" ? candidate.prompt : "请选择一个选项",
    options,
    message: typeof candidate.message === "string" ? candidate.message : "",
    ...(Array.isArray(candidate.clusters) ? { clusters: candidate.clusters as ClusterInfo[] } : {}),
  };
}

/** 旧版（无 choiceId）selection_required 结果，只为历史会话保留被动展示。 */
export function legacySelectionOf(value: unknown): { message?: string; clusters: ClusterInfo[] } | undefined {
  const record = parseToolJson(value);
  if (!record || typeof record !== "object") return undefined;
  const candidate = record as Record<string, unknown>;
  if (candidate.ok !== true || candidate.status !== "selection_required" || typeof candidate.choiceId === "string") {
    return undefined;
  }
  if (!Array.isArray(candidate.clusters)) return undefined;
  const clusters = candidate.clusters.filter(
    (item): item is ClusterInfo =>
      Boolean(item) && typeof item === "object" &&
      typeof (item as ClusterInfo).id === "string" && typeof (item as ClusterInfo).name === "string",
  );
  return { message: typeof candidate.message === "string" ? candidate.message : undefined, clusters };
}

export function choiceAnswerOf(value: unknown): ChoiceAnswer | undefined {
  const record = parseToolJson(value);
  if (!record || typeof record !== "object") return undefined;
  const candidate = record as Record<string, unknown>;
  if (candidate.status === "cancelled") return { status: "cancelled" };
  if (candidate.status === "selected" && typeof candidate.optionId === "string" && candidate.optionId !== "") {
    return { status: "selected", optionId: candidate.optionId };
  }
  return undefined;
}

/**
 * 工具结果的统一分类：聊天内联渲染与主面板图表派生共用同一判定，
 * 保证两条路径对同一条结果要么都出图表、要么都不出。
 */
export type ToolResultClassification =
  | { kind: "pending" }
  | { kind: "unparseable" }
  | { kind: "selection-envelope" }
  | { kind: "legacy-selection"; message?: string; clusters: ClusterInfo[] }
  | { kind: "error"; message: string }
  | { kind: "chart"; tool: "query_range"; result: RangeToolResult }
  | { kind: "chart"; tool: "query_instant"; result: InstantToolResult }
  | { kind: "data" };

export function classifyToolResult(toolName: string, result: unknown, status: string): ToolResultClassification {
  if (status !== "complete") return { kind: "pending" };
  const parsed = parseToolJson(result);
  if (!parsed || typeof parsed !== "object") return { kind: "unparseable" };
  if (choiceEnvelopeOf(parsed)) return { kind: "selection-envelope" };
  const legacy = legacySelectionOf(parsed);
  if (legacy) return { kind: "legacy-selection", message: legacy.message, clusters: legacy.clusters };

  if (toolName === "query_range" || toolName === "query_instant") {
    const record = parsed as Record<string, unknown>;
    if (record.ok !== true) {
      return { kind: "error", message: typeof record.message === "string" ? record.message : "查询失败，未生成图表。" };
    }
    if (toolName === "query_range") {
      return { kind: "chart", tool: "query_range", result: parsed as RangeToolResult };
    }
    const instant = parsed as InstantToolResult;
    if (!instant.visualization || instant.visualization.exploration) return { kind: "data" };
    return { kind: "chart", tool: "query_instant", result: instant };
  }

  return { kind: "data" };
}

export type ThreadChartEntry =
  | { toolCallId: string; tool: "query_range"; result: RangeToolResult }
  | { toolCallId: string; tool: "query_instant"; result: InstantToolResult };

/**
 * 从当前线程消息派生全部图表卡片：按 toolCallId 匹配 assistant 调用与 tool 结果，
 * 按调用 ID 去重，返回最新在前（同一回合的多次查询各占一张卡片）。
 */
export function deriveThreadCharts(messages: ReadonlyArray<ChatMessageLike>): ThreadChartEntry[] {
  const toolNames = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.toolCalls)) continue;
    for (const call of message.toolCalls) {
      if (!call || typeof call.id !== "string" || !call.function?.name) continue;
      toolNames.set(call.id, call.function.name);
    }
  }

  const seen = new Set<string>();
  const entries: ThreadChartEntry[] = [];
  for (const message of messages) {
    if (message.role !== "tool" || typeof message.toolCallId !== "string") continue;
    if (seen.has(message.toolCallId)) continue;
    const name = toolNames.get(message.toolCallId);
    if (name !== "query_range" && name !== "query_instant") continue;
    const classification = classifyToolResult(name, message.content, "complete");
    if (classification.kind !== "chart") continue;
    seen.add(message.toolCallId);
    const { kind: _kind, ...chart } = classification;
    entries.push({ toolCallId: message.toolCallId, ...chart });
  }
  return entries.reverse();
}
