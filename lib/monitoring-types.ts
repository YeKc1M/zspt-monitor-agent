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

export interface ChoiceOption {
  id: string;
  label: string;
}

/**
 * 服务端工具返回的通用单选信封：前端 request_choice 只携带 choiceId，
 * 候选列表永远以这里的服务端结果为准。message/clusters 为旧版读取方式保留。
 */
export interface ChoiceEnvelope {
  ok: true;
  status: "selection_required";
  choiceId: string;
  prompt: string;
  options: ChoiceOption[];
  message: string;
  clusters?: ClusterInfo[];
}

export interface NamespaceEvidence {
  namespace: string;
  series: number;
}

export interface ServiceNamespacesWindow {
  start: string;
  end: string;
  lookbackSeconds: number;
}
