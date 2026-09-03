"use client";

import { Input } from "@tm/ui";
import type { FieldRendererProps } from "./field-renderer-props";
import { fieldInputId } from "./field-renderer-props";
import { resolveFieldIcon } from "../icons";

export function EmailField({ field, value, onChange, error, readOnly }: FieldRendererProps) {
  const PrefixIcon = resolveFieldIcon(field, "prefix");
  const SuffixIcon = resolveFieldIcon(field, "suffix");
  return (
    <Input
      id={fieldInputId(field)}
      type="email"
      label={field.label}
      required={field.isRequired}
      placeholder={field.placeholder ?? undefined}
      hint={field.description ?? undefined}
      error={error}
      disabled={readOnly}
      value={(value as string) ?? ""}
      onChange={(e) => onChange(e.target.value)}
      prefixIcon={PrefixIcon && <PrefixIcon aria-hidden className="h-4 w-4" />}
      suffixIcon={SuffixIcon && <SuffixIcon aria-hidden className="h-4 w-4" />}
    />
  );
}
