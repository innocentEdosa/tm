"use client";

import React from "react";
import { Cell, Pie, PieChart, ResponsiveContainer } from "recharts";

// Categorical palette slots 3/4/5 (dataviz skill, references/palette.md) — deliberately NOT slots
// 1/2 (blue/orange), which already mean "Participation"/"Assessment" in the Learning Activity
// chart elsewhere on this page; reusing them here for course categories would visually claim a
// relationship to that chart's series that doesn't exist. Validated: adjacent CVD ΔE 9.1 (light) /
// 8.4 (dark), normal-vision ΔE 19.6 (light) / 19.3 (dark), both clear of the 8/15 floors.
const CATEGORY_COLORS = ["#1baf7a", "#eda100", "#e87ba4"];
const REMAINDER_COLOR = "#e1e0d9";

export interface PerformanceCategory {
  categoryId: string;
  categoryName: string;
  averageScorePercent: number;
}

export interface PerformanceGaugeProps {
  categories: PerformanceCategory[];
  totalScorePercent: number | null;
}

/**
 * A single sweeping ring split into colored segments (not concentric rings) — one segment per top
 * course category's assessment score, plus a gray "remainder" segment filling the rest of the
 * sweep up to 100%. Total Score (center) is the overall assessment average across every quiz, not
 * just the shown categories (see tenant-user-learning-summary-routes.ts) — each category segment's
 * LENGTH is that total split proportionally by the categories' relative scores, purely a visual
 * split of an already-honest total. The legend always shows each category's own real,
 * undistorted average score.
 */
export function PerformanceGauge({ categories, totalScorePercent }: PerformanceGaugeProps) {
  const total = totalScorePercent ?? 0;
  const scoreSum = categories.reduce((sum, c) => sum + c.averageScorePercent, 0);

  const segments = [
    ...categories.map((c, i) => ({
      key: c.categoryId,
      value: scoreSum > 0 ? (c.averageScorePercent / scoreSum) * total : 0,
      color: CATEGORY_COLORS[i % CATEGORY_COLORS.length],
    })),
    { key: "remainder", value: Math.max(0, 100 - total), color: REMAINDER_COLOR },
  ].filter((s) => s.value > 0.001);

  return (
    <div className="flex items-center gap-5">
      <div className="relative h-[150px] w-[170px] shrink-0">
        <ResponsiveContainer width="100%" height="100%">
          <PieChart accessibilityLayer={false}>
            <Pie
              data={segments}
              dataKey="value"
              cx="50%"
              cy="62%"
              startAngle={200}
              endAngle={-20}
              innerRadius="68%"
              outerRadius="100%"
              paddingAngle={segments.length > 1 ? 4 : 0}
              cornerRadius={8}
              stroke="none"
              isAnimationActive={false}
            >
              {segments.map((s) => (
                <Cell key={s.key} fill={s.color} />
              ))}
            </Pie>
          </PieChart>
        </ResponsiveContainer>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center pt-4 text-center">
          <span className="text-caption">Total Score</span>
          <span className="text-h2">{totalScorePercent !== null ? `${Math.round(totalScorePercent)}%` : "—"}</span>
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        {categories.length === 0 ? (
          <p className="text-body-sm">No category data yet.</p>
        ) : (
          categories.map((c, i) => (
            <div key={c.categoryId} className="flex items-center gap-2">
              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: CATEGORY_COLORS[i % CATEGORY_COLORS.length] }} />
              <span className="text-body-sm min-w-0 flex-1 truncate">{c.categoryName}</span>
              <span className="text-body-sm shrink-0 font-semibold text-primary">{Math.round(c.averageScorePercent)}%</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
