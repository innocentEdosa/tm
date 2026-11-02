import { pgTable, uuid, text, timestamp } from "drizzle-orm/pg-core";
import { tenants } from "./tenants";
import { users } from "./users";

/**
 * A short-lived, single-use token minted by `POST /tenant-auth/login-handoff` after a successful
 * root-domain login, and redeemed by `POST /tenant-auth/login-handoff/exchange` on the tenant
 * subdomain to issue the real `tm_tenant_session` cookie there. Exists only because that cookie is
 * deliberately host-only (`tenant-auth/cookies.ts`) and can never be set while the browser is on
 * the root domain — same "resolve tenant first, standard tenant_isolation policy" shape as
 * `password_reset_tokens`, no narrow RLS allowance needed.
 */
export const loginHandoffTokens = pgTable("login_handoff_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});
