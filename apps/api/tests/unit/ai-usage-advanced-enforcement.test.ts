import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { seedTenant } from "../helpers/fixtures";
import { withTenantDb, getTestPool, closeTestPool } from "../helpers/pg";
import { reserveTokens } from "../../src/ai/usage/reservation";
import { resolveCurrentUsagePeriod } from "../../src/ai/usage/usage-period";
import { AiQuotaExceededError, AiMonetaryLimitExceededError, AiWorkflowBudgetExceededError } from "../../src/ai/usage/errors";
import { tenantAiConfigs, aiUsagePeriods, aiModelPricing } from "../../src/db/schema/ai-usage";
import { platformSettings } from "../../src/db/schema/platform-settings";
import { grantTemporaryIncrease } from "../../src/super-admin-tenant-console/manage-tenant-ai-usage";

/**
 * AI Usage Foundation — monetary spending limits, workflow execution budgets, temporary quota
 * increases with expiry, and the platform-wide default allowance, exercised against real Postgres.
 */

async function freshTenant(): Promise<string> {
  const tenantId = randomUUID();
  await seedTenant(tenantId);
  return tenantId;
}

async function setConfig(tenantId: string, overrides: Record<string, unknown>) {
  await withTenantDb(tenantId, (db) =>
    db
      .insert(tenantAiConfigs)
      .values({ tenantId, enabled: true, enforcementMode: "tracking_only", unlimited: true, tokenAllowance: null, ...overrides })
      .onConflictDoUpdate({ target: tenantAiConfigs.tenantId, set: overrides }),
  );
}

async function insertPrice(provider: string, model: string, inputPricePerMillion: number, outputPricePerMillion: number) {
  await withTenantDb(randomUUID(), (db) =>
    db.insert(aiModelPricing).values({ provider, model, inputPricePerMillion, outputPricePerMillion, effectiveFrom: new Date(Date.now() - 60_000) }),
  );
}

// A fake platform-admin session's `superAdminId` isn't checked by FK against a real row for most
// of these assertions (only `ai_quota_adjustments.adjusted_by_super_admin_id` references
// `super_admins`, and does so with `ON DELETE SET NULL` — a bogus id here would violate the FK
// outright, so these tests seed a real one via the same raw-pool pattern `seedSuperAdminSession`
// uses, kept minimal since only the id is needed).
async function seedRealSuperAdminId(): Promise<string> {
  const { Pool } = await import("pg");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const result = await pool.query<{ id: string }>(`INSERT INTO super_admins (email, password_hash, name) VALUES ($1, 'irrelevant', 'Test Super Admin') RETURNING id`, [
      `test-super-admin-${randomUUID()}@example.com`,
    ]);
    return result.rows[0].id;
  } finally {
    await pool.end();
  }
}

describe("AI Usage Foundation — monetary limits", () => {
  afterAll(closeTestPool);

  it("blocks a reserve once the monetary limit would be exceeded, even though the token cap still has room", async () => {
    const tenantId = await freshTenant();
    const model = `money-limit-model-${randomUUID()}`;
    await insertPrice("anthropic", model, 1000, 1000); // deliberately expensive: $1000/1M tokens
    await setConfig(tenantId, { enforcementMode: "enforced", unlimited: false, tokenAllowance: 1_000_000_000, monetarySpendLimitUsd: 0.01 });

    await expect(
      reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 100, reservedTokens: 100, provider: "anthropic", model }),
    ).rejects.toThrow(AiMonetaryLimitExceededError);
  });

  it("never blocks on money when no pricing row exists for the call's provider/model, even with a monetary limit set", async () => {
    const tenantId = await freshTenant();
    const model = `unpriced-model-${randomUUID()}`;
    await setConfig(tenantId, { enforcementMode: "enforced", unlimited: false, tokenAllowance: 1_000_000_000, monetarySpendLimitUsd: 0.01 });

    const { reservationId } = await reserveTokens({
      pool: getTestPool(),
      tenantId,
      feature: "assistant_chat",
      operationId: randomUUID(),
      estimatedInputTokens: 100,
      reservedTokens: 100,
      provider: "anthropic",
      model,
    });
    expect(reservationId).toBeTruthy();
  });

  it("still throws the token-quota error (not the monetary one) when the token cap is what actually failed", async () => {
    const tenantId = await freshTenant();
    await setConfig(tenantId, { enforcementMode: "enforced", unlimited: false, tokenAllowance: 10, monetarySpendLimitUsd: 900_000 });
    await expect(
      reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 1000, provider: "anthropic", model: "m" }),
    ).rejects.toThrow(AiQuotaExceededError);
  });
});

describe("AI Usage Foundation — workflow execution budget", () => {
  afterAll(closeTestPool);

  it("blocks further reserves once a single workflow has consumed more than its own budget, independent of the tenant's overall quota", async () => {
    const tenantId = await freshTenant();
    // Unlimited overall — only the per-workflow budget should ever bite here.
    await setConfig(tenantId, { enforcementMode: "tracking_only", unlimited: true, tokenAllowance: null });
    const workflowId = randomUUID();

    await reserveTokens({ pool: getTestPool(), tenantId, feature: "course_draft_outline", operationId: randomUUID(), workflowId, estimatedInputTokens: 10, reservedTokens: 1_900_000, provider: "anthropic", model: "m" });

    await expect(
      reserveTokens({ pool: getTestPool(), tenantId, feature: "course_draft_lesson", operationId: randomUUID(), workflowId, estimatedInputTokens: 10, reservedTokens: 200_000, provider: "anthropic", model: "m" }),
    ).rejects.toThrow(AiWorkflowBudgetExceededError);
  });

  it("a different workflowId for the same tenant has its own independent budget", async () => {
    const tenantId = await freshTenant();
    await setConfig(tenantId, { enforcementMode: "tracking_only", unlimited: true, tokenAllowance: null });

    await reserveTokens({ pool: getTestPool(), tenantId, feature: "course_draft_outline", operationId: randomUUID(), workflowId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 1_900_000, provider: "anthropic", model: "m" });
    // A fresh workflowId starts its own budget from zero.
    const { reservationId } = await reserveTokens({
      pool: getTestPool(),
      tenantId,
      feature: "course_draft_outline",
      operationId: randomUUID(),
      workflowId: randomUUID(),
      estimatedInputTokens: 10,
      reservedTokens: 1_900_000,
      provider: "anthropic",
      model: "m",
    });
    expect(reservationId).toBeTruthy();
  });

  it("standalone calls with no workflowId are never subject to the workflow budget", async () => {
    const tenantId = await freshTenant();
    await setConfig(tenantId, { enforcementMode: "tracking_only", unlimited: true, tokenAllowance: null });
    const { reservationId } = await reserveTokens({
      pool: getTestPool(),
      tenantId,
      feature: "assistant_chat",
      operationId: randomUUID(),
      estimatedInputTokens: 10,
      reservedTokens: 5_000_000,
      provider: "anthropic",
      model: "m",
    });
    expect(reservationId).toBeTruthy();
  });
});

describe("AI Usage Foundation — temporary quota increases", () => {
  afterAll(closeTestPool);

  it("grants extra tokens to the current period immediately, and reverts them once expired", async () => {
    const tenantId = await freshTenant();
    await setConfig(tenantId, { enforcementMode: "enforced", unlimited: false, tokenAllowance: 100 });
    const superAdminId = await seedRealSuperAdminId();

    const beforeGrant = await withTenantDb(tenantId, (db) => db.select().from(tenantAiConfigs).where(eq(tenantAiConfigs.tenantId, tenantId)));
    expect(beforeGrant[0]).toBeTruthy();

    const afterGrant = await withTenantDb(tenantId, (db) => grantTemporaryIncrease(getTestPool(), db, { tenantId, superAdminId, input: { tokens: 500, expiresInHours: 1 } }));
    expect(afterGrant.tokenAllowance).toBe(600);
    expect(afterGrant.temporaryIncreaseTokens).toBe(500);

    // Takes effect immediately: a reserve for 550 (over the original 100, but under the boosted 600) succeeds.
    const { reservationId } = await reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 550, provider: "anthropic", model: "m" });
    expect(reservationId).toBeTruthy();

    // Backdate the expiry into the past, then resolve again — the grant should revert.
    const resolved = await resolveCurrentUsagePeriod(getTestPool(), tenantId);
    await withTenantDb(tenantId, (db) => db.update(aiUsagePeriods).set({ temporaryIncreaseExpiresAt: new Date(Date.now() - 60_000) }).where(eq(aiUsagePeriods.id, resolved.periodId)));

    const afterExpiry = await resolveCurrentUsagePeriod(getTestPool(), tenantId);
    expect(afterExpiry.periodTokenAllowance).toBe(100);
    const [periodRow] = await withTenantDb(tenantId, (db) => db.select().from(aiUsagePeriods).where(eq(aiUsagePeriods.id, resolved.periodId)));
    expect(periodRow.temporaryIncreaseTokens).toBe(0);
    expect(periodRow.temporaryIncreaseExpiresAt).toBeNull();
  });

  it("rejects a temporary increase for an unlimited tenant", async () => {
    const tenantId = await freshTenant();
    await setConfig(tenantId, { enforcementMode: "tracking_only", unlimited: true, tokenAllowance: null });
    const superAdminId = await seedRealSuperAdminId();
    await expect(withTenantDb(tenantId, (db) => grantTemporaryIncrease(getTestPool(), db, { tenantId, superAdminId, input: { tokens: 500, expiresInHours: 1 } }))).rejects.toThrow();
  });
});

describe("AI Usage Foundation — platform-wide default allowance", () => {
  afterAll(closeTestPool);

  it("a brand-new tenant's lazily-created config picks up the platform default allowance", async () => {
    const tenantId = await freshTenant();
    await withTenantDb(randomUUID(), (db) =>
      db
        .insert(platformSettings)
        .values({ key: "ai_usage.default_token_allowance", value: "250000" })
        .onConflictDoUpdate({ target: platformSettings.key, set: { value: "250000" } }),
    );
    try {
      const resolved = await resolveCurrentUsagePeriod(getTestPool(), tenantId);
      expect(resolved.periodUnlimited).toBe(false);
      expect(resolved.periodTokenAllowance).toBe(250000);
    } finally {
      // Never leave this set for other tests in this same sequential suite run, which assume the
      // unconfigured (unlimited) default. `tm_app` has no DELETE grant on `platform_settings` by
      // design (0126_lock_platform_settings_grants.sql: "nothing in this codebase should ever
      // remove a settings row") — reset the value instead of deleting the row.
      await withTenantDb(randomUUID(), (db) =>
        db.insert(platformSettings).values({ key: "ai_usage.default_token_allowance", value: "unlimited" }).onConflictDoUpdate({ target: platformSettings.key, set: { value: "unlimited" } }),
      );
    }
  });

  it("does not retroactively change an already-provisioned tenant's config", async () => {
    const tenantId = await freshTenant();
    // Provision the config first, under the (unset) default.
    await resolveCurrentUsagePeriod(getTestPool(), tenantId);

    await withTenantDb(randomUUID(), (db) =>
      db
        .insert(platformSettings)
        .values({ key: "ai_usage.default_token_allowance", value: "999999" })
        .onConflictDoUpdate({ target: platformSettings.key, set: { value: "999999" } }),
    );
    try {
      const resolved = await resolveCurrentUsagePeriod(getTestPool(), tenantId);
      expect(resolved.periodUnlimited).toBe(true); // unchanged — the tenant already had a config row
    } finally {
      await withTenantDb(randomUUID(), (db) =>
        db.insert(platformSettings).values({ key: "ai_usage.default_token_allowance", value: "unlimited" }).onConflictDoUpdate({ target: platformSettings.key, set: { value: "unlimited" } }),
      );
    }
  });
});
