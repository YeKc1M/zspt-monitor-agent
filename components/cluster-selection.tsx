"use client";

import { createContext, useContext, useMemo, useRef, useState } from "react";
import { CopilotChatView, type CopilotChatViewProps } from "@copilotkit/react-core/v2";
import type { ClusterInfo } from "@/lib/monitoring-types";

export const CLUSTER_SELECTION_MESSAGE_PREFIX = "选择集群 ID：";

const SELECTION_TOOL_NAMES = new Set(["list_clusters", "find_metrics", "query_instant", "query_range"]);

interface ChatToolCallLike {
  id: string;
  function?: { name?: string };
}

interface ChatMessageLike {
  role: string;
  content?: unknown;
  toolCalls?: ChatToolCallLike[];
  toolCallId?: string;
}

export interface SelectionRequiredPayload {
  ok: true;
  status: "selection_required";
  message?: string;
  clusters: ClusterInfo[];
}

export function selectionRequiredOf(value: unknown): SelectionRequiredPayload | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.ok !== true || record.status !== "selection_required" || !Array.isArray(record.clusters)) {
    return undefined;
  }
  const clusters = record.clusters.filter(
    (item): item is ClusterInfo =>
      Boolean(item) && typeof item === "object" &&
      typeof (item as ClusterInfo).id === "string" && typeof (item as ClusterInfo).name === "string",
  );
  return { ok: true, status: "selection_required", message: typeof record.message === "string" ? record.message : undefined, clusters };
}

function isSelectionRequiredContent(content: unknown): boolean {
  if (content && typeof content === "object") return Boolean(selectionRequiredOf(content));
  if (typeof content !== "string" || content.length === 0) return false;
  try {
    return Boolean(selectionRequiredOf(JSON.parse(content)));
  } catch {
    return false;
  }
}

/**
 * 只在最新一条用户消息之后查找最近一次 selection_required 工具结果；
 * 更早历史里的同类结果视为已结束的被动卡片。
 */
export function deriveActiveSelectionToolCallId(messages: ReadonlyArray<ChatMessageLike>): string | undefined {
  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex === -1) return undefined;

  const toolNames = new Map<string, string>();
  for (let index = lastUserIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "assistant" || !Array.isArray(message.toolCalls)) continue;
    for (const call of message.toolCalls) {
      if (call && typeof call.id === "string" && call.function?.name) toolNames.set(call.id, call.function.name);
    }
  }

  let active: string | undefined;
  for (let index = lastUserIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "tool" || typeof message.toolCallId !== "string") continue;
    if (!SELECTION_TOOL_NAMES.has(toolNames.get(message.toolCallId) ?? "")) continue;
    if (isSelectionRequiredContent(message.content)) active = message.toolCallId;
  }
  return active;
}

interface ClusterSelectionContextValue {
  submit?: (value: string) => void;
  busy: boolean;
  activeToolCallId?: string;
  /** 已被提交守卫认领的活跃选择 toolCallId；提交未真正追加消息时会随守卫解除而复位。 */
  claimedToolCallId: string | null;
}

const ClusterSelectionContext = createContext<ClusterSelectionContextValue>({ busy: true, claimedToolCallId: null });

export function ClusterSelectionChatView(props: CopilotChatViewProps) {
  const activeToolCallId = useMemo(
    () => deriveActiveSelectionToolCallId((props.messages ?? []) as ReadonlyArray<ChatMessageLike>),
    [props.messages],
  );
  const activeToolCallIdRef = useRef<string | undefined>(undefined);
  activeToolCallIdRef.current = activeToolCallId;
  // 同步守卫：以活跃选择 toolCallId 为键，防止卡片点击与输入框发送在同一渲染窗口内各自排队一次运行。
  // ref 负责原子去重，state 负责把认领状态响应式地传给卡片。
  const pendingSelectionRef = useRef<string | null>(null);
  const [claimedToolCallId, setClaimedToolCallId] = useState<string | null>(null);

  const onSubmitMessage = props.onSubmitMessage;
  const guardedSubmit = useMemo(() => {
    // 原始回调缺失时保持 undefined，不影响输入框就绪状态。
    if (!onSubmitMessage) return undefined;
    return (value: string) => {
      const key = activeToolCallIdRef.current;
      if (!key) {
        // 没有待处理选择时保持输入框原有行为。
        onSubmitMessage(value);
        return;
      }
      if (pendingSelectionRef.current === key) return;
      pendingSelectionRef.current = key;
      setClaimedToolCallId(key);
      const settle = onSubmitMessage(value) as unknown;
      // onSubmitMessage 类型为 void，但运行时返回 Promise；settle 后只要守卫仍由该 key 持有就解除，
      // 与用户当前查看的线程无关（切换线程不影响释放；成功追加消息已让旧卡片失活，释放无副作用）。
      if (settle && typeof (settle as Promise<void>).then === "function") {
        const releaseClaim = () => {
          if (pendingSelectionRef.current === key) {
            pendingSelectionRef.current = null;
            setClaimedToolCallId(null);
          }
        };
        void (settle as Promise<void>).then(releaseClaim, releaseClaim);
      }
    };
  }, [onSubmitMessage]);

  const value = useMemo<ClusterSelectionContextValue>(
    () => ({
      submit: guardedSubmit,
      busy: Boolean(props.isRunning || props.isConnecting),
      activeToolCallId,
      claimedToolCallId,
    }),
    [guardedSubmit, props.isRunning, props.isConnecting, activeToolCallId, claimedToolCallId],
  );
  return (
    <ClusterSelectionContext.Provider value={value}>
      <CopilotChatView {...props} onSubmitMessage={guardedSubmit} />
    </ClusterSelectionContext.Provider>
  );
}

export function ClusterSelectionCard({
  toolCallId,
  message,
  clusters,
}: {
  toolCallId: string;
  message?: string;
  clusters: ClusterInfo[];
}) {
  const context = useContext(ClusterSelectionContext);
  const isActive = context.activeToolCallId === toolCallId;
  const claimed = context.claimedToolCallId === toolCallId;
  const interactive = isActive && !claimed && !context.busy && typeof context.submit === "function";

  const choose = (clusterId: string) => {
    if (!interactive || !context.submit) return;
    context.submit(`${CLUSTER_SELECTION_MESSAGE_PREFIX}${clusterId}`);
  };

  const status = claimed
    ? "已提交"
    : isActive
      ? context.busy
        ? "处理中"
        : "等待选择"
      : "已结束";

  return (
    <section className="tool-card compact-card cluster-selection-card" data-testid="cluster-selection">
      <div className="tool-card-heading">
        <h2>请选择集群</h2>
        <span className="status-badge">{status}</span>
      </div>
      {message && <p className="notice">{message}</p>}
      <ul className="cluster-options">
        {clusters.map((cluster) => (
          <li key={cluster.id}>
            <button type="button" disabled={!interactive} onClick={() => choose(cluster.id)}>
              <strong>{cluster.name}</strong>
              <code>{cluster.id}</code>
            </button>
          </li>
        ))}
      </ul>
      {interactive ? (
        <p className="cluster-selection-hint">点击选择一个集群，也可以直接输入集群名称或 ID。</p>
      ) : (
        !claimed && !isActive && <p className="cluster-selection-hint">此次选择已结束；如需更换集群，请直接说明。</p>
      )}
    </section>
  );
}
