import { filterToLearnerVisible } from "./learner-curriculum";
import type { FastifyPluginAsync } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { courses } from "../db/schema/courses";
import { courseModules, contentItems } from "../db/schema/course-content";
import { learnerContentProgress } from "../db/schema/learner-content-progress";
import { courseAuthors } from "../db/schema/course-authors";
import { courseReviews } from "../db/schema/course-reviews";
import { isCourseVisibleToCaller } from "./tenant-course-routes";
import { buildUserById, toModuleRow, toContentItemRow } from "../course-content/tenant-course-content-routes";
import { toProgressResponseRow } from "../progress/tenant-progress-routes";
import { toAuthorResponseRows } from "./tenant-course-author-routes";
import { toReviewResponseRow } from "./tenant-course-review-routes";

// Matches the `pageSize=100` cap `GET /tenant/courses` (My Courses' own list query) already uses —
// a learner's assigned-course count can't exceed that, so this is a generous ceiling, not a real
// constraint on normal use, just a defense-in-depth cap on request size.
const MAX_COURSE_IDS = 100;

/**
 * My Courses' card grid used to fetch curriculum/progress/authors/reviews with 4 separate HTTP
 * requests PER course (`fetchCourseCardData`, apps/web/.../my-courses/fetch-course-card-data.ts) —
 * 80 requests for a 20-course learner, each hitting its own single-course DB query set. This single
 * endpoint accepts every visible course id from the list at once and answers all four with one
 * batched `IN (...)` query apiece, then regroups the combined rows back into "one course's worth"
 * in memory — the actual N+1 elimination happens here (4 queries total, not 4×N), not just moving
 * the same fan-out from the browser to the server.
 *
 * Reuses the exact same row-shaping helpers the 4 original single-course routes use
 * (`tenant-course-content-routes.ts`, `tenant-progress-routes.ts`, `tenant-course-author-routes.ts`,
 * `tenant-course-review-routes.ts` — each hoisted to module scope and exported for this purpose) so
 * the response shape this endpoint returns is byte-for-byte what those routes already return per
 * course, and the frontend's own card-data computation (percent/status/nextItem/rating math) needs
 * no changes beyond swapping its data source.
 */
const tenantCourseCardDataRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Body: { courseIds?: string[] } }>(
    "/tenant/courses/card-data",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const requestedIds = Array.from(new Set(request.body?.courseIds ?? []));
      if (requestedIds.length === 0) {
        return { success: true, data: {} };
      }
      if (requestedIds.length > MAX_COURSE_IDS) {
        return reply.code(422).send({ success: false, message: `A single request supports up to ${MAX_COURSE_IDS} course ids.` });
      }

      // Defense in depth, matching every one of the 4 single-course routes this replaces — never
      // trust a client-supplied id blindly. This endpoint is My Courses' own batch fetch (always the
      // learner's view of their own assigned courses), so `asLearner: true` is hardcoded rather than
      // accepted from the client, same as the single-course routes accept it via a query param but
      // this internal-only endpoint doesn't need that flexibility. An id the caller can't see is
      // silently dropped from the response rather than failing the whole batch — unlike a
      // single-course route's 404, there's no one "this request failed" story that makes sense when
      // most of the requested ids are perfectly valid.
      const visibleIds: string[] = [];
      for (const id of requestedIds) {
        if (await isCourseVisibleToCaller(request.tenantDb, request.user!.id, id, { asLearner: true })) {
          visibleIds.push(id);
        }
      }
      if (visibleIds.length === 0) {
        return { success: true, data: {} };
      }

      const [courseRows, allModuleRows, allItemRows, progressRows, authorRows, reviewRows] = await Promise.all([
        request.tenantDb.select({ id: courses.id, outlineOrder: courses.outlineOrder }).from(courses).where(inArray(courses.id, visibleIds)),
        request.tenantDb.select().from(courseModules).where(inArray(courseModules.courseId, visibleIds)).orderBy(courseModules.position),
        request.tenantDb.select().from(contentItems).where(inArray(contentItems.courseId, visibleIds)).orderBy(contentItems.position),
        request.tenantDb
          .select({ progress: learnerContentProgress, courseId: contentItems.courseId })
          .from(learnerContentProgress)
          .innerJoin(contentItems, eq(contentItems.id, learnerContentProgress.contentItemId))
          .where(and(eq(learnerContentProgress.userId, request.user!.id), inArray(contentItems.courseId, visibleIds))),
        request.tenantDb.select().from(courseAuthors).where(inArray(courseAuthors.courseId, visibleIds)),
        request.tenantDb.select().from(courseReviews).where(inArray(courseReviews.courseId, visibleIds)),
      ]);

      // Always the learner's view (see above): unpublished modules, their lessons, and draft lessons are not shown.
      const { modules: moduleRows, items: itemRows } = filterToLearnerVisible(allModuleRows, allItemRows);

      const userById = await buildUserById(request.tenantDb, [
        ...moduleRows.flatMap((m) => [m.createdByUserId, m.updatedByUserId]).filter((id): id is string => !!id),
        ...itemRows.flatMap((c) => [c.createdByUserId, c.updatedByUserId]).filter((id): id is string => !!id),
      ]);

      // Every author row needs a batched user/presigned-image-url lookup (`toAuthorResponseRows`
      // already does this internally) — called ONCE across every requested course's authors
      // combined, not once per course, so that batching isn't itself re-fragmented back into N
      // calls. Zipped back to each row's own courseId afterward using the author id, which
      // `toAuthorResponseRows`' output rows preserve.
      const authorResponseRows = await toAuthorResponseRows(request.tenantDb, authorRows);
      const authorResponseById = new Map(authorResponseRows.map((r) => [r.id, r]));

      const modulesByCourse = new Map<string, typeof moduleRows>();
      for (const m of moduleRows) {
        const list = modulesByCourse.get(m.courseId) ?? [];
        list.push(m);
        modulesByCourse.set(m.courseId, list);
      }

      const itemsByModuleId = new Map<string, typeof itemRows>();
      const standaloneItemsByCourse = new Map<string, typeof itemRows>();
      for (const item of itemRows) {
        if (!item.courseId) continue;
        if (item.moduleId === null) {
          const list = standaloneItemsByCourse.get(item.courseId) ?? [];
          list.push(item);
          standaloneItemsByCourse.set(item.courseId, list);
        } else {
          const list = itemsByModuleId.get(item.moduleId) ?? [];
          list.push(item);
          itemsByModuleId.set(item.moduleId, list);
        }
      }

      const progressByCourse = new Map<string, (typeof progressRows)[number]["progress"][]>();
      for (const row of progressRows) {
        if (!row.courseId) continue;
        const list = progressByCourse.get(row.courseId) ?? [];
        list.push(row.progress);
        progressByCourse.set(row.courseId, list);
      }

      const authorsByCourse = new Map<string, (typeof authorResponseRows)[number][]>();
      for (const author of authorRows) {
        const responseRow = authorResponseById.get(author.id);
        if (!responseRow) continue;
        const list = authorsByCourse.get(author.courseId) ?? [];
        list.push(responseRow);
        authorsByCourse.set(author.courseId, list);
      }

      const reviewsByCourse = new Map<string, ReturnType<typeof toReviewResponseRow>[]>();
      for (const review of reviewRows) {
        if (!review.courseId) continue;
        const list = reviewsByCourse.get(review.courseId) ?? [];
        list.push(toReviewResponseRow(review));
        reviewsByCourse.set(review.courseId, list);
      }

      type AuthorResponseRow = Awaited<ReturnType<typeof toAuthorResponseRows>>[number];
      const data: Record<
        string,
        {
          curriculum: { modules: ReturnType<typeof toModuleRow>[]; standaloneContentItems: ReturnType<typeof toContentItemRow>[]; outlineOrder: string[] };
          progress: ReturnType<typeof toProgressResponseRow>[];
          authors: AuthorResponseRow[];
          reviews: ReturnType<typeof toReviewResponseRow>[];
        }
      > = {};

      for (const course of courseRows) {
        const courseModuleRows = modulesByCourse.get(course.id) ?? [];
        data[course.id] = {
          curriculum: {
            modules: courseModuleRows.map((m) => toModuleRow(m, userById, (itemsByModuleId.get(m.id) ?? []).map((c) => toContentItemRow(c, userById)))),
            standaloneContentItems: (standaloneItemsByCourse.get(course.id) ?? []).map((c) => toContentItemRow(c, userById)),
            outlineOrder: course.outlineOrder,
          },
          progress: (progressByCourse.get(course.id) ?? []).map(toProgressResponseRow),
          authors: authorsByCourse.get(course.id) ?? [],
          reviews: reviewsByCourse.get(course.id) ?? [],
        };
      }

      return { success: true, data };
    },
  );
};

export default tenantCourseCardDataRoutes;
