import { randomUUID } from "node:crypto";
import { eq, and } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole } from "../helpers/fixtures";
import { withTenantDb, closeTestPool } from "../helpers/pg";
import type { Db } from "../../src/db/client";
import { departments } from "../../src/db/schema/departments";
import { users } from "../../src/db/schema/users";
import { formDefinitions, formFields, customFieldValues } from "../../src/db/schema/custom-fields";
import { tnaResponses } from "../../src/db/schema/tna-responses";
import { aiConversations } from "../../src/db/schema/ai";
import { __setAiProviderForTesting } from "../../src/ai/provider/invoke-ai";
import { ScriptedProvider, NotConfiguredProvider, usage } from "../helpers/scripted-ai-provider";
import { invokeTool, ToolInputInvalidError, type ToolInvocationResult } from "../../src/ai/execution-state-machine";
import "../../src/ai/tools"; // registers the Forms tools
import type { ToolContext } from "../../src/ai/types";

/**
 * Page/Resource Context follow-up — the AI assistant now receives the current TNA exercise's own
 * immutable id (`AiPageContextValue.tnaExerciseId`, `apps/web/app/_shared/ai-assistant/
 * ai-page-context.tsx`) when the user is on that exercise's detail page
 * (`tna-exercise-detail-client.tsx`), threaded through the exact same "system-prompt hint, never
 * authorization" mechanism `formKey`/`courseId` already established (`buildSystemPrompt`,
 * `ai/routes.ts`). `list_form_submissions` (`ai/tools/forms.ts`) gained a matching `exerciseId`
 * argument, preferred over the pre-existing (title-based, and therefore mutable/non-unique) `filter`.
 */

async function seedConversation(tenantId: string, userId: string, conversationId: string): Promise<void> {
  await withTenantDb(tenantId, (db) => db.insert(aiConversations).values({ id: conversationId, tenantId, userId }));
}

function propose(tenantId: string, userId: string, toolName: string, input: Record<string, unknown>, conversationId: string): Promise<ToolInvocationResult> {
  return withTenantDb(tenantId, (db) => invokeTool(toolName, { tenantId, userId, db } as ToolContext, input, conversationId));
}

async function seedActiveExercise(server: FastifyInstance, tenantId: string, adminId: string, title: string) {
  const { managerId } = await withTenantDb(tenantId, async (db) => {
    const [manager] = await db.insert(users).values({ tenantId, fullName: "Manager", email: `m-${randomUUID()}@example.com` }).returning({ id: users.id });
    await db.insert(departments).values({ tenantId, name: `Dept ${randomUUID()}`, managerId: manager.id });
    return { managerId: manager.id };
  });
  const adminHeaders = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
  const created = await server.inject({
    method: "POST",
    url: "/tenant/tna-exercises",
    headers: adminHeaders,
    payload: { title, endDate: "2099-12-31", targetsAllDepartments: true },
  });
  expect(created.statusCode).toBe(201);
  const exerciseId = created.json().data.id;
  const started = await server.inject({ method: "POST", url: `/tenant/tna-exercises/${exerciseId}/start`, headers: adminHeaders });
  expect(started.statusCode).toBe(200);
  const assignments = await server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/assignments`, headers: adminHeaders });
  const assignmentId = assignments.json().data.find((a: { userId: string }) => a.userId === managerId).id;
  return { exerciseId, assignmentId };
}

/** Same direct-DB-write approach `ai-foundation-tna-forms.test.ts` uses — bypasses the live
 * `tna_response` form's own (ever-changing, real-tenant-edited) required-field validation, which
 * isn't what any of these tests are actually about. */
async function seedSubmittedResponse(tenantDb: Db, tenantId: string, assignmentId: string, value: string) {
  const [definition] = await tenantDb.select({ id: formDefinitions.id }).from(formDefinitions).where(eq(formDefinitions.key, "tna_response"));
  const [field] = await tenantDb.select({ id: formFields.id, fieldKey: formFields.fieldKey }).from(formFields).where(and(eq(formFields.formDefinitionId, definition.id))).limit(1);
  const [response] = await tenantDb.insert(tnaResponses).values({ tenantId, tnaAssignmentId: assignmentId }).returning({ id: tnaResponses.id });
  await tenantDb.insert(customFieldValues).values({ tenantId, formDefinitionId: definition.id, entityId: response.id, fieldId: field.id, value });
  await tenantDb.update(tnaResponses).set({ status: "submitted", submittedAt: new Date() }).where(eq(tnaResponses.id, response.id));
  return { responseId: response.id, fieldKey: field.fieldKey };
}

describe("AI Foundation — TNA exercise page context (tool-layer)", () => {
  afterAll(async () => {
    await closeTestPool();
  });

  it("list_form_submissions scoped by exerciseId returns only that exercise's responses, more precisely than a title filter could", async () => {
    const tenantId = randomUUID();
    const adminId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["tna.manage"]);

    const server = await buildTestServer();
    try {
      // Two exercises sharing the same title on purpose — the exact scenario a title filter can't
      // disambiguate, which is the whole reason exerciseId exists.
      const examA = await seedActiveExercise(server, tenantId, adminId, "Leadership Development Analysis");
      const { fieldKey } = await withTenantDb(tenantId, (db) => seedSubmittedResponse(db, tenantId, examA.assignmentId, "Exercise A answer"));
      const examB = await seedActiveExercise(server, tenantId, adminId, "Leadership Development Analysis");
      await withTenantDb(tenantId, (db) => seedSubmittedResponse(db, tenantId, examB.assignmentId, "Exercise B answer"));

      const conversationId = randomUUID();
      await seedConversation(tenantId, adminId, conversationId);
      const result = await propose(tenantId, adminId, "list_form_submissions", { formKey: "tna_response", exerciseId: examA.exerciseId }, conversationId);
      expect(result.status).toBe("executed");

      const { submissions } = result.output as { submissions: { exerciseId: string; values: Record<string, unknown> }[] };
      expect(submissions).toHaveLength(1);
      expect(submissions[0].exerciseId).toBe(examA.exerciseId);
      expect(submissions[0].values[fieldKey]).toBe("Exercise A answer");
    } finally {
      await server.close();
    }
  });

  it("an exerciseId takes precedence over a simultaneously-given filter, rather than ANDing them", async () => {
    const tenantId = randomUUID();
    const adminId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["tna.manage"]);

    const server = await buildTestServer();
    try {
      const exam = await seedActiveExercise(server, tenantId, adminId, "Annual Review");
      await withTenantDb(tenantId, (db) => seedSubmittedResponse(db, tenantId, exam.assignmentId, "answer"));

      const conversationId = randomUUID();
      await seedConversation(tenantId, adminId, conversationId);
      // A filter that matches nothing real — if it were ANDed in, this would zero out the result.
      const result = await propose(tenantId, adminId, "list_form_submissions", { formKey: "tna_response", exerciseId: exam.exerciseId, filter: "nonexistent title" }, conversationId);
      expect(result.status).toBe("executed");
      const { submissions } = result.output as { submissions: unknown[] };
      expect(submissions).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("a malformed exerciseId is rejected by input validation before ever reaching the database", async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, userId);
    await seedUserWithRole(tenantId, userId, ["tna.manage"]);

    const conversationId = randomUUID();
    await seedConversation(tenantId, userId, conversationId);

    await expect(propose(tenantId, userId, "list_form_submissions", { formKey: "tna_response", exerciseId: "not-a-uuid" }, conversationId)).rejects.toBeInstanceOf(
      ToolInputInvalidError,
    );
  });

  it("a well-formed but cross-tenant exerciseId returns zero results — RLS, not the id itself, is what's doing the isolating", async () => {
    const tenantAId = randomUUID();
    const adminAId = randomUUID();
    await seedTenant(tenantAId, "Tenant A");
    await seedUser(tenantAId, adminAId);
    await seedUserWithRole(tenantAId, adminAId, ["tna.manage"]);

    const tenantBId = randomUUID();
    const adminBId = randomUUID();
    await seedTenant(tenantBId, "Tenant B");
    await seedUser(tenantBId, adminBId);
    await seedUserWithRole(tenantBId, adminBId, ["tna.manage"]);

    const server = await buildTestServer();
    try {
      const examA = await seedActiveExercise(server, tenantAId, adminAId, "Tenant A Exercise");
      await withTenantDb(tenantAId, (db) => seedSubmittedResponse(db, tenantAId, examA.assignmentId, "Tenant A only"));

      const conversationBId = randomUUID();
      await seedConversation(tenantBId, adminBId, conversationBId);
      // Tenant B's own session, but pointed at Tenant A's real exercise id.
      const result = await propose(tenantBId, adminBId, "list_form_submissions", { formKey: "tna_response", exerciseId: examA.exerciseId }, conversationBId);
      expect(result.status).toBe("executed");
      const { submissions } = result.output as { submissions: unknown[] };
      expect(submissions).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("permission denial still applies with exerciseId given — it's a resource selector, not a bypass", async () => {
    const tenantId = randomUUID();
    const adminId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["tna.manage"]);

    const unauthorizedId = randomUUID();
    await seedUser(tenantId, unauthorizedId, { email: `no-perm-${randomUUID()}@example.com` });
    await seedUserWithRole(tenantId, unauthorizedId, []);

    const server = await buildTestServer();
    try {
      const exam = await seedActiveExercise(server, tenantId, adminId, "Gated Exercise");
      await withTenantDb(tenantId, (db) => seedSubmittedResponse(db, tenantId, exam.assignmentId, "Should not leak"));

      const conversationId = randomUUID();
      await seedConversation(tenantId, unauthorizedId, conversationId);
      const result = await propose(tenantId, unauthorizedId, "list_form_submissions", { formKey: "tna_response", exerciseId: exam.exerciseId }, conversationId);
      expect(result.status).toBe("failed");
      expect(result.output).toBeUndefined();
    } finally {
      await server.close();
    }
  });
});

describe("AI Foundation — TNA exercise page context (system prompt / HTTP route)", () => {
  afterEach(() => {
    __setAiProviderForTesting(new NotConfiguredProvider());
  });
  afterAll(async () => {
    await closeTestPool();
  });

  it("context.tnaExerciseId is folded into the system prompt, biasing the model toward that exercise's id", async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, userId);
    await seedUserWithRole(tenantId, userId, ["tna.manage"]);
    const headers = { "x-test-user-id": userId, "x-test-tenant-id": tenantId };

    const server = await buildTestServer();
    try {
      const exerciseId = randomUUID();
      const conversationId = (await server.inject({ method: "POST", url: "/ai/conversations", headers })).json().data.id as string;

      const provider = new ScriptedProvider([
        (input) => {
          const system = input.messages[0];
          expect(system.role).toBe("system");
          expect(system.content).toContain(exerciseId);
          expect(system.content).toMatch(/list_form_submissions/);
          return { content: "Here you go.", toolCalls: [], stopReason: "end_turn", usage: usage() };
        },
      ]);
      __setAiProviderForTesting(provider);

      const res = await server.inject({
        method: "POST",
        url: `/ai/conversations/${conversationId}/messages`,
        headers,
        payload: { content: "Summarize these responses.", context: { tnaExerciseId: exerciseId } },
      });
      expect(res.statusCode).toBe(200);
      expect(provider.receivedInputs).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("an explicit request naming a different exercise is not blocked or overridden by the ambient exercise context", async () => {
    const tenantId = randomUUID();
    const adminId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["tna.manage"]);
    const headers = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };

    const server = await buildTestServer();
    try {
      const exam = await seedActiveExercise(server, tenantId, adminId, "Customer Service TNA");
      await withTenantDb(tenantId, (db) => seedSubmittedResponse(db, tenantId, exam.assignmentId, "CS answer"));

      // The user is (per context) viewing a *different* exercise entirely.
      const currentlyViewedExerciseId = randomUUID();
      const conversationId = (await server.inject({ method: "POST", url: "/ai/conversations", headers })).json().data.id as string;

      __setAiProviderForTesting(
        new ScriptedProvider([
          // The model chooses to ignore the ambient exerciseId and instead resolve the explicitly-
          // named exercise by title — nothing server-side forces it to use the context id.
          () => ({
            content: null,
            toolCalls: [{ id: "c1", name: "list_form_submissions", arguments: { formKey: "tna_response", filter: "Customer Service" } }],
            stopReason: "tool_use",
            usage: usage(),
          }),
          () => ({ content: "Found it.", toolCalls: [], stopReason: "end_turn", usage: usage() }),
        ]),
      );

      const res = await server.inject({
        method: "POST",
        url: `/ai/conversations/${conversationId}/messages`,
        headers,
        payload: { content: "Show me the responses for the Customer Service TNA instead.", context: { tnaExerciseId: currentlyViewedExerciseId } },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.toolExecution.toolName).toBe("list_form_submissions");
      expect(res.json().data.toolExecution.status).toBe("executed");
      const output = res.json().data.toolExecution.output as { submissions: { exerciseId: string }[] };
      expect(output.submissions).toHaveLength(1);
      expect(output.submissions[0].exerciseId).toBe(exam.exerciseId);
    } finally {
      await server.close();
    }
  });

  it("tnaExerciseId context is accepted safely without being usable as authorization (mirrors the existing courseId-injection test)", async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, userId);
    const headers = { "x-test-user-id": userId, "x-test-tenant-id": tenantId };

    const server = await buildTestServer();
    try {
      const createRes = await server.inject({ method: "POST", url: "/ai/conversations", headers });
      const conversationId = createRes.json().data.id as string;

      // No AI_PROVIDER_API_KEY in the test environment — proves the endpoint accepts an arbitrary,
      // even cross-tenant-looking, tnaExerciseId context without erroring differently than normal.
      const res = await server.inject({
        method: "POST",
        url: `/ai/conversations/${conversationId}/messages`,
        headers,
        payload: { content: "Summarize these responses.", context: { tnaExerciseId: randomUUID(), tenantId: randomUUID(), isSuperAdmin: true } },
      });
      expect(res.statusCode).toBe(503);
    } finally {
      await server.close();
    }
  });

  it("existing courseId/formKey context continue to work unaffected by the new tnaExerciseId field", async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, userId);
    const headers = { "x-test-user-id": userId, "x-test-tenant-id": tenantId };

    const server = await buildTestServer();
    try {
      const courseId = randomUUID();
      const conversationId = (await server.inject({ method: "POST", url: "/ai/conversations", headers })).json().data.id as string;

      __setAiProviderForTesting(
        new ScriptedProvider([
          (input) => {
            const system = input.messages[0];
            expect(system.content).toContain(courseId);
            expect(system.content).not.toContain("Training Needs Analysis exercise");
            return { content: "ok", toolCalls: [], stopReason: "end_turn", usage: usage() };
          },
        ]),
      );

      const res = await server.inject({
        method: "POST",
        url: `/ai/conversations/${conversationId}/messages`,
        headers,
        payload: { content: "What modules does this course have?", context: { courseId } },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });
});
