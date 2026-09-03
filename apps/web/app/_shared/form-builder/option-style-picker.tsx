"use client";

// A compact per-option icon + color picker — the builder UI for `MultiSelectField`/`RadioField`'s
// own `validation.optionIcons`/`optionColors`(`optionIconColors`) maps (option label → icon name /
// named palette color), which previously had no picker UI at all (settable only via a direct API
// call). Rendered as one small trigger per option row rather than an always-expanded picker, since
// an options list can run to a dozen+ rows and a full `IconPicker` grid per row would dominate the
// drawer. Reuses `IconPicker` for the icon half; the color half draws from the same named palette
// `optionColors`/`optionIconColors` are stored against (not a free-form hex — that's `appearance.
// accentColor`'s own, field-wide, "custom color" job, a different config with a different shape).
import { Popover } from "@tm/ui";
import { NAMED_OPTION_COLORS, resolveFormIcon, isNamedOptionColor, type FormIconName, type NamedOptionColor } from "@tm/form-builder";
import { IconPicker } from "./icon-picker";

export interface OptionStylePickerProps {
  /** An icon name from `FORM_ICONS`, or `null`/unset. */
  icon: string | null | undefined;
  /** A key from `NAMED_OPTION_COLORS`, or `null`/unset. */
  color: string | null | undefined;
  onIconChange: (icon: FormIconName | null) => void;
  onColorChange: (color: NamedOptionColor | null) => void;
  disabled?: boolean;
}

export function OptionStylePicker({ icon, color, onIconChange, onColorChange, disabled }: OptionStylePickerProps) {
  const Icon = resolveFormIcon(icon);
  const namedColor = isNamedOptionColor(color) ? color : null;
  const swatchHex = namedColor ? NAMED_OPTION_COLORS[namedColor] : null;

  return (
    <Popover
      align="start"
      width={220}
      trigger={
        <button
          type="button"
          disabled={disabled}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border text-slate-400 hover:bg-slate-50"
          style={swatchHex ? { borderColor: swatchHex, color: swatchHex } : undefined}
          title="Icon & color for this option"
        >
          {Icon ? <Icon aria-hidden className="h-4 w-4" /> : <span className="text-xs">···</span>}
        </button>
      }
    >
      <div className="space-y-3 p-3">
        <IconPicker label="Icon" value={icon ?? null} onChange={onIconChange} disabled={disabled} />
        <div>
          <p className="field-label">Color</p>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              disabled={disabled}
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs ${
                namedColor === null ? "border-cta text-cta" : "border-border text-slate-400"
              }`}
              onClick={() => onColorChange(null)}
              title="No color"
              aria-label="No color"
            >
              ×
            </button>
            {(Object.keys(NAMED_OPTION_COLORS) as NamedOptionColor[]).map((name) => (
              <button
                key={name}
                type="button"
                disabled={disabled}
                className={`h-6 w-6 shrink-0 rounded-full border-2 ${namedColor === name ? "border-primary" : "border-transparent"}`}
                style={{ backgroundColor: NAMED_OPTION_COLORS[name] }}
                onClick={() => onColorChange(name)}
                title={name}
                aria-label={name}
              />
            ))}
          </div>
        </div>
      </div>
    </Popover>
  );
}
