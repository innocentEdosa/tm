import { describe, expect, it } from "vitest";
import { resolveFormIcon, isFormIconName, resolveFieldIcon, supportsIconSlots, ICON_SLOT_FIELD_TYPES, FORM_ICONS } from "./icons";
import type { FormField } from "./types/field";

function field(overrides: Partial<FormField>): FormField {
  return {
    id: "f1",
    fieldKey: "test_field",
    label: "Test Field",
    description: null,
    placeholder: null,
    fieldType: "text",
    options: null,
    defaultValue: null,
    validation: null,
    isRequired: false,
    displayOrder: 0,
    layout: { colSpan: 12 },
    scope: "platform",
    isSystem: false,
    needsReview: false,
    ...overrides,
  };
}

describe("resolveFormIcon / isFormIconName", () => {
  it("resolves a known icon name to its component", () => {
    expect(resolveFormIcon("search")).toBe(FORM_ICONS.search);
  });

  it("returns null for an unset name", () => {
    expect(resolveFormIcon(null)).toBeNull();
    expect(resolveFormIcon(undefined)).toBeNull();
  });

  it("returns null for an unrecognized name rather than throwing", () => {
    expect(resolveFormIcon("not-a-real-icon")).toBeNull();
  });

  it("isFormIconName agrees with resolveFormIcon", () => {
    expect(isFormIconName("mail")).toBe(true);
    expect(isFormIconName("not-a-real-icon")).toBe(false);
  });
});

describe("resolveFieldIcon — prefix/suffix icon slots (validation.icons)", () => {
  it("returns null for a field with no validation at all (an older field)", () => {
    expect(resolveFieldIcon(field({ validation: null }), "prefix")).toBeNull();
    expect(resolveFieldIcon(field({ validation: null }), "suffix")).toBeNull();
  });

  it("returns null when validation has no icons key", () => {
    expect(resolveFieldIcon(field({ validation: { allowCustomOptions: true } }), "prefix")).toBeNull();
  });

  it("resolves a configured prefix icon", () => {
    const f = field({ validation: { icons: { prefix: "search" } } });
    expect(resolveFieldIcon(f, "prefix")).toBe(FORM_ICONS.search);
    expect(resolveFieldIcon(f, "suffix")).toBeNull();
  });

  it("resolves a configured suffix icon independently of prefix", () => {
    const f = field({ validation: { icons: { prefix: "search", suffix: "eye" } } });
    expect(resolveFieldIcon(f, "prefix")).toBe(FORM_ICONS.search);
    expect(resolveFieldIcon(f, "suffix")).toBe(FORM_ICONS.eye);
  });

  it("returns null when a slot is explicitly cleared (null)", () => {
    const f = field({ validation: { icons: { prefix: null, suffix: "eye" } } });
    expect(resolveFieldIcon(f, "prefix")).toBeNull();
    expect(resolveFieldIcon(f, "suffix")).toBe(FORM_ICONS.eye);
  });

  it("returns null for a corrupted/future icon name rather than throwing", () => {
    const f = field({ validation: { icons: { prefix: "some-future-icon" } } });
    expect(resolveFieldIcon(f, "prefix")).toBeNull();
  });
});

describe("supportsIconSlots / ICON_SLOT_FIELD_TYPES", () => {
  it("includes every documented icon-applicable field type", () => {
    for (const type of ["text", "textarea", "number", "email", "url"]) {
      expect(supportsIconSlots(type)).toBe(true);
    }
  });

  it("excludes date/datetime and every choice/reference/file type", () => {
    for (const type of ["date", "datetime", "select", "multiselect", "radio", "checkbox", "toggle", "file", "user_select", "people_select", "entity_select"]) {
      expect(supportsIconSlots(type)).toBe(false);
    }
  });

  it("ICON_SLOT_FIELD_TYPES and supportsIconSlots agree", () => {
    for (const type of ICON_SLOT_FIELD_TYPES) {
      expect(supportsIconSlots(type)).toBe(true);
    }
  });
});
