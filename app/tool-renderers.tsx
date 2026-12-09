"use client";

import { useDefaultRenderTool, useRenderTool } from "@copilotkit/react-core/v2";
import { z } from "zod";
import { LegacySelectionCard } from "@/components/choice";
import { classifyToolResult, parseToolJson } from "@/lib/tool-results";

const toolNames: Record<string, string> = {
  list_clusters: "可访问集群",
  find_metrics: "指标查找",
  query_instant: "即时查询",
  find_service_namespaces: "服务 namespace 发现",
};

function GenericToolResult({ name, result, status }: { name: string; result: unknown; status: string }) {
  if (status !== "complete") {
    return <div className="tool-card compact-card"><span className="loading-dot" />正在执行 {toolNames[name] ?? name}…</div>;
  }
  const parsed = parseToolJson(result) as
    | {
        ok?: boolean;
        message?: string;
        clusters?: Array<{ id: string; name: string }>;
        metrics?: string[];
        samples?: Array<{ labels: Record<string, string>; point: { timestamp: number; value: number | null } }>;
        promql?: string;
        unit?: string;
      }
    | undefined;
  if (!parsed || typeof parsed !== "object") {
    return <div className="tool-card compact-card error-card" role="alert">工具结果无法解析。</div>;
  }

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

function pendingCard(text: string) {
  return <div className="tool-card compact-card"><span className="loading-dot" />{text}</div>;
}

function errorCard(message: string) {
  return <div className="tool-card compact-card error-card" role="alert">{message}</div>;
}

function renderSelectionAware(name: string, result: unknown, status: string) {
  const classification = classifyToolResult(name, result, status);
  switch (classification.kind) {
    case "pending":
      return pendingCard(`正在执行 ${toolNames[name] ?? name}…`);
    case "selection-envelope":
      // 新版信封不再重复渲染摘要（选择与结果只出现在 request_choice 卡片上）。
      return null;
    case "legacy-selection":
      // 旧版无 choiceId 的历史结果保留原有集群卡展示。
      return <LegacySelectionCard message={classification.message} clusters={classification.clusters} />;
    default:
      return <GenericToolResult name={name} result={result} status={status} />;
  }
}

export function ToolRenderers() {
  useRenderTool(
    {
      name: "list_clusters",
      parameters: z.object({
        requestSelection: z.boolean().optional(),
      }),
      render: ({ result, status }) => renderSelectionAware("list_clusters", result, status),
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
      render: ({ result, status }) => renderSelectionAware("find_metrics", result, status),
    },
    [],
  );

  useRenderTool(
    {
      name: "find_service_namespaces",
      parameters: z.object({
        clusterId: z.string().optional(),
        metric: z.string(),
        service: z.string(),
      }),
      render: ({ result, status }) => renderSelectionAware("find_service_namespaces", result, status),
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
      render: ({ result, status }) => {
        const classification = classifyToolResult("query_range", result, status);
        switch (classification.kind) {
          case "pending":
            return pendingCard("正在查询区间数据并准备图表…");
          case "unparseable":
            return errorCard("图表工具结果无法解析，未生成数据。");
          case "selection-envelope":
            return null;
          case "legacy-selection":
            return <LegacySelectionCard message={classification.message} clusters={classification.clusters} />;
          case "error":
            return errorCard(classification.message);
          case "chart":
            // 图表卡片统一由主面板展示，聊天内不重复渲染。
            return null;
          default:
            return <GenericToolResult name="query_range" result={result} status="complete" />;
        }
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
      render: ({ result, status }) => {
        const classification = classifyToolResult("query_instant", result, status);
        switch (classification.kind) {
          case "pending":
            return pendingCard("正在执行即时查询…");
          case "unparseable":
            return errorCard("即时工具结果无法解析，未生成图表。");
          case "selection-envelope":
            return null;
          case "legacy-selection":
            return <LegacySelectionCard message={classification.message} clusters={classification.clusters} />;
          case "error":
            return errorCard(classification.message);
          case "chart":
            // 图表卡片统一由主面板展示，聊天内不重复渲染。
            return null;
          default:
            // 探索性查询等非图表即时结果保留原有数据卡。
            return <GenericToolResult name="query_instant" result={result} status="complete" />;
        }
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
