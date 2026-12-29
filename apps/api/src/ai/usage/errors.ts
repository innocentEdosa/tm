/**
 * AI Usage Foundation — thrown by `ai/usage/reservation.ts`'s `reserveTokens` before any AI
 * provider request is ever initiated (never after). Mapped to a user-facing response by each
 * route's own error handler (`ai/routes.ts`'s `sendAiError` and its counterparts) — not thrown by
 * anything in this phase yet, since no tenant runs in `enforcement_mode: 'enforced'` until a future
 * admin-facing phase lands, but defined now so that phase is a pure error-mapping change, not a
 * structural one.
 */
export class AiUsageDisabledError extends Error {
  constructor() {
    super("AI usage is disabled for this organization.");
    this.name = "AiUsageDisabledError";
  }
}

export class AiQuotaExceededError extends Error {
  constructor() {
    super("This organization has reached its monthly AI usage limit.");
    this.name = "AiQuotaExceededError";
  }
}

/** Thrown instead of `AiQuotaExceededError` when the token cap itself still has room but the
 * tenant's optional `monetarySpendLimitUsd` would be exceeded — a separate, independent budget
 * (spec: "enforce both the token quota and the monetary budget"). Deliberately never mentions a
 * dollar figure in its own `.message` — internal cost is platform-admin-only (spec: "internal
 * provider costs... should not be exposed to tenants by default"); the route-level mapping
 * (`ai/routes.ts`'s `sendAiError`) is what the end user actually sees. */
export class AiMonetaryLimitExceededError extends Error {
  constructor() {
    super("This organization has reached its monthly AI spending limit.");
    this.name = "AiMonetaryLimitExceededError";
  }
}

/** Thrown when a single multi-call workflow (`AiUsageContext.workflowId`) — an AI course draft's
 * outline + lessons, a nested tool call inside a chat turn, or any future multi-step agent — has
 * itself consumed more than `MAX_TOKENS_PER_WORKFLOW` (`ai/usage/reservation.ts`) within the
 * current period, independent of whether the tenant's own overall quota still has room. A safety
 * net against a runaway/looping agent, not a replacement for the tenant-level cap above. */
export class AiWorkflowBudgetExceededError extends Error {
  constructor() {
    super("This operation has used more AI resources than allowed and was stopped.");
    this.name = "AiWorkflowBudgetExceededError";
  }
}
