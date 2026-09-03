"use client";

import { useState } from "react";
import type { FieldRendererProps } from "./field-renderer-props";
import { fieldInputId } from "./field-renderer-props";
import { colorStyles, getFieldAccentColor, resolveNamedOptionColor } from "../appearance";
import { resolveFormIcon } from "../icons";

export function RadioField({ field, value, onChange, error, readOnly }: FieldRendererProps) {
  const id = fieldInputId(field);
  const config =
    (field.validation as { optionColors?: Record<string, string>; optionIcons?: Record<string, string>; allowCustomOptions?: boolean } | null) ?? {};
  const optionColors = config.optionColors ?? {};
  // Same `validation.optionIcons` key `MultiSelectField` already reads (option label → icon name
  // from `../icons`) — one shared per-option-icon vocabulary across both choice-based field types
  // rather than a second, radio-only key name for the same concept.
  const optionIcons = config.optionIcons ?? {};
  const allowCustomOptions = !!config.allowCustomOptions;
  // A field-wide `appearance.accentColor` (Form Builder's generic color customization) is this
  // field's own default — an option's more specific `optionColors` entry (set) always wins for
  // that one option, same precedence the pre-existing per-option palette already implied.
  const fieldAccent = getFieldAccentColor(field);
  const [customValue, setCustomValue] = useState("");

  // A previously-picked custom value (e.g. loaded from an existing response) still needs its own
  // pill to render as selected/re-selectable even though it isn't in `field.options` — same
  // "never drop a selection that no longer matches the preset list" precedent `MultiSelectField`
  // already established for its own custom entries.
  const presetOptions = field.options ?? [];
  const allOptions = typeof value === "string" && value && !presetOptions.includes(value) ? [...presetOptions, value] : presetOptions;

  function addCustom() {
    const trimmed = customValue.trim();
    if (!trimmed) return;
    onChange(trimmed);
    setCustomValue("");
  }

  return (
    <fieldset className="m-0 min-w-0 border-0 p-0">
      <legend className="field-label px-0">
        {field.label}
        {field.isRequired ? <span className="field-required"> *</span> : null}
      </legend>
      {field.description && <p className="field-hint">{field.description}</p>}
      <div className="flex flex-wrap gap-2">
        {allOptions.map((option) => {
          // This specific option's own `optionColors` entry always wins over the field's own
          // `appearance.accentColor` default — see the precedence note above `fieldAccent`.
          const explicitColor = optionColors[option] ? resolveNamedOptionColor(optionColors[option]) : null;
          const styles = colorStyles(explicitColor ?? fieldAccent);
          const Icon = resolveFormIcon(optionIcons[option]);
          const checked = value === option;
          return (
            <label
              key={option}
              className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3.5 py-2 text-sm transition-colors ${
                checked ? (styles ? "" : "border-border bg-white") : "border-border bg-white hover:bg-slate-50"
              } ${readOnly ? "cursor-default" : ""}`}
              style={checked ? styles?.selectedPill : undefined}
            >
              <input
                type="radio"
                name={id}
                value={option}
                disabled={readOnly}
                checked={checked}
                onChange={() => onChange(option)}
                className="sr-only"
              />
              <span
                className={`flex h-3.5 w-3.5 items-center justify-center rounded-full border-2 border-current ${styles ? "" : "text-slate-400"}`}
                style={styles?.solid}
              >
                {checked && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
              </span>
              {Icon && <Icon aria-hidden className={`h-4 w-4 ${styles ? "" : "text-slate-400"}`} style={styles?.solid} />}
              <span className="text-primary">{option}</span>
            </label>
          );
        })}
        {allowCustomOptions && !readOnly && (
          <div className="flex items-center gap-1 rounded-lg border border-dashed border-border px-2 py-1">
            <input
              type="text"
              className="w-32 border-none bg-transparent px-1 py-1 text-sm text-primary placeholder:text-disabled focus:outline-none"
              placeholder="+ Add custom"
              value={customValue}
              onChange={(e) => setCustomValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addCustom();
                }
              }}
            />
            {customValue.trim() && (
              <button type="button" className="cursor-pointer text-xs font-medium text-cta hover:underline" onClick={addCustom}>
                Add
              </button>
            )}
          </div>
        )}
      </div>
      {error && <p className="field-error">{error}</p>}
    </fieldset>
  );
}
