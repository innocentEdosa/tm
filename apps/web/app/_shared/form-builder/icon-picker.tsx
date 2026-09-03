"use client";

// A searchable grid-of-icons picker over `@tm/form-builder`'s shared `FORM_ICONS` registry —
// generalizes the section-icon picker that used to be built inline in the Platform Forms builder
// (`form-builder-client.tsx`) so the same UI can also back a field's own prefix/suffix icon
// pickers (Form Builder enhancement: configurable prefix/suffix icons) without a second,
// hand-rolled copy of "grid of icon buttons + a clear option" per call site.
import { useState } from "react";
import { FORM_ICONS, type FormIconName } from "@tm/form-builder";

export interface IconPickerProps {
  label?: string;
  value: string | null;
  onChange: (value: FormIconName | null) => void;
  disabled?: boolean;
}

const ICON_NAMES = Object.keys(FORM_ICONS) as FormIconName[];

/** "clipboardList" → "clipboard list" — the registry's camelCase keys aren't shown to the admin
 * anywhere else, so a human-readable label here (search match text, `title` tooltip) is derived
 * rather than adding a second, parallel display-name map to keep in sync with the registry. */
function humanize(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
}

export function IconPicker({ label, value, onChange, disabled }: IconPickerProps) {
  const [search, setSearch] = useState("");
  const trimmed = search.trim().toLowerCase();
  const visibleNames = trimmed ? ICON_NAMES.filter((name) => humanize(name).includes(trimmed)) : ICON_NAMES;

  return (
    <div>
      {label && <p className="field-label">{label}</p>}
      {ICON_NAMES.length > 12 && (
        <input
          type="text"
          className="field-input mb-2"
          placeholder="Search icons…"
          value={search}
          disabled={disabled}
          onChange={(e) => setSearch(e.target.value)}
        />
      )}
      <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
        <button
          type="button"
          disabled={disabled}
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border text-xs ${
            value === null ? "border-cta bg-cta/5 text-cta" : "border-border text-slate-400 hover:bg-slate-50"
          }`}
          onClick={() => onChange(null)}
          title="No icon"
          aria-label="No icon"
        >
          ×
        </button>
        {visibleNames.map((name) => {
          const Icon = FORM_ICONS[name];
          const selected = value === name;
          return (
            <button
              key={name}
              type="button"
              disabled={disabled}
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border ${
                selected ? "border-cta bg-cta/5 text-cta" : "border-border text-slate-500 hover:bg-slate-50"
              }`}
              onClick={() => onChange(name)}
              title={humanize(name)}
              aria-label={humanize(name)}
              aria-pressed={selected}
            >
              <Icon aria-hidden className="h-4 w-4" />
            </button>
          );
        })}
        {visibleNames.length === 0 && <p className="py-2 text-sm text-slate-400">No icons match &ldquo;{search}&rdquo;.</p>}
      </div>
    </div>
  );
}
