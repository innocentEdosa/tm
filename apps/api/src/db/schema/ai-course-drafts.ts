import { pgTable, uuid, text, timestamp, jsonb, boolean, check, index, unique } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "./tenants";
import { users } from "./users";

/**
 * AI-Assisted Course Creation — a saved, resumable working copy of a course being built with the AI,
 * from the questionnaire through outline review, per-lesson content review and (for video courses)
 * script approval, up to the moment the real course is written. Nothing here is a course: the real
 * `courses` / `content_items` rows are only created by `POST .../:id/create-course`, so abandoning a
 * draft never leaves a half-built course behind.
 *
 * `outline` (course metadata + modules + lesson titles) is the editable structure the user reviews;
 * each lesson's generated *content* lives in `ai_course_draft_lessons` instead, one row per lesson,
 * so several parallel generation jobs (and the user editing a lesson) never rewrite one shared jsonb
 * document and clobber each other.
 */
export const aiCourseDrafts = pgTable(
  "ai_course_drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    /** Display title for the "continue a draft" list — the outline's own title once it exists, the
     * brief's topic before then. */
    title: text("title").notNull(),
    status: text("status").notNull().default("outline_generating"),
    /** Which stage a `failed` draft failed in, so the UI knows what "Try again" re-runs. */
    failedStage: text("failed_stage"),
    errorMessage: text("error_message"),
    /** The questionnaire answers + format, exactly as submitted. Never edited after creation. */
    brief: jsonb("brief").notNull(),
    /** Plain text extracted from an uploaded source document (already truncated). Kept on the draft
     * because every later lesson-generation call needs it as grounding, and the scratch upload itself
     * is deleted right after extraction. */
    sourceText: text("source_text"),
    sourceTruncated: boolean("source_truncated").notNull().default(false),
    outline: jsonb("outline"),
    /** The cover image the user chose for the course-to-be: a snapshot of an uploaded or existing tenant
     * file (`{ storageKey, fileName, contentType, sizeBytes }`). It becomes the course's real image
     * attachment when the course is created; until then it is only a reference, never a course asset. */
    cover: jsonb("cover"),
    /** Picked once, when the draft is created in video mode, so every lesson uses the same presenter. */
    videoAvatarId: text("video_avatar_id"),
    videoVoiceId: text("video_voice_id"),
    courseId: uuid("course_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Doubles as the heartbeat for in-process generation: a draft stuck in a `*_generating` state
     * whose `updated_at` stops moving was interrupted (deploy/restart) and is failed on next read. */
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "ai_course_drafts_status_check",
      sql`${table.status} IN ('outline_generating', 'outline_ready', 'content_generating', 'content_ready', 'creating', 'completed', 'failed')`,
    ),
    index("ai_course_drafts_tenant_user_status_idx").on(table.tenantId, table.userId, table.status),
  ],
);

export const aiCourseDraftLessons = pgTable(
  "ai_course_draft_lessons",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    draftId: uuid("draft_id")
      .notNull()
      .references(() => aiCourseDrafts.id, { onDelete: "cascade" }),
    /** Matches `outline.modules[].lessons[].key`. A row whose key is no longer in the outline is an
     * orphan left by the user deleting that lesson, and is ignored. */
    lessonKey: text("lesson_key").notNull(),
    status: text("status").notNull().default("pending"),
    /** Shape depends on the course format — see `course-draft-types.ts`'s `LessonContent`. */
    content: jsonb("content"),
    errorMessage: text("error_message"),
    /** Video courses only: the user has read this narration script and cleared it to be rendered.
     * Reset to false by any edit or regeneration of the script. */
    scriptApproved: boolean("script_approved").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("ai_course_draft_lessons_status_check", sql`${table.status} IN ('pending', 'generating', 'ready', 'failed')`),
    unique("ai_course_draft_lessons_draft_key_unique").on(table.draftId, table.lessonKey),
    index("ai_course_draft_lessons_draft_id_idx").on(table.draftId),
  ],
);
