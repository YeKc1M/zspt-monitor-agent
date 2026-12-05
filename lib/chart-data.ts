import type { RangeToolResult } from "./monitoring-types";

export const MAX_CHART_ROWS = 240;
export type ChartRow = Record<string, number | null>;

export function buildChartRows(result: RangeToolResult): { rows: ChartRow[]; truncated: boolean } {
  const start = Date.parse(result.range.start) / 1000;
  const end = Date.parse(result.range.end) / 1000;
  const gridCount = Math.floor((end - start) / result.stepSeconds) + 1;
  let timestamps: number[];
  let truncated = false;

  if (gridCount >= 1 && gridCount <= MAX_CHART_ROWS) {
    timestamps = Array.from({ length: gridCount }, (_, index) => start + index * result.stepSeconds);
  } else {
    const actual = Array.from(
      new Set(result.series.flatMap((series) => series.points.map((point) => point.timestamp))),
    ).sort((a, b) => a - b);
    timestamps = [];
    actual.forEach((timestamp, index) => {
      if (timestamps.length >= MAX_CHART_ROWS) {
        truncated = true;
        return;
      }
      if (index > 0 && timestamp - actual[index - 1] > result.stepSeconds * 1.5) {
        timestamps.push(actual[index - 1] + result.stepSeconds);
      }
      if (timestamps.length < MAX_CHART_ROWS) timestamps.push(timestamp);
      else truncated = true;
    });
  }

  const rows = timestamps.map((timestamp) => {
    const row: ChartRow = { timestamp };
    result.series.forEach((series, seriesIndex) => {
      const point = series.points.find((item) => Math.abs(item.timestamp - timestamp) < 0.000001);
      row[`series_${seriesIndex}`] = point?.value ?? null;
    });
    return row;
  });
  return { rows, truncated };
}
