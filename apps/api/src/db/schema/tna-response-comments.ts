import { pgTable, uuid, text, timestamp, index, type AnyPgColumn } from "drizzle-orm/pg-core";
import { tenants } from "./tenants";
import { tnaResponses } from "./tna-responses";
import { users } from "./users";

/**
 * A threaded comment on one TNA response, separate from the approve/reject decision itself
 * (`tna_response_approvers.approvedAt`) — an approver or admin can discuss a response without that
 * discussion being an approval action. Only one level of nesting: `parentCommentId` is either null
 * (a top-level comment) or points at a top-level comment's own id — there's no reply-to-a-reply UI,
 * so a self-referencing FK is enough without needing a materialized-path/depth column.
 * `onDelete: "cascade"` on `parentCommentId` means deleting a top-level comment removes its replies
 * too, though nothing in this feature currently exposes deleting a posted comment at all (out of
 * scope for this pass) — the cascade is here so the schema is correct if that's ever added.
 */
export const tnaResponseComments = pgTable(
  "tna_response_comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    responseId: uuid("response_id")
      .notNull()
      .references((): AnyPgColumn => tnaResponses.id, { onDelete: "cascade" }),
    authorUserId: uuid("author_user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "restrict" }),
    parentCommentId: uuid("parent_comment_id").references((): AnyPgColumn => tnaResponseComments.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("tna_response_comments_tenant_id_response_id_idx").on(table.tenantId, table.responseId)],
);
