import { pgTable, uuid, text, timestamp, check, index, jsonb, numeric, integer } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "./tenants";
import { users } from "./users";
import { contentItems } from "./course-content";

/**
 * AI Video-Lesson Generation — one row per HeyGen (or future provider) render submitted for a
 * single video lesson, mirroring `ai_generation_jobs`' shape (`db/schema/ai.ts`) exactly: one
 * external operation per job, `pending|succeeded|failed`, same tenant+status polling index, same
 * tenant-isolation RLS policy pair. Deliberately NOT the `team_import_jobs` per-row-progress shape —
 * each video render is its own atomic job, not one row of a batch.
 *
 * `contentItemId` is the SCORM anchor lesson (`content_items.type = 'external_import'`,
 * `payload.sourceType = 'scorm'`) this job is rendering for — created as a `{ url: "pending" }`
 * placeholder by `CourseService.generateCourseStructure`'s video-mode branch, then turned into a
 * real playable SCORM lesson by `importPackage()` once this job succeeds
 * (`video-generation-routes.ts`'s `runVideoGenerationJob`).
 *
 * `avatarId`/`voiceId` are recorded on the job itself (not looked up from some course-level
 * setting) so a retry of one failed lesson's job reuses the exact same avatar/voice pair without
 * needing to reconstruct "what did this course pick" from elsewhere — self-contained and
 * independently retriable, same reasoning `ai_generation_jobs` rows already are.
 */
export const videoGenerationJobs = pgTable(
  "video_generation_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    contentItemId: uuid("content_item_id")
      .notNull()
      .references(() => contentItems.id, { onDelete: "cascade" }),
    /** The provider's own job/video id, used to poll `getStatus`. Null until the submit call
     * succeeds (there's a small window between job-row creation and a confirmed provider
     * submission). */
    providerJobId: text("provider_job_id"),
    /** The narration script this job was submitted with — kept here (not only on the content item,
     * whose payload holds no body once it's a SCORM anchor) so a retry can resubmit the identical
     * script without needing to re-derive it from anywhere else. */
    script: text("script").notNull(),
    /** The course's art style preset id (`ai/video/fal-models.ts` `VIDEO_STYLES`). The column predates
     * illustrated video, when it held a talking-head avatar id. */
    avatarId: text("avatar_id").notNull(),
    /** The narrator's text-to-speech voice. */
    voiceId: text("voice_id").notNull(),
    status: text("status").notNull().default("pending"),
    /** `'fal'`. (`'heygen'` rows are leftovers from the retired talking-head setup; the worker fails them.) */
    provider: text("provider").notNull().default("heygen"),
    /** Catalog key of the fal model (`ai/video/fal-models.ts`). */
    modelId: text("model_id"),
    /** The pipeline's progress (scenes, request refs, outputs) — what lets a restart or a retry
     * resume instead of paying for the work again. See `ai/video/fal-pipeline.ts`. */
    state: jsonb("state").$type<unknown>(),
    /** The worker only touches a job once this has passed; a webhook pulls it forward to now. */
    nextCheckAt: timestamp("next_check_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set while a worker is advancing the job so two instances never both do (and bill) the same step. */
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    /** Running list-price estimate of what this job has cost the provider so far. */
    estimatedCostUsd: numeric("estimated_cost_usd", { precision: 12, scale: 6, mode: "number" }).notNull().default(0),
    /** The estimate shown (and budget-checked) when the job was queued. */
    estimatedTotalUsd: numeric("estimated_total_usd", { precision: 12, scale: 6, mode: "number" }).notNull().default(0),
    /** How many times this job has been (re)started — a retry resumes the same row. */
    attempts: integer("attempts").notNull().default(0),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("video_generation_jobs_status_check", sql`${table.status} IN ('pending', 'succeeded', 'failed')`),
    index("video_generation_jobs_tenant_id_status_idx").on(table.tenantId, table.status),
    index("video_generation_jobs_content_item_id_idx").on(table.contentItemId),
    index("video_generation_jobs_status_next_check_idx").on(table.status, table.nextCheckAt),
  ],
);
