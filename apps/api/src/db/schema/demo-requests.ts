import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * "Request a demo" submissions from the root-domain marketing homepage — platform-level, no
 * `tenant_id` (submitted before any tenant or session exists, same posture as `platform_settings`).
 * An admin reaches out to `workEmail` manually after reading the notification email this triggers
 * (`mail/email-templates.ts`'s `buildDemoRequestNotificationEmail`) — there's no in-app review UI
 * for this table yet, just the stored row as a durable record in case the email is missed/unconfigured.
 */
export const demoRequests = pgTable("demo_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  fullName: text("full_name").notNull(),
  workEmail: text("work_email").notNull(),
  companyName: text("company_name").notNull(),
  // `country`/`phone` added for the dedicated /request-demo page's richer form (`teamSize` predates
  // it — the full-page form doesn't collect it, but existing rows and the column stay).
  country: text("country"),
  phone: text("phone"),
  teamSize: text("team_size"),
  message: text("message"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
