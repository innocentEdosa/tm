import { pgTable, uuid, text, integer, timestamp, index, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "./tenants";
import { users } from "./users";

/**
 * One verification-code challenge (email / SMS / WhatsApp). Only real accounts get rows — an unknown
 * identifier gets a made-up challenge id that can never verify, so responses don't reveal which
 * identifiers exist. The code itself is never stored: `code_hash` is an HMAC (keyed with
 * `AUTH_CODE_HMAC_SECRET`) over tenant, purpose, channel, identifier and code, so a hash copied from
 * one tenant/purpose/identifier cannot validate another. Standard tenant_isolation RLS
 * (0204_rls_login_codes_auth_events.sql).
 */
export const loginCodes = pgTable(
  "login_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    purpose: text("purpose").notNull(),
    channel: text("channel").notNull(),
    /** HMAC of the normalized identifier the code was sent to — lets verify bind the challenge to it. */
    identifierHash: text("identifier_hash").notNull(),
    /** For `phone_verify` / `phone_change`: the E.164 number being proven (not yet on the user row); for
     * `email_verify`: the email address being proven. */
    target: text("target"),
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    /** Set when a newer code for the same user+purpose replaced this one. */
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("login_codes_tenant_user_purpose_idx").on(table.tenantId, table.userId, table.purpose),
    check("login_codes_purpose_check", sql`${table.purpose} IN ('login', 'phone_verify', 'phone_change', 'password_reset', 'email_verify')`),
    check("login_codes_channel_check", sql`${table.channel} IN ('email', 'sms', 'whatsapp')`),
  ],
);
