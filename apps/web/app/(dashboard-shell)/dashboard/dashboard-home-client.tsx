"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { GraduationCap, Award, Clock, TrendingUp } from "lucide-react";
import { PageHeader, Card } from "@tm/ui";
import { fetchMyLearningAnalytics, formatLearningTime, type MyLearningAnalytics } from "@/lib/learning-analytics-api-client";

function StatBlock({ icon, iconClassName, label, value }: { icon: ReactNode; iconClassName: string; label: string; value: string }) {
  return (
    <div className="flex items-center gap-3">
      <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${iconClassName}`}>{icon}</div>
      <div>
        <p className="text-xs text-secondary">{label}</p>
        <p className="text-lg font-semibold text-primary">{value}</p>
      </div>
    </div>
  );
}

/** The 3-stat row + "strongest in" callout, once there's actually something to show — split out from
 * the empty/loading branches above it so this half never has to guard against `data` being absent. */
function MyLearningWidgetContent({ data }: { data: MyLearningAnalytics }) {
  const topCategory = data.categoryStrength[0];

  return (
    <>
      <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatBlock
          icon={<GraduationCap className="h-5 w-5" />}
          iconClassName="bg-cta/10 text-cta"
          label="Course completion"
          value={data.courses.completionRate !== null ? `${data.courses.completionRate}%` : "—"}
        />
        <StatBlock
          icon={<Award className="h-5 w-5" />}
          iconClassName="bg-amber-100 text-amber-700"
          label="Average assessment score"
          value={data.assessments.averageScorePercent !== null ? `${data.assessments.averageScorePercent}%` : "—"}
        />
        <StatBlock
          icon={<Clock className="h-5 w-5" />}
          iconClassName="bg-slate-100 text-slate-700"
          label="Total learning time"
          value={formatLearningTime(data.participation.totalLearningTimeSeconds)}
        />
      </div>
      {topCategory && (
        <p className="mt-4 flex items-center gap-1.5 text-sm text-secondary">
          <TrendingUp className="h-4 w-4 shrink-0 text-green-600" />
          Strongest in <span className="font-semibold text-primary">{topCategory.categoryName}</span> (
          {topCategory.averageScorePercent}% average)
        </p>
      )}
    </>
  );
}

/**
 * The rest of this dashboard is still deferred (page.tsx's own doc comment) — this "My Learning"
 * card is the first real content here: a compact read of `/tenant/my-learning-analytics`, always
 * this signed-in user's own data. A brand-new user with zero activity gets a plain empty state, not
 * fabricated 0%/NaN math.
 */
export default function DashboardHomeClient({ subdomain }: { subdomain: string }) {
  const analyticsQuery = useQuery({
    queryKey: ["my-learning-analytics", subdomain],
    queryFn: () => fetchMyLearningAnalytics(subdomain),
  });

  const data = analyticsQuery.data;
  const hasAnyActivity =
    !!data && (data.courses.assignedCount > 0 || data.assessments.attemptedCount > 0 || data.participation.totalLearningTimeSeconds > 0);

  return (
    <main className="px-4 py-6 md:px-8 md:py-8">
      <PageHeader
        title="Welcome to your dashboard"
        subtitle="This is where your day-to-day tools will live. We're still building this out — check back soon."
      />

      <Card className="mt-6 p-6">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-primary">My Learning</h2>
          <Link href="/learning/analytics" className="shrink-0 text-sm font-medium text-cta hover:underline">
            View full analytics
          </Link>
        </div>

        {analyticsQuery.isPending ? (
          <p className="mt-4 text-sm text-slate-500">Loading…</p>
        ) : !data || !hasAnyActivity ? (
          <p className="mt-4 text-sm text-slate-500">
            No learning activity yet — once you start a course or take an assessment, your progress shows up here.
          </p>
        ) : (
          <MyLearningWidgetContent data={data} />
        )}
      </Card>
    </main>
  );
}
