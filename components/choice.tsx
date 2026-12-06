"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  CopilotChatInput,
  CopilotChatView,
  useHumanInTheLoop,
  type CopilotChatInputProps,
  type CopilotChatViewProps,
} from "@copilotkit/react-core/v2";
import { z } from "zod";
import type { ChoiceEnvelope, ChoiceOption, ClusterInfo } from "@/lib/monitoring-types";

export const REQUEST_CHOICE_TOOL = "request_choice";
export const CHOICE_CANCEL_TEXT = "取消";

/** 可能返回选择信封的服务端工具；request_choice 只传 choiceId，候选永远以这些结果为准。 */
const CHOICE_SOURCE_TOOL_NAMES = new Set([
  "list_clusters",
  "find_metrics",
  "query_instant",
  "query_range",
  "find_service_namespaces",
]);

interface ChatToolCallLike {
  id: string;
  function?: { name?: string; arguments?: string };
}

interface ChatMessageLike {
  role: string;
  content?: unknown;
  toolCalls?: ChatToolCallLike[];
  toolCallId?: string;
}

export type ChoiceAnswer = { status: "selected"; optionId: string } | { status: "cancelled" };

function parseJson(value: unknown): unknown {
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
  const record = parseJson(value);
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
  const record = parseJson(value);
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
  const record = parseJson(value);
  if (!record || typeof record !== "object") return undefined;
  const candidate = record as Record<string, unknown>;
  if (candidate.status === "cancelled") return { status: "cancelled" };
  if (candidate.status === "selected" && typeof candidate.optionId === "string" && candidate.optionId !== "") {
    return { status: "selected", optionId: candidate.optionId };
  }
  return undefined;
}

interface ActiveChoice {
  hitlToolCallId: string;
  choiceId: string;
  envelope: ChoiceEnvelope;
}

interface ChoiceThreadState {
  /** 最新用户回合内最后一个未应答且能解析出信封的 request_choice 调用；线程内最多一个。 */
  active?: ActiveChoice;
  /** 最新用户回合内的信封，按 choiceId 索引；交互式解析只认这个范围。 */
  turnEnvelopes: Map<string, ChoiceEnvelope>;
  /** 全部历史中的信封，用于已完成卡片的选项文案。 */
  allEnvelopes: Map<string, ChoiceEnvelope>;
}

export function deriveChoiceState(messages: ReadonlyArray<ChatMessageLike>): ChoiceThreadState {
  const state: ChoiceThreadState = {
    turnEnvelopes: new Map(),
    allEnvelopes: new Map(),
  };

  const toolNames = new Map<string, string>();
  const toolArgs = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.toolCalls)) continue;
    for (const call of message.toolCalls) {
      if (!call || typeof call.id !== "string" || !call.function?.name) continue;
      toolNames.set(call.id, call.function.name);
      if (typeof call.function.arguments === "string") toolArgs.set(call.id, call.function.arguments);
    }
  }

  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") {
      lastUserIndex = index;
      break;
    }
  }

  const answered = new Set<string>();
  for (const message of messages) {
    if (message.role !== "tool" || typeof message.toolCallId !== "string") continue;
    answered.add(message.toolCallId);
    const name = toolNames.get(message.toolCallId);
    if (name && CHOICE_SOURCE_TOOL_NAMES.has(name)) {
      const envelope = choiceEnvelopeOf(message.content);
      if (envelope) state.allEnvelopes.set(envelope.choiceId, envelope);
    }
  }

  if (lastUserIndex === -1) return state;

  for (let index = lastUserIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "tool" || typeof message.toolCallId !== "string") continue;
    const name = toolNames.get(message.toolCallId);
    if (!name || !CHOICE_SOURCE_TOOL_NAMES.has(name)) continue;
    const envelope = choiceEnvelopeOf(message.content);
    if (envelope) state.turnEnvelopes.set(envelope.choiceId, envelope);
  }

  for (let index = lastUserIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "assistant" || !Array.isArray(message.toolCalls)) continue;
    for (const call of message.toolCalls) {
      if (!call || typeof call.id !== "string" || call.function?.name !== REQUEST_CHOICE_TOOL) continue;
      if (answered.has(call.id)) continue;
      const args = parseJson(call.function.arguments);
      const choiceId = args && typeof args === "object" ? (args as Record<string, unknown>).choiceId : undefined;
      if (typeof choiceId !== "string") continue;
      const envelope = state.turnEnvelopes.get(choiceId);
      if (envelope) state.active = { hitlToolCallId: call.id, choiceId, envelope };
    }
  }

  return state;
}

interface ChoiceContextValue {
  state: ChoiceThreadState;
  /** 当前线程已注册 respond 的活跃选择；输入框文字经它路由。 */
  answer?: (answer: ChoiceAnswer) => void;
  /** 已被提交守卫认领的 hitlToolCallId，防止点击与输入在同一窗口重复应答。 */
  answeredToolCallId: string | null;
  registerRespond: (toolCallId: string, respond: (result: unknown) => Promise<void>) => () => void;
  feedback: string | null;
  /** 非精确输入正在由服务端模型识别。 */
  judging: boolean;
}

const ChoiceContext = createContext<ChoiceContextValue>({
  state: { turnEnvelopes: new Map(), allEnvelopes: new Map() },
  answeredToolCallId: null,
  registerRespond: () => () => {},
  feedback: null,
  judging: false,
});

export function useChoiceContext(): ChoiceContextValue {
  return useContext(ChoiceContext);
}

function matchTypedOption(options: ChoiceOption[], typed: string): { option?: ChoiceOption; ambiguous: boolean } {
  const matches = options.filter((option) => option.id === typed || option.label === typed);
  if (matches.length === 1) return { option: matches[0], ambiguous: false };
  return { ambiguous: matches.length > 1 };
}

export function ChoiceChatView(props: CopilotChatViewProps) {
  const state = useMemo(
    () => deriveChoiceState((props.messages ?? []) as ReadonlyArray<ChatMessageLike>),
    [props.messages],
  );
  const stateRef = useRef(state);
  stateRef.current = state;

  const respondRef = useRef<{ toolCallId: string; respond: (result: unknown) => Promise<void> } | null>(null);
  const answeredRef = useRef<string | null>(null);
  const [answeredToolCallId, setAnsweredToolCallId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  // 识别请求的单调序号 + 中止控制器：新的输入、点击、取消、回合或线程切换都会让旧结果失效。
  const classifySeqRef = useRef(0);
  const classifyAbortRef = useRef<AbortController | null>(null);
  const [judging, setJudging] = useState(false);

  const activeId = state.active?.hitlToolCallId;
  useEffect(() => {
    setFeedback(null);
    classifySeqRef.current += 1;
    classifyAbortRef.current?.abort();
    classifyAbortRef.current = null;
    setJudging(false);
    if (answeredRef.current && answeredRef.current !== activeId) {
      answeredRef.current = null;
      setAnsweredToolCallId(null);
    }
  }, [activeId]);

  const registerRespond = useCallback((toolCallId: string, respond: (result: unknown) => Promise<void>) => {
    respondRef.current = { toolCallId, respond };
    return () => {
      if (respondRef.current?.toolCallId === toolCallId) respondRef.current = null;
    };
  }, []);

  const dispatchAnswer = useCallback((answer: ChoiceAnswer) => {
    const active = stateRef.current.active;
    const registered = respondRef.current;
    if (!active || !registered || registered.toolCallId !== active.hitlToolCallId) return;
    if (answeredRef.current === active.hitlToolCallId) return;
    // 点击/取消/识别命中一旦生效，任何在途识别结果都不得再覆盖。
    classifySeqRef.current += 1;
    classifyAbortRef.current?.abort();
    classifyAbortRef.current = null;
    setJudging(false);
    answeredRef.current = active.hitlToolCallId;
    setAnsweredToolCallId(active.hitlToolCallId);
    setFeedback(null);
    void registered.respond(answer).catch(() => {
      // respond 失败（如运行已中止）时解除守卫，允许用户重试或改用文字。
      if (answeredRef.current === active.hitlToolCallId) {
        answeredRef.current = null;
        setAnsweredToolCallId(null);
      }
    });
  }, []);

  const onSubmitMessage = props.onSubmitMessage;
  const guardedSubmit = useMemo(() => {
    if (!onSubmitMessage) return undefined;
    return (value: string) => {
      const active = stateRef.current.active;
      if (!active) {
        // 没有待处理选择时保持输入框原有行为。
        onSubmitMessage(value);
        return;
      }
      const typed = value.trim();
      if (!typed) return;
      if (typed === CHOICE_CANCEL_TEXT || typed.toLowerCase() === "cancel") {
        dispatchAnswer({ status: "cancelled" });
        return;
      }
      const { option, ambiguous } = matchTypedOption(active.envelope.options, typed);
      if (option) {
        dispatchAnswer({ status: "selected", optionId: option.id });
        return;
      }
      if (ambiguous) {
        classifySeqRef.current += 1;
        classifyAbortRef.current?.abort();
        classifyAbortRef.current = null;
        setJudging(false);
        setFeedback("输入匹配到多个选项，请改用选项 ID 或点击卡片选择。");
        return;
      }
      // 非精确输入：交给本地识别路由，让配置的模型在候选中挑唯一别名；候选与历史不会作为消息发给主 Agent。
      const seq = ++classifySeqRef.current;
      classifyAbortRef.current?.abort();
      const controller = new AbortController();
      classifyAbortRef.current = controller;
      setJudging(true);
      setFeedback(null);
      const isCurrent = () =>
        seq === classifySeqRef.current && stateRef.current.active?.hitlToolCallId === active.hitlToolCallId;
      void (async () => {
        try {
          const response = await fetch("/api/choice-resolve", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              text: typed,
              prompt: active.envelope.prompt,
              options: active.envelope.options.map(({ id, label }) => ({ id, label })),
            }),
            signal: controller.signal,
          });
          const payload = (await response.json().catch(() => undefined)) as
            | { status?: string; optionId?: string }
            | undefined;
          if (!isCurrent()) return;
          if (
            response.ok &&
            payload?.status === "matched" &&
            typeof payload.optionId === "string" &&
            active.envelope.options.some((item) => item.id === payload.optionId)
          ) {
            dispatchAnswer({ status: "selected", optionId: payload.optionId });
            return;
          }
          setFeedback(
            payload?.status === "abstain"
              ? `未能把“${typed}”唯一对应到某个选项。请点击卡片选择、输入完整名称或 ID，或输入“${CHOICE_CANCEL_TEXT}”取消。`
              : "识别服务暂时不可用，请点击卡片选择或输入完整选项名称 / ID。",
          );
        } catch {
          if (!isCurrent()) return;
          setFeedback("识别服务暂时不可用，请点击卡片选择或输入完整选项名称 / ID。");
        } finally {
          if (seq === classifySeqRef.current) setJudging(false);
        }
      })();
    };
  }, [onSubmitMessage, dispatchAnswer]);

  const contextValue = useMemo<ChoiceContextValue>(
    () => ({
      state,
      answer: state.active ? dispatchAnswer : undefined,
      answeredToolCallId,
      registerRespond,
      feedback,
      judging,
    }),
    [state, dispatchAnswer, answeredToolCallId, registerRespond, feedback, judging],
  );

  return (
    <ChoiceContext.Provider value={contextValue}>
      <CopilotChatView {...props} onSubmitMessage={guardedSubmit} input={ChoiceAwareChatInput} />
    </ChoiceContext.Provider>
  );
}

/**
 * 待处理选择期间保持发送可用：默认输入框在执行中会切换成 Stop，
 * 这里只在该窗口把 isRunning 视为 false，其余场景（含重连）原样透传。
 */
function ChoiceAwareChatInput(props: CopilotChatInputProps) {
  const { state } = useContext(ChoiceContext);
  return <CopilotChatInput {...props} isRunning={state.active ? false : props.isRunning} />;
}

function optionLabel(envelope: ChoiceEnvelope | undefined, optionId: string): string {
  return envelope?.options.find((option) => option.id === optionId)?.label ?? optionId;
}

/** request_choice 的交互卡片：候选来自同回合服务端信封，应答只发一次。 */
function ChoiceCard({
  toolCallId,
  choiceId,
  envelope,
  respond,
}: {
  toolCallId: string;
  choiceId: string;
  envelope: ChoiceEnvelope;
  respond: (result: unknown) => Promise<void>;
}) {
  const context = useContext(ChoiceContext);
  const isActive = context.state.active?.hitlToolCallId === toolCallId;
  const claimed = context.answeredToolCallId === toolCallId;
  const interactive = isActive && !claimed && typeof context.answer === "function";

  useEffect(() => {
    if (!isActive) return;
    return context.registerRespond(toolCallId, respond);
  }, [isActive, context, toolCallId, respond]);

  const choose = (optionId: string) => {
    if (!interactive) return;
    context.answer?.({ status: "selected", optionId });
  };
  const cancel = () => {
    if (!interactive) return;
    context.answer?.({ status: "cancelled" });
  };

  const status = claimed
    ? "已提交"
    : isActive
      ? "等待选择"
      : "已结束";

  return (
    <section className="tool-card compact-card cluster-selection-card" data-testid="choice-card" data-choice-id={choiceId}>
      <div className="tool-card-heading">
        <h2>请选择一个选项</h2>
        <span className="status-badge">{status}</span>
      </div>
      <p className="notice">{envelope.prompt}</p>
      <ul className="cluster-options">
        {envelope.options.map((option) => (
          <li key={option.id}>
            <button type="button" disabled={!interactive} onClick={() => choose(option.id)}>
              <strong>{option.label}</strong>
              <code>{option.id}</code>
            </button>
          </li>
        ))}
      </ul>
      {interactive && (
        <div className="choice-actions">
          <button type="button" className="choice-cancel" onClick={cancel}>取消查询</button>
        </div>
      )}
      {isActive && context.judging && (
        <p className="cluster-selection-hint" role="status"><span className="loading-dot" />正在识别你的输入…</p>
      )}
      {context.feedback && isActive && <p className="choice-feedback" role="alert">{context.feedback}</p>}
      <p className="cluster-selection-hint">
        {interactive
          ? `点击选择，或在输入框输入选项名称 / ID（支持常见别名）；输入“${CHOICE_CANCEL_TEXT}”取消本次查询。`
          : claimed
            ? "选择已提交，正在继续查询…"
            : "此次选择已结束。"}
      </p>
    </section>
  );
}

function ChoiceCompletedCard({ choiceId, result }: { choiceId: string; result: unknown }) {
  const context = useContext(ChoiceContext);
  const answer = choiceAnswerOf(result);
  const envelope = context.state.allEnvelopes.get(choiceId);
  const text = !answer
    ? "选择已结束。"
    : answer.status === "cancelled"
      ? "已取消本次查询。"
      : `已选择：${optionLabel(envelope, answer.optionId)}`;
  return (
    <section className="tool-card compact-card cluster-selection-card" data-testid="choice-card" data-choice-id={choiceId} data-choice-done="true">
      <div className="tool-card-heading">
        <h2>请选择一个选项</h2>
        <span className="status-badge">已完成</span>
      </div>
      {envelope && <p className="notice">{envelope.prompt}</p>}
      <p className="cluster-selection-hint">{text}</p>
    </section>
  );
}

/** useHumanInTheLoop 的 render：按 status 分派，候选只从同回合服务端信封解析。 */
function RequestChoiceRender(props: {
  toolCallId: string;
  args: Partial<{ choiceId: string }>;
  status: string;
  result: unknown;
  respond?: (result: unknown) => Promise<void>;
}) {
  const context = useContext(ChoiceContext);
  const choiceId = typeof props.args?.choiceId === "string" ? props.args.choiceId : undefined;

  if (props.status === "inProgress" || !choiceId) {
    return <div className="tool-card compact-card"><span className="loading-dot" />正在准备选择…</div>;
  }
  if (props.status === "complete") {
    return <ChoiceCompletedCard choiceId={choiceId} result={props.result} />;
  }
  const envelope = context.state.turnEnvelopes.get(choiceId);
  if (!envelope) {
    // 无效 choiceId（模型编造或信封已不在本回合）：必须允许真正 respond 取消，否则 handler 永远挂起。
    return (
      <AbandonedChoiceCard
        choiceId={choiceId}
        respond={props.respond}
        title="已失效"
        message="未找到该选择对应的候选列表。可以取消此次选择，然后重新描述你的查询。"
      />
    );
  }
  if (context.state.active?.hitlToolCallId !== props.toolCallId || typeof props.respond !== "function") {
    // 被更新的选择取代的挂起调用：同样需要能完成 handler，避免运行一直等待。
    return (
      <AbandonedChoiceCard
        choiceId={choiceId}
        respond={props.respond}
        title="已搁置"
        message={envelope.prompt}
        hint="此次选择已被更新的选择取代，可取消以释放本次请求。"
      />
    );
  }
  return <ChoiceCard toolCallId={props.toolCallId} choiceId={choiceId} envelope={envelope} respond={props.respond} />;
}

/**
 * 无效或被取代的挂起选择：被动展示 + 一次性取消按钮，点击后用真实 respond
 * 完成 handler（{status:"cancelled"}），防止 SDK 运行永远等待。只在当前展示的
 * 线程内可点击，不影响其他线程。
 */
function AbandonedChoiceCard({
  choiceId,
  respond,
  title,
  message,
  hint,
}: {
  choiceId: string;
  respond?: (result: unknown) => Promise<void>;
  title: string;
  message: string;
  hint?: string;
}) {
  const firedRef = useRef(false);
  const [cancelled, setCancelled] = useState(false);
  const cancel = () => {
    if (!respond || firedRef.current) return;
    firedRef.current = true;
    setCancelled(true);
    void respond({ status: "cancelled" }).catch(() => {
      firedRef.current = false;
      setCancelled(false);
    });
  };
  return (
    <section className="tool-card compact-card cluster-selection-card" data-testid="choice-card" data-choice-id={choiceId}>
      <div className="tool-card-heading"><h2>请选择一个选项</h2><span className="status-badge">{cancelled ? "已取消" : title}</span></div>
      <p className="notice">{message}</p>
      {hint && <p className="cluster-selection-hint">{hint}</p>}
      {!cancelled && typeof respond === "function" && (
        <div className="choice-actions">
          <button type="button" className="choice-cancel" onClick={cancel}>取消此次选择</button>
        </div>
      )}
    </section>
  );
}

/** 注册 request_choice 前端工具；必须渲染在 CopilotKit 与 ChoiceChatView 之内。 */
export function RequestChoiceTool() {
  useHumanInTheLoop(
    {
      name: REQUEST_CHOICE_TOOL,
      description:
        "当任何服务端监控工具返回 status=selection_required 且包含 choiceId 时，调用本工具向用户展示单选卡片。choiceId 必须原样来自该工具结果，不得编造候选或 choiceId。用户选择后返回 {\"status\":\"selected\",\"optionId\":\"...\"}，用户取消时返回 {\"status\":\"cancelled\"}。",
      parameters: z.object({
        choiceId: z.string().describe("服务端工具结果中原样的 choiceId"),
      }),
      render: RequestChoiceRender as never,
      agentId: "k8s-monitor",
    },
    [],
  );
  return null;
}

/** 旧版 selection_required（无 choiceId）历史结果的被动展示。 */
export function LegacySelectionCard({ message, clusters }: { message?: string; clusters: ClusterInfo[] }) {
  return (
    <section className="tool-card compact-card cluster-selection-card" data-testid="cluster-selection">
      <div className="tool-card-heading">
        <h2>请选择集群</h2>
        <span className="status-badge">已结束</span>
      </div>
      {message && <p className="notice">{message}</p>}
      <ul className="cluster-options">
        {clusters.map((cluster) => (
          <li key={cluster.id}>
            <button type="button" disabled>
              <strong>{cluster.name}</strong>
              <code>{cluster.id}</code>
            </button>
          </li>
        ))}
      </ul>
      <p className="cluster-selection-hint">此次选择已结束；如需更换集群，请直接说明。</p>
    </section>
  );
}
