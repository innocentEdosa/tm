import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser } from "../helpers/fixtures";
import { withTenantDb, closeTestPool } from "../helpers/pg";
import { __setAiProviderForTesting } from "../../src/ai/provider/invoke-ai";
import { ScriptedProvider, usage } from "../helpers/scripted-ai-provider";
import { tenantAiConfigs } from "../../src/db/schema/ai-usage";

/**
 * AI Usage Foundation Phase 4 — HTTP-level proof that `sendAiError` (`ai/routes.ts`) maps
 * `AiUsageDisabledError`/`AiQuotaExceededError` to 403/429 with the documented `code`, and that
 * enforcement genuinely stops the request BEFORE the provider is ever called (asserted via the
 * `ScriptedProvider`'s own call count, same technique `ai-usage-invoke-ai.test.ts` already uses).
 */

function textResult(text: string) {
  return { content: text, toolCalls: [], stopReason: "end_turn" as const, usage: usage() };
}

async function seedTenantUser() {
  const tenantId = randomUUID();
  const userId = randomUUID();
  await seedTenant(tenantId);
  await seedUser(tenantId, userId);
  return { tenantId, userId, headers: { "x-test-user-id": userId, "x-test-tenant-id": tenantId } };
}

async function setConfig(tenantId: string, overrides: { enabled?: boolean; enforcementMode?: "tracking_only" | "enforced"; unlimited?: boolean; tokenAllowance?: number | null }) {
  await withTenantDb(tenantId, (db) =>
    db
      .insert(tenantAiConfigs)
      .values({ tenantId, enabled: true, enforcementMode: "tracking_only", unlimited: true, tokenAllowance: null, ...overrides })
      .onConflictDoUpdate({ target: tenantAiConfigs.tenantId, set: overrides }),
  );
}

describe("AI Usage Foundation — enforcement error mapping", () => {
  afterEach(() => {
    __setAiProviderForTesting(new ScriptedProvider([() => textResult("fallback response — a test forgot to script its own")]));
  });
  afterAll(closeTestPool);

  it("an enforced, exhausted tenant gets 429 ai_quota_exceeded from /tenant/ai/field-assist, never reaching the provider", async () => {
    const { tenantId, headers } = await seedTenantUser();
    await setConfig(tenantId, { enforcementMode: "enforced", unlimited: false, tokenAllowance: 1 });

    const provider = new ScriptedProvider([() => textResult("should never be reached")]);
    __setAiProviderForTesting(provider);
    const server = await buildTestServer();
    try {
      const res = await server.inject({
        method: "POST",
        url: "/tenant/ai/field-assist",
        headers,
        payload: { source: "system", systemFormKey: "course-creation", fieldKey: "title", mode: "generate" },
      });
      expect(res.statusCode).toBe(429);
      expect(res.json().code).toBe("ai_quota_exceeded");
      expect(provider.receivedInputs).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("a disabled tenant gets 403 ai_usage_disabled from /tenant/ai/field-assist, never reaching the provider", async () => {
    const { tenantId, headers } = await seedTenantUser();
    await setConfig(tenantId, { enabled: false });

    const provider = new ScriptedProvider([() => textResult("should never be reached")]);
    __setAiProviderForTesting(provider);
    const server = await buildTestServer();
    try {
      const res = await server.inject({
        method: "POST",
        url: "/tenant/ai/field-assist",
        headers,
        payload: { source: "system", systemFormKey: "course-creation", fieldKey: "title", mode: "generate" },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe("ai_usage_disabled");
      expect(provider.receivedInputs).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("tracking_only mode never blocks the request even when over the allowance", async () => {
    const { tenantId, headers } = await seedTenantUser();
    await setConfig(tenantId, { enforcementMode: "tracking_only", unlimited: false, tokenAllowance: 1 });

    const provider = new ScriptedProvider([() => textResult("Workplace Safety Fundamentals")]);
    __setAiProviderForTesting(provider);
    const server = await buildTestServer();
    try {
      const res = await server.inject({
        method: "POST",
        url: "/tenant/ai/field-assist",
        headers,
        payload: { source: "system", systemFormKey: "course-creation", fieldKey: "title", mode: "generate" },
      });
      expect(res.statusCode).toBe(200);
      expect(provider.receivedInputs).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});
