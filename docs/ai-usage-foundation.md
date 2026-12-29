# AI Usage Foundation — How It Works

**Status:** implemented and wired into every existing AI call site. Every tenant currently runs
`enforcement_mode: 'tracking_only'` (usage is recorded, nothing is ever blocked) — flipping a
tenant to `'enforced'` is a deliberate, per-tenant action a platform admin takes from the "AI Usage"
tab on that tenant's console page. Nothing in this system changes any existing AI feature's
behavior until an admin does that.

This document explains the architecture so a future change (a new AI feature, a new provider, a
different enforcement policy) can be made with confidence instead of re-deriving the design from
the code. It assumes familiarity with this repo's existing tenant/RLS/Fastify conventions.

---

## 1. The single choke point

Every AI provider call in this codebase — all 7 existing call sites plus any future one — goes
through exactly two functions in `apps/api/src/ai/provider/invoke-ai.ts`:

```ts
invokeAi(input: ChatInput, usage: AiUsageContext, options?): Promise<ChatResult>
invokeAiStream(input: ChatInput, usage: AiUsageContext): AsyncGenerator<ChatChunk>
```

`AiUsageContext` is **mandatory**, not optional — this is the structural guarantee that no call
site can reach a provider without going through quota accounting. There is no parallel
"`invokeAiWithQuota()`" wrapper sitting next to an unguarded original; these two function
signatures themselves carry the requirement.

```ts
interface AiUsageContext {
  tenantId: string;
  feature: string;          // see §6 taxonomy
  userId?: string;
  operationId?: string;     // defaults to a fresh id — one per physical provider call
  workflowId?: string;      // shared across every call in one multi-step operation
  pool: Pool;               // request.server.pg.pool, or whatever Pool a background job already holds
}
```

Both functions: resolve the tenant's current usage period → estimate the call's cost → reserve
(skip the reject branch under `tracking_only`) → call the provider exactly as before → reconcile
with the provider's real usage on success, or release on a provider error thrown before any
generation. See §3 for the exact mechanics.

## 2. Data model

Six tables, all in `apps/api/src/db/schema/ai-usage.ts`:

| Table | Scope | Purpose |
|---|---|---|
| `tenant_ai_configs` | tenant (RLS) | One row per tenant: `enabled`, `enforcement_mode`, `unlimited`, `token_allowance`, `monetary_spend_limit_usd`. Lazily created on a tenant's first AI call (or first time a platform admin views it). |
| `ai_usage_periods` | tenant (RLS) | One row per tenant per UTC calendar month, lazily created. Carries the actual counters: `tokens_consumed`, `tokens_reserved`, `cost_consumed_usd`, `cost_reserved_usd`, plus a **snapshot** of that tenant's allowance/limits at period-creation time (see §4) and temporary-increase tracking (see §8). |
| `ai_token_reservations` | tenant (RLS) | One row per `invokeAi`/`invokeAiStream` call. The reservation ledger AND, once reconciled, the permanent per-call usage record (one table, not two — a reservation always resolves into exactly one outcome). Carries `operation_id`/`workflow_id`, `feature`, `provider`/`model`, estimated and actual tokens, and estimated/actual cost. No prompt or response content is ever stored here. |
| `ai_model_pricing` | platform-global, no RLS | Versioned USD-per-million-token prices per `(provider, model)`. A price change is always a new row (unique on `provider, model, effective_from`) — never an in-place edit, so a reservation already reconciled under an old price is never retroactively recalculated. |
| `ai_quota_adjustments` | tenant (RLS) | Audit trail of every platform-admin change to a tenant's config or every temporary-increase grant — previous/new values, who made the change, why. |

Every tenant-scoped table has the ordinary `tenant_isolation` RLS policy plus an additive
`super_admin_full_access` policy (migrations `0212`/`0213`), so `request.superAdminDb` can read/write
across tenants for the platform admin surfaces without loosening ordinary tenant isolation.
`ai_model_pricing` has no RLS at all — same posture as `tenants` itself.

## 3. Reservation / reconciliation mechanics

`apps/api/src/ai/usage/reservation.ts`'s `reserveTokens`/`reconcileUsage`/`releaseReservation`,
each running in its **own short transaction** (`db/with-tenant-connection.ts`'s
`withTenantConnection`) — never nested inside a caller's own long-lived transaction
(`request.tenantDb`/`request.superAdminDb`). This matters: those connections stay open for the
whole HTTP request, and a slow AI call (tens of seconds) would otherwise hold a row lock for that
entire duration, serializing every concurrent AI call for a tenant. See `course-draft/jobs.ts`'s own
doc comment for the precedent this follows.

**Reserve** is a single conditional `UPDATE ai_usage_periods SET tokens_reserved = tokens_reserved +
$amt, cost_reserved_usd = cost_reserved_usd + $cost WHERE id = $period AND <token cap ok> AND
<monetary cap ok> RETURNING id`. Zero rows back (under `enforced` mode only) means a cap was
exceeded; a follow-up read distinguishes which one, so the right error is thrown. This single
`UPDATE` is concurrency-safe on its own — Postgres serializes concurrent `UPDATE`s on the same row
even under READ COMMITTED — no `SELECT ... FOR UPDATE` needed.

**Reconcile** (on provider success) moves the reservation's tokens/cost from "reserved" to
"consumed" using the provider's **real reported usage** — always the authoritative source over the
pre-call estimate. Idempotent: a reservation that's already resolved is left untouched, so
processing the same completion event twice never double-counts.

**Release** (on a provider error known to have produced nothing) gives the reservation back
immediately. An **ambiguous** outcome — a timeout where the provider might still be working
server-side, or a stream the caller stopped iterating before its `"done"` chunk — is deliberately
left `'reserved'`, never guessed at. These are cleaned up by the **stale-reservation sweep**: every
call to `resolveCurrentUsagePeriod` (i.e., every real usage call) opportunistically expires any
reservation older than 15 minutes for that tenant and gives its tokens/cost back. There is no
cron/scheduled job anywhere in this codebase (by design) — this sweep is how "eventually resolved"
works without one.

## 4. Monthly periods, immutable snapshots, and live edits

A period's `token_allowance`/`unlimited`/`monetary_spend_limit_usd` are **snapshotted** from
`tenant_ai_configs` at period-creation time — a later config change doesn't silently rewrite an
already-open period's cap from underneath an in-progress month. However, a platform admin's
`PATCH /tenants/:id/ai-config` edit **does** push the new value into the *current* period directly
(not just `tenant_ai_configs`), so a deliberate admin action takes effect immediately rather than
waiting for next month — see `manage-tenant-ai-usage.ts`'s `editTenantAiConfig`. The distinction:
automatic rollover never retroactively changes a period; an explicit admin edit does, on purpose.

**Important implementation note:** `resolveCurrentUsagePeriod` must never be called twice within a
request that has a separate long-lived transaction (`request.superAdminDb`/`request.tenantDb`)
already writing to the same period row — this causes a cross-connection self-deadlock (confirmed
live during testing: the long-lived transaction's uncommitted write holds a lock the second
`resolveCurrentUsagePeriod` call's own fresh connection then blocks on, while the handler can't
finish — and thus can't commit — until that second call returns). Every platform-admin handler in
`manage-tenant-ai-usage.ts` resolves the period **once** and reuses its `periodId` for every
subsequent read in the same request.

## 5. Workflow grouping

`operationId` is one per physical provider call. `workflowId` is shared across every call belonging
to one user-triggered multi-step operation — an AI course draft's outline + each lesson call all
share the draft's own id as `workflowId`. This is how the "consumption by workflow" grouping works,
and how a tool invoking the provider from inside its own `execute()` (e.g. `ai/tools/forms.ts`'s
`suggest_form_fields`) is still attributed to (and gated by) the same quota path as the chat turn
that triggered it — proof that a tool/sub-agent cannot bypass quota enforcement by calling the
provider itself.

A **workflow-level execution budget** (`MAX_TOKENS_PER_WORKFLOW` in `reservation.ts`, currently 2M
tokens) caps total tokens any single `workflowId` can consume within a period — a safety net
against a runaway/looping agent, independent of and tighter than the tenant's own overall quota.
This check applies even under `tracking_only` mode, since it's a runaway-agent guard, not a quota
the spec says tracking-only should ever skip.

## 6. Feature taxonomy

`AiUsageContext.feature` is a plain string column (not a DB enum), so a new AI feature never needs
a migration — just a new literal added to `packages/types/src/index.ts`'s `AI_USAGE_FEATURES` array
for type safety. Current values: `assistant_chat`, `assistant_chat_followup`, `field_assist`,
`assessment_generation`, `course_generation`, `course_draft_outline`, `course_draft_lesson`,
`course_draft_document_extraction`, `forms_suggest_fields`.

## 7. Cost tracking

`ai/usage/model-pricing.ts`'s `getActivePriceForReservation(db, provider, model, asOf)` looks up the
price in effect **at `asOf`** — at reserve time this is "now" (an estimate, for the monetary-cap
check only); at reconcile time this is the reservation's own `created_at` (the authoritative cost,
computed from the provider's real token counts). A later price change never retroactively
recalculates an already-reconciled reservation, because reconciliation only ever looks this up
once, using a timestamp that's already in the past by the time a new price could exist.

Unpriced usage (no `ai_model_pricing` row for that `provider`/`model` yet) records cost as `NULL`,
never `0` — a monetary spending limit simply can't be checked for an unpriced call, and the
diagnostics view (§10) surfaces exactly which `provider`/`model` pairs need a price added.

**Cost figures are platform-admin-only.** The tenant-facing Settings → AI Usage page never shows a
dollar amount, matching the spec's "internal provider costs... should not be exposed to tenants by
default." Error messages sent to tenant users for a monetary-limit breach use the **same wording**
as a token-quota breach — only the machine-readable `code` (`ai_monetary_limit_reached` vs.
`ai_quota_exceeded`) distinguishes the two causes internally.

## 8. Temporary quota increases

`POST /tenants/:id/ai-config/temporary-increase` (platform admin) adds tokens to the **current**
period's `token_allowance` only — never to `tenant_ai_configs`'s own permanent allowance — and
records an expiry. Reversion is lazy (same posture as everything else here): the next time
`resolveCurrentUsagePeriod` runs for that tenant after the expiry has passed, the granted amount is
subtracted back out and the grant's tracking columns are cleared. A second grant while one is
already active stacks the token amount and resets the expiry to the new grant's own.

## 9. Default allowances and precedence

A **platform-wide default allowance** (`ai/usage/platform-default-allowance.ts`, reusing the
existing `platform_settings` key/value table — the same mechanism `platform-settings/theme-routes.ts`
uses for `active_theme`) is read only when a tenant's `tenant_ai_configs` row doesn't exist yet —
i.e. it affects brand-new tenants only, never retroactively changes an already-provisioned one.
Precedence, weakest to strongest: platform-wide default → tenant-specific config (`tenant_ai_configs`,
once it exists) → a live admin edit (immediate) → a temporary increase (adds on top, expires).
There is no plan/subscription tier in this precedence chain because no such system exists anywhere
in this codebase (confirmed by audit) — `tenant_ai_configs.plan_id` is a nullable, currently-unread
placeholder a future entitlement system could slot into this chain without a migration.

## 10. Platform administration

- **Per-tenant**: the "AI Usage" tab on `apps/web/app/(platform-shell)/tenants/[tenantId]/page.tsx`
  — view consumption/cost/breakdown/history/adjustment-audit-trail, edit allowance/enforcement
  mode/monetary limit, grant a temporary increase. Backed by
  `super-admin-tenant-console/manage-tenant-ai-usage.ts`.
- **Platform-wide**: `apps/web/app/(platform-shell)/admin/ai-usage/page.tsx` — cross-tenant
  consumption overview (highest usage first), the default-allowance control, a reconciliation
  diagnostics panel (stale/active/expired reservation counts, unknown-pricing usage grouped by
  provider/model, config-integrity checks), and the model pricing catalog (append-only, versioned).
  Backed by `ai/usage/platform-usage-routes.ts`.

## 11. Tenant administration

Read-only. `apps/web/app/(dashboard-shell)/settings/ai-usage/` — allowance, consumed/remaining,
percentage used, by-feature/by-user breakdown, monthly history. Gated by the `ai_usage.view`
permission (seeded onto the `hr_admin` role template and backfilled to existing tenant roles —
migration `0216`). No quota-editing controls exist here, and no cost figures are shown — matches the
spec's "tenant administrators should not be able to modify their allocated quota" and "internal
provider costs... should not be exposed to tenants" requirements.

## 12. Error codes

`ai/usage/errors.ts` defines the error classes; `ai/routes.ts`'s `sendAiError` (reused by
`course-generation-routes.ts`/`field-assist-routes.ts`) and the background-job error mappers in
`assessment-generation-routes.ts`/`course-draft/jobs.ts` map them to user-facing responses:

| Error | HTTP | `code` |
|---|---|---|
| `AiUsageDisabledError` | 403 | `ai_usage_disabled` |
| `AiQuotaExceededError` | 429 | `ai_quota_exceeded` |
| `AiMonetaryLimitExceededError` | 429 | `ai_monetary_limit_reached` |
| `AiWorkflowBudgetExceededError` | 429 | `ai_workflow_budget_exceeded` |

Raw provider errors (`AiNotConfiguredError`, `AiTimeoutError`, `AiProviderError`) are mapped
separately and never exposed to end users beyond a generic message.

## 13. Notifications

`ai/usage/threshold-notifier.ts`'s `checkAndNotifyUsageThreshold`, called from inside
`reconcileUsage` right after a period's `tokens_consumed` updates (same transaction — the
notification commits atomically with the consumption update that triggered it). Fires at 75%, 90%,
and 100% (`ai_usage_exhausted`) consumption, deduplicated per period via
`ai_usage_periods.highest_notified_threshold_pct` (an atomic conditional `UPDATE`, same idiom as the
reservation check itself, so two concurrent reconciles landing above the same threshold can never
both notify). Recipients are every user holding `ai_usage.view` in that tenant
(`permissions/require-permission.ts`'s `listUsersWithPermission`). Delivered through the existing
`notifications/notification-service.ts` — no separate notification system.

## 14. Migration and rollout

Every existing tenant was seeded (migration `0215`) with `enabled: true`, `enforcement_mode:
'tracking_only'`, `unlimited: true` — usage has been recorded since that migration ran, but nothing
has ever been blocked for an existing tenant as a side effect of this system landing. Flipping a
tenant to `'enforced'` with a real `token_allowance` is a deliberate, separate, per-tenant platform
admin action. There is no fleet-wide "turn on enforcement" switch, and none is planned — this is
intentional: each tenant's real usage pattern should inform what a sane allowance for it is before
enforcement means anything.

## 15. Integrating a new AI feature

1. Pick a `feature` string and add it to `packages/types/src/index.ts`'s `AI_USAGE_FEATURES`.
2. Call `invokeAi`/`invokeAiStream` exactly as any existing call site does, passing an
   `AiUsageContext`: `tenantId`, the `feature` from step 1, `userId` if available, a `pool`
   (`request.server.pg.pool` in a route handler; whatever `Pool` a background job already holds),
   and a `workflowId` if this call is one of several belonging to one logical operation (omit it for
   a standalone, single-call feature).
3. That's it — reservation, reconciliation, threshold notifications, and (if the tenant is later
   flipped to `enforced`) quota blocking all happen automatically. Do not add any feature-local
   token counting, quota checks, or cost tracking — this layer is the single place that happens.
4. If the feature is a multi-step agent/workflow, generate one `workflowId` (e.g. `randomUUID()`,
   or reuse an existing entity id like a draft/job id) once at the top of that operation and thread
   it through every `invokeAi` call the operation makes.
5. Map any new error type the same way `ai/routes.ts`'s `sendAiError` already does for
   `AiUsageDisabledError`/`AiQuotaExceededError`/etc. — never let a raw `AiUsageDisabledError`/
   `AiQuotaExceededError`/etc. reach an HTTP response unmapped.

## Known limitations

- The workflow budget (`MAX_TOKENS_PER_WORKFLOW`) is a single hardcoded constant, not configurable
  per tenant or per feature.
- The monetary spend check only applies when a price is already configured for the active
  provider/model — an unpriced call is never blocked on money grounds, only on tokens.
- No per-user or per-feature quota exists — the allowance is tenant-wide, shared across every user
  and every feature, by design (spec: "the quota must be shared across all AI-powered features").
- Notification thresholds (75/90/100%) are fixed constants, not yet configurable per tenant.
