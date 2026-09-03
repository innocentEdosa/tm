import type { CSSProperties } from "react";
import type { FormField } from "./types/field";

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** `true` for a well-formed `#rgb`/`#rrggbb` hex string — the one shape `<input type="color">`
 * (and this package's own `accentColor` config) ever produces. Anything else (an empty string, a
 * CSS name, a corrupted value from a hand-edited row) is treated as "unset" by every reader below
 * rather than reaching `style` and silently breaking the control it's applied to. */
export function isHexColor(value: unknown): value is string {
  return typeof value === "string" && HEX_COLOR_RE.test(value.trim());
}

/** A small named palette a field's `optionColors`/`optionIconColors` (option label → name) can
 * draw from — e.g. a Priority field mapping "Critical"→"danger", "High"→"warning". The single
 * source of truth for these hex values: previously `RadioField` and `MultiSelectField` each kept
 * their own copy of this same nine-color vocabulary as hardcoded Tailwind classes (`text-red-500`,
 * `border-red-300 bg-red-50`, …) — one own palette here, resolved to inline styles by
 * `namedOptionColorStyle` below, removes that duplication and gives both the per-option palette
 * and a field's own free-form `appearance.accentColor` (also just a hex string) one shared
 * resolution path instead of two. Values are exactly Tailwind's own `*-500`/`*-400` hex for each
 * name, so switching from the old utility classes to these computed styles is visually a no-op.
 */
export const NAMED_OPTION_COLORS = {
  danger: "#ef4444",
  warning: "#f97316",
  caution: "#eab308",
  success: "#22c55e",
  info: "#3b82f6",
  purple: "#a855f7",
  cyan: "#06b6d4",
  pink: "#ec4899",
  neutral: "#94a3b8",
} as const;

export type NamedOptionColor = keyof typeof NAMED_OPTION_COLORS;

export function isNamedOptionColor(value: unknown): value is NamedOptionColor {
  return typeof value === "string" && value in NAMED_OPTION_COLORS;
}

/** Resolves an `optionColors`/`optionIconColors` entry (a named-palette key) to its hex value,
 * falling back to `neutral` for an unset or unrecognized name — same "never leave a control
 * unstyled" default the pre-extraction `OPTION_COLORS[name] ?? OPTION_COLORS.neutral` fallback in
 * `RadioField`/`MultiSelectField` already established. */
export function resolveNamedOptionColor(name: string | undefined): string {
  return isNamedOptionColor(name) ? NAMED_OPTION_COLORS[name] : NAMED_OPTION_COLORS.neutral;
}

/** Reads a field's `validation.appearance.accentColor`, discarding a malformed value (see
 * `isHexColor`) rather than letting it reach `style` — `null` (never render/apply anything) is
 * this module's consistent "unset" signal, matching `resolveFormIcon`'s own null-for-unset
 * precedent in `./icons`. */
export function getFieldAccentColor(field: Pick<FormField, "validation">): string | null {
  const appearance = (field.validation as { appearance?: { accentColor?: unknown } } | null)?.appearance;
  return isHexColor(appearance?.accentColor) ? appearance!.accentColor!.trim() : null;
}

function hexToRgb(hex: string): [number, number, number] {
  let h = hex.trim().replace("#", "");
  if (h.length === 3) {
    h = h
      .split("")
      .map((c) => c + c)
      .join("");
  }
  const num = parseInt(h, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

/** `color` tinted to `alpha` opacity, as a `rgba()` string — the computed-at-render-time
 * analogue of this app's own `bg-cta/5`/`bg-cta/10` Tailwind convention, needed here because
 * Tailwind's opacity modifier only works on its own named colors, never on an arbitrary
 * admin-picked (or resolved-named-palette) hex value. */
export function withAlpha(color: string, alpha: number): string {
  const [r, g, b] = hexToRgb(color);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** A ready-to-spread bundle of inline styles for the handful of ways a choice-based field renders
 * "this control is colored" — one shared computation every color-configurable field component
 * (`RadioField`, `CheckboxField`, `MultiSelectField`, `SelectField`) calls into instead of
 * re-deriving its own border/background/text shades from a raw hex. `null` when `color` is falsy,
 * so a caller can write `styles?.selectedPill` and get `undefined` (no inline style at all,
 * falling through to its existing default Tailwind classes) for an unconfigured field/option. */
export function colorStyles(color: string | null | undefined): {
  /** Solid `color` — an icon, a radio dot, selected text. */
  solid: CSSProperties;
  /** A soft-tinted selected/checked pill or chip: colored border, faint colored background. */
  selectedPill: CSSProperties;
  /** The `accent-color` CSS property — native `<input type="checkbox">`/`<input type="radio">`'s
   * own built-in theming hook, so a checked box/dot needs no custom SVG to recolor. */
  accentColor: CSSProperties;
} | null {
  if (!color) return null;
  return {
    solid: { color, borderColor: color },
    selectedPill: { borderColor: withAlpha(color, 0.4), backgroundColor: withAlpha(color, 0.08) },
    accentColor: { accentColor: color },
  };
}
