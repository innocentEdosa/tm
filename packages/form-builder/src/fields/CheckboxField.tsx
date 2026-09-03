"use client";

import type { FieldRendererProps } from "./field-renderer-props";
import { fieldInputId } from "./field-renderer-props";
import { colorStyles, getFieldAccentColor } from "../appearance";

export function CheckboxField({ field, value, onChange, error, readOnly }: FieldRendererProps) {
  const id = fieldInputId(field);
  // Native `accent-color` themes a checkbox's own checked-state fill/tick without any custom SVG
  // — the one field type here that doesn't need `colorStyles`' other (border/background) variants
  // at all.
  const styles = colorStyles(getFieldAccentColor(field));
  return (
    <div>
      <label className="flex items-center gap-2 text-sm font-medium text-primary" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          disabled={readOnly}
          checked={!!value}
          onChange={(e) => onChange(e.target.checked)}
          style={styles?.accentColor}
        />
        {field.label}
        {field.isRequired ? <span className="field-required"> *</span> : null}
      </label>
      {field.description && !error && <p className="field-hint">{field.description}</p>}
      {error && <p className="field-error">{error}</p>}
    </div>
  );
}
