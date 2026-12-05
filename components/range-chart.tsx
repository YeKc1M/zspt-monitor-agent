"use client";

import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { RangeToolResult, Visualization } from "@/lib/monitoring-types";
import { buildChartRows } from "@/lib/chart-data";

const COLORS = ["#2563eb", "#059669", "#d97706", "#dc2626", "#7c3aed", "#0891b2", "#db2777", "#65a30d"];

const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const fullTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function seriesName(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return "值";
  return entries.map(([key, value]) => `${key}="${value}"`).join(", ");
}

function formatValue(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "缺失";
}

export function RangeChart({ result }: { result: RangeToolResult }) {
  const { rows, truncated: chartTruncated } = buildChartRows(result);
  const gapCount = result.series.reduce(
    (count, series) => count + series.points.filter((point) => point.value === null).length,
    0,
  );
  const validPoints = result.series.flatMap((series) => series.points).filter((point) => point.value !== null);
  const hasFinitePoints = validPoints.length > 0;
  const visualization: Visualization = result.visualization ?? { type: hasFinitePoints ? "line" : "empty", intent: "trend" };
  const singlePoint = visualization.type === "number" ? validPoints[0] : undefined;

  return (
    <section className="tool-card range-card" data-testid="query-range-chart" data-chart-type={visualization.type} data-series-count={result.series.length} data-gap-count={gapCount}>
      <div className="tool-card-heading">
        <div>
          <span className="eyebrow">PROMQL 趋势</span>
          <h2>监控区间查询</h2>
        </div>
        <span className="status-badge">已完成</span>
      </div>

      <dl className="query-metadata">
        <div><dt>集群</dt><dd>{result.cluster.name}（{result.cluster.id}）</dd></div>
        <div><dt>时间范围</dt><dd>{fullTimeFormatter.format(new Date(result.range.start))} 至 {fullTimeFormatter.format(new Date(result.range.end))}（北京时间）</dd></div>
        <div><dt>步长 / 单位</dt><dd>{result.step} / {result.unit}</dd></div>
      </dl>

      {visualization.statistic && <div className="statistic-block" data-testid="chart-statistic"><span>统计口径</span><p>{visualization.statistic}</p></div>}
      <div className="promql-block"><span>可核对 PromQL</span><code>{result.promql}</code></div>
      {visualization.reason && <p className="notice warning" data-testid="chart-fallback-reason" role="status">{visualization.reason}</p>}

      {singlePoint ? (
        <div className="number-result" data-testid="range-number" data-value={singlePoint.value ?? undefined}>
          <span>{fullTimeFormatter.format(singlePoint.timestamp * 1000)}（北京时间）</span>
          <strong>{singlePoint.value}<small>{result.unit === "未指定" ? "" : ` ${result.unit}`}</small></strong>
        </div>
      ) : !hasFinitePoints ? (
        <div className="empty-state" role="status">该时间范围内没有有效数值（可能全部缺失或为非有限值），未生成折线。</div>
      ) : (
        <div className="chart-wrap" aria-label="Prometheus 多序列折线图">
          <ResponsiveContainer width="100%" height={320}>
            <LineChart data={rows} margin={{ top: 12, right: 18, bottom: 8, left: 4 }}>
              <CartesianGrid stroke="#e2e8f0" strokeDasharray="3 3" vertical={false} />
              <XAxis
                dataKey="timestamp"
                type="number"
                domain={["dataMin", "dataMax"]}
                tickFormatter={(value: number) => timeFormatter.format(value * 1000)}
                tick={{ fill: "#64748b", fontSize: 11 }}
                minTickGap={36}
              />
              <YAxis
                unit={result.unit === "未指定" ? undefined : result.unit}
                tick={{ fill: "#64748b", fontSize: 11 }}
                width={72}
                domain={["auto", "auto"]}
              />
              <Tooltip
                labelFormatter={(value) => `${fullTimeFormatter.format(Number(value) * 1000)} 北京时间`}
                formatter={(value, name) => [formatValue(value), String(name)]}
                contentStyle={{ borderRadius: 10, border: "1px solid #dbe3ee", fontSize: 12 }}
              />
              <Legend formatter={(value: string) => <span title={value}>{value}</span>} />
              {result.series.map((series, index) => (
                <Line
                  key={`${seriesName(series.labels)}-${index}`}
                  type="monotone"
                  dataKey={`series_${index}`}
                  name={seriesName(series.labels)}
                  stroke={COLORS[index % COLORS.length]}
                  strokeWidth={2}
                  dot={rows.length <= 40 ? { r: 2 } : false}
                  activeDot={{ r: 4 }}
                  connectNulls={false}
                  isAnimationActive={false}
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}

      {gapCount > 0 && <p className="notice warning">有 {gapCount} 个缺失或非有限样本，图中保留断点，未补零。</p>}
      {result.message && <p className="notice" role="status">{result.message}</p>}
      {(result.truncated || chartTruncated) && !result.message && <p className="notice warning">结果已截断，请缩小范围或减少序列。</p>}
      {chartTruncated && <p className="notice warning">图表采样网格过密，仅展示前 240 个时间位置。</p>}
    </section>
  );
}
