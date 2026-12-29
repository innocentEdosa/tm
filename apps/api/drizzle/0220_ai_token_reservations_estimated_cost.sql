-- AI Usage Foundation (monetary spending limits) — the cost counterpart of `reserved_tokens`,
-- populated only when the reserve step found an active price for the call's provider/model. NULL
-- means "unpriced," never 0, so it's never mistaken for "this call costs nothing."
ALTER TABLE "ai_token_reservations" ADD COLUMN "estimated_cost_usd" numeric(12, 6);
