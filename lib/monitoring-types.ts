export interface ClusterInfo {
  id: string;
  name: string;
}

export interface SamplePoint {
  timestamp: number;
  value: number | null;
}

export interface RangeSeries {
  labels: Record<string, string>;
  points: SamplePoint[];
}

export type ChartIntent = "auto" | "trend" | "comparison" | "ranking" | "independent_rates" | "composition" | "single";
export type RequestedChartType = "line" | "bar" | "pie" | "number";
export type ResolvedChartType = RequestedChartType | "empty";

export interface Visualization {
  type: ResolvedChartType;
  intent: ChartIntent;
  requested?: RequestedChartType;
  reason?: string;
  statistic?: string;
  exploration?: boolean;
}

export interface InstantSample {
  labels: Record<string, string>;
  point: SamplePoint;
}

export interface InstantToolResult {
  ok: true;
  status: "ok";
  cluster: ClusterInfo;
  promql: string;
  unit: string;
  samples: InstantSample[];
  truncated: boolean;
  visualization: Visualization;
  message?: string;
}

export interface RangeToolResult {
  ok: true;
  status: "ok";
  cluster: ClusterInfo;
  promql: string;
  range: { start: string; end: string };
  step: string;
  stepSeconds: number;
  unit: string;
  series: RangeSeries[];
  truncated: boolean;
  visualization?: Visualization;
  message?: string;
}

export interface ToolErrorResult {
  ok: false;
  code: string;
  message: string;
}
