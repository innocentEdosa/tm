import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole, seedSuperAdminSession } from "../helpers/fixtures";
import { closeTestPool } from "../helpers/pg";
import { __setAiProviderForTesting } from "../../src/ai/provider/invoke-ai";
import { ScriptedProvider, NotConfiguredProvider, usage } from "../helpers/scripted-ai-provider";

/**
 * Platform-Wide AI-Assisted Form Inputs — HTTP-level tests for `POST /tenant/ai/field-assist`
 * (`ai/field-assist-routes.ts`), the one endpoint every AI-assist button in the app calls. Same
 * conventions as `ai-course-generation-modal.test.ts`: real Postgres/RLS via `server.inject`, a
 * `ScriptedProvider` standing in for the live model.
 */

function textResult(text: string) {
  return { content: text, toolCalls: [], stopReason: "end_turn" as const, usage: usage() };
}

async function seedTenantUser(permissions: string[] = []) {
  const tenantId = randomUUID();
  const userId = randomUUID();
  await seedTenant(tenantId);
  await seedUser(tenantId, userId);
  if (permissions.length > 0) await seedUserWithRole(tenantId, userId, permissions);
  return { tenantId, userId, headers: { "x-test-user-id": userId, "x-test-tenant-id": tenantId } };
}

/** Creates, structures, and publishes a minimal form via the real platform routes — same
 * precedent as `form-builder-publish-and-effective-form.test.ts`. `fieldValidation` lets each test
 * configure the one field's `validation.ai` directly; `formAiEnabled` configures the form-level
 * switch via `layoutConfig.ai.enabled`. */
async function publishFormWithOneTextField(
  server: Awaited<ReturnType<typeof buildTestServer>>,
  adminHeaders: Record<string, string>,
  opts: { fieldKey: string; fieldLabel: string; fieldValidation?: Record<string, unknown>; formAiEnabled: boolean },
) {
  const key = `test_field_assist_${randomUUID().slice(0, 8)}`;
  const createFormRes = await server.inject({ method: "POST", url: "/platform/forms", headers: adminHeaders, payload: { name: "Field Assist Test Form", key, description: "A form created by an integration test." } });
  const formId = createFormRes.json().data.id as string;

  const draftRes = await server.inject({ method: "POST", url: `/platform/forms/${formId}/versions`, headers: adminHeaders });
  const versionId = draftRes.json().data.id as string;

  const patchRes = await server.inject({
    method: "PATCH",
    url: `/platform/forms/${formId}/versions/${versionId}`,
    headers: adminHeaders,
    payload: {
      steps: [],
      sections: [{ key: "general", title: "General", displayOrder: 0 }],
      fields: [
        { sectionKey: "general", label: opts.fieldLabel, fieldKey: opts.fieldKey, fieldType: "text", displayOrder: 0, validation: opts.fieldValidation ?? null },
        { sectionKey: "general", label: "Category", fieldKey: "category", fieldType: "text", displayOrder: 1 },
      ],
      layoutConfig: { ai: { enabled: opts.formAiEnabled } },
    },
  });
  expect(patchRes.statusCode).toBe(200);

  const publishRes = await server.inject({ method: "POST", url: `/platform/forms/${formId}/versions/${versionId}/publish`, headers: adminHeaders });
  expect(publishRes.statusCode).toBe(200);

  return { formKey: key };
}

describe("Platform-Wide AI-Assisted Form Inputs — POST /tenant/ai/field-assist", () => {
  afterEach(() => {
    __setAiProviderForTesting(new ScriptedProvider([() => textResult("fallback response — a test forgot to script its own")]));
  });
  afterAll(async () => {
    await closeTestPool();
  });

  describe("system-defined forms", () => {
    it("generates a suggestion for a registered system field and returns it directly (no persistence)", async () => {
      const provider = new ScriptedProvider([() => textResult("Workplace Safety Fundamentals")]);
      __setAiProviderForTesting(provider);
      const { headers } = await seedTenantUser();
      const server = await buildTestServer();
      try {
        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          headers,
          payload: { source: "system", systemFormKey: "course-creation", fieldKey: "title", mode: "generate", context: { categoryName: "Compliance" } },
        });

        expect(res.statusCode).toBe(200);
        expect(res.json().data.suggestion).toBe("Workplace Safety Fundamentals");
        // The field's own context is sent, labeled, to the model.
        expect(provider.receivedInputs[0].messages.some((m) => m.role === "user" && m.content.includes("categoryName") && m.content.includes("Compliance"))).toBe(true);
      } finally {
        await server.close();
      }
    });

    it("rejects an unknown field key with 422, not a crash", async () => {
      const { headers } = await seedTenantUser();
      const server = await buildTestServer();
      try {
        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          headers,
          payload: { source: "system", systemFormKey: "course-creation", fieldKey: "not_a_real_field", mode: "generate" },
        });
        expect(res.statusCode).toBe(422);
      } finally {
        await server.close();
      }
    });

    it("rejects an unknown system form key with 422", async () => {
      const { headers } = await seedTenantUser();
      const server = await buildTestServer();
      try {
        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          headers,
          payload: { source: "system", systemFormKey: "not-a-real-form", fieldKey: "title", mode: "generate" },
        });
        expect(res.statusCode).toBe(422);
      } finally {
        await server.close();
      }
    });

    it("'improve' mode includes the existing value in the prompt, never silently discarding it", async () => {
      const provider = new ScriptedProvider([() => textResult("A sharper, more specific title about workplace safety.")]);
      __setAiProviderForTesting(provider);
      const { headers } = await seedTenantUser();
      const server = await buildTestServer();
      try {
        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          headers,
          payload: { source: "system", systemFormKey: "course-creation", fieldKey: "title", mode: "improve", existingValue: "safety stuff" },
        });

        expect(res.statusCode).toBe(200);
        expect(provider.receivedInputs[0].messages.some((m) => m.role === "user" && m.content.includes("safety stuff"))).toBe(true);
        expect(provider.receivedInputs[0].messages.some((m) => m.role === "system" && m.content.includes("IMPROVING"))).toBe(true);
      } finally {
        await server.close();
      }
    });

    it("requires authentication", async () => {
      const server = await buildTestServer();
      try {
        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          payload: { source: "system", systemFormKey: "course-creation", fieldKey: "title", mode: "generate" },
        });
        expect(res.statusCode).toBe(401);
      } finally {
        await server.close();
      }
    });
  });

  describe("Form Builder-rendered forms — form-level and field-level inheritance", () => {
    it("generates a suggestion when both form-level and field-level AI are enabled", async () => {
      const { cookieHeader } = await seedSuperAdminSession();
      const adminHeaders = { cookie: cookieHeader };
      const { headers } = await seedTenantUser();
      const provider = new ScriptedProvider([() => textResult("A generated description.")]);
      __setAiProviderForTesting(provider);

      const server = await buildTestServer();
      try {
        const { formKey } = await publishFormWithOneTextField(server, adminHeaders, { fieldKey: "description", fieldLabel: "Description", formAiEnabled: true });

        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          headers,
          payload: { source: "form-builder", formKey, fieldKey: "description", mode: "generate", context: { category: "Onboarding" } },
        });

        expect(res.statusCode).toBe(200);
        expect(res.json().data.suggestion).toBe("A generated description.");
      } finally {
        await server.close();
      }
    });

    it("the form-level switch is a kill switch: off means no field in that form offers AI, even an otherwise-unconfigured field", async () => {
      const { cookieHeader } = await seedSuperAdminSession();
      const adminHeaders = { cookie: cookieHeader };
      const { headers } = await seedTenantUser();

      const server = await buildTestServer();
      try {
        const { formKey } = await publishFormWithOneTextField(server, adminHeaders, { fieldKey: "description", fieldLabel: "Description", formAiEnabled: false });

        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          headers,
          payload: { source: "form-builder", formKey, fieldKey: "description", mode: "generate" },
        });

        expect(res.statusCode).toBe(422);
      } finally {
        await server.close();
      }
    });

    it("an explicit field-level disable always wins, even when the form-level switch is on", async () => {
      const { cookieHeader } = await seedSuperAdminSession();
      const adminHeaders = { cookie: cookieHeader };
      const { headers } = await seedTenantUser();

      const server = await buildTestServer();
      try {
        const { formKey } = await publishFormWithOneTextField(server, adminHeaders, {
          fieldKey: "description",
          fieldLabel: "Description",
          fieldValidation: { ai: { enabled: false } },
          formAiEnabled: true,
        });

        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          headers,
          payload: { source: "form-builder", formKey, fieldKey: "description", mode: "generate" },
        });

        expect(res.statusCode).toBe(422);
      } finally {
        await server.close();
      }
    });

    it("a field with no ai config inherits the form-level switch (absent means enabled)", async () => {
      const { cookieHeader } = await seedSuperAdminSession();
      const adminHeaders = { cookie: cookieHeader };
      const { headers } = await seedTenantUser();
      const provider = new ScriptedProvider([() => textResult("Inherited suggestion.")]);
      __setAiProviderForTesting(provider);

      const server = await buildTestServer();
      try {
        const { formKey } = await publishFormWithOneTextField(server, adminHeaders, { fieldKey: "description", fieldLabel: "Description", formAiEnabled: true });

        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          headers,
          payload: { source: "form-builder", formKey, fieldKey: "description", mode: "generate" },
        });

        expect(res.statusCode).toBe(200);
      } finally {
        await server.close();
      }
    });

    it("only sends context fields the field's own config allows, dropping anything else the client sent", async () => {
      const { cookieHeader } = await seedSuperAdminSession();
      const adminHeaders = { cookie: cookieHeader };
      const { headers } = await seedTenantUser();
      const provider = new ScriptedProvider([() => textResult("Context-scoped suggestion.")]);
      __setAiProviderForTesting(provider);

      const server = await buildTestServer();
      try {
        const { formKey } = await publishFormWithOneTextField(server, adminHeaders, {
          fieldKey: "description",
          fieldLabel: "Description",
          fieldValidation: { ai: { contextFields: ["category"] } },
          formAiEnabled: true,
        });

        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          headers,
          payload: { source: "form-builder", formKey, fieldKey: "description", mode: "generate", context: { category: "Onboarding", unrelatedSecret: "should-not-appear" } },
        });

        expect(res.statusCode).toBe(200);
        const userMessage = provider.receivedInputs[0].messages.find((m) => m.role === "user");
        expect(userMessage?.content).toContain("Onboarding");
        expect(userMessage?.content).not.toContain("should-not-appear");
      } finally {
        await server.close();
      }
    });

    it("tenant isolation: a field from a form that doesn't exist in the caller's own tenant resolution returns 422, not another tenant's data", async () => {
      const { headers } = await seedTenantUser();
      const server = await buildTestServer();
      try {
        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          headers,
          payload: { source: "form-builder", formKey: "definitely_not_a_real_form_key", fieldKey: "description", mode: "generate" },
        });
        expect(res.statusCode).toBe(422);
      } finally {
        await server.close();
      }
    });
  });

  describe("error mapping", () => {
    it("AI not configured returns 503, not a crash", async () => {
      __setAiProviderForTesting(new NotConfiguredProvider());
      const { headers } = await seedTenantUser();
      const server = await buildTestServer();
      try {
        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          headers,
          payload: { source: "system", systemFormKey: "course-creation", fieldKey: "title", mode: "generate" },
        });
        expect(res.statusCode).toBe(503);
      } finally {
        await server.close();
      }
    });

    it("an AI provider failure maps to a safe, generic error — never the underlying provider error text", async () => {
      const provider = new ScriptedProvider([
        () => {
          throw new Error("upstream 500 from provider.internal with sk-secretkey123 embedded");
        },
      ]);
      __setAiProviderForTesting(provider);
      const { headers } = await seedTenantUser();
      const server = await buildTestServer();
      try {
        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          headers,
          payload: { source: "system", systemFormKey: "course-creation", fieldKey: "title", mode: "generate" },
        });
        expect(res.statusCode).toBe(502);
        const message = res.json().message as string;
        expect(message).not.toContain("sk-secretkey123");
      } finally {
        await server.close();
      }
    });

    it("an empty model response is surfaced as a clear, retryable error rather than an empty suggestion", async () => {
      __setAiProviderForTesting(new ScriptedProvider([() => textResult("")]));
      const { headers } = await seedTenantUser();
      const server = await buildTestServer();
      try {
        const res = await server.inject({
          method: "POST",
          url: "/tenant/ai/field-assist",
          headers,
          payload: { source: "system", systemFormKey: "course-creation", fieldKey: "title", mode: "generate" },
        });
        expect(res.statusCode).toBe(422);
      } finally {
        await server.close();
      }
    });
  });
});
