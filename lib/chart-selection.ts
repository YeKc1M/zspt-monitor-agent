import type {
  ChartIntent,
  InstantSample,
  RangeSeries,
  RequestedChartType,
  Visualization,
} from "./monitoring-types";

export interface ChartRequest {
  chartIntent?: ChartIntent;
  chartType?: RequestedChartType;
  statistic?: string;
  compositionComplete?: boolean;
}

function labelKey(labels: Record<string, string>): string {
  return JSON.stringify(Object.entries(labels).sort(([a], [b]) => a.localeCompare(b)));
}

export function selectInstantVisualization(
  request: ChartRequest,
  samples: InstantSample[],
  truncated: boolean,
): Visualization {
  const intent = request.chartIntent ?? "auto";
  const base = {
    intent,
    requested: request.chartType,
    statistic: request.statistic,
    exploration: request.chartIntent === undefined && request.chartType === undefined,
  };
  const valid = samples.filter((sample) => Number.isFinite(sample.point.value));
  if (valid.length === 0) {
    return { ...base, type: "empty", reason: "没有可用于绘图的有效数值" };
  }
  if (valid.length === 1) {
    return {
      ...base,
      type: "number",
      reason: samples.length > 1 || request.chartType && request.chartType !== "number"
        ? "仅有 1 个有效值，已改用数值卡；其他样本未补零"
        : undefined,
    };
  }

  let type: RequestedChartType = request.chartType ?? (intent === "composition" ? "pie" : intent === "single" ? "number" : "bar");
  let reason: string | undefined;
  const independent = intent === "ranking" || intent === "independent_rates" || /错误率|error[ _-]?rate/i.test(request.statistic ?? "");

  if (type === "line") {
    type = "bar";
    reason = "即时类别数据不是时间趋势，已改用柱状图";
  } else if (type === "number") {
    type = "bar";
    reason = "存在多个有效类别，已改用柱状图";
  } else if (type === "pie") {
    const keys = new Set(samples.map((sample) => labelKey(sample.labels)));
    const positiveCount = valid.filter((sample) => (sample.point.value ?? 0) > 0).length;
    const total = valid.reduce((sum, sample) => sum + (sample.point.value ?? 0), 0);
    if (intent !== "composition" || independent) {
      reason = "比较、排名或服务独立错误率不是可相加组成，已改用柱状图";
    } else if (request.compositionComplete !== true) {
      reason = "组成类别完整性未确认，已改用柱状图，不计算全量占比";
    } else if (truncated) {
      reason = "结果已截断，不能代表完整组成，已改用柱状图且不计算全量占比";
    } else if (valid.length !== samples.length) {
      reason = "组成中存在缺失或非有限值，已改用柱状图且未补零";
    } else if (valid.some((sample) => (sample.point.value ?? 0) < 0)) {
      reason = "组成中存在负值，不能作为饼图扇区，已改用柱状图";
    } else if (keys.size !== samples.length || samples.some((sample) => Object.keys(sample.labels).length === 0)) {
      reason = "组成类别为空或重复，无法确认互斥语义，已改用柱状图";
    } else if (!Number.isFinite(total)) {
      reason = "组成总量溢出，无法计算有限总量和占比，已改用柱状图";
    } else if (positiveCount < 2 || total <= 0) {
      reason = "饼图至少需要两个正值类别且总量大于零，已改用柱状图";
    }
    if (reason) type = "bar";
  }

  return { ...base, type, reason };
}

export function selectRangeVisualization(request: ChartRequest, series: RangeSeries[]): Visualization {
  const intent = request.chartIntent ?? "trend";
  const base = { intent, requested: request.chartType, statistic: request.statistic };
  const valid = series.flatMap((item) => item.points).filter((point) => Number.isFinite(point.value));
  if (valid.length === 0) return { ...base, type: "empty", reason: "没有可用于绘图的有效数值" };
  if (valid.length === 1) {
    return { ...base, type: "number", reason: "区间内仅有 1 个有效样本，已改用数值卡" };
  }
  if (request.chartType && request.chartType !== "line") {
    return { ...base, type: "line", reason: "时间序列用于观察趋势，已改用折线图" };
  }
  if (intent !== "auto" && intent !== "trend") {
    return { ...base, type: "line", reason: "区间结果是时间序列，已按趋势使用折线图" };
  }
  return { ...base, type: "line" };
}
