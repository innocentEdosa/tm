"use client";

import { forwardRef, useImperativeHandle, useMemo, useState, type ComponentType, type CSSProperties, type FormEvent } from "react";
import { Button, AiFieldAssist, type AiFieldAssistMode } from "@tm/ui";
import type { EffectiveForm, FormField, FormSection } from "../../types/form";
import { FIELD_TYPE_COMPONENTS, type FieldRendererProps } from "../../fields";
import { validateFieldValue } from "./validate-field";
import { resolveFormIcon } from "../../icons";

/** Platform-Wide AI-Assisted Form Inputs — only `text`/`textarea` are safe to populate from a
 * free-text AI suggestion (spec: "do not blindly populate dropdowns, checkboxes, file uploads,
 * dates..."); every other field type never shows the AI button regardless of configuration. */
const AI_ASSIST_FIELD_TYPES = new Set(["text", "textarea"]);

export interface FormRendererAiAssist {
  /** Performs the actual generation request and resolves to the suggestion text (or rejects with
   * an `Error`) — see `AiFieldAssist`'s own `generate` prop (`@tm/ui`) for the full contract this
   * mirrors. `context` is every other field's current value in this form, already assembled by
   * `FieldGrid` from its own `values` prop; the caller's backend request still re-derives which of
   * these are actually allowed as context from the field's own `validation.ai.contextFields`
   * (server-side, never trusted from the client alone — see `apps/api`'s `field-assist-routes.ts`). */
  generate: (field: FormField, mode: AiFieldAssistMode, context: Record<string, unknown>) => Promise<string>;
}

/** A field is AI-eligible only when: its type supports free-text population, the form-level switch
 * is on (the consumer only ever passes `aiAssist` when `EffectiveForm.aiEnabled` is true — see
 * `FormRendererProps.aiAssist`'s own doc comment), and the field itself hasn't been explicitly
 * opted out (`validation.ai.enabled === false` always wins, regardless of the form-level switch —
 * this feature's own required inheritance rule). */
function isAiEligible(field: FormField): boolean {
  if (!AI_ASSIST_FIELD_TYPES.has(field.fieldType)) return false;
  return field.validation?.ai?.enabled !== false;
}

export interface FormRendererProps {
  form: EffectiveForm | null;
  values: Record<string, unknown>;
  onChange: (fieldKey: string, value: unknown) => void;
  onSubmit: (values: Record<string, unknown>) => void | Promise<void>;
  /** Server-side rejection errors, keyed by `fieldKey` — merged with client-side validation
   * (spec FR-027's "server-side validation errors" requirement). */
  errors?: Record<string, string>;
  isSubmitting?: boolean;
  /** Renders every field's value without inputs — used by "view" drawers and by the Form
   * Builder's own preview (spec FR-028, contracts/form-renderer-package.md). */
  readOnly?: boolean;
  /** Escape hatch (spec FR-029): a field key present here renders with this component instead
   * of the built-in one for its `fieldType` — e.g. Department's Manager person-picker. */
  fieldRenderers?: Record<string, ComponentType<FieldRendererProps>>;
  submitLabel?: string;
  /** Passed straight through to every field component as `FieldRendererProps.subdomain` — only
   * the rare field type that needs to call a tenant-scoped API itself (currently
   * `UserSelectField`) reads it; every other field ignores it entirely. */
  subdomain?: string;
  /** Suppresses the built-in step-nav/submit footer entirely — for a consumer that needs more
   * than one distinctly-validated action (e.g. Training Needs Analysis's "Save as draft", which
   * intentionally skips required-field validation, alongside "Submit", which doesn't). Such a
   * consumer supplies its own footer and drives submission via the `ref` handle instead. */
  hideActions?: boolean;
  /** Platform-Wide AI-Assisted Form Inputs — omit entirely to keep this form's AI assistance off
   * for every field, regardless of any individual field's own `validation.ai.enabled` (this is the
   * form-level master switch's enforcement point: a consuming page only passes this when
   * `form.aiEnabled` is true). When present, each eligible, non-opted-out field (`isAiEligible`
   * above) renders its own AI button via `@tm/ui`'s `AiFieldAssist`. */
  aiAssist?: FormRendererAiAssist;
}

export interface FormRendererHandle {
  /** Runs the same required/type validation the built-in submit button would, without
   * submitting — lets a consumer with `hideActions` implement its own differently-validated
   * actions around the same rendered fields. Returns whether every field currently passes. */
  validate: () => boolean;
}

function allFields(form: EffectiveForm): FormField[] {
  return form.steps.flatMap((step) => step.sections.flatMap((section) => section.fields));
}

/** An array element with a `label` — the shape every `PersonOrRoleSelection` (`people_select`'s
 * stored value) has. Plain `.join(", ")` calls `String()` on each element, which for an object
 * gives `[object Object]` instead of the person/role's name, so that shape needs its own join. */
function hasStringLabel(entry: unknown): entry is { label: string } {
  return typeof entry === "object" && entry !== null && typeof (entry as { label?: unknown }).label === "string";
}

function ReadOnlyFieldValue({ field, value }: { field: FormField; value: unknown }) {
  const display = Array.isArray(value)
    ? value.every(hasStringLabel)
      ? value.map((entry) => entry.label).join(", ")
      : value.join(", ")
    : ((value as string | number | boolean | undefined) ?? "");
  return (
    <div>
      <p className="field-label">{field.label}</p>
      {display === "" || display === undefined ? (
        <p className="text-sm italic text-slate-400">Not set</p>
      ) : (
        <p className="text-sm text-secondary">{String(display)}</p>
      )}
    </div>
  );
}

function FieldGrid({
  fields,
  values,
  onChange,
  errors,
  readOnly,
  fieldRenderers,
  subdomain,
  aiAssist,
}: {
  fields: FormField[];
  values: Record<string, unknown>;
  onChange: (fieldKey: string, value: unknown) => void;
  errors: Record<string, string>;
  readOnly: boolean;
  fieldRenderers: Record<string, ComponentType<FieldRendererProps>>;
  subdomain?: string;
  aiAssist?: FormRendererAiAssist;
}) {
  return (
    <div className="field-grid grid grid-cols-12 gap-6">
      {fields.map((field) => {
        // Full width below the container's own `field-grid` breakpoint (globals.css) regardless
        // of the authored `colSpan` — on a real phone, or a narrow window, a two-up column layout
        // just cramps every input; multi-column only kicks in once there's genuinely room for it.
        const style = { "--field-col-span": field.layout.colSpan } as CSSProperties;
        if (readOnly) {
          // A consuming feature's own `fieldRenderers` override (spec FR-029) is the only thing
          // that can resolve a dynamic reference (e.g. `entity_select`'s stored id) to a readable
          // value, so an override still gets to render itself — with `readOnly` — instead of being
          // skipped in favor of the generic `ReadOnlyFieldValue` fallback. A field with no override
          // still goes through `ReadOnlyFieldValue` (its stored value is either display-ready
          // already, or `ReadOnlyFieldValue` itself now knows how to display it — see
          // `hasStringLabel` above for `people_select`).
          const Override = fieldRenderers[field.fieldKey];
          if (Override) {
            return (
              <div key={field.id} className="field-grid-item min-w-0" style={style}>
                <Override field={field} value={values[field.fieldKey]} onChange={() => {}} readOnly subdomain={subdomain} />
              </div>
            );
          }
          return (
            <div key={field.id} className="field-grid-item min-w-0" style={style}>
              <ReadOnlyFieldValue field={field} value={values[field.fieldKey]} />
            </div>
          );
        }
        const isOverride = !!fieldRenderers[field.fieldKey];
        const Component = fieldRenderers[field.fieldKey] ?? FIELD_TYPE_COMPONENTS[field.fieldType];
        const value = values[field.fieldKey];
        const rendered = (
          <Component
            field={field}
            value={value}
            onChange={(next) => onChange(field.fieldKey, next)}
            error={errors[field.fieldKey]}
            readOnly={readOnly}
            subdomain={subdomain}
          />
        );
        // An override (a consumer's own bespoke control, e.g. a person-picker) opts out of the
        // generic AI affordance entirely — it isn't necessarily a plain text value AI could even
        // populate, and the consumer that registered it owns its own UI decisions.
        const showAi = !!aiAssist && !readOnly && !isOverride && isAiEligible(field);
        return (
          <div key={field.id} className="field-grid-item min-w-0" style={style}>
            {showAi ? (
              // `AiFieldAssist` is a plain inline trigger (no wrapping) — positioned here, at the
              // bottom-right corner, inside the rendered field's own box (mirrors a `prefixIcon`'s
              // treatment, just the opposite corner and not vertically centered, since the field's
              // own label sits at the top and a wrapped field can be any height). Anchored to a
              // fixed corner rather than vertically centered so it stays put regardless of how tall
              // the field renders (a `textarea`, for instance).
              <div className="relative">
                {rendered}
                <span className="absolute right-2 bottom-2 z-10">
                  <AiFieldAssist
                    label={field.label}
                    hasValue={typeof value === "string" && value.trim().length > 0}
                    onApply={(suggestion) => onChange(field.fieldKey, suggestion)}
                    generate={(mode) => {
                      const context = { ...values };
                      delete context[field.fieldKey];
                      return aiAssist!.generate(field, mode, context);
                    }}
                  />
                </span>
              </div>
            ) : (
              rendered
            )}
          </div>
        );
      })}
    </div>
  );
}

function SectionBlock(props: {
  section: FormSection;
  values: Record<string, unknown>;
  onChange: (fieldKey: string, value: unknown) => void;
  errors: Record<string, string>;
  readOnly: boolean;
  fieldRenderers: Record<string, ComponentType<FieldRendererProps>>;
  subdomain?: string;
  aiAssist?: FormRendererAiAssist;
}) {
  const { section } = props;
  if (section.fields.length === 0) return null;
  const Icon = resolveFormIcon(section.icon);
  return (
    <div className="space-y-6">
      {section.title && (
        <div className="space-y-4">
          <div className="flex items-center gap-4">
            {Icon && (
              <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-cta/10 text-cta">
                <Icon className="h-6 w-6" />
              </span>
            )}
            <div className="min-w-0">
              <h3 className="text-lg font-semibold text-primary">{section.title}</h3>
              {section.description && <p className="mt-0.5 text-sm text-slate-500">{section.description}</p>}
            </div>
          </div>
          <div className="border-t border-slate-50" />
        </div>
      )}
      <FieldGrid fields={section.fields} {...props} />
    </div>
  );
}

/**
 * The single shared form-rendering mechanism (spec FR-027/FR-028) — every consuming feature
 * page, the Super Admin builder's preview, and the Tenant Admin builder's preview all render
 * through this exact component. No consuming page implements its own field-type switch.
 */
export const FormRenderer = forwardRef<FormRendererHandle, FormRendererProps>(function FormRenderer(
  { form, values, onChange, onSubmit, errors: serverErrors, isSubmitting, readOnly, fieldRenderers = {}, submitLabel, hideActions, subdomain, aiAssist },
  ref,
) {
  const [stepIndex, setStepIndex] = useState(0);
  const [clientErrors, setClientErrors] = useState<Record<string, string>>({});

  const mergedErrors = useMemo(() => ({ ...clientErrors, ...serverErrors }), [clientErrors, serverErrors]);

  function validateFields(fields: FormField[]): Record<string, string> {
    const errs: Record<string, string> = {};
    for (const field of fields) {
      // A system field's `fieldType`/`options`/`isRequired` are nominal placeholder labels only
      // (see `form_fields.isSystem` doc comment, apps/api/src/db/schema/custom-fields.ts) — the
      // consuming page always renders its own bespoke control for it via `fieldRenderers` and
      // performs its own required/type checks before calling `validate()`. Generically validating
      // a system field here against its nominal type would be wrong in general (e.g. a `select`
      // system field with no configured `options` would never pass), so only real (platform/tenant)
      // fields go through this generic check.
      if (field.isSystem) continue;
      const message = validateFieldValue(field, values[field.fieldKey]);
      if (message) errs[field.fieldKey] = message;
    }
    return errs;
  }

  useImperativeHandle(
    ref,
    () => ({
      validate: () => {
        if (!form) return true;
        const errs = validateFields(allFields(form));
        setClientErrors(errs);
        return Object.keys(errs).length === 0;
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [form, values],
  );

  if (!form) return null;
  // Function declarations below close over `form` from this component's props scope, where TS
  // does not retain the `!form` narrowing above — rebind to a local `const` so it stays typed
  // as `EffectiveForm` (not `EffectiveForm | null`) throughout the rest of this render.
  const currentForm = form;

  const isWizard = currentForm.steps.length > 1;
  const currentStep = currentForm.steps[stepIndex] ?? currentForm.steps[0];

  function handleNext() {
    const stepFields = currentStep.sections.flatMap((s) => s.fields);
    const errs = validateFields(stepFields);
    if (Object.keys(errs).length > 0) {
      setClientErrors((prev) => ({ ...prev, ...errs }));
      return;
    }
    setStepIndex((i) => Math.min(i + 1, currentForm.steps.length - 1));
  }

  function handleBack() {
    setStepIndex((i) => Math.max(i - 1, 0));
  }

  async function submitForm() {
    if (readOnly) return;
    const errs = validateFields(allFields(currentForm));
    setClientErrors(errs);
    if (Object.keys(errs).length > 0) return;
    await onSubmit(values);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    await submitForm();
  }

  const sectionsToRender = isWizard ? currentStep.sections : currentForm.steps.flatMap((s) => s.sections);

  // A consumer-supplied `submitLabel` (e.g. Department's dynamic "Create department" / "Save
  // changes") always wins — it reflects runtime state the Form Builder can't know about at
  // authoring time. Otherwise fall back to whatever the Form Builder configured for this version,
  // then a plain default.
  const effectiveSubmitLabel = submitLabel ?? currentForm.cta?.label ?? "Submit";
  const ctaAlign = currentForm.cta?.align ?? "right";
  const ctaJustifyClass = ctaAlign === "left" ? "justify-start" : ctaAlign === "center" ? "justify-center" : ctaAlign === "full" ? "" : "justify-end";

  return (
    <form className="space-y-6" onSubmit={readOnly ? (e) => e.preventDefault() : handleSubmit}>
      {isWizard && (
        <div className="flex items-center gap-2">
          {currentForm.steps.map((step, index) => (
            <div key={step.key} className="flex items-center gap-2">
              <span
                className={`flex h-7 w-7 items-center justify-center rounded-full text-xs font-medium ${
                  index === stepIndex ? "bg-cta text-white" : index < stepIndex ? "bg-slate-200 text-slate-600" : "bg-slate-100 text-slate-400"
                }`}
              >
                {index + 1}
              </span>
              <span className={`text-sm ${index === stepIndex ? "font-medium text-primary" : "text-slate-500"}`}>{step.title}</span>
              {index < currentForm.steps.length - 1 && <span className="mx-1 h-px w-6 bg-slate-200" />}
            </div>
          ))}
        </div>
      )}

      {isWizard && currentStep.description && <p className="text-sm text-slate-500">{currentStep.description}</p>}

      <div className="space-y-10">
        {sectionsToRender.map((section) => (
          <SectionBlock
            key={section.key}
            section={section}
            values={values}
            onChange={onChange}
            errors={mergedErrors}
            readOnly={!!readOnly}
            fieldRenderers={fieldRenderers}
            subdomain={subdomain}
            aiAssist={aiAssist}
          />
        ))}
      </div>

      {!readOnly && !hideActions && (
        <div className={`flex items-center gap-3 ${ctaJustifyClass}`}>
          {isWizard && stepIndex > 0 && (
            <Button type="button" variant="secondary" onClick={handleBack}>
              Back
            </Button>
          )}
          {isWizard && stepIndex < currentForm.steps.length - 1 ? (
            <Button type="button" onClick={handleNext} className={ctaAlign === "full" ? "flex-1" : undefined}>
              Next
            </Button>
          ) : isWizard ? (
            // Deliberately `type="button"` + a direct `onClick`, not `type="submit"` like the
            // single-step case below — this footer slot re-renders from the "Next" button
            // (`type="button"`) into this one as `stepIndex` reaches the last step, and React
            // reuses the same underlying DOM node for it. A real (trusted) click's native
            // "activate this button" behavior is evaluated against the button's *live* `type`
            // attribute after this click's own bubble-phase listeners — including the one that
            // just flipped Next→Submit — have already run. With `type="submit"` here, that meant
            // the very click that advanced past the last step also fired as a form submission,
            // skipping validation/entry of every step past it entirely (only reproduces with a
            // real click, not a synthetic `.click()`, which is why it slipped past testing).
            <Button type="button" onClick={submitForm} isLoading={isSubmitting} className={ctaAlign === "full" ? "flex-1" : undefined}>
              {effectiveSubmitLabel}
            </Button>
          ) : (
            <Button type="submit" isLoading={isSubmitting} className={ctaAlign === "full" ? "flex-1" : undefined}>
              {effectiveSubmitLabel}
            </Button>
          )}
        </div>
      )}
    </form>
  );
});
