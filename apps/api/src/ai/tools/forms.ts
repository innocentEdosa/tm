import { z } from "zod";
import { registerTool } from "../tool-registry";
import type { ToolContext } from "../types";
import { FormService, FIELD_TYPES } from "../../form-builder/form-service";
import { listTnaResponseSubmissions, TNA_RESPONSE_FORM_KEY } from "../../tna/tna-shared";
import { userHasAnyPermission } from "../../permissions/require-permission";
import { invokeAi } from "../provider/invoke-ai";
import { zodToJsonSchema } from "../provider/zod-to-json-schema";

/**
 * AI Foundation Phase 3 — the Forms domain, chosen first because it's this LMS's smallest,
 * lowest-blast-radius surface (no delete route even exists for a form field — archive-via-PATCH
 * only, per `0038_seed_granular_crud_permissions.sql`'s own documented precedent). Every tool here
 * wraps `FormService` (`form-builder/form-service.ts`) — never touches Drizzle/Postgres directly.
 */

const fieldTypeSchema = z.enum(FIELD_TYPES);

const listFormsInput = z.object({});

registerTool({
  name: "list_forms",
  domain: "forms",
  resource: "form",
  operation: "list",
  description:
    "List every form type registered for this tenant — its key, display name, description, status, and whether it accepts more than one response per person. Covers every form type uniformly, built-in (Department, Member, Business Objective, Training Needs Analysis Response, …) and tenant-added alike — there is no separate tool per form type. Use this first when a request names a form by a description rather than its exact key (e.g. \"the TNA form\", \"the intake form\") to find its real formKey before calling any other forms tool. Read-only.",
  inputSchema: listFormsInput,
  requiredPermissions: ["forms.manage.tenant", "forms.tenant.read"],
  mutating: false,
  requiresConfirmation: false,
  scope: "tenant",
  async execute(ctx: ToolContext) {
    const result = await FormService.listFormTypes(ctx);
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  },
});

const getFormInput = z.object({
  formKey: z.string().describe("The form type's key, from list_forms — e.g. \"department\", \"member\", \"training_needs_analysis\", or \"tna_response\"."),
});

registerTool({
  name: "get_form",
  domain: "forms",
  resource: "form",
  operation: "get",
  description:
    "Get one form type's full published structure: its steps, sections, and every field in order — label, field type, options, required-ness. Use this to answer what questions/fields a form has, or to see a form's current shape before proposing new fields. Returns null-ish (no data) if the form type has no published version yet. Read-only.",
  inputSchema: getFormInput,
  requiredPermissions: [],
  mutating: false,
  requiresConfirmation: false,
  scope: "tenant",
  async execute(ctx: ToolContext, input) {
    const result = await FormService.getEffectiveForm(ctx, input.formKey);
    if (!result.ok) throw new Error(result.error.message);
    if (!result.data) throw new Error(`"${input.formKey}" has no published form yet, so it has no structure to show.`);
    return result.data;
  },
});

const listFormFieldsInput = z.object({
  formKey: z.string().describe("The form type's key, e.g. \"department\", \"member\", or \"training_needs_analysis\"."),
});

registerTool({
  name: "list_form_fields",
  domain: "forms",
  resource: "field",
  operation: "list",
  description: "List every field currently configured on a form type (system, platform-default, and this tenant's own), including hidden ones. Read-only.",
  inputSchema: listFormFieldsInput,
  requiredPermissions: [],
  mutating: false,
  requiresConfirmation: false,
  scope: "tenant",
  async execute(ctx: ToolContext, input) {
    const result = await FormService.listFields(ctx, input.formKey);
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  },
});

const suggestFormFieldsInput = z.object({
  formKey: z.string().describe("The form type to suggest fields for."),
  description: z.string().describe("A natural-language description of what information to collect, e.g. \"emergency contact information for new hires\"."),
});

const suggestedFieldSchema = z.object({
  label: z.string(),
  fieldKey: z.string(),
  fieldType: fieldTypeSchema,
  isRequired: z.boolean(),
  options: z.array(z.string()).optional(),
  rationale: z.string().describe("One sentence on why this field is included."),
});
const suggestionSchema = z.object({ fields: z.array(suggestedFieldSchema) });

registerTool({
  name: "suggest_form_fields",
  domain: "forms",
  resource: "field",
  operation: "suggest",
  description: "Given a natural-language description, propose a set of new field definitions for a form type. Does NOT modify the database — a pure proposal for a human (or create_form_field) to act on.",
  inputSchema: suggestFormFieldsInput,
  outputSchema: suggestionSchema,
  requiredPermissions: ["forms.manage.tenant"],
  mutating: false,
  requiresConfirmation: false,
  scope: "tenant",
  async execute(ctx: ToolContext, input) {
    const existing = await FormService.listFields(ctx, input.formKey);
    const existingKeys = existing.ok ? existing.data.map((f) => f.fieldKey) : [];

    const result = await invokeAi(
      {
        messages: [
          {
            role: "system",
            content:
              "You design form fields for a multi-tenant LMS's admin-configurable forms. Given a form type and a natural-language description, propose a small, well-typed set of new fields. Never reuse an existing field key. Prefer the narrowest fieldType that fits (e.g. \"select\" over \"text\" when there's a known, small set of options). Call propose_fields exactly once with your answer.",
          },
          {
            role: "user",
            content: `Form type: ${input.formKey}\nExisting field keys: ${existingKeys.join(", ") || "(none)"}\nRequest: ${input.description}`,
          },
        ],
        tools: [{ name: "propose_fields", description: "Return the proposed field definitions.", inputSchema: zodToJsonSchema(suggestionSchema) }],
      },
      // A tool invoking the provider from inside its own execute() — this nested call goes through
      // the exact same `AiUsageContext`-mandatory signature as every top-level call site, so a tool
      // can never bypass quota accounting by calling `invokeAi` itself. `workflowId` is the
      // conversation this tool call is already attributed to (`ctx.conversationId`, populated by
      // `execution-state-machine.ts`), so this call rolls up into the same chat turn's usage.
      { tenantId: ctx.tenantId, userId: ctx.userId, feature: "forms_suggest_fields", workflowId: ctx.conversationId, pool: ctx.pool },
    );

    const call = result.toolCalls.find((c) => c.name === "propose_fields");
    if (!call) {
      throw new Error("The AI did not return a structured field proposal.");
    }
    const parsed = suggestionSchema.parse(call.arguments);

    const seen = new Set(existingKeys);
    const fields = parsed.fields.filter((f) => {
      if (seen.has(f.fieldKey)) return false;
      seen.add(f.fieldKey);
      return true;
    });
    return { fields };
  },
});

const createFormFieldInput = z.object({
  formKey: z.string(),
  label: z.string(),
  fieldKey: z.string().optional(),
  fieldType: fieldTypeSchema,
  description: z.string().optional(),
  placeholder: z.string().optional(),
  options: z.array(z.string()).optional(),
  isRequired: z.boolean().optional(),
  sectionKey: z.string().optional(),
});

registerTool({
  name: "create_form_field",
  domain: "forms",
  resource: "field",
  operation: "create",
  description: "Create a new field on a form type. Mutating — requires human confirmation before it takes effect.",
  inputSchema: createFormFieldInput,
  requiredPermissions: ["forms.manage.tenant"],
  mutating: true,
  requiresConfirmation: true,
  scope: "tenant",
  async execute(ctx: ToolContext, input) {
    const { formKey, ...rest } = input;
    const result = await FormService.createField(ctx, formKey, rest);
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  },
});

const updateFormFieldInput = z.object({
  formKey: z.string().describe("The form type this field belongs to, e.g. \"member\" or \"department\" — never a course, module, or lesson identifier."),
  fieldId: z.string().uuid().describe("A form_fields id — specifically one previously returned by list_form_fields/create_form_field. Never any other resource's id (a course, module, or lesson id will not exist as a form field and this call will simply fail to find it)."),
  label: z.string().optional().describe("The field's new display label, shown on the form itself."),
  fieldType: fieldTypeSchema.optional(),
  description: z.string().optional(),
  placeholder: z.string().optional(),
  options: z.array(z.string()).optional(),
  isRequired: z.boolean().optional(),
  archived: z.boolean().optional(),
  sectionKey: z.string().optional(),
});

registerTool({
  name: "update_form_field",
  domain: "forms",
  resource: "field",
  operation: "update",
  description:
    "Update (or archive, via archived: true) an existing tenant-owned field on a Forms → Fields form type — e.g. changing a form field's label, type, or required-ness. Applies ONLY to form fields (things a tenant admin configured under Settings → Forms). Never use this for a course, module, lesson, department, user, or any other resource, even if the user's request mentions changing a \"title\" or \"name\" — those are different resources with their own tools (or, if no matching tool exists for that resource yet, no tool at all; say so instead of using this one). Mutating — requires human confirmation.",
  inputSchema: updateFormFieldInput,
  requiredPermissions: ["forms.manage.tenant"],
  mutating: true,
  requiresConfirmation: true,
  scope: "tenant",
  async execute(ctx: ToolContext, input) {
    const { formKey, fieldId, ...rest } = input;
    const result = await FormService.updateField(ctx, formKey, fieldId, rest);
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  },
});

const reorderFormFieldsInput = z.object({
  formKey: z.string(),
  fieldIds: z.array(z.string().uuid()).min(1),
});

registerTool({
  name: "reorder_form_fields",
  domain: "forms",
  resource: "field",
  operation: "reorder",
  description: "Reorder a form type's fields into the given sequence. Mutating — requires human confirmation, since it changes what every user filling out this form sees first.",
  inputSchema: reorderFormFieldsInput,
  requiredPermissions: ["forms.manage.tenant"],
  mutating: true,
  requiresConfirmation: true,
  scope: "tenant",
  async execute(ctx: ToolContext, input) {
    const result = await FormService.reorderFields(ctx, input.formKey, input.fieldIds);
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  },
});

const listFormSubmissionsInput = z.object({
  formKey: z.string().describe('The form type to retrieve responses for — currently only "tna_response" (Training Needs Analysis responses) is supported.'),
  exerciseId: z
    .string()
    .uuid()
    .optional()
    .describe(
      'For "tna_response": the specific TNA exercise\'s own immutable id to scope to — a tenant may have run more than one TNA exercise. Preferred over `filter` whenever you have it: if the user is currently viewing a TNA exercise (see this conversation\'s own system context) and refers to "this exercise"/"these responses" without naming a different one, use that exercise\'s id here. Omit only when the user is asking about a different exercise you don\'t already have an id for — use `filter` (its title) instead in that case.',
    ),
  filter: z
    .string()
    .optional()
    .describe(
      'Optional free-text narrowing, used only when `exerciseId` isn\'t known. For "tna_response", matches against the TNA exercise\'s own title (e.g. "Q1 2026") — titles are mutable and not guaranteed unique, so prefer `exerciseId` whenever you have it. Ignored if `exerciseId` is given. Omitting both returns responses across every exercise.',
    ),
});

/** Distinct from `list_form_fields` (field *definitions*) and `get_form` (a form's *structure*) —
 * this is the actual submitted (and in-progress) *answers* people have filled in, the data
 * `summarize the responses`/`how many people responded`/`what are the main themes` questions need.
 * No other form type has a submission-listing implementation yet (Department/Member/Business
 * Objective/Training Request each manage their own "entities" independently, with no shared
 * cross-form-type submissions table to query generically) — kept as one generically-named,
 * formKey-parameterized tool rather than a `list_tna_responses` tool so a second form type's
 * support later is an addition inside `execute()`, not a new tool the model has to learn. */
registerTool({
  name: "list_form_submissions",
  domain: "forms",
  resource: "submission",
  operation: "list",
  description:
    'Retrieve the actual submitted/in-progress responses (answers) for a form type — as opposed to list_form_fields, which only returns the field definitions. Use this to summarize responses, count respondents, or find recurring answers/themes. Currently supports formKey "tna_response" (Training Needs Analysis responses: each has a status of "draft" or "submitted", who submitted it, which department, which TNA exercise (id + title) it belongs to, and its field answers) — scope to one exercise with `exerciseId` (preferred) or `filter` (its title). Other form types will report that this isn\'t supported for them yet — don\'t guess at their data instead. Read-only.',
  inputSchema: listFormSubmissionsInput,
  requiredPermissions: [],
  mutating: false,
  requiresConfirmation: false,
  scope: "tenant",
  async execute(ctx: ToolContext, input) {
    if (input.formKey !== TNA_RESPONSE_FORM_KEY) {
      throw new Error(`Retrieving submissions isn't supported yet for form type "${input.formKey}".`);
    }
    // Fine-grained, per-form-type permission check (the same tna.manage/tna.view gate the TNA
    // roster/response routes already enforce) — done here rather than in this tool's static
    // `requiredPermissions`, since that array is one fixed gate for the whole tool while different
    // form types' submissions are legitimately owned by different permissions (a future
    // Department-submissions branch here would check department.manage instead, not this one).
    if (!(await userHasAnyPermission(ctx.db, ctx.userId, ["tna.manage", "tna.view"]))) {
      throw new Error("You don't have permission to view Training Needs Analysis responses.");
    }
    const { submissions, truncated } = await listTnaResponseSubmissions(ctx.db, { exerciseId: input.exerciseId, exerciseTitleFilter: input.filter });
    // Respondents' email addresses are not needed to summarize answers, so they are not sent on to the
    // model provider — name and department are enough to attribute a response.
    return { submissions: submissions.map(({ respondentEmail: _respondentEmail, ...rest }) => rest), truncated };
  },
});
