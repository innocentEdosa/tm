import { pgTable, uuid, text, timestamp, index } from "drizzle-orm/pg-core";
import { tenants } from "./tenants";

/**
 * Authentication audit trail (phone / code login spec) — one row per notable auth event. Identifiers
 * are stored masked (`+234•••••678`, `a•••@example.com`), never in full, and codes are never recorded.
 * `user_id` is deliberately not an FK and nullable: failed attempts against unknown identifiers are
 * recorded too, and a later user deletion must not erase the trail.
 */
export const authEvents = pgTable(
  "auth_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    userId: uuid("user_id"),
    /** e.g. login_success, login_failed, code_sent, code_verified, code_failed, phone_verified, phone_changed */
    event: text("event").notNull(),
    /** email_password | email_code | phone_password | phone_code */
    method: text("method"),
    channel: text("channel"),
    identifierMasked: text("identifier_masked"),
    ip: text("ip"),
    detail: text("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("auth_events_tenant_created_idx").on(table.tenantId, table.createdAt)],
);
