import { randomUUID } from "node:crypto";
import { eq, and } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole } from "../helpers/fixtures";
import { withTenantDb, closeTestPool } from "../helpers/pg";
import type { Db } from "../../src/db/client";
import { departments } from "../../src/db/schema/departments";
import { users } from "../../src/db/schema/users";
import { formDefinitions, formFields, customFieldValues } from "../../src/db/schema/custom-fields";
import { tnaResponses } from "../../src/db/schema/tna-responses";
import { aiConversations } from "../../src/db/schema/ai";
import { invokeTool, ToolPermissionDeniedError, type ToolInvocationResult } from "../../src/ai/execution-state-machine";
import "../../src/ai/tools"; // registers the Forms tools
import type { ToolContext } from "../../src/ai/types";

/**
 * Exercises the new `list_forms` / `get_form` / `list_form_submissions` tools (`ai/tools/forms.ts`)
 * against the real TNA Response form — this codebase's own generic-form-tooling extension point,
 * added so the AI assistant can discover, read the structure of, and read submissions for the TNA
 * and TNA Response form types without any form-type-specific tool. Follows the exact same
 * real-Postgres/RLS, `invokeTool`-direct convention as `ai-foundation-forms.test.ts`.
 *
 * Deliberately does NOT assert on any specific `tna_response` field key/label (e.g. "skill_gaps")
 * — this tenant's shared dev/test database has had that form's fields edited and republished many
 * times over the feature's life (real product iteration, same as any other tenant-editable form),
 * so its exact current field set is not a stable thing to hardcode against. Every assertion below
 * either checks structural properties (non-empty, well-typed, distinct from another form type) or
 * round-trips a value this test itself wrote, discovered dynamically via list_form_fields/get_form
 * rather than assumed.
 */

async function seedConversation(tenantId: string, userId: string, conversationId: string): Promise<void> {
  await withTenantDb(tenantId, (db) => db.insert(aiConversations).values({ id: conversationId, tenantId, userId }));
}

function propose(tenantId: string, userId: string, toolName: string, input: Record<string, unknown>, conversationId: string): Promise<ToolInvocationResult> {
  return withTenantDb(tenantId, (db) => invokeTool(toolName, { tenantId, userId, db } as ToolContext, input, conversationId));
}

/** Creates an active TNA exercise targeting one department (whose manager becomes the participant),
 * mirroring `tna-assignment-submission.test.ts`'s own `seedActiveExercise` helper. */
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
  return { exerciseId, assignmentId, managerId };
}

/**
 * Starts a response (via the real HTTP flow, so it honors `tna_responses_one_draft_per_assignment_
 * unique` etc.) and marks it submitted with the given field value, writing the `custom_field_values`
 * row directly rather than through `POST .../submit`'s own required-field validation — this tenant's
 * live `tna_response` form has picked up several `people_select`/`entity_select`/multi-step required
 * fields over time (real product iteration), so satisfying all of them just to test this tool's own
 * read path would make the test fragile against — and coupled to — that unrelated, ever-changing
 * form design instead of the thing actually under test.
 */
async function seedSubmittedResponse(tenantDb: Db, tenantId: string, assignmentId: string, fieldKey: string, value: string) {
  const [definition] = await tenantDb.select({ id: formDefinitions.id }).from(formDefinitions).where(eq(formDefinitions.key, "tna_response"));
  const [field] = await tenantDb
    .select({ id: formFields.id })
    .from(formFields)
    .where(and(eq(formFields.formDefinitionId, definition.id), eq(formFields.fieldKey, fieldKey)))
    .limit(1);
  if (!field) throw new Error(`Test setup: no "${fieldKey}" field found on tna_response — pick a field that actually exists right now.`);

  const [response] = await tenantDb.insert(tnaResponses).values({ tenantId, tnaAssignmentId: assignmentId }).returning({ id: tnaResponses.id });
  await tenantDb.insert(customFieldValues).values({ tenantId, formDefinitionId: definition.id, entityId: response.id, fieldId: field.id, value });
  await tenantDb.update(tnaResponses).set({ status: "submitted", submittedAt: new Date() }).where(eq(tnaResponses.id, response.id));
  return response.id;
}

describe("AI Foundation — Forms tools support TNA and TNA Responses", () => {
  afterAll(async () => {
    await closeTestPool();
  });

  it("list_forms includes the TNA Response form type among every other registered form", async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, userId);
    await seedUserWithRole(tenantId, userId, ["forms.tenant.read"]);

    const conversationId = randomUUID();
    await seedConversation(tenantId, userId, conversationId);

    const result = await propose(tenantId, userId, "list_forms", {}, conversationId);
    expect(result.status).toBe("executed");
    const keys = (result.output as { key: string }[]).map((f) => f.key);
    expect(keys).toContain("tna_response");
    // Every other seeded built-in form type must still be present too — a new form type must never
    // exclude the existing ones from this same list.
    expect(keys).toContain("department");
    expect(keys).toContain("member");
  });

  it("list_forms requires forms.tenant.read (or forms.manage.tenant) — same gate as the existing HTTP route", async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, userId);
    await seedUserWithRole(tenantId, userId, []); // no permissions

    const conversationId = randomUUID();
    await seedConversation(tenantId, userId, conversationId);

    await expect(propose(tenantId, userId, "list_forms", {}, conversationId)).rejects.toBeInstanceOf(ToolPermissionDeniedError);
  });

  it("get_form returns the TNA Response form's real structure, distinguishable from another form type", async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, userId); // no special permission needed — get_form is open to any session

    const conversationId = randomUUID();
    await seedConversation(tenantId, userId, conversationId);

    const result = await propose(tenantId, userId, "get_form", { formKey: "tna_response" }, conversationId);
    expect(result.status).toBe("executed");
    const form = result.output as { formKey: string; steps: { sections: { fields: { fieldKey: string }[] }[] }[] };
    const fieldKeys = form.steps.flatMap((s) => s.sections.flatMap((sec) => sec.fields.map((f) => f.fieldKey)));
    expect(fieldKeys.length).toBeGreaterThan(0);

    // Distinguishable from a different form type's own structure.
    const departmentForm = await propose(tenantId, userId, "get_form", { formKey: "department" }, conversationId);
    const departmentFieldKeys = (departmentForm.output as typeof form).steps.flatMap((s) => s.sections.flatMap((sec) => sec.fields.map((f) => f.fieldKey)));
    expect(new Set(departmentFieldKeys)).not.toEqual(new Set(fieldKeys));
  });

  it("get_form reports no data for an unknown form key rather than fabricating a structure", async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, userId);

    const conversationId = randomUUID();
    await seedConversation(tenantId, userId, conversationId);

    const result = await propose(tenantId, userId, "get_form", { formKey: "not_a_real_form" }, conversationId);
    expect(result.status).toBe("failed");
  });

  it("list_form_submissions retrieves a real TNA response, tagged with its exercise and respondent, values round-tripped", async () => {
    const tenantId = randomUUID();
    const adminId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["tna.manage"]);

    const server = await buildTestServer();
    try {
      const { exerciseId, assignmentId } = await seedActiveExercise(server, tenantId, adminId, "Q1 2026 Skills Review");

      const fields = await withTenantDb(tenantId, (db) => db.select({ fieldKey: formFields.fieldKey }).from(formFields).innerJoin(formDefinitions, eq(formDefinitions.id, formFields.formDefinitionId)).where(eq(formDefinitions.key, "tna_response")).limit(1));
      const fieldKey = fields[0].fieldKey;
      const submittedValue = `Answer ${randomUUID()}`;
      await withTenantDb(tenantId, (db) => seedSubmittedResponse(db, tenantId, assignmentId, fieldKey, submittedValue));

      const conversationId = randomUUID();
      await seedConversation(tenantId, adminId, conversationId);
      const result = await propose(tenantId, adminId, "list_form_submissions", { formKey: "tna_response" }, conversationId);
      expect(result.status).toBe("executed");

      const { submissions } = result.output as { submissions: { exerciseId: string; status: string; values: Record<string, unknown> }[] };
      expect(submissions).toHaveLength(1);
      expect(submissions[0].exerciseId).toBe(exerciseId);
      expect(submissions[0].status).toBe("submitted");
      expect(submissions[0].values[fieldKey]).toBe(submittedValue);
    } finally {
      await server.close();
    }
  });

  it("list_form_submissions filters by exercise title", async () => {
    const tenantId = randomUUID();
    const adminId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["tna.manage"]);

    const server = await buildTestServer();
    try {
      const fields = await withTenantDb(tenantId, (db) => db.select({ fieldKey: formFields.fieldKey }).from(formFields).innerJoin(formDefinitions, eq(formDefinitions.id, formFields.formDefinitionId)).where(eq(formDefinitions.key, "tna_response")).limit(1));
      const fieldKey = fields[0].fieldKey;

      const examA = await seedActiveExercise(server, tenantId, adminId, "Q1 2026 Skills Review");
      await withTenantDb(tenantId, (db) => seedSubmittedResponse(db, tenantId, examA.assignmentId, fieldKey, "Q1 answer"));

      const examB = await seedActiveExercise(server, tenantId, adminId, "Annual Leadership Assessment");
      await withTenantDb(tenantId, (db) => seedSubmittedResponse(db, tenantId, examB.assignmentId, fieldKey, "Leadership answer"));

      const conversationId = randomUUID();
      await seedConversation(tenantId, adminId, conversationId);
      const result = await propose(tenantId, adminId, "list_form_submissions", { formKey: "tna_response", filter: "Q1 2026" }, conversationId);
      expect(result.status).toBe("executed");

      const { submissions } = result.output as { submissions: { exerciseId: string; values: Record<string, unknown> }[] };
      expect(submissions).toHaveLength(1);
      expect(submissions[0].exerciseId).toBe(examA.exerciseId);
      expect(submissions[0].values[fieldKey]).toBe("Q1 answer");
    } finally {
      await server.close();
    }
  });

  it("list_form_submissions is tenant-isolated: Tenant A's TNA responses are invisible to Tenant B", async () => {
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
      const { assignmentId } = await seedActiveExercise(server, tenantAId, adminAId, "Tenant A Exercise");
      const fields = await withTenantDb(tenantAId, (db) => db.select({ fieldKey: formFields.fieldKey }).from(formFields).innerJoin(formDefinitions, eq(formDefinitions.id, formFields.formDefinitionId)).where(eq(formDefinitions.key, "tna_response")).limit(1));
      await withTenantDb(tenantAId, (db) => seedSubmittedResponse(db, tenantAId, assignmentId, fields[0].fieldKey, "Tenant A only"));

      const conversationBId = randomUUID();
      await seedConversation(tenantBId, adminBId, conversationBId);
      const resultB = await propose(tenantBId, adminBId, "list_form_submissions", { formKey: "tna_response" }, conversationBId);
      expect(resultB.status).toBe("executed");
      const { submissions } = resultB.output as { submissions: unknown[] };
      expect(submissions).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("list_form_submissions denies a user without tna.manage/tna.view, without leaking any data", async () => {
    const tenantId = randomUUID();
    const adminId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["tna.manage"]);

    const unauthorizedId = randomUUID();
    await seedUser(tenantId, unauthorizedId, { email: `no-perm-${randomUUID()}@example.com` });
    await seedUserWithRole(tenantId, unauthorizedId, []); // authenticated, but no tna.* permission

    const server = await buildTestServer();
    try {
      const { assignmentId } = await seedActiveExercise(server, tenantId, adminId, "Gated Exercise");
      const fields = await withTenantDb(tenantId, (db) => db.select({ fieldKey: formFields.fieldKey }).from(formFields).innerJoin(formDefinitions, eq(formDefinitions.id, formFields.formDefinitionId)).where(eq(formDefinitions.key, "tna_response")).limit(1));
      await withTenantDb(tenantId, (db) => seedSubmittedResponse(db, tenantId, assignmentId, fields[0].fieldKey, "Should not leak"));

      const conversationId = randomUUID();
      await seedConversation(tenantId, unauthorizedId, conversationId);
      const result = await propose(tenantId, unauthorizedId, "list_form_submissions", { formKey: "tna_response" }, conversationId);
      expect(result.status).toBe("failed");
      expect(result.output).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("list_form_submissions reports 'not supported' for a form type with no submission-retrieval implementation, rather than guessing", async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, userId);
    await seedUserWithRole(tenantId, userId, ["forms.manage.tenant"]);

    const conversationId = randomUUID();
    await seedConversation(tenantId, userId, conversationId);

    const result = await propose(tenantId, userId, "list_form_submissions", { formKey: "department" }, conversationId);
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/isn't supported/i);
  });

  it("list_form_fields and create_form_field (existing generic tools) already work against tna_response with zero code changes needed", async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, userId);
    await seedUserWithRole(tenantId, userId, ["forms.manage.tenant"]);

    const conversationId = randomUUID();
    await seedConversation(tenantId, userId, conversationId);

    const listResult = await propose(tenantId, userId, "list_form_fields", { formKey: "tna_response" }, conversationId);
    expect(listResult.status).toBe("executed");
    expect((listResult.output as unknown[]).length).toBeGreaterThan(0);

    const proposal = await propose(tenantId, userId, "create_form_field", { formKey: "tna_response", label: "Extra Notes", fieldType: "text" }, conversationId);
    expect(proposal.status).toBe("pending_confirmation");
  });
});
