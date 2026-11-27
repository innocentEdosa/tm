export type FieldType =
  | "text"
  | "textarea"
  | "number"
  | "email"
  | "url"
  | "date"
  | "datetime"
  | "select"
  | "multiselect"
  | "radio"
  | "checkbox"
  | "toggle"
  | "file"
  | "user_select"
  | "people_select"
  | "entity_select";

export type FieldScope = "system" | "platform" | "tenant";

/** An icon shown inside an applicable input's own edges, `prefix` before the entered text and
 * `suffix` after — text/email/url/number/textarea today (`ICON_SLOT_FIELD_TYPES`, `../icons`),
 * flexible enough to extend to another single-line-ish type later without a shape change. Names
 * come from `FORM_ICONS` (`../icons`) — kept as a plain `string` here, not the narrower
 * `FormIconName` union, matching this file's existing `optionIcons` precedent: a name from a
 * future registry version this build predates should resolve to "no icon" at render time
 * (`resolveFormIcon`), not fail to type-check on read. */
export interface FieldIconsConfig {
  prefix?: string | null;
  suffix?: string | null;
}

/** Presentational customization shared across every field type — currently just `accentColor`,
 * namespaced under its own key so a future appearance property doesn't need a new top-level
 * `validation` key of its own. Applies to choice-based fields (select/multiselect/radio/checkbox)
 * — their selected/checked/focus tint, replacing the fixed brand `cta` color when set. A hex
 * string (`#rgb` or `#rrggbb`); anything else is treated as unset by `../appearance`'s resolver
 * rather than throwing. */
export interface FieldAppearanceConfig {
  accentColor?: string;
}

/** Platform-Wide AI-Assisted Form Inputs — per-field AI configuration, `text`/`textarea` fields
 * only (`AI_ASSIST_FIELD_TYPES`, apps/web's `ai-field-assist-types.ts`). `enabled: undefined` (the
 * field has never been configured) behaves as enabled whenever the form-level switch
 * (`FormCta`'s sibling `EffectiveForm.aiEnabled`) is on — only an explicit `false` here overrides
 * that and turns AI off for this one field, which is why there is no three-state "inherit" value:
 * omission already means inherit. */
export interface FieldAiConfig {
  enabled?: boolean;
  /** Free-text guidance an admin can add for this specific field (e.g. "Keep it under two
   * sentences and avoid jargon") — appended to the generation prompt verbatim as untrusted
   * authoring content, never as a system-level instruction (see apps/api's
   * `ai/field-assist-routes.ts` doc comment on why). */
  instructions?: string;
  /** Other field keys (in the same form) whose current values are worth sending as context when
   * generating this field — e.g. a "description" field listing "title"/"category". Omitted/empty
   * means the backend falls back to every other field in the form with a non-empty value. */
  contextFields?: string[];
}

export interface FieldValidationConfig {
  min?: number;
  max?: number;
  pattern?: string;
  ai?: FieldAiConfig;
  /** `select`/`multiselect`/`radio` — lets a respondent add their own entries alongside the
   * configured `options` presets, rather than being limited to exactly that list. */
  allowCustomOptions?: boolean;
  icons?: FieldIconsConfig;
  appearance?: FieldAppearanceConfig;
  /** Option label → a name from `../appearance`'s `NAMED_OPTION_COLORS` palette — per-option
   * color-coding (e.g. a Priority field's "Critical" → "danger"), distinct from `appearance`'s
   * single field-wide `accentColor` above and taking precedence over it for that specific option
   * when both are configured. Read by `RadioField`/`CheckboxField`. */
  optionColors?: Record<string, string>;
  /** Same palette/precedence as `optionColors`, applied to `MultiSelectField`'s per-option icon
   * (`optionIcons` below) instead of its selection state. */
  optionIconColors?: Record<string, string>;
  /** Option label → icon name from `../icons`'s `FORM_ICONS` — `MultiSelectField` only. */
  optionIcons?: Record<string, string>;
}

/** One selected person or role — `people_select`'s stored value is an array of these. `label`
 * (and `sublabel`, a user's email) are display-only, resolved at selection time and never
 * re-resolved from `id` afterward — same "store the id, cache the display text" precedent
 * `UserSelectField` already established, so a later rename/deactivation can't desync anything
 * already saved. */
export interface PersonOrRoleSelection {
  type: "user" | "role";
  id: string;
  label: string;
  sublabel?: string;
}

export interface FieldLayout {
  /** 1-12, on a 12-column grid. Defaults to 12 (full width) when unset. */
  colSpan: number;
}

/**
 * Mirrors `apps/api/src/form-builder/get-effective-form.ts`'s `EffectiveFormField` exactly —
 * this package's types are not an independent source of truth for the wire shape
 * (contracts/form-renderer-package.md).
 */
export interface FormField {
  id: string;
  fieldKey: string;
  label: string;
  description: string | null;
  placeholder: string | null;
  fieldType: FieldType;
  options: string[] | null;
  defaultValue: unknown;
  validation: FieldValidationConfig | null;
  isRequired: boolean;
  displayOrder: number;
  layout: FieldLayout;
  scope: FieldScope;
  isSystem: boolean;
  needsReview: boolean;
}
