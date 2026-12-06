import { randomUUID } from "node:crypto";
import { defineTool } from "@copilotkit/runtime/v2";
import { z } from "zod";
import type { RuntimeConfig } from "./config";
import { debugError, debugLog } from "./debug-log";
import { createPlatformClient, MonitoringError, type PlatformClient } from "./prometheus-client";
import type { ChoiceEnvelope, ChoiceOption, ClusterInfo, ToolErrorResult } from "./monitoring-types";
import { selectInstantVisualization, selectRangeVisualization, type ChartRequest } from "./chart-selection";

const clusterIdSchema = z
  .string()
  .max(200)
  .optional()
  .describe("已从可访问列表确认的集群 ID；未选择时省略，不要编造");

const filterSchema = z.string().max(200).optional();
const queryFields = {
  clusterId: clusterIdSchema,
  promql: z.string().max(4000).optional().describe("完整 PromQL（用户直接给出或根据已确认指标构建）；与 metric 二选一"),
  metric: z.string().max(300).optional().describe("已通过 find_metrics 确认的指标名；与 promql 二选一"),
  namespace: filterSchema.describe("确认存在 namespace 标签后使用的精确过滤值"),
  workload: filterSchema.describe("确认存在 workload 标签后使用的精确过滤值"),
  service: filterSchema.describe("确认存在 service 标签后使用的精确过滤值"),
  labels: z
    .record(z.string().max(100), z.string().max(200))
    .optional()
    .describe("已从即时样本确认的其他精确标签键值，不得猜测"),
  unit: z.string().max(32).optional().describe("数值单位，例如 %、核、字节、请求/秒"),
  chartIntent: z.enum(["auto", "trend", "comparison", "ranking", "independent_rates", "composition", "single"]).optional().describe("图形语义：趋势、比较、排名、独立错误率、可相加组成或单值；探索标签时省略"),
  chartType: z.enum(["line", "bar", "pie", "number"]).optional().describe("用户显式要求的图形；服务端会在语义不适用时回退并说明"),
  statistic: z.string().max(300).optional().describe("统计口径，例如过去 1 小时各服务平均请求速率；趋势瞬时值可省略"),
  compositionComplete: z.boolean().optional().describe("仅 composition 使用：确认类别互斥、可相加、同单位且覆盖完整总体；无法确认时必须省略或 false"),
};

type QueryInput = ChartRequest & {
  clusterId?: string;
  promql?: string;
  metric?: string;
  namespace?: string;
  workload?: string;
  service?: string;
  labels?: Record<string, string>;
  unit?: string;
};

function summarizeToolResult(result: unknown): Record<string, unknown> {
  if (!result || typeof result !== "object") return {};
  const value = result as Record<string, unknown>;
  const series = Array.isArray(value.series) ? value.series : undefined;
  return {
    ok: value.ok,
    status: value.status,
    ...(typeof value.code === "string" ? { code: value.code } : {}),
    ...(Array.isArray(value.clusters) ? { clusterCount: value.clusters.length } : {}),
    ...(Array.isArray(value.metrics) ? { returnedMetrics: value.metrics.length, matchedCount: value.matchedCount } : {}),
    ...(Array.isArray(value.samples) ? { sampleCount: value.samples.length } : {}),
    ...(series ? {
      seriesCount: series.length,
      pointCount: series.reduce((total, item) => {
        const points = item && typeof item === "object" ? (item as Record<string, unknown>).points : undefined;
        return total + (Array.isArray(points) ? points.length : 0);
      }, 0),
    } : {}),
    ...(typeof value.truncated === "boolean" ? { truncated: value.truncated } : {}),
  };
}

async function executeLoggedTool<T>(
  name: string,
  input: object,
  execute: () => Promise<T>,
): Promise<T | ToolErrorResult> {
  const startedAt = performance.now();
  debugLog("tool.start", { tool: name, input });
  try {
    const result = await execute();
    debugLog("tool.success", {
      tool: name,
      durationMs: Math.round(performance.now() - startedAt),
      ...summarizeToolResult(result),
    });
    return result;
  } catch (error) {
    debugError("tool.error", error, {
      tool: name,
      durationMs: Math.round(performance.now() - startedAt),
    });
    return errorResult(error);
  }
}

function errorResult(error: unknown): ToolErrorResult {
  if (error instanceof MonitoringError) {
    return { ok: false, code: error.code, message: error.message };
  }
  return { ok: false, code: "INTERNAL", message: "监控查询失败，请稍后重试" };
}

function parseTime(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const numeric = Number(value);
  const timestamp = Number.isFinite(numeric) && value.trim() !== "" ? numeric : Date.parse(value) / 1000;
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    throw new MonitoringError("INVALID_TIME", "时间必须是 Unix 秒或有效的 ISO 8601 时间");
  }
  return timestamp;
}

export function adaptiveStep(start: number, end: number, requested?: number): number {
  if (requested !== undefined && (!Number.isFinite(requested) || requested < 1)) {
    throw new MonitoringError("INVALID_STEP", "step 必须是大于等于 1 秒的数值");
  }
  const needed = Math.ceil((end - start) / 180);
  const candidates = [1, 5, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600];
  return requested ?? candidates.find((candidate) => candidate >= needed) ?? 86400;
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

interface RangeWindowInput {
  start?: string;
  end?: string;
  lookbackSeconds?: number;
}

interface NormalizedWindow {
  start: number;
  end: number;
  lookbackSeconds: number;
}

/** 归一化趋势/发现查询共用的窗口：默认最近 1 小时，lookbackSeconds 与显式 start 互斥，最长 7 天。 */
export function normalizeRangeWindow(input: RangeWindowInput): NormalizedWindow {
  if (input.start && input.lookbackSeconds !== undefined) {
    throw new MonitoringError("INVALID_TIME", "lookbackSeconds 与显式 start 不能同时提供");
  }
  const now = Math.floor(Date.now() / 1000);
  const end = parseTime(input.end, now);
  const lookback = input.lookbackSeconds ?? 3600;
  const start = input.start ? parseTime(input.start, end - lookback) : end - lookback;
  if (end <= start) throw new MonitoringError("INVALID_TIME", "end 必须晚于 start");
  if (end - start > 7 * 86400) {
    throw new MonitoringError("INVALID_TIME", "单次趋势查询最长支持 7 天");
  }
  return { start, end, lookbackSeconds: end - start };
}

function buildPromql(input: QueryInput): string {
  if (Boolean(input.promql) === Boolean(input.metric)) {
    throw new MonitoringError("INVALID_QUERY", "promql 和 metric 必须且只能提供一个");
  }
  if (input.promql) {
    if (input.namespace || input.workload || input.service || input.labels) {
      throw new MonitoringError(
        "INVALID_QUERY",
        "使用完整 PromQL 时请将过滤条件写入表达式，不要另传标签参数",
      );
    }
    return input.promql;
  }

  const metric = input.metric!;
  if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(metric)) {
    throw new MonitoringError("INVALID_QUERY", "指标名格式无效，请通过 find_metrics 确认");
  }
  const labels: Record<string, string> = { ...input.labels };
  for (const key of ["namespace", "workload", "service"] as const) {
    if (input[key]) labels[key] = input[key]!;
  }
  for (const key of Object.keys(labels)) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
      throw new MonitoringError("INVALID_QUERY", "标签名格式无效");
    }
  }
  const selector = Object.entries(labels)
    .map(([key, value]) => `${key}="${escapeLabel(value)}"`)
    .join(",");
  return selector ? `${metric}{${selector}}` : metric;
}

export function createChoiceEnvelope(
  prompt: string,
  options: ChoiceOption[],
  extra: { clusters?: ClusterInfo[] } = {},
): ChoiceEnvelope {
  return {
    ok: true,
    status: "selection_required",
    choiceId: `choice-${randomUUID()}`,
    prompt,
    options,
    message: prompt,
    ...(extra.clusters ? { clusters: extra.clusters } : {}),
  };
}

export async function resolveCluster(
  client: PlatformClient,
  clusterId?: string,
): Promise<
  | { ready: true; cluster: ClusterInfo }
  | { ready: false; result: ChoiceEnvelope }
> {
  const clusters = await client.listClusters();
  if (clusters.length === 0) {
    throw new MonitoringError("EMPTY", "当前账号没有可访问的集群");
  }
  if (clusterId) {
    const cluster = clusters.find((item) => item.id === clusterId);
    if (!cluster) {
      throw new MonitoringError("CLUSTER_NOT_FOUND", "集群 ID 不在当前账号的可访问列表中，请重新选择");
    }
    return { ready: true, cluster };
  }
  if (clusters.length === 1) return { ready: true, cluster: clusters[0] };
  return {
    ready: false,
    result: createChoiceEnvelope(
      "有多个可访问集群，请先选择一个集群",
      clusters.map((cluster) => ({ id: cluster.id, label: cluster.name })),
      { clusters },
    ),
  };
}

export function createMonitoringTools(config: RuntimeConfig) {
  const client = createPlatformClient(config);

  const listClusters = defineTool({
    name: "list_clusters",
    description: "列出当前服务端凭据可访问的 Kubernetes 集群，返回可用于后续查询的 ID；需要用户选择集群时传 requestSelection=true",
    parameters: z.object({
      requestSelection: z
        .boolean()
        .optional()
        .describe("查询未指定集群且有多个可访问集群、需要用户选择时传 true，返回 selection_required 供前端展示选择卡片；默认 false 仅被动列出集群"),
    }),
    execute: async (input) => executeLoggedTool("list_clusters", input, async () => {
      const clusters = await client.listClusters();
      if (input.requestSelection === true && clusters.length > 1) {
        return createChoiceEnvelope(
          "有多个可访问集群，请先选择一个集群",
          clusters.map((cluster) => ({ id: cluster.id, label: cluster.name })),
          { clusters },
        );
      }
      return {
        ok: true,
        status: "ok",
        clusters,
        message: clusters.length === 0 ? "当前账号没有可访问的集群" : undefined,
      };
    }),
  });

  const findMetrics = defineTool({
    name: "find_metrics",
    description: "在已选集群中按关键词查找真实 Prometheus 指标名；服务查询前先确认指标",
    parameters: z.object({
      clusterId: clusterIdSchema,
      search: z.string().max(100).optional().describe("指标名中包含的关键词，例如 cpu、memory、http"),
    }),
    execute: async ({ clusterId, search }) => executeLoggedTool("find_metrics", { clusterId, search }, async () => {
      const selected = await resolveCluster(client, clusterId);
      if (!selected.ready) return selected.result;
      const allNames = await client.listMetricNames(selected.cluster.id);
      const keyword = search?.toLowerCase();
      const matched = keyword ? allNames.filter((name) => name.toLowerCase().includes(keyword)) : allNames;
      return {
        ok: true,
        status: "ok",
        cluster: selected.cluster,
        metrics: matched.slice(0, 100),
        matchedCount: matched.length,
        truncated: matched.length > 100,
        message: matched.length === 0 ? "没有找到匹配的指标，请更换关键词" : undefined,
      };
    }),
  });

  const queryInstant = defineTool({
    name: "query_instant",
    description: "执行即时 PromQL 查询并返回真实样本及标签，可用于确认服务指标的标签",
    parameters: z.object({
      ...queryFields,
      time: z.string().max(100).optional().describe("可选 Unix 秒或 ISO 8601 时间，默认上游当前时间"),
    }),
    execute: async (input: QueryInput & { time?: string }) => executeLoggedTool("query_instant", input, async () => {
      const selected = await resolveCluster(client, input.clusterId);
      if (!selected.ready) return selected.result;
      const promql = buildPromql(input);
      if (input.time) parseTime(input.time, 0);
      const result = await client.queryInstant(selected.cluster.id, promql, input.time);
      return {
        ok: true,
        status: "ok",
        cluster: selected.cluster,
        promql,
        unit: input.unit ?? "未指定",
        samples: result.samples,
        truncated: result.truncated,
        visualization: selectInstantVisualization(input, result.samples, result.truncated),
        message:
          result.samples.length === 0
            ? "查询成功，但没有数据"
            : result.truncated
              ? "结果已截断，请增加标签过滤"
              : undefined,
      };
    }),
  });

  const queryRange = defineTool({
    name: "query_range",
    description: "执行区间 PromQL 查询，默认最近 1 小时并自适应步长；结果可直接用于多序列趋势图",
    parameters: z.object({
      ...queryFields,
      start: z.string().max(100).optional().describe("Unix 秒或 ISO 8601；与 lookbackSeconds 互斥"),
      end: z.string().max(100).optional().describe("Unix 秒或 ISO 8601；省略时默认当前时间"),
      lookbackSeconds: z.number().int().min(1).max(604800).optional().describe("最近多少秒，例如最近 5 分钟传 300；由服务端 now 计算，与 start 互斥"),
      step: z.number().optional().describe("可选步长秒数；省略时按区间自适应"),
    }),
    execute: async (input: QueryInput & { start?: string; end?: string; lookbackSeconds?: number; step?: number }) =>
      executeLoggedTool("query_range", input, async () => {
        const selected = await resolveCluster(client, input.clusterId);
        if (!selected.ready) return selected.result;
        const promql = buildPromql(input);
        const window = normalizeRangeWindow(input);
        const step = adaptiveStep(window.start, window.end, input.step);
        const result = await client.queryRange(
          selected.cluster.id,
          promql,
          { start: window.start, end: window.end, step },
          input.unit ?? "未指定",
          selected.cluster,
        );
        return { ...result, visualization: selectRangeVisualization(input, result.series) };
      }),
  });

  const findServiceNamespaces = defineTool({
    name: "find_service_namespaces",
    description:
      "服务请求未指明 namespace 且同名服务可能存在于多个 namespace 时，用已确认指标和精确 service 标签值发现该服务实际出现的 namespace；在最终查询相同的时间窗口末端评估，返回证据、集群和归一化窗口",
    parameters: z.object({
      clusterId: clusterIdSchema,
      metric: z
        .string()
        .max(300)
        .describe("已通过 find_metrics 确认的指标名，不得猜测"),
      service: z
        .string()
        .max(200)
        .describe("已从即时样本确认的 service 标签精确值"),
      start: z.string().max(100).optional().describe("与最终趋势查询一致的 Unix 秒或 ISO 8601；与 lookbackSeconds 互斥"),
      end: z.string().max(100).optional().describe("与最终趋势查询一致的 Unix 秒或 ISO 8601；省略时默认当前时间"),
      lookbackSeconds: z.number().int().min(1).max(604800).optional().describe("与最终趋势查询一致的最近秒数；省略时默认最近 1 小时"),
    }),
    execute: async (input: {
      clusterId?: string;
      metric: string;
      service: string;
      start?: string;
      end?: string;
      lookbackSeconds?: number;
    }) =>
      executeLoggedTool("find_service_namespaces", input, async () => {
        const selected = await resolveCluster(client, input.clusterId);
        if (!selected.ready) return selected.result;
        const metric = input.metric.trim();
        if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(metric)) {
          throw new MonitoringError("INVALID_QUERY", "指标名格式无效，请通过 find_metrics 确认");
        }
        const service = input.service.trim();
        if (!service) {
          throw new MonitoringError("INVALID_QUERY", "service 必须是已确认的精确标签值");
        }
        const window = normalizeRangeWindow(input);
        const windowSeconds = Math.round(window.end - window.start);
        const promql = `count by (namespace) (count_over_time(${metric}{service="${escapeLabel(service)}",namespace!=""}[${windowSeconds}s]))`;
        const result = await client.queryInstant(selected.cluster.id, promql, String(window.end));
        const namespaces = result.samples
          .filter((sample) => typeof sample.labels.namespace === "string" && sample.labels.namespace !== "")
          .map((sample) => ({
            namespace: sample.labels.namespace,
            series: sample.point.value ?? 0,
          }));
        const evidence = {
          cluster: selected.cluster,
          service,
          metric,
          promql,
          window: {
            start: new Date(window.start * 1000).toISOString(),
            end: new Date(window.end * 1000).toISOString(),
            lookbackSeconds: window.lookbackSeconds,
          },
          namespaces,
        };
        if (result.truncated) {
          return {
            ok: true,
            status: "scope_required",
            ...evidence,
            message: "namespace 结果过多且已截断，无法可靠选择，请向用户确认明确的 namespace 后重试",
          };
        }
        if (namespaces.length === 0) {
          return {
            ok: true,
            status: "scope_required",
            ...evidence,
            message: "该时间窗口内没有找到此服务的任何 namespace 数据，请向用户确认服务名、时间范围或明确的 namespace",
          };
        }
        if (namespaces.length === 1) {
          return {
            ok: true,
            status: "ok",
            ...evidence,
            namespace: namespaces[0].namespace,
            message: `该服务只出现在 namespace ${namespaces[0].namespace}，已自动采用`,
          };
        }
        return {
          ...createChoiceEnvelope(
            `服务 ${service} 出现在多个 namespace，请选择一个`,
            namespaces.map((item) => ({
              id: item.namespace,
              label: `${item.namespace}（${item.series} 个序列）`,
            })),
          ),
          ...evidence,
        };
      }),
  });

  return [listClusters, findMetrics, queryInstant, queryRange, findServiceNamespaces];
}
