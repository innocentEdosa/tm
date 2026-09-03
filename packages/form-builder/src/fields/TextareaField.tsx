"use client";

import type { FieldRendererProps } from "./field-renderer-props";
import { fieldInputId } from "./field-renderer-props";
import { resolveFieldIcon } from "../icons";

export function TextareaField({ field, value, onChange, error, readOnly }: FieldRendererProps) {
  const id = fieldInputId(field);
  const PrefixIcon = resolveFieldIcon(field, "prefix");
  const SuffixIcon = resolveFieldIcon(field, "suffix");
  const hasIcon = !!(PrefixIcon || SuffixIcon);
  return (
    <div>
      <label className="field-label" htmlFor={id}>
        {field.label}
        {field.isRequired ? <span className="field-required"> *</span> : null}
      </label>
      {field.description && <p className="field-hint">{field.description}</p>}
      {hasIcon ? (
        <div className="relative">
          {PrefixIcon && <PrefixIcon aria-hidden className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-disabled" />}
          <textarea
            id={id}
            className="field-input"
            // Inline style, not `pl-10`/`pr-10` classes — see `Input`'s own identical comment
            // (`@tm/ui`) for why a class can't reliably out-cascade `.field-input`'s own `px-4`
            // shorthand.
            style={{ ...(PrefixIcon ? { paddingLeft: "2.5rem" } : {}), ...(SuffixIcon ? { paddingRight: "2.5rem" } : {}) }}
            rows={3}
            placeholder={field.placeholder ?? undefined}
            disabled={readOnly}
            value={(value as string) ?? ""}
            onChange={(e) => onChange(e.target.value)}
          />
          {SuffixIcon && <SuffixIcon aria-hidden className="pointer-events-none absolute right-3 top-3 h-4 w-4 text-disabled" />}
        </div>
      ) : (
        <textarea
          id={id}
          className="field-input"
          rows={3}
          placeholder={field.placeholder ?? undefined}
          disabled={readOnly}
          value={(value as string) ?? ""}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {error && <p className="field-error">{error}</p>}
    </div>
  );
}
