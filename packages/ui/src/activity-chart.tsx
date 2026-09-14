"use client";

import React from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

// Validated categorical pair (dataviz skill, references/palette.md slots 1/2) — worst adjacent CVD
// ΔE 24.7 (protan), normal-vision ΔE 33.6, both well clear of the 8/15 floors. Exported so any
// caller building a legend/label next to this chart uses the exact same colors rather than a
// second, driftable copy.
export const ACTIVITY_PARTICIPATION_COLOR = "#2a78d6";
export const ACTIVITY_QUIZ_COLOR = "#eb6834";

export interface ActivityDatum {
  label: string;
  participationSeconds: number;
  quizSeconds: number;
}

export interface ActivityChartProps {
  data: ActivityDatum[];
}

/** "2h 18m" / "45m" / "3h" — never a bare decimal hour like "2.3h". Exported so any caller
 * displaying a duration derived from this chart's data (e.g. the top-courses cards) matches this
 * chart's own formatting instead of drifting to its own decimal rendering. */
export function formatDurationShort(seconds: number): string {
  const totalMinutes = Math.round(seconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  if (minutes === 0) return `${hours}h`;
  return `${hours}h ${minutes}m`;
}

function ChartTooltip({ active, payload, label }: { active?: boolean; payload?: { value: number; dataKey: string }[]; label?: string }) {
  if (!active || !payload) return null;
  const real = payload.filter((entry) => entry.dataKey === "participationHours" || entry.dataKey === "quizHours");
  if (real.length === 0) return null;
  return (
    <div className="rounded-lg border border-border bg-white px-3 py-2 shadow-card-md">
      <p className="text-caption mb-1">{label}</p>
      {real.map((entry) => (
        <p key={entry.dataKey} className="text-body-sm">
          {entry.dataKey === "participationHours" ? "Participation" : "Assessment"}: {formatDurationShort(entry.value * 3600)}
        </p>
      ))}
    </div>
  );
}

/**
 * Floating-pill stacked bars — each segment fully rounded (not just its outer stack corners) with a
 * visible gap to the segment above it, rather than a single flush-stacked column. Recharts has no
 * native "gap between stacked segments" option, so a third, transparent `gap` series sits in the
 * stack between the two real ones purely to hold the visual space open; its size scales with the
 * data (a fixed hour value would look cavernous on a "this week" chart and invisible on "this year").
 */
export function ActivityChart({ data }: ActivityChartProps) {
  const maxTotalHours = Math.max(
    ...data.map((d) => (d.participationSeconds + d.quizSeconds) / 3600),
    0.1,
  );
  const gapHours = maxTotalHours * 0.035;

  const chartData = data.map((d) => {
    const participationHours = d.participationSeconds / 3600;
    const quizHours = d.quizSeconds / 3600;
    return {
      label: d.label,
      participationHours,
      quizHours,
      gap: participationHours > 0 && quizHours > 0 ? gapHours : 0,
    };
  });

  return (
    <ResponsiveContainer width="100%" height={260}>
      <BarChart data={chartData} barGap={4} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} accessibilityLayer={false}>
        <CartesianGrid vertical={false} stroke="#e1e0d9" />
        <XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: "#898781", fontSize: 12 }} />
        <YAxis
          axisLine={false}
          tickLine={false}
          tick={{ fill: "#898781", fontSize: 12 }}
          tickFormatter={(v: number) => `${v}h`}
          width={32}
        />
        <Tooltip content={<ChartTooltip />} cursor={{ fill: "rgba(0,0,0,0.03)" }} />
        <Bar dataKey="participationHours" stackId="activity" fill={ACTIVITY_PARTICIPATION_COLOR} radius={[10, 10, 10, 10]} maxBarSize={28} />
        <Bar dataKey="gap" stackId="activity" fill="transparent" maxBarSize={28} />
        <Bar dataKey="quizHours" stackId="activity" fill={ACTIVITY_QUIZ_COLOR} radius={[10, 10, 10, 10]} maxBarSize={28} />
      </BarChart>
    </ResponsiveContainer>
  );
}
