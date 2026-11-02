"use client";

import { useQuery } from "@tanstack/react-query";
import { PageHeader, Card, Badge } from "@tm/ui";
import {
  fetchMyLearningAnalytics,
  formatLearningTime,
  type MyLearningAnalytics,
  type LearningAnalyticsCategoryStrength,
  type LearningAnalyticsObjectiveStrength,
} from "@/lib/learning-analytics-api-client";

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const datePart = date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  const timePart = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return `${datePart} · ${timePart}`;
}

function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">{label}</p>
      <p className="mt-1 text-2xl font-bold text-primary">{value}</p>
    </div>
  );
}

/** One ranked row, strongest-to-weakest — a plain CSS width bar rather than a charting dependency,
 * matching this codebase's existing "percent complete" bar (course-player-client.tsx). */
function StrengthBar({ label, averageScorePercent, sublabel }: { label: string; averageScorePercent: number; sublabel: string }) {
  return (
    <div>
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="min-w-0 truncate font-medium text-primary">{label}</span>
        <span className="shrink-0 text-secondary">
          {averageScorePercent}% · {sublabel}
        </span>
      </div>
      <div className="mt-1 h-2 rounded-full bg-slate-100">
        <div className="h-full rounded-full bg-cta" style={{ width: `${Math.min(100, Math.max(0, averageScorePercent))}%` }} />
      </div>
    </div>
  );
}

function CategoryStrengthCard({ items }: { items: LearningAnalyticsCategoryStrength[] }) {
  if (items.length === 0) return null;
  return (
    <Card className="p-6">
      <h2 className="text-sm font-semibold text-primary">Strength by category</h2>
      <p className="text-xs text-secondary">Ranked strongest to weakest, from your course-assessment scores.</p>
      <div className="mt-4 space-y-4">
        {items.map((item) => (
          <StrengthBar
            key={item.categoryId}
            label={item.categoryName}
            averageScorePercent={item.averageScorePercent}
            sublabel={`${item.quizzesTaken} quiz${item.quizzesTaken === 1 ? "" : "zes"}`}
          />
        ))}
      </div>
    </Card>
  );
}

/** Parallel to category strength but grouped by linked Business Objective instead — picks up
 * standalone assessments too (a category needs a course; a business-objective link doesn't). Only
 * rendered when there's at least one quiz with an objective link, so a tenant that never uses this
 * optional link sees nothing extra. */
function ObjectiveStrengthCard({ items }: { items: LearningAnalyticsObjectiveStrength[] }) {
  if (items.length === 0) return null;
  return (
    <Card className="p-6">
      <h2 className="text-sm font-semibold text-primary">Strength by business objective</h2>
      <div className="mt-4 space-y-4">
        {items.map((item) => (
          <StrengthBar
            key={item.businessObjectiveId}
            label={item.title}
            averageScorePercent={item.averageScorePercent}
            sublabel={`${item.quizzesTaken} quiz${item.quizzesTaken === 1 ? "" : "zes"}`}
          />
        ))}
      </div>
    </Card>
  );
}

function LearningAnalyticsSections({ data }: { data: MyLearningAnalytics }) {
  return (
    <div className="mt-6 space-y-6">
      <Card className="p-6">
        <h2 className="text-sm font-semibold text-primary">Courses</h2>
        <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
          <StatCard label="Assigned" value={String(data.courses.assignedCount)} />
          <StatCard label="Completed" value={String(data.courses.completedCount)} />
          <StatCard label="In progress" value={String(data.courses.inProgressCount)} />
          <StatCard label="Completion rate" value={data.courses.completionRate !== null ? `${data.courses.completionRate}%` : "—"} />
        </div>
      </Card>

      <Card className="p-6">
        <h2 className="text-sm font-semibold text-primary">Assessments</h2>
        <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-3">
          <StatCard label="Attempted" value={String(data.assessments.attemptedCount)} />
          <StatCard
            label="Average score"
            value={data.assessments.averageScorePercent !== null ? `${data.assessments.averageScorePercent}%` : "—"}
          />
          <StatCard label="Pass rate" value={data.assessments.passRate !== null ? `${data.assessments.passRate}%` : "—"} />
        </div>

        {data.assessments.recentAttempts.length > 0 && (
          <div className="mt-6">
            <h3 className="text-xs font-medium tracking-wide text-slate-500 uppercase">Recent attempts</h3>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs font-medium tracking-wide text-slate-500 uppercase">
                    <th className="py-2 pr-4">Assessment</th>
                    <th className="py-2 pr-4">Score</th>
                    <th className="py-2 pr-4">Result</th>
                    <th className="py-2">Submitted</th>
                  </tr>
                </thead>
                <tbody>
                  {data.assessments.recentAttempts.map((attempt, index) => (
                    <tr key={`${attempt.contentItemId}-${index}`} className="border-b border-border last:border-b-0">
                      <td className="py-2 pr-4 text-primary">{attempt.title}</td>
                      <td className="py-2 pr-4 text-primary">{attempt.percentScore !== null ? `${attempt.percentScore}%` : "—"}</td>
                      <td className="py-2 pr-4">
                        {attempt.passed !== null && (
                          <Badge variant={attempt.passed ? "success" : "danger"}>{attempt.passed ? "Passed" : "Not passed"}</Badge>
                        )}
                      </td>
                      <td className="py-2 text-secondary">{attempt.submittedAt ? formatDateTime(attempt.submittedAt) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Card>

      <Card className="p-6">
        <h2 className="text-sm font-semibold text-primary">Participation</h2>
        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <StatCard label="Total learning time" value={formatLearningTime(data.participation.totalLearningTimeSeconds)} />
          <StatCard label="Last active" value={data.participation.lastActiveAt ? formatDateTime(data.participation.lastActiveAt) : "—"} />
          <StatCard
            label="Completion rate"
            value={data.participation.completionRate !== null ? `${data.participation.completionRate}%` : "—"}
          />
        </div>
      </Card>

      <CategoryStrengthCard items={data.categoryStrength} />
      <ObjectiveStrengthCard items={data.businessObjectiveStrength} />
    </div>
  );
}

/**
 * Personal Learning Analytics — SELF-SCOPED (page.tsx's own doc comment): what this signed-in user
 * has done (courses, assessment scores, participation) and where they're strongest/weakest by
 * category, all read from one live-computed endpoint (`GET /tenant/my-learning-analytics`). A
 * brand-new user with zero activity anywhere gets a plain empty state instead of 0%/NaN math.
 */
export default function LearningAnalyticsClient({ subdomain }: { subdomain: string }) {
  const analyticsQuery = useQuery({
    queryKey: ["my-learning-analytics", subdomain],
    queryFn: () => fetchMyLearningAnalytics(subdomain),
  });

  const data = analyticsQuery.data;
  const hasAnyActivity =
    !!data && (data.courses.assignedCount > 0 || data.assessments.attemptedCount > 0 || data.participation.totalLearningTimeSeconds > 0);

  return (
    <main className="px-4 py-6 md:px-8 md:py-8">
      <PageHeader title="My Learning Analytics" subtitle="Your own courses, assessment scores, and participation — visible only to you." />

      {analyticsQuery.isPending ? (
        <p className="mt-6 text-sm text-slate-500">Loading…</p>
      ) : !data ? (
        <div className="banner-error mt-6">Couldn&apos;t load your learning analytics. Try refreshing the page.</div>
      ) : !hasAnyActivity ? (
        <Card className="mt-6 p-8 text-center">
          <p className="text-sm text-slate-500">
            No learning activity yet. Once you start a course or take an assessment, your analytics will show up here.
          </p>
        </Card>
      ) : (
        <LearningAnalyticsSections data={data} />
      )}
    </main>
  );
}
