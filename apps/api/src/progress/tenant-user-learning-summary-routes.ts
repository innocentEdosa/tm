import type { FastifyPluginAsync } from "fastify";
import { and, eq, gte, sql } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { userHasAnyPermission } from "../permissions/require-permission";
import { courses } from "../db/schema/courses";
import { courseCategories } from "../db/schema/course-categories";
import { contentItems } from "../db/schema/course-content";
import { learnerContentProgress } from "../db/schema/learner-content-progress";
import { quizAttempts } from "../db/schema/quiz-attempts";

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function average(values: number[]): number | null {
  if (values.length === 0) return null;
  return round2(values.reduce((sum, v) => sum + v, 0) / values.length);
}

const WEEKDAY_KEYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

type Period = "week" | "month" | "year";
const PERIODS: Period[] = ["week", "month", "year"];

// Three duration presets for the Learning Activity chart's period selector. "week" buckets by day
// (rolling 7-day window), "month" buckets by week (4 rolling 7-day windows, ~28 days) so the chart
// stays at a readable bar count instead of ~30 daily bars, "year" buckets by calendar month
// (trailing 12 months) — the same progression (day -> week -> month granularity) most dashboards use
// as the time window widens.
function getPeriodStart(period: Period): Date {
  const start = new Date();
  if (period === "week") {
    start.setDate(start.getDate() - 6);
  } else if (period === "month") {
    start.setDate(start.getDate() - 27);
  } else {
    start.setMonth(start.getMonth() - 11);
    start.setDate(1);
  }
  start.setHours(0, 0, 0, 0);
  return start;
}

function getBucketCount(period: Period): number {
  return period === "week" ? 7 : period === "month" ? 4 : 12;
}

function getBucketIndex(period: Period, start: Date, date: Date): number {
  if (period === "week") {
    return Math.floor((date.getTime() - start.getTime()) / (24 * 60 * 60 * 1000));
  }
  if (period === "month") {
    return Math.floor((date.getTime() - start.getTime()) / (7 * 24 * 60 * 60 * 1000));
  }
  return (date.getFullYear() - start.getFullYear()) * 12 + (date.getMonth() - start.getMonth());
}

function getBucketLabel(period: Period, start: Date, index: number): string {
  if (period === "week") {
    const date = new Date(start);
    date.setDate(date.getDate() + index);
    return WEEKDAY_KEYS[date.getDay()];
  }
  if (period === "month") {
    return `Week ${index + 1}`;
  }
  const date = new Date(start);
  date.setMonth(date.getMonth() + index);
  return date.toLocaleString("en-US", { month: "short" });
}

/**
 * GET /tenant/users/:userId/learning-summary — the fullscreen User Profile page's Learning
 * Activity / Performance charts, for an arbitrary user rather than only `request.user!.id`
 * (contrast `GET /tenant/my-learning-analytics`, tenant-progress-routes.ts, which is deliberately
 * self-only). Same gate as `GET /tenant/team/:userId`: self, or a team-management/visibility grant.
 *
 * Activity: only two content buckets exist in this schema (`content_items.type`: lesson-type
 * content vs. `type: "test"` assessments) — there is no third "exam" concept, so this reports
 * Participation/Quiz, not the three-way split a generic LMS mockup might show.
 *
 * Performance: assessment mastery broken down by course category (e.g. "Leadership 78%"), the
 * same `categoryStrength` computation `GET /tenant/my-learning-analytics` already does for self
 * (tenant-progress-routes.ts), generalized to an arbitrary `userId` here.
 */
const tenantUserLearningSummaryRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get<{ Params: { userId: string }; Querystring: { period?: string } }>(
    "/tenant/users/:userId/learning-summary",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { userId } = request.params;
      const tenantId = request.user!.tenantId;
      const period: Period = PERIODS.includes(request.query.period as Period) ? (request.query.period as Period) : "week";

      if (userId !== request.user!.id) {
        const allowed = await userHasAnyPermission(request.tenantDb, request.user!.id, [
          "manage_team_members",
          "team.edit",
          "team.view.all",
        ]);
        if (!allowed) {
          return reply.code(403).send({ success: false, message: "Forbidden" });
        }
      }

      // Activity + top courses — this user's own progress rows touched within the selected period,
      // bucketed by `updatedAt` (day/week/month depending on `period`) and split Participation
      // (non-test content) vs Quiz (`type: "test"`), plus a per-course time total for the "most time
      // spent" ranking below the chart. `sessionTimeSeconds` (not `totalTimeSeconds`) is used
      // deliberately: it's the length of the session that produced this row's `updatedAt`, so summing
      // it per bucket approximates "time spent in that bucket" — `totalTimeSeconds` is a lifetime
      // per-content-item total and isn't time-attributable.
      const periodStart = getPeriodStart(period);
      const bucketCount = getBucketCount(period);

      const periodRows = await request.tenantDb
        .select({
          updatedAt: learnerContentProgress.updatedAt,
          type: contentItems.type,
          seconds: learnerContentProgress.sessionTimeSeconds,
          courseId: contentItems.courseId,
          courseTitle: courses.title,
        })
        .from(learnerContentProgress)
        .innerJoin(contentItems, eq(contentItems.id, learnerContentProgress.contentItemId))
        .leftJoin(courses, eq(courses.id, contentItems.courseId))
        .where(
          and(
            eq(learnerContentProgress.tenantId, tenantId),
            eq(learnerContentProgress.userId, userId),
            gte(learnerContentProgress.updatedAt, periodStart),
          ),
        );

      const byBucket = new Map<number, { participationSeconds: number; quizSeconds: number }>();
      const byCourse = new Map<string, { title: string; seconds: number }>();
      for (const row of periodRows) {
        const idx = getBucketIndex(period, periodStart, row.updatedAt);
        if (idx >= 0 && idx < bucketCount) {
          const bucket = byBucket.get(idx) ?? { participationSeconds: 0, quizSeconds: 0 };
          if (row.type === "test") bucket.quizSeconds += row.seconds;
          else bucket.participationSeconds += row.seconds;
          byBucket.set(idx, bucket);
        }
        if (row.courseId && row.courseTitle) {
          const courseBucket = byCourse.get(row.courseId) ?? { title: row.courseTitle, seconds: 0 };
          courseBucket.seconds += row.seconds;
          byCourse.set(row.courseId, courseBucket);
        }
      }

      const activity = Array.from({ length: bucketCount }, (_, i) => {
        const bucket = byBucket.get(i) ?? { participationSeconds: 0, quizSeconds: 0 };
        return { label: getBucketLabel(period, periodStart, i), participationSeconds: bucket.participationSeconds, quizSeconds: bucket.quizSeconds };
      });
      const totalSeconds = activity.reduce((sum, a) => sum + a.participationSeconds + a.quizSeconds, 0);

      // "Courses where they've made the most progress" — ranked by time spent within the selected
      // period (the only progress signal that's meaningfully comparable across courses of different
      // sizes without inventing a weighting scheme).
      const topCourses = Array.from(byCourse.entries())
        .map(([courseId, v]) => ({ courseId, title: v.title, seconds: v.seconds }))
        .sort((a, b) => b.seconds - a.seconds)
        .slice(0, 3);

      // Performance — assessment mastery by course category (Leadership, Compliance, etc.), the
      // same computation `GET /tenant/my-learning-analytics`'s own `categoryStrength` already uses
      // (tenant-progress-routes.ts), generalized to an arbitrary `userId`. Deduped to each quiz's
      // most recent attempt first, so retaking a quiz repeatedly doesn't skew a category's average.
      const attemptRows = await request.tenantDb
        .select({
          contentItemId: quizAttempts.contentItemId,
          percentScore: quizAttempts.percentScore,
          submittedAt: quizAttempts.submittedAt,
          courseId: contentItems.courseId,
          categoryId: courses.categoryId,
          categoryName: courseCategories.name,
        })
        .from(quizAttempts)
        .innerJoin(contentItems, eq(contentItems.id, quizAttempts.contentItemId))
        .leftJoin(courses, eq(courses.id, contentItems.courseId))
        .leftJoin(courseCategories, eq(courseCategories.id, courses.categoryId))
        .where(and(eq(quizAttempts.tenantId, tenantId), eq(quizAttempts.userId, userId), eq(quizAttempts.status, "submitted")))
        .orderBy(sql`${quizAttempts.submittedAt} desc`);

      const latestByContentItem = new Map<string, (typeof attemptRows)[number]>();
      for (const row of attemptRows) {
        if (!latestByContentItem.has(row.contentItemId)) latestByContentItem.set(row.contentItemId, row);
      }
      const latestAttempts = Array.from(latestByContentItem.values());
      const totalScorePercent = average(latestAttempts.map((a) => a.percentScore ?? 0));

      // Course-nested quizzes only (a standalone assessment has no course, so no category) —
      // strongest category first, top 3 for the Performance gauge's segments.
      const byCategory = new Map<string, { categoryName: string; scores: number[] }>();
      for (const a of latestAttempts) {
        if (!a.courseId || !a.categoryId || !a.categoryName) continue;
        const bucket = byCategory.get(a.categoryId) ?? { categoryName: a.categoryName, scores: [] };
        bucket.scores.push(a.percentScore ?? 0);
        byCategory.set(a.categoryId, bucket);
      }
      const categoryStrength = Array.from(byCategory.entries())
        .map(([categoryId, bucket]) => ({
          categoryId,
          categoryName: bucket.categoryName,
          averageScorePercent: average(bucket.scores) ?? 0,
        }))
        .sort((a, b) => b.averageScorePercent - a.averageScorePercent)
        .slice(0, 3);

      // Trend — average quiz score per month, last 6 months (including the current one).
      const sixMonthsAgo = new Date();
      sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 5);
      sixMonthsAgo.setDate(1);
      sixMonthsAgo.setHours(0, 0, 0, 0);

      const monthlyRows = await request.tenantDb
        .select({
          month: sql<string>`to_char(${quizAttempts.submittedAt}, 'YYYY-MM')`,
          percentScore: quizAttempts.percentScore,
        })
        .from(quizAttempts)
        .where(
          and(
            eq(quizAttempts.tenantId, tenantId),
            eq(quizAttempts.userId, userId),
            eq(quizAttempts.status, "submitted"),
            gte(quizAttempts.submittedAt, sixMonthsAgo),
          ),
        );

      const byMonth = new Map<string, number[]>();
      for (const row of monthlyRows) {
        const scores = byMonth.get(row.month) ?? [];
        scores.push(row.percentScore ?? 0);
        byMonth.set(row.month, scores);
      }
      const trend = Array.from({ length: 6 }, (_, i) => {
        const date = new Date(sixMonthsAgo);
        date.setMonth(date.getMonth() + i);
        const key = date.toISOString().slice(0, 7);
        const scores = byMonth.get(key);
        return {
          month: key,
          label: date.toLocaleString("en-US", { month: "short" }),
          scorePercent: scores ? average(scores) : null,
        };
      });

      return {
        success: true,
        data: {
          period,
          totalSeconds,
          activity,
          topCourses,
          performance: { totalScorePercent, categoryStrength },
          trend,
        },
      };
    },
  );
};

export default tenantUserLearningSummaryRoutes;
