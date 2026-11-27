// Public API only (contracts/form-renderer-package.md) — internal implementation files
// (components/, fields/, hooks/) are not meant to be imported directly by consumers.

export { FormRenderer } from "./components/FormRenderer/FormRenderer";
export type { FormRendererProps, FormRendererHandle, FormRendererAiAssist } from "./components/FormRenderer/FormRenderer";
export { FormPreview } from "./components/FormPreview/FormPreview";
export { useEffectiveForm } from "./hooks/use-effective-form";
export type { FieldRendererProps } from "./fields";

export type { EffectiveForm, FormCta } from "./types/form";
export type { FormStep } from "./types/step";
export type { FormSection } from "./types/section";
export type {
  FormField,
  FieldType,
  FieldScope,
  FieldValidationConfig,
  FieldLayout,
  FieldIconsConfig,
  FieldAppearanceConfig,
  PersonOrRoleSelection,
} from "./types/field";
export { FORM_ICONS, resolveFormIcon, isFormIconName, resolveFieldIcon, supportsIconSlots, ICON_SLOT_FIELD_TYPES } from "./icons";
export type { FormIconName } from "./icons";
export { NAMED_OPTION_COLORS, isNamedOptionColor, resolveNamedOptionColor, getFieldAccentColor, isHexColor, colorStyles, withAlpha } from "./appearance";
export type { NamedOptionColor } from "./appearance";
