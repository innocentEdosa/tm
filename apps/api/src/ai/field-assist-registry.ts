/**
 * Platform-Wide AI-Assisted Form Inputs — per-field configuration for "system-defined" forms (a
 * multi-step wizard or other hand-built page with hardcoded fields, as opposed to a Form Builder-
 * authored form). These forms have no `form_fields` row to carry a `validation.ai` config, and per
 * this feature's own requirement ("Do not introduce Form Builder dependencies into system-defined
 * forms"), they never get one — this static, code-owned registry is their config surface instead.
 * `field-assist-routes.ts` is the only reader.
 *
 * Adding AI assistance to a new system-defined form's field means adding one entry here — never a
 * database write, never a migration.
 */

export type AiFieldResponseFormat = "text" | "html";

export interface SystemAiFieldConfig {
  /** Shown to the model as the field's own name/purpose — independent of whatever label the UI
   * happens to render, so this registry's wording can be tuned for the model without touching the
   * page's own copy. */
  label: string;
  description?: string;
  /** "html" asks the model for a couple of short `<p>` paragraphs (for a rich-text field like the
   * course description); "text" asks for plain, unformatted text (titles, single-line items, or a
   * newline-separated list for an array-backed field like objectives/requirements). */
  responseFormat: AiFieldResponseFormat;
  /** Other field keys in this same system form whose current value is worth sending as context —
   * e.g. `description` lists `title`/`categoryName`. Keys not present in the request's own
   * `context` object are simply skipped, never treated as an error (a step not yet filled in). */
  contextFields: string[];
  /** Enabled by default; set `false` to ship a registry entry without exposing it yet. */
  enabled?: boolean;
}

export const SYSTEM_FORM_FIELD_CONFIGS: Record<string, Record<string, SystemAiFieldConfig>> = {
  "course-creation": {
    title: {
      label: "Course title",
      description: "A short, specific, learner-facing course title.",
      responseFormat: "text",
      contextFields: ["categoryName", "subcategory", "deliveryMode"],
    },
    description: {
      label: "Course description",
      description: "A clear overview of what the course covers, who it's for, and what learners will get out of it.",
      responseFormat: "html",
      contextFields: ["title", "categoryName", "subcategory", "deliveryMode", "durationValue", "durationUnit"],
    },
    objectives: {
      label: "Learning objectives",
      description: "3-6 concrete, measurable outcomes a learner can expect after finishing the course — one per line, each starting with an action verb.",
      responseFormat: "text",
      contextFields: ["title", "description"],
    },
    requirements: {
      label: "Requirements & resources",
      description: "2-5 prerequisites, tools, or resources a learner needs before starting — one per line.",
      responseFormat: "text",
      contextFields: ["title", "description", "objectives", "deliveryMode"],
    },
  },
};

export function getSystemFieldConfig(systemFormKey: string, fieldKey: string): SystemAiFieldConfig | null {
  const config = SYSTEM_FORM_FIELD_CONFIGS[systemFormKey]?.[fieldKey];
  if (!config || config.enabled === false) return null;
  return config;
}
