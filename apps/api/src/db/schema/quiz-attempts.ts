import { pgTable, uuid, text, integer, numeric, jsonb, timestamp, boolean, index, uniqueIndex, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "./tenants";
import { users } from "./users";

/**
 * Quiz & Assessment Module — one row per learner attempt at a `content_items` row of `type: "test"`.
 * `contentItemId` deliberately has no database-level FK, mirroring `learner_content_progress.content_item_id`
 * (`learner-content-progress.ts`) — a real FK would either block deleting a touched quiz (RESTRICT) or
 * silently destroy a learner's attempt history (CASCADE).
 *
 * `questionsSnapshot` is the historical-accuracy mechanism: captured once, at attempt start, from the
 * quiz's live `content_items.payload.questions` at that moment. A quiz's questions can keep changing
 * after learners have attempted it (the admin authoring flow never blocks edits) — but this attempt's
 * grading and admin/learner review UI always read `questionsSnapshot`, never the live payload, so a
 * later edit can never retroactively change what an already-graded attempt looks like.
 *
 * `responses` accumulates progressively (one entry per question, upserted by `questionId` as the
 * learner answers each one — enabling save-as-you-go and resuming an in-progress attempt after a
 * refresh) and is finalized (scored) at submit. Stored as a single jsonb array rather than a separate
 * normalized table: responses are always read/written together with their attempt, never queried
 * independently across attempts, so a second table would add RLS/migration/join overhead for no real
 * query benefit — the same reasoning `content_items.payload` already applies to per-type fields.
 */
export const quizAttempts = pgTable(
  "quiz_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    contentItemId: uuid("content_item_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    /** 1-based, server-computed as (count of this learner's prior attempts on this quiz) + 1 — never
     * client-supplied. */
    attemptNumber: integer("attempt_number").notNull(),
    status: text("status").notNull().default("in_progress"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    /** Snapshot of `payload.settings.timeLimitMinutes` (converted to seconds) at attempt start — a
     * later settings change never retroactively shortens/extends an attempt already in progress. */
    timeLimitSeconds: integer("time_limit_seconds"),
    /** Snapshot of `payload.settings.passingScorePercent` at attempt start, same reasoning. */
    passingScorePercent: numeric("passing_score_percent", { precision: 5, scale: 2, mode: "number" }),
    /** `AssessmentQuestion[]` as of attempt start (content-item-payload-validation.ts) — see module
     * doc comment above. */
    questionsSnapshot: jsonb("questions_snapshot").notNull(),
    /** `{ questionId: string; selectedAnswer: string | null; isCorrect: boolean | null; pointsEarned: number | null }[]` —
     * `isCorrect`/`pointsEarned` are null until submit; `selectedAnswer: null` means unanswered. */
    responses: jsonb("responses").notNull().default([]),
    totalPoints: numeric("total_points", { precision: 10, scale: 2, mode: "number" }),
    earnedPoints: numeric("earned_points", { precision: 10, scale: 2, mode: "number" }),
    percentScore: numeric("percent_score", { precision: 5, scale: 2, mode: "number" }),
    passed: boolean("passed"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("quiz_attempts_tenant_id_content_item_id_idx").on(table.tenantId, table.contentItemId),
    index("quiz_attempts_tenant_id_user_id_content_item_id_idx").on(table.tenantId, table.userId, table.contentItemId),
    // At most one in-progress attempt per (tenant, user, quiz) at a time — reopening/refreshing a
    // quiz resumes this row instead of ever creating a duplicate concurrent attempt.
    uniqueIndex("quiz_attempts_one_in_progress_per_user_quiz")
      .on(table.tenantId, table.userId, table.contentItemId)
      .where(sql`${table.status} = 'in_progress'`),
    check("quiz_attempts_status_check", sql`${table.status} in ('in_progress', 'submitted')`),
  ],
);
