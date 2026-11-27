"use client";

/**
 * Pill-style choice primitives for the AI course wizard (`create/ai/ai-questionnaire-client.tsx`). Visually
 * copied from `packages/form-builder/src/fields/RadioField.tsx` and `MultiSelectField.tsx` (same
 * classes: `border-cta/40 bg-cta/5` selected / `border-border bg-white hover:bg-slate-50`
 * unselected) but with a plain `options: string[]` API instead of the Form Builder's
 * `FieldRendererProps` shape — that shape is built around dynamically-configured forms and would be
 * awkward to fake for this hardcoded wizard.
 */

export function PillSingleSelect({
  label,
  hint,
  options,
  value,
  onChange,
  error,
}: {
  label: string;
  hint?: string;
  options: readonly string[];
  value: string | null;
  onChange: (value: string) => void;
  error?: string;
}) {
  return (
    <fieldset className="m-0 min-w-0 border-0 p-0">
      <legend className="field-label px-0">{label}</legend>
      {hint && <p className="field-hint">{hint}</p>}
      <div className="flex flex-wrap gap-2">
        {options.map((option) => {
          const checked = value === option;
          return (
            <label
              key={option}
              className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3.5 py-2 text-sm transition-colors ${
                checked ? "border-cta/40 bg-cta/5" : "border-border bg-white hover:bg-slate-50"
              }`}
            >
              <input type="radio" name={label} value={option} checked={checked} onChange={() => onChange(option)} className="sr-only" />
              <span className={`flex h-3.5 w-3.5 items-center justify-center rounded-full border-2 border-current ${checked ? "text-cta" : "text-slate-400"}`}>
                {checked && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
              </span>
              <span className="text-primary">{option}</span>
            </label>
          );
        })}
      </div>
      {error && <p className="field-error">{error}</p>}
    </fieldset>
  );
}

export function PillMultiSelect({
  label,
  hint,
  options,
  selected,
  onChange,
}: {
  label: string;
  hint?: string;
  options: readonly string[];
  selected: string[];
  onChange: (selected: string[]) => void;
}) {
  function toggle(option: string) {
    onChange(selected.includes(option) ? selected.filter((v) => v !== option) : [...selected, option]);
  }

  return (
    <fieldset className="m-0 min-w-0 border-0 p-0">
      <legend className="field-label px-0">{label}</legend>
      {hint && <p className="field-hint">{hint}</p>}
      <div className="flex flex-wrap gap-2">
        {options.map((option) => {
          const checked = selected.includes(option);
          return (
            <label
              key={option}
              className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3.5 py-2 text-sm transition-colors ${
                checked ? "border-cta/40 bg-cta/5" : "border-border bg-white hover:bg-slate-50"
              }`}
            >
              <span className="text-primary">{option}</span>
              <input type="checkbox" checked={checked} onChange={() => toggle(option)} className="h-4 w-4 rounded border-border" />
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export interface WizardStep {
  key: string;
  title: string;
}

export function WizardStepperHeader({ steps, currentIndex }: { steps: WizardStep[]; currentIndex: number }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {steps.map((step, index) => (
        <div key={step.key} className="flex items-center gap-2">
          <span
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-medium ${
              index === currentIndex ? "bg-cta text-white" : index < currentIndex ? "bg-slate-200 text-slate-600" : "bg-slate-100 text-slate-400"
            }`}
          >
            {index + 1}
          </span>
          <span className={`text-sm ${index === currentIndex ? "font-medium text-primary" : "text-slate-500"}`}>{step.title}</span>
          {index < steps.length - 1 && <span className="mx-1 h-px w-6 shrink-0 bg-slate-200" />}
        </div>
      ))}
    </div>
  );
}
