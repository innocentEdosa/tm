import { pgTable, uuid, text, integer, boolean, timestamp, index, check, type AnyPgColumn } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "./tenants";
import { courses } from "./courses";
import { contentItems } from "./course-content";
import { users } from "./users";

/**
 * A tenant-scoped learner rating/review of a course OR a standalone assessment (data-model addition
 * for the course-editor "Reviews" panel, generalized to also back the standalone Assessment Player's
 * own Reviews tab — "include the review functionality as we have a courses" — rather than standing up
 * a second, parallel table: the row shape (rating/text/moderation/response) is identical either way,
 * only the thing being reviewed differs). Exactly one of `courseId`/`contentItemId` is ever set — see
 * the `course_reviews_target_check` constraint below — never both, never neither. `reviewText` is
 * nullable: a rating-only entry counts toward the rating average but not the review count. `flagged`
 * hides a review from any future public-facing page without deleting it (moderation only). `userId` is
 * nullable — rows seeded directly (before the learner-facing "Leave a rating" flow existed) have no
 * known author; every review the flow itself creates always sets it, and it's what "do I already have
 * a review on this course/assessment" (edit-in-place vs. create) keys off, mirroring
 * `learnerContentProgress.userId`'s own role as the real identity key rather than a display string
 * like `learnerEmail`.
 */
export const courseReviews = pgTable(
  "course_reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    courseId: uuid("course_id").references((): AnyPgColumn => courses.id, { onDelete: "cascade" }),
    contentItemId: uuid("content_item_id").references((): AnyPgColumn => contentItems.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id),
    learnerName: text("learner_name").notNull(),
    learnerEmail: text("learner_email").notNull(),
    rating: integer("rating").notNull(),
    reviewText: text("review_text"),
    status: text("status").notNull().default("published"),
    flagged: boolean("flagged").notNull().default(false),
    responseText: text("response_text"),
    responseAuthorName: text("response_author_name"),
    responsePublishedAt: timestamp("response_published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("course_reviews_tenant_id_course_id_idx").on(table.tenantId, table.courseId),
    index("course_reviews_tenant_id_content_item_id_idx").on(table.tenantId, table.contentItemId),
    check("course_reviews_rating_check", sql`${table.rating} between 1 and 5`),
    check("course_reviews_status_check", sql`${table.status} in ('published', 'updated')`),
    // Postgres `<>` between two booleans is a real XOR — true exactly when the two `IS NOT NULL`
    // checks disagree, i.e. exactly one of courseId/contentItemId is set.
    check("course_reviews_target_check", sql`(${table.courseId} IS NOT NULL) <> (${table.contentItemId} IS NOT NULL)`),
  ],
);
