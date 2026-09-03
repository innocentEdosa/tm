import { tenantFetch } from "@/lib/tenant-api-client";
import { flattenCourseOutline, type Course, type Curriculum, type CourseAuthor, type CourseReview, type ContentItem } from "@/lib/course-api-types";
import type { CourseCardData, UpcomingLearningItem } from "./types";

/** `GET /tenant/courses/:courseId/progress`'s response row (tenant-progress-routes.ts's own
 * `toResponseRow`) — the caller's own progress, never another learner's (server-scoped to
 * `request.user.id`, no client-supplied user id accepted anywhere in that route). */
interface MyProgressRow {
  contentItemId: string;
  status: "not_started" | "in_progress" | "completed" | "failed";
  updatedAt: string | null;
}

/** One course's worth of raw data, exactly as `POST /tenant/courses/card-data` returns it per
 * requested id — the same shape the 4 single-course endpoints (`/curriculum`, `/progress`,
 * `/authors`, `/reviews`) used to return individually, now answered by one batched call for every
 * visible course at once (`tenant-course-card-data-routes.ts`). */
export interface CourseCardRawData {
  curriculum: Curriculum;
  progress: MyProgressRow[];
  authors: CourseAuthor[];
  reviews: CourseReview[];
}

/**
 * Fetches every requested course's card data in a single request — replaces what used to be 4
 * separate HTTP requests PER course (80 requests for a 20-course learner). Empty input short-circuits
 * without a network call, since `POST .../card-data` isn't meaningful for zero ids.
 */
export async function fetchCourseCardDataBatch(courseIds: string[], subdomain: string): Promise<Record<string, CourseCardRawData>> {
  if (courseIds.length === 0) return {};
  const { data } = await tenantFetch<{ data: Record<string, CourseCardRawData> }>("/courses/card-data", {
    method: "POST",
    subdomain,
    body: { courseIds },
  });
  return data;
}

/**
 * Composes one My Courses card's worth of data from a course plus its already-fetched raw card data
 * (`fetchCourseCardDataBatch`'s per-course entry) — pure computation, no network I/O of its own.
 * Mirrors `aggregateLearnerProgress`'s own "completed / total" convention (course-api-types.ts), just
 * computed for the signed-in learner's single course instead of every learner across a course.
 */
export function buildCourseCardData(course: Course, raw: CourseCardRawData): CourseCardData {
  const items = flattenCourseOutline(raw.curriculum);
  const progressByItemId = new Map(raw.progress.map((p) => [p.contentItemId, p]));

  const totalItems = items.length;
  const completedItems = items.filter((item) => progressByItemId.get(item.id)?.status === "completed").length;
  const percent = totalItems > 0 ? Math.round((completedItems / totalItems) * 100) : 0;
  const hasAnyProgress = raw.progress.some((p) => p.status !== "not_started");
  const status: CourseCardData["status"] =
    totalItems > 0 && completedItems === totalItems ? "completed" : completedItems > 0 || hasAnyProgress ? "in_progress" : "not_started";

  const nextIncomplete = items.find((item) => progressByItemId.get(item.id)?.status !== "completed") ?? null;

  const primaryAuthor = raw.authors[0] ?? null;

  const liveClasses: UpcomingLearningItem[] = items
    .filter((item): item is ContentItem & { payload: { scheduledAt: string } } => item.type === "live_class" && !!item.payload.scheduledAt)
    .map((item) => ({
      courseId: course.id,
      courseTitle: course.title,
      courseImageUrl: course.courseImageUrl,
      contentItemId: item.id,
      title: item.title,
      authorName: primaryAuthor?.name ?? null,
      authorAvatarUrl: primaryAuthor?.profileImageUrl ?? null,
      scheduledAt: item.payload.scheduledAt,
    }));

  const lastActivityAt = raw.progress.reduce<string | null>(
    (latest, row) => (row.updatedAt && (!latest || row.updatedAt > latest) ? row.updatedAt : latest),
    null,
  );

  // Flagged reviews are moderation-hidden (course-reviews schema's own intent) — excluded from both
  // the average and the count shown to a learner.
  const visibleReviews = raw.reviews.filter((r) => !r.flagged);
  const rating =
    visibleReviews.length > 0
      ? { average: visibleReviews.reduce((sum, r) => sum + r.rating, 0) / visibleReviews.length, count: visibleReviews.length }
      : null;

  return {
    course,
    totalItems,
    completedItems,
    percent,
    status,
    teacherName: primaryAuthor?.name ?? null,
    teacherAvatarUrl: primaryAuthor?.profileImageUrl ?? null,
    rating,
    liveClasses,
    nextItem: nextIncomplete ? { contentItemId: nextIncomplete.id, title: nextIncomplete.title } : null,
    lastActivityAt,
  };
}
