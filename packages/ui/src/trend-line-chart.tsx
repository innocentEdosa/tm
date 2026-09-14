"use client";

import React, { useId } from "react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

// Matches PERFORMANCE_ASSESSMENT_COLOR (performance-gauge.tsx) — this trend tracks assessment
// score specifically, so it shares that metric's color rather than an unrelated one.
const LINE_COLOR = "#eb6834";

export interface TrendDatum {
  label: string;
  scorePercent: number | null;
}

export interface TrendLineChartProps {
  data: TrendDatum[];
}

function ChartTooltip({ active, payload, label }: { active?: boolean; payload?: { value: number }[]; label?: string }) {
  if (!active || !payload || payload.length === 0 || payload[0].value == null) return null;
  return (
    <div className="rounded-lg border border-border bg-white px-3 py-2 shadow-card-md">
      <p className="text-caption mb-1">{label}</p>
      <p className="text-body-sm">Score: {Math.round(payload[0].value)}%</p>
    </div>
  );
}

export function TrendLineChart({ data }: TrendLineChartProps) {
  // Unique per instance — an SVG gradient id is document-global, so two charts on the same page
  // (unlikely today, cheap to guard against) can never collide.
  const gradientId = `trend-fill-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;

  return (
    <ResponsiveContainer width="100%" height={220}>
      <AreaChart data={data} margin={{ top: 16, right: 8, left: 0, bottom: 0 }} accessibilityLayer={false}>
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%" stopColor={LINE_COLOR} stopOpacity={0.35} />
            <stop offset="95%" stopColor={LINE_COLOR} stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid vertical={false} stroke="#e1e0d9" />
        <XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: "#898781", fontSize: 12 }} />
        <YAxis
          axisLine={false}
          tickLine={false}
          tick={{ fill: "#898781", fontSize: 12 }}
          tickFormatter={(v: number) => `${v}%`}
          domain={[0, 100]}
          width={40}
        />
        <Tooltip content={<ChartTooltip />} />
        <Area
          type="monotone"
          dataKey="scorePercent"
          stroke={LINE_COLOR}
          strokeWidth={2}
          fill={`url(#${gradientId})`}
          dot={{ r: 4, fill: LINE_COLOR, strokeWidth: 0 }}
          activeDot={{ r: 5 }}
          connectNulls
        />
      </AreaChart>
    </ResponsiveContainer>
  );
}
