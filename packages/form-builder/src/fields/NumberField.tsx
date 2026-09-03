"use client";

import { Input } from "@tm/ui";
import type { FieldRendererProps } from "./field-renderer-props";
import { fieldInputId } from "./field-renderer-props";
import { resolveFieldIcon } from "../icons";

export function NumberField({ field, value, onChange, error, readOnly }: FieldRendererProps) {
  const validation = field.validation ?? {};
  const PrefixIcon = resolveFieldIcon(field, "prefix");
  const SuffixIcon = resolveFieldIcon(field, "suffix");
  return (
    <Input
      id={fieldInputId(field)}
      type="number"
      label={field.label}
      required={field.isRequired}
      placeholder={field.placeholder ?? undefined}
      hint={field.description ?? undefined}
      error={error}
      disabled={readOnly}
      min={validation.min}
      max={validation.max}
      value={value === undefined || value === null ? "" : (value as number)}
      onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.valueAsNumber)}
      prefixIcon={PrefixIcon && <PrefixIcon aria-hidden className="h-4 w-4" />}
      suffixIcon={SuffixIcon && <SuffixIcon aria-hidden className="h-4 w-4" />}
    />
  );
}
