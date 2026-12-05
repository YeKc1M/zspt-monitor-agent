import type { RuntimeConfig } from "./config";
import { debugError, debugLog } from "./debug-log";
import type {
  ClusterInfo,
  RangeSeries,
  RangeToolResult,
  SamplePoint,
} from "./monitoring-types";

const PLATFORM_ORIGIN = "https://zspt.myzsjd.com";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SERIES = 12;
const MAX_POINTS_PER_SERIES = 240;

export class MonitoringError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface RequestOptions {
  path: string;
  query?: Record<string, string | number | undefined>;
  timeoutMs?: number;
}

export interface PlatformClient {
  listClusters(): Promise<ClusterInfo[]>;
  listMetricNames(clusterId: string): Promise<string[]>;
  queryInstant(
    clusterId: string,
    promql: string,
    time?: string,
  ): Promise<{ samples: Array<{ labels: Record<string, string>; point: SamplePoint }>; truncated: boolean }>;
  queryRange(
    clusterId: string,
    promql: string,
    range: { start: number; end: number; step: number },
    unit: string,
    cluster: ClusterInfo,
  ): Promise<Omit<RangeToolResult, "visualization">>;
}

function mockPlatformEnabled(): boolean {
  return process.env.NODE_ENV !== "production" && process.env.ENABLE_MOCK_SERVICES === "true";
}

function queryTimeout(productionTimeout: number): number {
  return mockPlatformEnabled() ? 500 : productionTimeout;
}

function platformOrigin(): string {
  if (mockPlatformEnabled() && process.env.MOCK_PLATFORM_ORIGIN) {
    const mock = new URL(process.env.MOCK_PLATFORM_ORIGIN);
    if (
      mock.protocol === "http:" &&
      (mock.hostname === "127.0.0.1" || mock.hostname === "localhost")
    ) {
      return mock.origin;
    }
    throw new MonitoringError("CONFIG", "模拟平台地址只能是本机 HTTP 地址");
  }
  return PLATFORM_ORIGIN;
}

async function readJson(response: Response): Promise<unknown> {
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > MAX_RESPONSE_BYTES || !response.body) {
    if (length > MAX_RESPONSE_BYTES) {
      await response.body?.cancel();
      throw new MonitoringError("TOO_LARGE", "上游响应过大，请缩小查询范围");
    }
  }

  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new MonitoringError("TOO_LARGE", "上游响应过大，请缩小查询范围");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new MonitoringError("BAD_RESPONSE", "上游返回了无法解析的响应");
    }
  }

  try {
    return await response.json();
  } catch {
    throw new MonitoringError("BAD_RESPONSE", "上游返回了无法解析的响应");
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MonitoringError("BAD_RESPONSE", "上游响应结构不符合预期");
  }
  return value as Record<string, unknown>;
}

function parsePoint(value: unknown): SamplePoint {
  if (!Array.isArray(value) || value.length < 2) {
    throw new MonitoringError("BAD_RESPONSE", "上游样本结构不符合预期");
  }
  const timestamp = Number(value[0]);
  const sample = Number(value[1]);
  if (!Number.isFinite(timestamp)) {
    throw new MonitoringError("BAD_RESPONSE", "上游样本时间戳无效");
  }
  return { timestamp, value: Number.isFinite(sample) ? sample : null };
}

function labelsOf(value: unknown): Record<string, string> {
  const record = asRecord(value);
  return Object.fromEntries(
    Object.entries(record)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .slice(0, 30),
  );
}

function ensurePrometheusSuccess(payload: unknown): Record<string, unknown> {
  const body = asRecord(payload);
  if (body.status !== "success") {
    throw new MonitoringError("QUERY_FAILED", "Prometheus 查询失败，请检查 PromQL 和查询条件");
  }
  return body;
}

export function createPlatformClient(config: RuntimeConfig): PlatformClient {
  const authorization = `Basic ${Buffer.from(`${config.accessKey}:${config.secretKey}`).toString("base64")}`;

  async function request<T>({ path, query, timeoutMs = 10_000 }: RequestOptions): Promise<T> {
    const startedAt = performance.now();
    const url = new URL(path, platformOrigin());
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    debugLog("upstream.request", {
      origin: url.origin,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      timeoutMs,
    });

    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: authorization },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      debugError("upstream.network_error", error, {
        path: url.pathname,
        durationMs: Math.round(performance.now() - startedAt),
      });
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new MonitoringError("TIMEOUT", "上游请求超时，请缩小时间范围或稍后重试");
      }
      throw new MonitoringError("UPSTREAM_UNAVAILABLE", "无法连接监控平台或平台拒绝跳转，请稍后重试");
    }

    if (!response.ok) {
      debugLog("upstream.http_error", {
        path: url.pathname,
        status: response.status,
        durationMs: Math.round(performance.now() - startedAt),
      });
      if (response.status === 401 || response.status === 403) {
        throw new MonitoringError("PERMISSION", "平台拒绝访问，请检查 AK/SK 权限和集群授权");
      }
      if (response.status === 400 || response.status === 422) {
        throw new MonitoringError("INVALID_QUERY", "查询参数或 PromQL 无效，请检查后重试");
      }
      if (response.status === 408 || response.status === 504 || response.status === 503) {
        throw new MonitoringError("TIMEOUT", "上游查询超时或暂不可用，请缩小范围后重试");
      }
      if (response.status === 429) {
        throw new MonitoringError("RATE_LIMIT", "上游请求过于频繁，请稍后重试");
      }
      throw new MonitoringError("UPSTREAM_ERROR", `监控平台请求失败（HTTP ${response.status}）`);
    }

    try {
      const payload = (await readJson(response)) as T;
      debugLog("upstream.response", {
        path: url.pathname,
        status: response.status,
        contentLength: Number(response.headers.get("content-length") ?? 0),
        durationMs: Math.round(performance.now() - startedAt),
      });
      return payload;
    } catch (error) {
      debugError("upstream.response_error", error, {
        path: url.pathname,
        durationMs: Math.round(performance.now() - startedAt),
      });
      if (error instanceof MonitoringError) throw error;
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new MonitoringError("TIMEOUT", "读取上游响应超时，请缩小时间范围或稍后重试");
      }
      throw new MonitoringError("UPSTREAM_UNAVAILABLE", "读取上游响应失败，请稍后重试");
    }
  }

  function prometheusPath(clusterId: string, endpoint: string): string {
    return `/api/cloud/clusters/${encodeURIComponent(clusterId)}/prometheus/api/v1/${endpoint}`;
  }

  return {
    async listClusters() {
      const payload = asRecord(await request<unknown>({ path: "/api/cloud/clusters" }));
      if (!Array.isArray(payload.items)) {
        throw new MonitoringError("BAD_RESPONSE", "集群列表响应结构不符合预期");
      }
      return payload.items.slice(0, 50).map((item) => {
        const cluster = asRecord(item);
        if (typeof cluster.id !== "string" || !cluster.id) {
          throw new MonitoringError("BAD_RESPONSE", "集群列表包含无效 ID");
        }
        return {
          id: cluster.id,
          name: typeof cluster.name === "string" && cluster.name ? cluster.name : cluster.id,
        };
      });
    },

    async listMetricNames(clusterId) {
      const data = ensurePrometheusSuccess(
        await request<unknown>({ path: prometheusPath(clusterId, "label/__name__/values") }),
      );
      if (!Array.isArray(data.data)) {
        throw new MonitoringError("BAD_RESPONSE", "指标名列表响应结构不符合预期");
      }
      return data.data.filter((name): name is string => typeof name === "string").slice(0, 5000);
    },

    async queryInstant(clusterId, promql, time) {
      const body = ensurePrometheusSuccess(
        await request<unknown>({
          path: prometheusPath(clusterId, "query"),
          query: { query: promql, time, timeout: "15s", limit: 50 },
          timeoutMs: queryTimeout(20_000),
        }),
      );
      const data = asRecord(body.data);
      const samples: Array<{ labels: Record<string, string>; point: SamplePoint }> = [];
      if (data.resultType === "scalar" || data.resultType === "string") {
        samples.push({ labels: {}, point: parsePoint(data.result) });
        return { samples, truncated: false };
      }
      if (data.resultType !== "vector" || !Array.isArray(data.result)) {
        throw new MonitoringError("BAD_RESPONSE", "即时查询没有返回向量或标量数据");
      }
      for (const item of data.result.slice(0, 20)) {
        const row = asRecord(item);
        samples.push({ labels: labelsOf(row.metric), point: parsePoint(row.value) });
      }
      return { samples, truncated: data.result.length > 20 };
    },

    async queryRange(clusterId, promql, range, unit, cluster) {
      const body = ensurePrometheusSuccess(
        await request<unknown>({
          path: prometheusPath(clusterId, "query_range"),
          query: {
            query: promql,
            start: range.start,
            end: range.end,
            step: `${range.step}s`,
            timeout: "20s",
            limit: 50,
          },
          timeoutMs: queryTimeout(25_000),
        }),
      );
      const data = asRecord(body.data);
      if (data.resultType !== "matrix" || !Array.isArray(data.result)) {
        throw new MonitoringError("BAD_RESPONSE", "区间查询没有返回矩阵数据");
      }
      const series: RangeSeries[] = data.result.slice(0, MAX_SERIES).map((item) => {
        const row = asRecord(item);
        const values = Array.isArray(row.values) ? row.values : [];
        return {
          labels: labelsOf(row.metric),
          points: values.slice(0, MAX_POINTS_PER_SERIES).map(parsePoint),
        };
      });
      const truncated =
        data.result.length > MAX_SERIES ||
        data.result.some((item) => {
          const row = asRecord(item);
          return Array.isArray(row.values) && row.values.length > MAX_POINTS_PER_SERIES;
        });
      const result: Omit<RangeToolResult, "visualization"> = {
        ok: true,
        status: "ok",
        cluster,
        promql,
        range: {
          start: new Date(range.start * 1000).toISOString(),
          end: new Date(range.end * 1000).toISOString(),
        },
        step: `${range.step}s`,
        stepSeconds: range.step,
        unit,
        series,
        truncated,
      };
      if (series.length === 0 || series.every((item) => item.points.length === 0)) {
        result.message = "查询成功，但该时间范围内没有数据";
      } else if (truncated) {
        result.message = "结果已截断，请缩小时间范围或减少序列";
      }
      return result;
    },
  };
}
