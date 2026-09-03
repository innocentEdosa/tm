import { tenantFetch } from "./tenant-api-client";

export interface LearningAnalyticsCourses {
  assignedCount: number;
  completedCount: number;
  inProgressCount: number;
  /** 0-100, or `null` when `assignedCount` is 0 — never a fabricated "0%"/"NaN" for a caller with
   * nothing assigned yet. */
  completionRate: number | null;
}

export interface LearningAnalyticsRecentAttempt {
  contentItemId: string;
  title: string;
  percentScore: number | null;
  passed: boolean | null;
  submittedAt: string | null;
}

export interface LearningAnalyticsAssessments {
  attemptedCount: number;
  averageScorePercent: number | null;
  passRate: number | null;
  recentAttempts: LearningAnalyticsRecentAttempt[];
}

export interface LearningAnalyticsParticipation {
  totalLearningTimeSeconds: number;
  lastActiveAt: string | null;
  completionRate: number | null;
}

export interface LearningAnalyticsCategoryStrength {
  categoryId: string;
  categoryName: string;
  averageScorePercent: number;
  quizzesTaken: number;
}

export interface LearningAnalyticsObjectiveStrength {
  businessObjectiveId: string;
  title: string;
  averageScorePercent: number;
  quizzesTaken: number;
}

export interface MyLearningAnalytics {
  courses: LearningAnalyticsCourses;
  assessments: LearningAnalyticsAssessments;
  participation: LearningAnalyticsParticipation;
  categoryStrength: LearningAnalyticsCategoryStrength[];
  businessObjectiveStrength: LearningAnalyticsObjectiveStrength[];
}

/** `GET /tenant/my-learning-analytics` (tenant-progress-routes.ts) — always the signed-in caller's
 * own data, server-scoped to `request.user.id`; there's no cross-user variant of this call. */
export async function fetchMyLearningAnalytics(subdomain: string): Promise<MyLearningAnalytics> {
  const { data } = await tenantFetch<{ data: MyLearningAnalytics }>("/my-learning-analytics", { subdomain });
  return data;
}

/** Shared by both the /dashboard widget and the full /learning/analytics page, so "3h 20m" reads
 * identically in both places. `0` renders as "0m" rather than an empty string — a caller with some
 * activity but under a minute of it still gets a real (if tiny) number, never nothing. */
export function formatLearningTime(totalSeconds: number): string {
  const totalMinutes = Math.floor(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${minutes}m`;
}
