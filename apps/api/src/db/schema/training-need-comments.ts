import { pgTable, uuid, text, timestamp, index, type AnyPgColumn } from "drizzle-orm/pg-core";
import { tenants } from "./tenants";
import { trainingNeeds } from "./training-needs";
import { users } from "./users";

/**
 * A threaded comment on one training request, separate from the approve decision itself. Only one
 * level of nesting: `parentCommentId` is null (top-level) or points at a top-level comment's id.
 * Mirrors `tna_response_comments`.
 */
export const trainingNeedComments = pgTable(
  "training_need_comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    trainingNeedId: uuid("training_need_id")
      .notNull()
      .references((): AnyPgColumn => trainingNeeds.id, { onDelete: "cascade" }),
    authorUserId: uuid("author_user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "restrict" }),
    parentCommentId: uuid("parent_comment_id").references((): AnyPgColumn => trainingNeedComments.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("training_need_comments_tenant_id_training_need_id_idx").on(table.tenantId, table.trainingNeedId)],
);
