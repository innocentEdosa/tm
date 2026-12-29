import { pgTable, uuid, text, integer, numeric, boolean, date, timestamp, check, index, unique } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "./tenants";
import { users } from "./users";
import { superAdmins } from "./super-admins";

/**
 * Tenant AI Usage Foundation — the centralized, provider-agnostic token accounting and monthly
 * quota layer every call through `ai/provider/invoke-ai.ts` (`invokeAi`/`invokeAiStream`) now goes
 * through, regardless of which of the 7 existing AI features triggered it. Deliberately greenfield:
 * `db/schema/ai.ts`'s own doc comment already noted `ai_usage`/`ai_configurations` were deferred out
 * of that earlier phase ("AI enablement is an env var... not a per-tenant DB-configurable feature
 * yet") — this is that deferred work, and there is no existing entitlement/billing/plan system to
 * reconcile with (confirmed by audit) — `tenant_ai_configs.planId` is a forward-compatible nullable
 * placeholder only, unread until a plan system exists.
 *
 * Five tables are tenant-scoped (ordinary `tenant_isolation` RLS, same as `ai_conversations` et al.,
 * plus an additive `super_admin_full_access` policy so the future platform-wide aggregate view can
 * read cross-tenant via `request.superAdminDb` without loosening tenant isolation — see
 * `drizzle/0192_super_admin_full_access_team_import_jobs.sql` for the exact precedent this mirrors).
 * `ai_model_pricing` is platform-global (no `tenant_id`, no RLS — same posture as `tenants` itself);
 * it is created now, fully unused until a future cost-tracking phase, specifically so adding it later
 * isn't a "speculative table added just in case" — its shape is already settled by this phase's own
 * design even though nothing reads/writes it yet.
 *
 * Money (`ai_model_pricing`'s per-million prices, `ai_token_reservations.costUsd`) uses this
 * codebase's established `numeric(precision, scale, mode: "number")` convention (see
 * `courses.cost`, `business-objectives.baselineValue`) — never a float, never a bespoke
 * integer-cents/micros representation. Token counts are always plain `integer`.
 */

/**
 * One row per tenant (lazily created on that tenant's first AI call, same lazy-resolve posture as
 * `ai_usage_periods` below — see `ai/usage/usage-period.ts`). `enforcementMode` starts at
 * `'tracking_only'` for every tenant (this migration's own seed, and the lazy-create default) so
 * usage is recorded everywhere before anything is ever rejected — flipping a tenant to `'enforced'`
 * is a deliberate, separate admin action, not a side effect of this schema landing.
 */
export const tenantAiConfigs = pgTable(
  "tenant_ai_configs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    enabled: boolean("enabled").notNull().default(true),
    enforcementMode: text("enforcement_mode").notNull().default("tracking_only"),
    /** `NULL` means unlimited — see `unlimited` below, which is the authoritative flag; this column
     * is only ever consulted when `unlimited` is false. */
    tokenAllowance: integer("token_allowance"),
    unlimited: boolean("unlimited").notNull().default(true),
    /** Optional, independent from the token allowance — `NULL` means no monetary cap (the default
     * for every tenant). When set, a reservation is also rejected once the period's estimated
     * `costReservedUsd + costConsumedUsd` would exceed this, in `'enforced'` mode only, same as the
     * token cap. Only enforceable when `ai_model_pricing` has a row for the active provider/model —
     * unpriced usage can't be weighed against a dollar cap it has no way to estimate. */
    monetarySpendLimitUsd: numeric("monetary_spend_limit_usd", { precision: 12, scale: 6, mode: "number" }),
    /** Unread until a future plan/entitlement system exists (none does today — confirmed by audit).
     * Kept nullable and unused rather than omitted so that system can slot a `planId` into the
     * allowance-resolution precedence later without a migration. */
    planId: uuid("plan_id"),
    /** Platform-admin pin of this tenant to one fal video model (`ai/video/fal-models.ts` key);
     * `NULL` uses the platform default (`VIDEO_MODEL`). */
    videoModel: text("video_model"),
    /** Monthly cap (USD) on video generation for this tenant; `NULL` = no cap. New video jobs are
     * refused once the month's spend plus in-flight projections plus the new estimate would exceed it. */
    videoBudgetUsd: numeric("video_budget_usd", { precision: 12, scale: 2, mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("tenant_ai_configs_enforcement_mode_check", sql`${table.enforcementMode} IN ('tracking_only', 'enforced')`),
    unique("tenant_ai_configs_tenant_id_unique").on(table.tenantId),
  ],
);

/**
 * One row per tenant per UTC calendar month (lazily created — see `ai/usage/usage-period.ts`'s
 * `resolveCurrentUsagePeriod`, never a scheduled reset job, per the brief's own instruction that
 * period resolution must work even if nothing ever ran a cron). `tokenAllowance`/`unlimited` are
 * snapshotted at period-creation time from that tenant's then-current `tenant_ai_configs` row — an
 * admin changing the allowance mid-month does not retroactively rewrite an already-open period's
 * cap; the new value takes effect starting the next period this resolves.
 */
export const aiUsagePeriods = pgTable(
  "ai_usage_periods",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    periodStart: date("period_start", { mode: "string" }).notNull(),
    /** Exclusive — the first day of the following UTC month. */
    periodEnd: date("period_end", { mode: "string" }).notNull(),
    tokensConsumed: integer("tokens_consumed").notNull().default(0),
    tokensReserved: integer("tokens_reserved").notNull().default(0),
    tokenAllowance: integer("token_allowance"),
    unlimited: boolean("unlimited").notNull().default(true),
    /** AI Usage Foundation Phase 4 (usage threshold notifications) — the highest consumption
     * percentage (75/90/100) a warning has already fired for THIS period, so crossing the same
     * threshold again (e.g. two reconciled calls in a row both landing at 80%) never sends a
     * duplicate notification. Reset to 0 implicitly every period simply by being a column on this
     * per-period row — a new period always starts at the column default. */
    highestNotifiedThresholdPct: integer("highest_notified_threshold_pct").notNull().default(0),
    /** Snapshot of `tenant_ai_configs.monetarySpendLimitUsd` at period-creation time, same
     * immutability reasoning as `tokenAllowance`/`unlimited` above — an admin's edit still pushes the
     * new value into the CURRENT period directly (see `editTenantAiConfig`), this just isn't
     * re-derived automatically on every read. */
    monetarySpendLimitUsd: numeric("monetary_spend_limit_usd", { precision: 12, scale: 6, mode: "number" }),
    costConsumedUsd: numeric("cost_consumed_usd", { precision: 12, scale: 6, mode: "number" }).notNull().default(0),
    costReservedUsd: numeric("cost_reserved_usd", { precision: 12, scale: 6, mode: "number" }).notNull().default(0),
    /** The portion of THIS period's `tokenAllowance` that came from a platform admin's temporary
     * grant (`POST /tenants/:id/ai-config/temporary-increase`), and when it stops applying. Checked
     * lazily — same "no scheduled job" posture as everything else in this module — by
     * `resolveCurrentUsagePeriod`: once `now() > temporaryIncreaseExpiresAt`, that same amount is
     * subtracted back out of `tokenAllowance` and both columns reset to 0/NULL, a one-time reversion
     * tracked by this row no longer having a nonzero `temporaryIncreaseTokens` left to revert. */
    temporaryIncreaseTokens: integer("temporary_increase_tokens").notNull().default(0),
    temporaryIncreaseExpiresAt: timestamp("temporary_increase_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("ai_usage_periods_tenant_id_period_start_unique").on(table.tenantId, table.periodStart),
    index("ai_usage_periods_tenant_id_idx").on(table.tenantId),
  ],
);

/**
 * One row per `invokeAi`/`invokeAiStream` call's reserve step (AI Usage Foundation) — the
 * atomic-reservation ledger plus, once reconciled, the auditable per-call usage record the spec
 * asks for (kept as one table, not two: a reservation always resolves into exactly one usage
 * outcome, so a separate "ai_usage_records" table would only ever duplicate these same columns).
 *
 * `operationId` is one per physical provider call; `workflowId` is shared across every call
 * belonging to one user-triggered multi-call operation (e.g. an AI course draft's outline + each
 * lesson call all share the draft's own id as `workflowId`) — see `ai/provider/invoke-ai.ts`'s
 * `AiUsageContext`. Deliberately no prompt/response content stored here (spec: "do not store
 * prompts... unless explicitly required").
 */
export const aiTokenReservations = pgTable(
  "ai_token_reservations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    usagePeriodId: uuid("usage_period_id")
      .notNull()
      .references(() => aiUsagePeriods.id),
    feature: text("feature").notNull(),
    operationId: uuid("operation_id").notNull(),
    workflowId: uuid("workflow_id"),
    userId: uuid("user_id").references(() => users.id),
    estimatedInputTokens: integer("estimated_input_tokens").notNull(),
    reservedTokens: integer("reserved_tokens").notNull(),
    status: text("status").notNull().default("reserved"),
    actualInputTokens: integer("actual_input_tokens"),
    actualOutputTokens: integer("actual_output_tokens"),
    /** Set only when the reserve step priced this call against an active `ai_model_pricing` row (a
     * monetary spend limit is only enforceable when a price is known) — the cost counterpart of
     * `reservedTokens`, given back via `cost_reserved_usd` on release/reconcile exactly like
     * `reservedTokens` is given back via `tokens_reserved`. `NULL` whenever no price was found,
     * meaning the monetary limit (if any) could not be checked for this call. */
    estimatedCostUsd: numeric("estimated_cost_usd", { precision: 12, scale: 6, mode: "number" }),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6, mode: "number" }),
    provider: text("provider"),
    model: text("model"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    check("ai_token_reservations_status_check", sql`${table.status} IN ('reserved', 'reconciled', 'released', 'expired')`),
    // The stale-reservation sweep's exact filter (`ai/usage/usage-period.ts`).
    index("ai_token_reservations_tenant_id_status_idx").on(table.tenantId, table.status),
    index("ai_token_reservations_usage_period_id_idx").on(table.usagePeriodId),
    index("ai_token_reservations_workflow_id_idx").on(table.workflowId),
    // The tenant usage view's "consumption by feature" breakdown query.
    index("ai_token_reservations_tenant_id_feature_created_at_idx").on(table.tenantId, table.feature, table.createdAt),
  ],
);

/**
 * Platform-global, versioned model pricing — no `tenantId`, no RLS (same posture as `tenants`
 * itself). A price change is always a new row (unique on `(provider, model, effectiveFrom)`), never
 * an in-place edit, so a reservation already reconciled under an older price is never retroactively
 * recalculated (spec: "do not retroactively recalculate historical costs when model prices
 * change"). Fully unused until a future cost-tracking phase — see this file's top-level doc comment.
 */
export const aiModelPricing = pgTable(
  "ai_model_pricing",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    inputPricePerMillion: numeric("input_price_per_million", { precision: 12, scale: 6, mode: "number" }).notNull(),
    outputPricePerMillion: numeric("output_price_per_million", { precision: 12, scale: 6, mode: "number" }).notNull(),
    effectiveFrom: timestamp("effective_from", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("ai_model_pricing_provider_model_effective_from_unique").on(table.provider, table.model, table.effectiveFrom)],
);

/**
 * Audit trail of manual platform-admin changes to a tenant's AI config (allowance, unlimited flag,
 * enforcement mode) — unused until a future platform-admin UI phase writes to it, created now so
 * that phase is additive, not a schema change. Tenant-scoped (not an RLS-exempt platform log like
 * `tenant_action_log`) because the spec wants tenant admins able to see why their own quota changed,
 * not just platform admins.
 */
export const aiQuotaAdjustments = pgTable("ai_quota_adjustments", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id),
  adjustedBySuperAdminId: uuid("adjusted_by_super_admin_id").references(() => superAdmins.id, { onDelete: "set null" }),
  previousAllowance: integer("previous_allowance"),
  newAllowance: integer("new_allowance"),
  previousUnlimited: boolean("previous_unlimited"),
  newUnlimited: boolean("new_unlimited"),
  previousMonetarySpendLimitUsd: numeric("previous_monetary_spend_limit_usd", { precision: 12, scale: 6, mode: "number" }),
  newMonetarySpendLimitUsd: numeric("new_monetary_spend_limit_usd", { precision: 12, scale: 6, mode: "number" }),
  /** Set only on a temporary-increase grant (`POST .../ai-config/temporary-increase`) — distinguishes
   * that kind of row from an ordinary permanent `editTenantAiConfig` adjustment, which always leaves
   * both of these `NULL`. */
  temporaryIncreaseTokens: integer("temporary_increase_tokens"),
  temporaryIncreaseExpiresAt: timestamp("temporary_increase_expires_at", { withTimezone: true }),
  reason: text("reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
