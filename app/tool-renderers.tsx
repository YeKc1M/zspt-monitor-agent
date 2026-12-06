"use client";

import { useDefaultRenderTool, useRenderTool } from "@copilotkit/react-core/v2";
import { z } from "zod";
import { RangeChart } from "@/components/range-chart";
import { InstantChart } from "@/components/instant-chart";
import { ClusterSelectionCard, selectionRequiredOf } from "@/components/cluster-selection";
import type { InstantToolResult, RangeToolResult } from "@/lib/monitoring-types";

function parseResult<T>(result: unknown): T | undefined {
  if (result == null) return undefined;
  if (typeof result === "object") return result as T;
  if (typeof result !== "string" || result.length === 0) return undefined;
  try {
    return JSON.parse(result) as T;
  } catch {
    return undefined;
  }
}

const toolNames: Record<string, string> = {
  list_clusters: "可访问集群",
  find_metrics: "指标查找",
  query_instant: "即时查询",
};

function GenericToolResult({ name, result, status }: { name: string; result: unknown; status: string }) {
  if (status !== "complete") {
    return <div className="tool-card compact-card"><span className="loading-dot" />正在执行 {toolNames[name] ?? name}…</div>;
  }
  const parsed = parseResult<{
    ok?: boolean;
    message?: string;
    clusters?: Array<{ id: string; name: string }>;
    metrics?: string[];
    samples?: Array<{ labels: Record<string, string>; point: { timestamp: number; value: number | null } }>;
    promql?: string;
    unit?: string;
  }>(result);
  if (!parsed) return <div className="tool-card compact-card error-card" role="alert">工具结果无法解析。</div>;

  return (
    <section className={`tool-card compact-card ${parsed.ok === false ? "error-card" : ""}`}>
      <div className="tool-card-heading"><h2>{toolNames[name] ?? name}</h2><span className="status-badge">已完成</span></div>
      {parsed.message && <p className={parsed.ok === false ? "error-text" : "notice"} role={parsed.ok === false ? "alert" : "status"}>{parsed.message}</p>}
      {parsed.clusters && parsed.clusters.length > 0 && (
        <ul className="cluster-list">{parsed.clusters.map((cluster) => <li key={cluster.id}><strong>{cluster.name}</strong><code>{cluster.id}</code></li>)}</ul>
      )}
      {parsed.metrics && parsed.metrics.length > 0 && <div className="metric-list">{parsed.metrics.map((metric) => <code key={metric}>{metric}</code>)}</div>}
      {parsed.promql && <div className="promql-block"><span>PromQL</span><code>{parsed.promql}</code></div>}
      {parsed.samples && parsed.samples.length > 0 && (
        <div className="sample-list">{parsed.samples.slice(0, 8).map((sample, index) => (
          <div key={index}><code>{Object.entries(sample.labels).map(([key, value]) => `${key}="${value}"`).join(", ") || "无标签"}</code><strong>{sample.point.value ?? "缺失"}{parsed.unit && parsed.unit !== "未指定" ? ` ${parsed.unit}` : ""}</strong></div>
        ))}</div>
      )}
    </section>
  );
}

export function ToolRenderers() {
  useRenderTool(
    {
      name: "list_clusters",
      parameters: z.object({
        requestSelection: z.boolean().optional(),
      }),
      render: ({ result, status, toolCallId }) => {
        if (status !== "complete") {
          return <div className="tool-card compact-card"><span className="loading-dot" />正在执行 {toolNames.list_clusters}…</div>;
        }
        const selection = selectionRequiredOf(parseResult<unknown>(result));
        if (selection) {
          return <ClusterSelectionCard toolCallId={toolCallId} message={selection.message} clusters={selection.clusters} />;
        }
        return <GenericToolResult name="list_clusters" result={result} status={status} />;
      },
    },
    [],
  );

  useRenderTool(
    {
      name: "find_metrics",
      parameters: z.object({
        clusterId: z.string().optional(),
        search: z.string().optional(),
      }),
      render: ({ result, status, toolCallId }) => {
        if (status !== "complete") {
          return <div className="tool-card compact-card"><span className="loading-dot" />正在执行 {toolNames.find_metrics}…</div>;
        }
        const selection = selectionRequiredOf(parseResult<unknown>(result));
        if (selection) {
          return <ClusterSelectionCard toolCallId={toolCallId} message={selection.message} clusters={selection.clusters} />;
        }
        return <GenericToolResult name="find_metrics" result={result} status={status} />;
      },
    },
    [],
  );

  useRenderTool(
    {
      name: "query_range",
      parameters: z.object({
        clusterId: z.string().optional(),
        promql: z.string().optional(),
        metric: z.string().optional(),
      }),
      render: ({ result, status, toolCallId }) => {
        if (status !== "complete") {
          return <div className="tool-card compact-card"><span className="loading-dot" />正在查询区间数据并准备图表…</div>;
        }
        const parsed = parseResult<RangeToolResult | { ok: false; message: string }>(result);
        if (!parsed) return <div className="tool-card compact-card error-card" role="alert">图表工具结果无法解析，未生成数据。</div>;
        const selection = selectionRequiredOf(parsed);
        if (selection) {
          return <ClusterSelectionCard toolCallId={toolCallId} message={selection.message} clusters={selection.clusters} />;
        }
        if (!parsed.ok) return <div className="tool-card compact-card error-card" role="alert">{parsed.message}</div>;
        return <RangeChart result={parsed} />;
      },
    },
    [],
  );

  useRenderTool(
    {
      name: "query_instant",
      parameters: z.object({
        clusterId: z.string().optional(),
        promql: z.string().optional(),
        metric: z.string().optional(),
        chartIntent: z.enum(["auto", "trend", "comparison", "ranking", "independent_rates", "composition", "single"]).optional(),
        chartType: z.enum(["line", "bar", "pie", "number"]).optional(),
      }),
      render: ({ result, status, toolCallId }) => {
        if (status !== "complete") {
          return <div className="tool-card compact-card"><span className="loading-dot" />正在执行即时查询…</div>;
        }
        const parsed = parseResult<InstantToolResult | { ok: false; message: string }>(result);
        if (!parsed) return <div className="tool-card compact-card error-card" role="alert">即时工具结果无法解析，未生成图表。</div>;
        const selection = selectionRequiredOf(parsed);
        if (selection) {
          return <ClusterSelectionCard toolCallId={toolCallId} message={selection.message} clusters={selection.clusters} />;
        }
        if (!parsed.ok) return <div className="tool-card compact-card error-card" role="alert">{parsed.message}</div>;
        if (!parsed.visualization || parsed.visualization.exploration) {
          return <GenericToolResult name="query_instant" result={parsed} status="complete" />;
        }
        return <InstantChart result={parsed} />;
      },
    },
    [],
  );

  useDefaultRenderTool(
    {
      render: ({ name, result, status }) => <GenericToolResult name={name} result={result} status={status} />,
    },
    [],
  );

  return null;
}
