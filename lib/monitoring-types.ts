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
  message?: string;
}

export interface ToolErrorResult {
  ok: false;
  code: string;
  message: string;
}
