"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { InstantChart } from "@/components/instant-chart";
import { RangeChart } from "@/components/range-chart";
import { deriveThreadCharts, type ChatMessageLike } from "@/lib/tool-results";

interface ChartPanelContextValue {
  node: HTMLElement | null;
  setNode: (node: HTMLElement | null) => void;
  status: { count: number; connecting: boolean };
  report: (count: number, connecting: boolean) => void;
}

const ChartPanelContext = createContext<ChartPanelContextValue>({
  node: null,
  setNode: () => {},
  status: { count: 0, connecting: false },
  report: () => {},
});

export function useChartPanel(): ChartPanelContextValue {
  return useContext(ChartPanelContext);
}

/** 主面板与聊天视图共享的挂载点：聊天视图把图表卡片 portal 到这里。 */
export function ChartPanelProvider({ children }: { children: ReactNode }) {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [status, setStatus] = useState({ count: 0, connecting: false });
  const report = useCallback((count: number, connecting: boolean) => {
    setStatus((current) =>
      current.count === count && current.connecting === connecting ? current : { count, connecting },
    );
  }, []);
  const value = useMemo<ChartPanelContextValue>(
    () => ({ node, setNode, status, report }),
    [node, status, report],
  );
  return <ChartPanelContext.Provider value={value}>{children}</ChartPanelContext.Provider>;
}

/** 左侧主面板外壳：标题、计数与空态；图表卡片由 ThreadChartsPortal 注入。 */
export function ChartPanel() {
  const { setNode, status } = useChartPanel();
  return (
    <section className="chart-panel" aria-label="监控图表" data-testid="chart-panel">
      <div className="chart-panel-heading">
        <div>
          <span className="eyebrow">METRIC CHARTS</span>
          <h2>监控图表</h2>
        </div>
        <span className="chart-count-badge" data-testid="chart-panel-count">
          {status.connecting ? "载入中" : `${status.count} 张`}
        </span>
      </div>
      {status.connecting ? (
        <p className="chart-panel-status" data-testid="chart-panel-connecting">
          <span className="loading-dot" />正在载入会话图表…
        </p>
      ) : status.count === 0 ? (
        <div className="empty-state chart-panel-empty" data-testid="chart-panel-empty" role="status">
          当前会话还没有图表。发送监控查询后，图表卡片会按最新在前集中显示在这里。
        </div>
      ) : null}
      <div className="chart-panel-stack" ref={setNode} data-testid="chart-panel-stack" />
    </section>
  );
}

/**
 * 从 CopilotChat 自定义视图的消息派生图表卡片并 portal 到主面板；
 * 线程切换（isConnecting）期间隐藏旧图表，避免串会话。
 */
export function ThreadChartsPortal({
  messages,
  isConnecting,
}: {
  messages: ReadonlyArray<ChatMessageLike>;
  isConnecting?: boolean;
}) {
  const { node, report } = useChartPanel();
  const charts = useMemo(() => deriveThreadCharts(messages), [messages]);

  useEffect(() => {
    report(charts.length, Boolean(isConnecting));
  }, [charts.length, isConnecting, report]);
  useEffect(() => () => report(0, false), [report]);

  if (!node || isConnecting || charts.length === 0) return null;
  return createPortal(
    charts.map((entry) => (
      <div
        key={entry.toolCallId}
        className="chart-panel-card"
        data-testid="chart-panel-card"
        data-tool-call-id={entry.toolCallId}
      >
        {entry.tool === "query_range" ? (
          <RangeChart result={entry.result} />
        ) : (
          <InstantChart result={entry.result} />
        )}
      </div>
    )),
    node,
  );
}
