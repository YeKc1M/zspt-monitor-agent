"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { InstantToolResult } from "@/lib/monitoring-types";

const COLORS = ["#2563eb", "#059669", "#d97706", "#dc2626", "#7c3aed", "#0891b2", "#db2777", "#65a30d", "#4f46e5", "#0d9488", "#ea580c", "#be185d"];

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

function categoryName(labels: Record<string, string>, index: number): string {
  const entries = Object.entries(labels);
  return entries.length > 0 ? entries.map(([key, value]) => `${key}="${value}"`).join(", ") : `序列 ${index + 1}`;
}

function shortName(value: string): string {
  return value.length > 28 ? `${value.slice(0, 26)}…` : value;
}

export function InstantChart({ result }: { result: InstantToolResult }) {
  const type = result.visualization.type;
  const data = result.samples.map((sample, index) => ({
    name: categoryName(sample.labels, index),
    value: sample.point.value,
  }));
  const valid = data.filter((item) => Number.isFinite(item.value));
  const total = valid.reduce((sum, item) => sum + (item.value ?? 0), 0);
  const evaluationTime = result.samples[0]?.point.timestamp;
  const chartTitle = type === "pie" ? "组成分析" : type === "bar" ? "类别比较" : type === "number" ? "即时数值" : "即时查询";
  const unit = result.unit === "未指定" ? "" : ` ${result.unit}`;

  return (
    <section className="tool-card instant-card" data-testid="instant-chart" data-chart-type={type}>
      <div className="tool-card-heading">
        <div><span className="eyebrow">PROMQL 即时查询</span><h2>{chartTitle}</h2></div>
        <span className="status-badge">已完成</span>
      </div>

      <dl className="query-metadata">
        <div><dt>集群</dt><dd>{result.cluster.name}（{result.cluster.id}）</dd></div>
        <div><dt>评估时间</dt><dd>{evaluationTime ? `${fullTimeFormatter.format(evaluationTime * 1000)}（北京时间）` : "未返回样本时间"}</dd></div>
        <div><dt>单位</dt><dd>{result.unit}</dd></div>
      </dl>

      {result.visualization.statistic && <div className="statistic-block" data-testid="chart-statistic"><span>统计口径</span><p>{result.visualization.statistic}</p></div>}
      <div className="promql-block"><span>可核对 PromQL</span><code>{result.promql}</code></div>
      {result.visualization.reason && <p className="notice warning" data-testid="chart-fallback-reason" role="status">{result.visualization.reason}</p>}

      {type === "empty" && <div className="empty-state" data-testid="instant-empty" role="status">没有有效数值，未生成图表；缺失值未补零。</div>}

      {type === "number" && valid[0] && (
        <div className="number-result" data-testid="instant-number" data-value={valid[0].value ?? undefined}>
          <span>{valid[0].name}</span>
          <strong>{valid[0].value}<small>{unit}</small></strong>
        </div>
      )}

      {type === "bar" && (
        <div className="chart-wrap" data-testid="instant-bar" aria-label="Prometheus 类别柱状图">
          <ResponsiveContainer width="100%" height={330}>
            <BarChart data={valid} margin={{ top: 12, right: 18, bottom: 42, left: 8 }}>
              <CartesianGrid stroke="#e2e8f0" strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="name" tickFormatter={shortName} tick={{ fill: "#64748b", fontSize: 10 }} interval={0} />
              <YAxis
                unit={unit}
                tick={{ fill: "#64748b", fontSize: 11 }}
                width={76}
                domain={[(dataMin: number) => Math.min(0, dataMin), (dataMax: number) => Math.max(0, dataMax)]}
              />
              <Tooltip
                formatter={(value) => [`${String(value)}${unit}`, "原值"]}
                labelFormatter={(label) => shortName(String(label))}
                contentStyle={{ borderRadius: 10, border: "1px solid #dbe3ee", fontSize: 12 }}
              />
              <Bar dataKey="value" name={`原值${unit}`} fill="#2563eb" radius={[5, 5, 0, 0]} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}

      {type === "pie" && (
        <div className="chart-wrap" data-testid="instant-pie" aria-label="Prometheus 组成饼图">
          <ResponsiveContainer width="100%" height={330}>
            <PieChart>
              <Pie data={valid} dataKey="value" nameKey="name" cx="50%" cy="45%" innerRadius={52} outerRadius={98} paddingAngle={2} isAnimationActive={false}>
                {valid.map((item, index) => <Cell key={item.name} fill={COLORS[index % COLORS.length]} />)}
              </Pie>
              <Tooltip
                formatter={(value, name) => {
                  const raw = Number(value);
                  const percentage = total > 0 ? raw / total * 100 : 0;
                  return [`${raw}${unit}（${percentage.toFixed(1)}%）`, String(name)];
                }}
                contentStyle={{ borderRadius: 10, border: "1px solid #dbe3ee", fontSize: 12 }}
              />
              <Legend formatter={(value: string) => <span title={value}>{shortName(value)}</span>} />
            </PieChart>
          </ResponsiveContainer>
        </div>
      )}

      {(type === "bar" || type === "pie") && (
        <div className="chart-details" data-testid="chart-details">
          {data.map((item, index) => {
            const percentage = type === "pie" && item.value !== null && total > 0 ? `（${(item.value / total * 100).toFixed(1)}%）` : "";
            return (
              <div key={`${item.name}-${index}`} data-testid="chart-detail-row" data-category={item.name} data-value={item.value ?? undefined}>
                <code title={item.name}>{item.name}</code>
                <strong>{item.value === null ? "缺失" : `${item.value}${unit}${percentage}`}</strong>
              </div>
            );
          })}
        </div>
      )}

      {result.message && <p className="notice" role="status">{result.message}</p>}
    </section>
  );
}
