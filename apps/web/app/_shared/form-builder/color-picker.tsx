"use client";

// A field's `appearance.accentColor` picker (Form Builder enhancement: color customization for
// choice-based fields) — native `<input type="color">` for a full visual pick, a synced hex text
// field for typing/pasting a known value, a row of quick preset swatches drawn from the same
// named palette `optionColors` already uses, and a clear/reset action. Deliberately no new
// dependency: the project has no color-picker library installed today, and `<input type="color">`
// (broadly supported, OS-native, zero bytes) covers "select a color visually" without one.
import { useEffect, useState } from "react";
import { isHexColor, NAMED_OPTION_COLORS } from "@tm/form-builder";

export interface ColorPickerProps {
  label?: string;
  value: string | null;
  onChange: (value: string | null) => void;
  disabled?: boolean;
}

const PRESETS = Object.values(NAMED_OPTION_COLORS);

export function ColorPicker({ label, value, onChange, disabled }: ColorPickerProps) {
  // The hex textbox's own draft text — kept separate from `value` so a mid-typing string like
  // "#3B" (not yet a valid color) doesn't get force-corrected back to the last valid value on
  // every keystroke; it only ever calls `onChange` once what's typed actually parses as a color.
  const [draft, setDraft] = useState(value ?? "");
  // Re-syncs when `value` changes for a reason other than this component's own `commit` below —
  // e.g. the field drawer switching to a different field, or the caller resetting the form. Never
  // fires mid-typing of a not-yet-valid draft, since `commit` only calls `onChange` (and so only
  // changes `value`) once the draft is empty or a real color.
  useEffect(() => setDraft(value ?? ""), [value]);

  function commit(next: string) {
    setDraft(next);
    if (next.trim() === "") {
      onChange(null);
      return;
    }
    if (isHexColor(next)) onChange(next.trim());
  }

  return (
    <div>
      {label && <p className="field-label">{label}</p>}
      <div className="flex items-center gap-2">
        <label
          className="relative flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-lg border border-border"
          style={{ backgroundColor: value ?? "#fff" }}
          title="Pick a color"
        >
          {!value && <span className="text-xs text-slate-300">?</span>}
          <input
            type="color"
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
            value={isHexColor(value) ? value : "#94a3b8"}
            disabled={disabled}
            onChange={(e) => commit(e.target.value)}
            aria-label={label ?? "Accent color"}
          />
        </label>
        <input
          type="text"
          className="field-input"
          placeholder="#3B82F6"
          value={draft}
          disabled={disabled}
          onChange={(e) => commit(e.target.value)}
        />
        {value && (
          <button
            type="button"
            className="shrink-0 cursor-pointer text-xs font-medium text-secondary hover:underline"
            disabled={disabled}
            onClick={() => {
              setDraft("");
              onChange(null);
            }}
          >
            Clear
          </button>
        )}
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            disabled={disabled}
            className={`h-6 w-6 shrink-0 rounded-full border-2 ${value === preset ? "border-primary" : "border-transparent"}`}
            style={{ backgroundColor: preset }}
            onClick={() => commit(preset)}
            title={preset}
            aria-label={`Use ${preset}`}
          />
        ))}
      </div>
    </div>
  );
}
