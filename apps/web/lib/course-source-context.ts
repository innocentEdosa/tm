import { tenantFetch } from "./tenant-api-client";
import { displayFieldValue } from "./field-value-format";
import type { AiCourseWizardAnswers } from "@/app/(dashboard-shell)/studio/contents/ai-course-wizard-types";

/**
 * What an approved Training Request, or an approved Training Needs Analysis response, tells us about
 * the course that should be built for it. Used to pre-fill both the manual course-creation page and
 * the AI course wizard, so the two entry points start from the same facts. Form fields are
 * tenant-configured (Settings > Forms), so they're carried generically as label/value pairs rather
 * than by hardcoded key.
 */
export type CourseSource =
  | { kind: "training_request"; trainingRequestId: string }
  | { kind: "tna_response"; exerciseId: string; assignmentId: string; responseId: string };

export interface CourseSourceContext {
  title: string;
  /** e.g. "training request" — used in the sentences built for the course description / AI brief. */
  sourceLabel: string;
  departmentName: string | null;
  priority?: "low" | "medium" | "high";
  fields: { label: string; value: string }[];
}

interface FormFieldDefinition {
  fieldKey: string;
  label: string;
  fieldType: string;
  isSystem: boolean;
}

async function fetchTrainingRequestContext(subdomain: string, trainingNeedId: string): Promise<CourseSourceContext> {
  const [entry, fieldDefs, values] = await Promise.all([
    tenantFetch<{ data: { title: string; departmentName: string | null; priority: "low" | "medium" | "high" } }>(`/training-needs/${trainingNeedId}`, { subdomain }),
    tenantFetch<{ data: FormFieldDefinition[] }>("/form-fields?formKey=training_needs_analysis", { subdomain }),
    tenantFetch<{ data: Record<string, unknown> }>(`/custom-field-values?formKey=training_needs_analysis&entityId=${trainingNeedId}`, { subdomain }),
  ]);

  const fields = fieldDefs.data
    .filter((f) => !f.isSystem)
    .map((f) => ({ label: f.label, value: displayFieldValue(values.data[f.fieldKey]) }))
    .filter((f) => f.value !== "");

  return { ...entry.data, sourceLabel: "training request", fields };
}

async function fetchTnaResponseContext(
  subdomain: string,
  { exerciseId, assignmentId, responseId }: Extract<CourseSource, { kind: "tna_response" }>,
): Promise<CourseSourceContext> {
  const [exercise, assignment, fieldDefs, objectives] = await Promise.all([
    tenantFetch<{ data: { title: string } }>(`/tna-exercises/${exerciseId}`, { subdomain }),
    tenantFetch<{ data: { departmentName: string | null; responses: { id: string; values: Record<string, unknown> }[] } }>(
      `/tna-exercises/${exerciseId}/assignments/${assignmentId}`,
      { subdomain },
    ),
    tenantFetch<{ data: FormFieldDefinition[] }>("/form-fields?formKey=tna_response", { subdomain }),
    tenantFetch<{ data: { id: string; title: string }[] }>("/tna-assignments/business-objectives", { subdomain }),
  ]);

  const response = assignment.data.responses.find((r) => r.id === responseId);
  if (!response) throw new Error("This response couldn't be found.");
  const objectiveTitleById = new Map(objectives.data.map((o) => [o.id, o.title]));

  // The response's own headline is its "skill gap" answer (what the TNA viewer titles it by); every
  // other answered field is carried as context.
  const skillGap = displayFieldValue(response.values["skill_gap"]);
  const fields = fieldDefs.data
    .filter((f) => f.fieldKey !== "skill_gap")
    .map((f) => {
      const raw = response.values[f.fieldKey];
      const value = f.fieldType === "entity_select" && typeof raw === "string" ? (objectiveTitleById.get(raw) ?? raw) : displayFieldValue(raw);
      return { label: f.label, value };
    })
    .filter((f) => f.value !== "");

  return {
    title: skillGap || exercise.data.title,
    sourceLabel: "Training Needs Analysis response",
    departmentName: assignment.data.departmentName,
    fields,
  };
}

export function fetchCourseSourceContext(subdomain: string, source: CourseSource): Promise<CourseSourceContext> {
  return source.kind === "training_request"
    ? fetchTrainingRequestContext(subdomain, source.trainingRequestId)
    : fetchTnaResponseContext(subdomain, source);
}

/** Query string for the create-course page's `?…` prefill params — the inverse of `parseCourseSource`. */
export function courseSourceToQuery(source: CourseSource): string {
  return source.kind === "training_request"
    ? `trainingRequestId=${encodeURIComponent(source.trainingRequestId)}`
    : `tnaExerciseId=${encodeURIComponent(source.exerciseId)}&tnaAssignmentId=${encodeURIComponent(source.assignmentId)}&tnaResponseId=${encodeURIComponent(source.responseId)}`;
}

export function parseCourseSource(params: {
  trainingRequestId?: string;
  tnaExerciseId?: string;
  tnaAssignmentId?: string;
  tnaResponseId?: string;
}): CourseSource | undefined {
  if (params.trainingRequestId) return { kind: "training_request", trainingRequestId: params.trainingRequestId };
  if (params.tnaExerciseId && params.tnaAssignmentId && params.tnaResponseId) {
    return { kind: "tna_response", exerciseId: params.tnaExerciseId, assignmentId: params.tnaAssignmentId, responseId: params.tnaResponseId };
  }
  return undefined;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The course "Description" (rich text) for the manual flow. */
export function buildCourseDescriptionHtml(ctx: CourseSourceContext): string {
  const paragraphs: string[] = [];
  if (ctx.departmentName) paragraphs.push(`Created in response to a ${ctx.sourceLabel} from the ${ctx.departmentName} department.`);
  for (const field of ctx.fields) paragraphs.push(`${field.label}: ${field.value}`);
  return paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("");
}

/** The AI wizard's answers that the source can actually fill in. Duration and format are deliberately
 * left for the admin to choose — nothing in a request or response says how the course is delivered. */
export function buildAiWizardAnswers(ctx: CourseSourceContext): Partial<AiCourseWizardAnswers> {
  const fieldSentences = ctx.fields.map((f) => `${f.label}: ${f.value}.`);
  const facts = [
    `This course is being created from an approved ${ctx.sourceLabel}: "${ctx.title}".`,
    ctx.departmentName ? `Requesting department: ${ctx.departmentName}.` : null,
    ctx.priority ? `Priority: ${ctx.priority}.` : null,
    ...fieldSentences,
  ].filter((line): line is string => line !== null);

  return {
    topic: ctx.title,
    audience: ctx.departmentName ? `Employees in the ${ctx.departmentName} department` : "",
    objectives: `Close the skills gap described in the ${ctx.sourceLabel} "${ctx.title}".${fieldSentences.length > 0 ? ` ${fieldSentences.join(" ")}` : ""}`,
    additionalInstructions: facts.join("\n"),
  };
}
