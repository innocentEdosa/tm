import { pgTable, uuid, text, timestamp, index } from "drizzle-orm/pg-core";
import { tenants } from "./tenants";
import { users } from "./users";

/**
 * One SMS invitation link per row (0206). `token_hash` is the SHA-256 of the short code in the link
 * (`/i/<code>`); the code is never stored. Newer links for the same user invalidate older ones. Standard
 * tenant_isolation RLS — the tenant is resolved from the subdomain before any read.
 */
export const memberInviteLinks = pgTable(
  "member_invite_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("member_invite_links_tenant_user_idx").on(table.tenantId, table.userId)],
);
